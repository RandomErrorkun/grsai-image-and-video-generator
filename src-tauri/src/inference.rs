//! Rust 后端本地 ONNX Runtime 推理引擎（动态加载 `models/runtime/onnxruntime.dll`）。
//!
//! 实现顺序与职责：
//! 1. **推理引擎基座**：延迟动态加载 `onnxruntime.dll`、按 `(model_path, ep_mode)` LRU 缓存 `Session`、
//!    优先挂载 DirectML GPU（关闭 memory_pattern 与 parallel_execution 以满足 DirectML 约束），
//!    失败自动无缝回退 CPU 并上报实际计算设备；提供显式显存释放命令。
//! 2. **深度图提取** (`extract_depth`)：适配 Depth Anything V2 Small/Base (FP16/FP32)，
//!    结果输出 8-bit 灰度 PNG 至 `<data_dir>/input/YYYY-MM-DD/depth_<时间戳>_<16位hash>.png`。
//! 3. **共享人体检测器** (YOLOX-S / YOLOX-L)：供 DWPose 2D 与 RTMW3D 3D 共用。
//! 4. **2D Pose 提取** (`extract_pose2d`)：支持 DWPose 133 点（身体+手+脸）与 YOLO11s-Pose 17/18 点。
//! 5. **3D Pose 提取** (`extract_pose3d`)：支持 RTMW3D-X 133 点 3D 关键点并映射为 3D 人偶 15 点世界坐标。

use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::Cursor,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};

use crate::pose_formats::{
    decode_rfdetr_persons, decode_sapiens2_heatmaps, is_confident_person, is_cpu_only, is_rfdetr_detector,
    is_sapiens2_pointmap, is_sapiens2_pose, needs_dml_patch, person_anchor, pointmap_sample, settle_point_depths,
    source_to_sapiens2_input, FALLBACK_MIN_SCORE, RFDETR_NMS_IOU, RFDETR_PERSON_THRESHOLD, sapiens2_canvas_rect,
    sapiens2_coco17, sapiens2_hand_to_openpose, sapiens2_person_rect, sapiens2_to_source,
};

use half::f16;
use image::{DynamicImage, GrayImage, ImageFormat, Luma, RgbImage};
use ndarray::Array4;
use ort::{
    environment::Environment,
    ep,
    session::{builder::GraphOptimizationLevel, Session},
    value::{TensorElementType, TensorRef, ValueType},
};
use serde::Serialize;
use tauri::State;

use crate::image_proc::{
    decode_with_exif_orientation, downscale_lanczos3, encode_resized, save_dated_input_file,
};

const MAX_CACHED_SESSIONS: usize = 3;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Keypoint2D {
    pub x: f32,
    pub y: f32,
    pub score: f32,
}

/// 姿势模型的原生点位表：`format` 为格式名，`keypoints` 为该格式的全部点位（原图坐标）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePose {
    pub format: String,
    pub keypoints: Vec<Keypoint2D>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedPerson2D {
    pub bbox: [f32; 4],
    pub score: f32,
    pub body: Vec<Keypoint2D>,
    pub left_hand: Vec<Keypoint2D>,
    pub right_hand: Vec<Keypoint2D>,
    pub face: Vec<Keypoint2D>,
    /// 模型原生的全部点位；目前只有 Sapiens2 姿势提供，其余模型为空。
    #[serde(default)]
    pub native: Option<NativePose>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldPose15 {
    pub hip_mid: [f32; 3],
    pub neck: [f32; 3],
    pub head: [f32; 3],
    pub ls: [f32; 3],
    pub le: [f32; 3],
    pub lw: [f32; 3],
    pub rs: [f32; 3],
    pub re: [f32; 3],
    pub rw: [f32; 3],
    pub lh: [f32; 3],
    pub lk: [f32; 3],
    pub la: [f32; 3],
    pub rh: [f32; 3],
    pub rk: [f32; 3],
    pub ra: [f32; 3],
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedPerson3D {
    pub bbox: [f32; 4],
    pub score: f32,
    pub body: Vec<Keypoint2D>,
    pub left_hand: Vec<Keypoint2D>,
    pub right_hand: Vec<Keypoint2D>,
    pub face: Vec<Keypoint2D>,
    /// 2D 阶段模型的原生点位（pointmap 后端搭配 Sapiens2 姿势时有）。
    #[serde(default)]
    pub native: Option<NativePose>,
    /// 髋部中点的米制相机坐标与躯干长（米），仅 pointmap 后端提供，供姿势工坊按片中站位排布人偶。
    #[serde(default)]
    pub anchor: Option<PersonAnchor>,
    pub world15: WorldPose15,
    pub points2d: HashMap<String, [f32; 2]>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonAnchor {
    pub position: [f32; 3],
    pub torso_length: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DepthExtractResult {
    pub image_path: Option<String>,
    pub image_data_url: String,
    pub inverted: bool,
    pub width: u32,
    pub height: u32,
    pub provider: String,
    pub elapsed_ms: u64,
    pub resized_input: bool,
}

fn encode_base64_standard(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    let mut chunks = bytes.chunks_exact(3);
    for chunk in &mut chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
    }
    let rem = chunks.remainder();
    if rem.len() == 1 {
        let n = (rem[0] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem.len() == 2 {
        let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push('=');
    }
    out
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pose2DExtractResult {
    pub width: u32,
    pub height: u32,
    pub people: Vec<DetectedPerson2D>,
    pub provider: String,
    pub elapsed_ms: u64,
    pub resized_input: bool,
    /// 人体检测器零命中，已回退为整图单人提取。
    pub detector_fallback: bool,
    /// 人体检测器输出为与画面无关的常数（多见于计算设备不兼容），结果不可信。
    pub detector_degenerate: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pose3DExtractResult {
    pub width: u32,
    pub height: u32,
    pub people: Vec<DetectedPerson3D>,
    pub provider: String,
    pub elapsed_ms: u64,
    pub resized_input: bool,
    /// 人体检测器零命中，已回退为整图单人提取。
    pub detector_fallback: bool,
    /// 人体检测器输出为与画面无关的常数（多见于计算设备不兼容），结果不可信。
    pub detector_degenerate: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuAdapterInfo {
    pub index: u32,
    pub name: String,
    pub vram_mb: u64,
    pub is_software: bool,
}

/// 枚举本机 Windows DXGI 显卡适配器（序号直接对应 DirectML `device_id`）。
#[cfg(windows)]
pub fn enumerate_gpu_adapters_sync() -> Vec<GpuAdapterInfo> {
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C)]
    struct DxgiAdapterDesc1 {
        description: [u16; 128],
        vendor_id: u32,
        device_id: u32,
        sub_sys_id: u32,
        revision: u32,
        dedicated_video_memory: usize,
        dedicated_system_memory: usize,
        shared_system_memory: usize,
        adapter_luid_low: u32,
        adapter_luid_high: i32,
        flags: u32,
    }

    const DXGI_ADAPTER_FLAG_SOFTWARE: u32 = 2;
    // IID_IDXGIFactory1: {770aae78-f26f-4dba-a829-253c83d1b387}
    const IID_IDXGIFACTORY1: Guid = Guid {
        data1: 0x770a_ae78,
        data2: 0xf26f,
        data3: 0x4dba,
        data4: [0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87],
    };

    #[link(name = "dxgi")]
    unsafe extern "system" {
        fn CreateDXGIFactory1(riid: *const Guid, pp_factory: *mut *mut c_void) -> i32;
    }

    #[repr(C)]
    struct IDXGIFactory1Vtbl {
        // IUnknown (0..2)
        query_interface: usize,
        add_ref: usize,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        // IDXGIObject (3..6)
        _obj: [usize; 4],
        // IDXGIFactory (7..11)
        _fac: [usize; 5],
        // IDXGIFactory1::EnumAdapters1 (12)
        enum_adapters1: unsafe extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct IDXGIAdapter1Vtbl {
        query_interface: usize,
        add_ref: usize,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        _obj: [usize; 4],
        _adp: [usize; 3],
        // IDXGIAdapter1::GetDesc1 (10)
        get_desc1: unsafe extern "system" fn(*mut c_void, *mut DxgiAdapterDesc1) -> i32,
    }

    let mut adapters = Vec::new();
    let mut seen_luids: Vec<(u32, i32)> = Vec::new();
    // 某些 Windows 11 核显+独显混合本或虚拟显示驱动会把同一颗物理核显（低专用显存 <= 512 MB）
    // 以不同 LUID 重复暴露为两个完全相同的 DXGI 适配器，按硬件签名对核显别名去重（保留多独显）。
    let mut seen_igpu_sigs: Vec<(u32, u32, u32, u32, String, u64)> = Vec::new();
    unsafe {
        let mut factory_ptr: *mut c_void = ptr::null_mut();
        let hr = CreateDXGIFactory1(&IID_IDXGIFACTORY1, &mut factory_ptr);
        if hr < 0 || factory_ptr.is_null() {
            return adapters;
        }
        let fac_vtbl = *(factory_ptr as *const *const IDXGIFactory1Vtbl);
        let mut idx = 0u32;
        loop {
            let mut adapter_ptr: *mut c_void = ptr::null_mut();
            let res = ((*fac_vtbl).enum_adapters1)(factory_ptr, idx, &mut adapter_ptr);
            if res < 0 || adapter_ptr.is_null() {
                break;
            }
            let adp_vtbl = *(adapter_ptr as *const *const IDXGIAdapter1Vtbl);
            let mut desc: DxgiAdapterDesc1 = std::mem::zeroed();
            if ((*adp_vtbl).get_desc1)(adapter_ptr, &mut desc) >= 0 {
                let luid = (desc.adapter_luid_low, desc.adapter_luid_high);
                let is_software = (desc.flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0;
                if !is_software && !seen_luids.contains(&luid) {
                    seen_luids.push(luid);
                    let end = desc
                        .description
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(desc.description.len());
                    let name = String::from_utf16_lossy(&desc.description[..end])
                        .trim()
                        .to_string();
                    let vram_mb = (desc.dedicated_video_memory as u64) / (1024 * 1024);
                    let igpu_sig = (
                        desc.vendor_id,
                        desc.device_id,
                        desc.sub_sys_id,
                        desc.revision,
                        name.clone(),
                        vram_mb,
                    );
                    let is_dup_igpu = vram_mb <= 512 && seen_igpu_sigs.contains(&igpu_sig);
                    if !is_dup_igpu {
                        if vram_mb <= 512 {
                            seen_igpu_sigs.push(igpu_sig);
                        }
                        adapters.push(GpuAdapterInfo {
                            index: idx,
                            name,
                            vram_mb,
                            is_software,
                        });
                    }
                }
            }
            ((*adp_vtbl).release)(adapter_ptr);
            idx += 1;
        }
        ((*fac_vtbl).release)(factory_ptr);
    }
    adapters
}

/// 从已枚举的显卡里挑出实际生效的 DirectML `device_id`：
/// - `requested < 0`（自动）：取专用显存最大的非软件显卡；
/// - `requested >= 0`：仅当该序号仍在枚举列表中才沿用，否则同样回落到自动。列表按 LUID 与硬件签名去重后，
///   旧配置里保存的序号可能已不在列表里（例如被合并的核显别名），直接沿用会让推理静默跑到输出异常的适配器上；
/// - 列表为空（非 Windows 或枚举失败）时按非负值原样返回，交由 ONNX Runtime 自行处理。
fn pick_effective_gpu_device(requested: i32, adapters: &[GpuAdapterInfo]) -> u32 {
    if adapters.is_empty() {
        return requested.max(0) as u32;
    }
    if requested >= 0 && adapters.iter().any(|a| a.index == requested as u32) {
        return requested as u32;
    }
    adapters
        .iter()
        .filter(|a| !a.is_software)
        .max_by_key(|a| a.vram_mb)
        .map(|a| a.index)
        .unwrap_or(0)
}

/// 解析本次推理实际使用的 DirectML `device_id`（自动模式取显存最大的非软件显卡；已失效的序号回落到自动）。
pub fn resolve_gpu_device_id(requested: i32) -> u32 {
    pick_effective_gpu_device(requested, &enumerate_gpu_adapters_sync())
}

#[cfg(not(windows))]
pub fn enumerate_gpu_adapters_sync() -> Vec<GpuAdapterInfo> {
    Vec::new()
}

struct CachedSession {
    session: Session,
    provider: String,
}

#[derive(Default)]
struct EngineInner {
    env: Option<Environment>,
    loaded_dll: Option<PathBuf>,
    sessions: HashMap<(String, String, u32), CachedSession>,
    lru: VecDeque<(String, String, u32)>,
    /// DirectML 上运行失败的模型路径：之后的加载一律改用 CPU 会话，直到会话被释放。
    dml_broken: HashSet<String>,
}

#[derive(Clone, Default)]
pub struct InferenceState {
    inner: Arc<Mutex<EngineInner>>,
}

/// 取引擎锁。里面只有会话缓存，各字段互不依赖，锁被 panic 毒化后照常取用，
/// 免得一次意外让整条提取链路到重启前都报锁失效。
fn lock_engine(state: &InferenceState) -> std::sync::MutexGuard<'_, EngineInner> {
    state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl EngineInner {
    fn ensure_env(&mut self, runtime_dll_path: &Path) -> Result<Environment, String> {
        if let Some(ref env) = self.env {
            return Ok(env.clone());
        }
        if !runtime_dll_path.is_file() {
            return Err(format!(
                "ONNX Runtime library not found at {}. Please download it in Settings -> Extraction & Models.",
                runtime_dll_path.display()
            ));
        }
        let env = ort::init_from(runtime_dll_path)
            .map_err(|e| format!("Failed to load onnxruntime.dll: {e}"))?
            .with_name("grsai_extract")
            .build()
            .map_err(|e| format!("Failed to initialize ONNX Runtime environment: {e}"))?;
        self.env = Some(env.clone());
        self.loaded_dll = Some(runtime_dll_path.to_path_buf());
        Ok(env)
    }

    fn get_or_load(
        &mut self,
        runtime_dll_path: &Path,
        model_path: &Path,
        ep_mode: &str,
        gpu_device_id: u32,
        dml_patch: bool,
    ) -> Result<&mut CachedSession, String> {
        let model_key = model_path.to_string_lossy().to_string();
        let norm_ep = if ep_mode == "cpu" || self.dml_broken.contains(&model_key) {
            "cpu"
        } else {
            "auto"
        };
        let effective_dev = if norm_ep == "cpu" { 0 } else { gpu_device_id };
        let key = (model_key, norm_ep.to_string(), effective_dev);

        if !self.sessions.contains_key(&key) {
            if !model_path.is_file() {
                return Err(format!(
                    "Model file not found at {}. Please download or place it in models/.",
                    model_path.display()
                ));
            }
            // 先腾后建：最久没用的会话先释放，免得新旧会话同时占着显存把峰值顶上去
            if self.lru.len() >= MAX_CACHED_SESSIONS {
                if let Some(oldest) = self.lru.pop_front() {
                    self.sessions.remove(&oldest);
                }
            }
            let env = self.ensure_env(runtime_dll_path)?;
            let cached = build_session(&env, model_path, norm_ep, effective_dev, dml_patch)?;
            self.sessions.insert(key.clone(), cached);
            self.lru.push_back(key.clone());
        } else {
            self.lru.retain(|k| k != &key);
            self.lru.push_back(key.clone());
        }

        self.sessions
            .get_mut(&key)
            .ok_or_else(|| "Session cache error".to_string())
    }

    /// 记下某模型在 DirectML 上运行失败并丢掉它的显卡会话；后续加载改走 CPU。
    fn mark_dml_broken(&mut self, model_path: &Path) {
        let model_key = model_path.to_string_lossy().to_string();
        self.dml_broken.insert(model_key.clone());
        self.sessions.retain(|k, _| k.0 != model_key);
        self.lru.retain(|k| k.0 != model_key);
    }

    fn clear_sessions(&mut self) {
        self.sessions.clear();
        self.lru.clear();
        // 释放会话（例如用户换了计算设备）之后，给 DirectML 重新尝试的机会
        self.dml_broken.clear();
    }
}

/// 作用域结束时放掉指定模型的会话。模型加载并不慢，而常驻的显存会挤占用户的其他程序，
/// 所以每段推理（检测器、2D 姿势、pointmap……）用完就放；`?` 提前返回或 panic 也不漏。
struct ReleaseSessions<'a> {
    state: &'a InferenceState,
    model_key: String,
}

impl Drop for ReleaseSessions<'_> {
    fn drop(&mut self) {
        let mut guard = lock_engine(self.state);
        guard.sessions.retain(|key, _| key.0 != self.model_key);
        guard.lru.retain(|key| key.0 != self.model_key);
    }
}

fn release_sessions_on_exit<'a>(state: &'a InferenceState, model_path: &Path) -> ReleaseSessions<'a> {
    ReleaseSessions {
        state,
        model_key: model_path.to_string_lossy().to_string(),
    }
}

fn gpu_display_label(device_id: u32) -> String {
    let adapters = enumerate_gpu_adapters_sync();
    if let Some(found) = adapters.into_iter().find(|a| a.index == device_id) {
        format!("DirectML (#{}: {})", found.index, found.name)
    } else {
        format!("DirectML (GPU #{device_id})")
    }
}

/// 读取模型文件并生成 DirectML 可加载的内存副本：摘掉 Reshape 的 allowzero（见 `onnx_patch`），
/// 并把外部权重文件的相对位置改成绝对路径，这样从内存加载时也能找到权重。
fn prepare_dml_model_bytes(model_path: &Path) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(model_path)
        .map_err(|e| format!("Failed to read ONNX model '{}': {e}", model_path.display()))?;
    let raw_parent = model_path.parent().unwrap_or(Path::new(""));
    let base_dir = if raw_parent.as_os_str().is_empty() {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    } else if raw_parent.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(raw_parent))
            .unwrap_or_else(|_| raw_parent.to_path_buf())
    } else {
        raw_parent.to_path_buf()
    };
    let (patched, _, _) = crate::onnx_patch::patch_for_directml(&bytes, &base_dir)?;
    Ok(patched)
}

fn build_session(
    env: &Environment,
    model_path: &Path,
    ep_mode: &str,
    gpu_device_id: u32,
    dml_patch: bool,
) -> Result<CachedSession, String> {
    if ep_mode != "cpu" {
        // DirectML 要求关闭 memory_pattern 和 parallel_execution 以保证稳定；
        // 使用 GraphOptimizationLevel::All（= ORT_ENABLE_ALL = 99）兼容 ORT 1.17~1.24 全版本，
        // 避免 rc.15 中 Level3 映射为 ORT 1.23+ 才有的 ORT_ENABLE_LAYOUT 导致 1.22 报 graph_optimization_level is not valid。
        // 需要补丁的模型从内存加载摘掉 allowzero 的副本，其余模型直接从文件加载。
        let dml_attempt: Result<Session, String> = if dml_patch {
            prepare_dml_model_bytes(model_path).and_then(|bytes| {
                let built: ort::Result<Session> = (|| {
                    let builder = Session::builder(env)?
                        .with_optimization_level(GraphOptimizationLevel::All)
                        .unwrap_or_else(|e| e.recover());
                    builder
                        .with_memory_pattern(false)?
                        .with_parallel_execution(false)?
                        .with_execution_providers([ep::DirectML::default()
                            .with_device_id(gpu_device_id as i32)
                            .build()])?
                        .commit_from_memory(&bytes)
                })();
                built.map_err(|e| format!("{e}"))
            })
        } else {
            let built: ort::Result<Session> = (|| {
                let builder = Session::builder(env)?
                    .with_optimization_level(GraphOptimizationLevel::All)
                    .unwrap_or_else(|e| e.recover());
                builder
                    .with_memory_pattern(false)?
                    .with_parallel_execution(false)?
                    .with_execution_providers([ep::DirectML::default()
                        .with_device_id(gpu_device_id as i32)
                        .build()])?
                    .commit_from_file(model_path)
            })();
            built.map_err(|e| format!("{e}"))
        };
        if let Ok(session) = dml_attempt {
            return Ok(CachedSession {
                session,
                provider: gpu_display_label(gpu_device_id),
            });
        }
    }

    let cpu_attempt: ort::Result<Session> = (|| {
        let mut builder = Session::builder(env)?
            .with_optimization_level(GraphOptimizationLevel::All)
            .unwrap_or_else(|e| e.recover());
        builder.commit_from_file(model_path)
    })();
    let cpu_session =
        cpu_attempt.map_err(|e| format!("Failed to load ONNX model '{}': {e}", model_path.display()))?;
    Ok(CachedSession {
        session: cpu_session,
        provider: "CPU".to_string(),
    })
}

fn input_is_fp16(session: &Session) -> bool {
    session.inputs().first().is_some_and(|outlet| {
        matches!(
            outlet.dtype(),
            ValueType::Tensor {
                ty: TensorElementType::Float16,
                ..
            }
        )
    })
}

fn input_spatial_dims(session: &Session, default_h: usize, default_w: usize) -> (usize, usize) {
    if let Some(outlet) = session.inputs().first() {
        if let ValueType::Tensor { shape, .. } = outlet.dtype() {
            if shape.len() == 4 {
                let h = shape[2];
                let w = shape[3];
                if h > 0 && w > 0 {
                    return (h as usize, w as usize);
                }
            }
        }
    }
    (default_h, default_w)
}

fn run_nchw_single_input(
    session: &mut Session,
    input_f32: &Array4<f32>,
) -> Result<Vec<(Vec<usize>, Vec<f32>)>, String> {
    let use_fp16 = input_is_fp16(session);
    let mut results = Vec::new();
    if use_fp16 {
        let input_f16 = input_f32.mapv(f16::from_f32);
        let outputs = session
            .run(ort::inputs![TensorRef::from_array_view(&input_f16)
                .map_err(|e| format!("Failed to create fp16 input tensor: {e}"))?])
            .map_err(|e| format!("ONNX inference failed: {e}"))?;
        for idx in 0..outputs.len() {
            results.push(extract_output_as_f32(&outputs[idx])?);
        }
    } else {
        let outputs = session
            .run(ort::inputs![TensorRef::from_array_view(input_f32)
                .map_err(|e| format!("Failed to create fp32 input tensor: {e}"))?])
            .map_err(|e| format!("ONNX inference failed: {e}"))?;
        for idx in 0..outputs.len() {
            results.push(extract_output_as_f32(&outputs[idx])?);
        }
    }
    Ok(results)
}

fn extract_output_as_f32(value: &ort::value::DynValue) -> Result<(Vec<usize>, Vec<f32>), String> {
    if let Ok(arr) = value.try_extract_array::<f32>() {
        let shape = arr.shape().to_vec();
        let data: Vec<f32> = arr.iter().copied().collect();
        return Ok((shape, data));
    }
    if let Ok(arr) = value.try_extract_array::<f16>() {
        let shape = arr.shape().to_vec();
        let data: Vec<f32> = arr.iter().map(|v| v.to_f32()).collect();
        return Ok((shape, data));
    }
    Err("Unsupported ONNX output tensor element type (expected f32 or f16)".to_string())
}

fn load_and_prepare_image(
    image_path: &Path,
    max_edge: u32,
    data_dir: Option<&Path>,
    save_resized_to_input: bool,
) -> Result<(RgbImage, bool), String> {
    let bytes = std::fs::read(image_path)
        .map_err(|e| format!("Failed to read input image '{}': {e}", image_path.display()))?;
    let decoded = decode_with_exif_orientation(&bytes)?;
    let orig_format = decoded.format;
    let (img, resized) = if max_edge > 0 {
        downscale_lanczos3(&decoded.image, max_edge)?
    } else {
        (decoded.image, false)
    };
    if resized && save_resized_to_input {
        if let Some(root) = data_dir {
            // 复用与上传缩放完全一致的编码逻辑：JPEG 保持 .jpg，其余保持 .png
            if let Ok((encoded_bytes, ext, _mime)) = encode_resized(&img, orig_format) {
                let _ = save_dated_input_file(root, "resize", &encoded_bytes, ext);
            }
        }
    }
    let rgb = img.to_rgb8();
    Ok((rgb, resized))
}

/// 将尺寸对齐为 14 的倍数（Depth Anything V2 ViT patch size = 14），以 `target_short = 518` 为基准。
pub fn depth_target_dims(orig_w: u32, orig_h: u32) -> (usize, usize) {
    let target = 518.0_f64;
    let scale = target / f64::from(orig_w.min(orig_h).max(1));
    let mut w = (f64::from(orig_w) * scale).round() as usize;
    let mut h = (f64::from(orig_h) * scale).round() as usize;
    // 防止极端长宽比爆显存，最长边封顶 1036 (= 14 * 74)
    let max_side = 1036usize;
    if w.max(h) > max_side {
        let clamp = max_side as f64 / w.max(h) as f64;
        w = (w as f64 * clamp).round() as usize;
        h = (h as f64 * clamp).round() as usize;
    }
    let align14 = |v: usize| -> usize { ((v + 7) / 14).max(1) * 14 };
    (align14(w), align14(h))
}

fn run_depth_pipeline(
    state: &InferenceState,
    runtime_dll: &Path,
    model_path: &Path,
    image_path: &Path,
    data_dir: &Path,
    max_edge: u32,
    invert: bool,
    ep_mode: &str,
    gpu_device_id: u32,
    save_resized_to_input: bool,
    save_extract_to_input: bool,
) -> Result<DepthExtractResult, String> {
    let _release = release_sessions_on_exit(state, model_path);
    let t0 = Instant::now();
    let (rgb, resized_input) =
        load_and_prepare_image(image_path, max_edge, Some(data_dir), save_resized_to_input)?;
    let (orig_w, orig_h) = (rgb.width(), rgb.height());
    let (in_w, in_h) = depth_target_dims(orig_w, orig_h);

    let resized_rgb = image::imageops::resize(
        &rgb,
        in_w as u32,
        in_h as u32,
        image::imageops::FilterType::Triangle,
    );
    let mean = [0.485_f32, 0.456, 0.406];
    let std = [0.229_f32, 0.224, 0.225];
    let mut tensor = Array4::<f32>::zeros((1, 3, in_h, in_w));
    for y in 0..in_h {
        for x in 0..in_w {
            let px = resized_rgb.get_pixel(x as u32, y as u32);
            tensor[[0, 0, y, x]] = (f32::from(px[0]) / 255.0 - mean[0]) / std[0];
            tensor[[0, 1, y, x]] = (f32::from(px[1]) / 255.0 - mean[1]) / std[1];
            tensor[[0, 2, y, x]] = (f32::from(px[2]) / 255.0 - mean[2]) / std[2];
        }
    }

    let (provider, outputs) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, model_path, ep_mode, gpu_device_id, false)?;
        let provider = cached.provider.clone();
        let outputs = run_nchw_single_input(&mut cached.session, &tensor)?;
        (provider, outputs)
    };

    let (shape, data) = outputs
        .into_iter()
        .next()
        .ok_or_else(|| "Depth model returned no outputs".to_string())?;
    let (out_h, out_w) = match shape.as_slice() {
        [_, h, w] => (*h, *w),
        [_, _, h, w] => (*h, *w),
        [h, w] => (*h, *w),
        other => return Err(format!("Unexpected depth output shape: {other:?}")),
    };
    if data.len() < out_h * out_w {
        return Err("Depth output buffer size mismatch".to_string());
    }

    let mut min_v = f32::INFINITY;
    let mut max_v = f32::NEG_INFINITY;
    for &v in &data[..out_h * out_w] {
        if v.is_finite() {
            if v < min_v {
                min_v = v;
            }
            if v > max_v {
                max_v = v;
            }
        }
    }
    let span = (max_v - min_v).max(1e-6);

    let mut raw_gray = GrayImage::new(out_w as u32, out_h as u32);
    for y in 0..out_h {
        for x in 0..out_w {
            let v = data[y * out_w + x];
            let norm = if v.is_finite() {
                ((v - min_v) / span).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let byte = (norm * 255.0).round() as u8;
            let px = if invert { 255 - byte } else { byte };
            raw_gray.put_pixel(x as u32, y as u32, Luma([px]));
        }
    }

    let final_gray = if out_w as u32 == orig_w && out_h as u32 == orig_h {
        raw_gray
    } else {
        image::imageops::resize(&raw_gray, orig_w, orig_h, image::imageops::FilterType::CatmullRom)
    };

    let mut png_bytes = Cursor::new(Vec::new());
    DynamicImage::ImageLuma8(final_gray)
        .write_to(&mut png_bytes, ImageFormat::Png)
        .map_err(|e| format!("Failed to encode depth PNG: {e}"))?;
    let raw_png = png_bytes.into_inner();
    let saved = if save_extract_to_input {
        Some(
            save_dated_input_file(data_dir, "depth", &raw_png, "png")?
                .to_string_lossy()
                .to_string(),
        )
    } else {
        None
    };
    let image_data_url = format!("data:image/png;base64,{}", encode_base64_standard(&raw_png));

    Ok(DepthExtractResult {
        image_path: saved,
        image_data_url,
        inverted: invert,
        width: orig_w,
        height: orig_h,
        provider,
        elapsed_ms: t0.elapsed().as_millis() as u64,
        resized_input,
    })
}

// ======================= 共享检测器 YOLOX + NMS =======================

#[derive(Debug, Clone, Copy)]
struct DetBox {
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    score: f32,
}

/// 共享人体检测器的一次输出。
struct DetectorOutput {
    boxes: Vec<DetBox>,
    /// 检测框为空，已回退为整图单人框。
    fallback: bool,
    /// 输出为与画面无关的常数（目标度峰值恒为 0.5 且类别分峰值趋近 0），多见于计算设备不兼容。
    degenerate: bool,
}

/// 判定检测器输出是否为与画面无关的常数：没有任何框通过阈值，目标度峰值恒为 sigmoid(0) = 0.5，类别分峰值趋近 0。
fn is_degenerate_detector_output(kept: &[DetBox], max_obj: f32, max_score: f32) -> bool {
    kept.is_empty() && (max_obj - 0.5).abs() < 1e-3 && max_score < 1e-6
}

fn iou(a: &DetBox, b: &DetBox) -> f32 {
    let ix1 = a.x1.max(b.x1);
    let iy1 = a.y1.max(b.y1);
    let ix2 = a.x2.min(b.x2);
    let iy2 = a.y2.min(b.y2);
    let inter = (ix2 - ix1).max(0.0) * (iy2 - iy1).max(0.0);
    let area_a = (a.x2 - a.x1).max(0.0) * (a.y2 - a.y1).max(0.0);
    let area_b = (b.x2 - b.x1).max(0.0) * (b.y2 - b.y1).max(0.0);
    let union = area_a + area_b - inter;
    if union <= 1e-6 {
        0.0
    } else {
        inter / union
    }
}

fn nms(mut boxes: Vec<DetBox>, iou_thresh: f32) -> Vec<DetBox> {
    boxes.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut keep = Vec::new();
    for cand in boxes {
        if keep.iter().all(|kept| iou(kept, &cand) < iou_thresh) {
            keep.push(cand);
        }
    }
    keep
}

fn run_yolox_detector(
    state: &InferenceState,
    runtime_dll: &Path,
    detector_path: &Path,
    rgb: &RgbImage,
    ep_mode: &str,
    gpu_device_id: u32,
) -> Result<DetectorOutput, String> {
    let (orig_w, orig_h) = (rgb.width() as usize, rgb.height() as usize);
    let (in_h, in_w, outputs) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, detector_path, ep_mode, gpu_device_id, false)?;
        let (in_h, in_w) = input_spatial_dims(&cached.session, 640, 640);
        let ratio = (in_w as f32 / orig_w.max(1) as f32).min(in_h as f32 / orig_h.max(1) as f32);
        let new_w = ((orig_w as f32 * ratio).round() as u32).clamp(1, in_w as u32);
        let new_h = ((orig_h as f32 * ratio).round() as u32).clamp(1, in_h as u32);
        let resized = image::imageops::resize(rgb, new_w, new_h, image::imageops::FilterType::Triangle);

        // YOLOX 规范：BGR，0..255，padding 填充 114.0
        let mut tensor = Array4::<f32>::from_elem((1, 3, in_h, in_w), 114.0);
        for y in 0..new_h as usize {
            for x in 0..new_w as usize {
                let px = resized.get_pixel(x as u32, y as u32);
                tensor[[0, 0, y, x]] = f32::from(px[2]);
                tensor[[0, 1, y, x]] = f32::from(px[1]);
                tensor[[0, 2, y, x]] = f32::from(px[0]);
            }
        }
        let outputs = run_nchw_single_input(&mut cached.session, &tensor)?;
        (in_h, in_w, outputs)
    };

    let ratio = (in_w as f32 / orig_w.max(1) as f32).min(in_h as f32 / orig_h.max(1) as f32);
    let (shape, data) = outputs
        .into_iter()
        .next()
        .ok_or_else(|| "YOLOX detector returned no outputs".to_string())?;

    let (num_preds, stride_cols) = match shape.as_slice() {
        [1, n, c] => (*n, *c),
        [n, c] => (*n, *c),
        other => return Err(format!("Unexpected YOLOX output shape: {other:?}")),
    };
    if stride_cols < 6 {
        return Err(format!("Unexpected YOLOX column count: {stride_cols}"));
    }

    // 生成标准 YOLOX [8, 16, 32] 网格与步长；如果模型已内嵌解码（num_preds 不匹配），直接当绝对坐标读
    let mut grids: Vec<(f32, f32, f32)> = Vec::new();
    for s in [8usize, 16, 32] {
        let gh = in_h / s;
        let gw = in_w / s;
        for gy in 0..gh {
            for gx in 0..gw {
                grids.push((gx as f32, gy as f32, s as f32));
            }
        }
    }
    let use_raw_grid = grids.len() == num_preds;

    let mut boxes = Vec::new();
    let mut max_obj = 0.0_f32;
    let mut max_score = 0.0_f32;
    for i in 0..num_preds {
        let row = &data[i * stride_cols..(i + 1) * stride_cols];
        let obj = row[4];
        let person_cls = row[5];
        let score = obj * person_cls;
        if obj.is_finite() {
            max_obj = max_obj.max(obj);
        }
        if score.is_finite() {
            max_score = max_score.max(score);
        }
        if score < 0.35 {
            continue;
        }
        let (cx, cy, bw, bh) = if use_raw_grid {
            let (gx, gy, s) = grids[i];
            let cx = (row[0] + gx) * s;
            let cy = (row[1] + gy) * s;
            let bw = row[2].exp() * s;
            let bh = row[3].exp() * s;
            (cx, cy, bw, bh)
        } else {
            (row[0], row[1], row[2], row[3])
        };
        let x1 = ((cx - bw * 0.5) / ratio).clamp(0.0, orig_w as f32);
        let y1 = ((cy - bh * 0.5) / ratio).clamp(0.0, orig_h as f32);
        let x2 = ((cx + bw * 0.5) / ratio).clamp(0.0, orig_w as f32);
        let y2 = ((cy + bh * 0.5) / ratio).clamp(0.0, orig_h as f32);
        if x2 - x1 >= 8.0 && y2 - y1 >= 8.0 {
            boxes.push(DetBox {
                x1,
                y1,
                x2,
                y2,
                score,
            });
        }
    }

    let mut kept = nms(boxes, 0.45);
    // 按检测框面积从大到小排序（最突出的人物排在前面，映射到角色 A 最自然）
    kept.sort_by(|a, b| {
        let area_a = (a.x2 - a.x1) * (a.y2 - a.y1);
        let area_b = (b.x2 - b.x1) * (b.y2 - b.y1);
        area_b.total_cmp(&area_a)
    });
    let fallback = kept.is_empty();
    let degenerate = is_degenerate_detector_output(&kept, max_obj, max_score);
    if fallback {
        // 特写/局部图未触发检测框时回退整图，保证仍能尽力提取
        kept.push(DetBox {
            x1: 0.0,
            y1: 0.0,
            x2: orig_w as f32,
            y2: orig_h as f32,
            score: 0.5,
        });
    }
    Ok(DetectorOutput {
        boxes: kept,
        fallback,
        degenerate,
    })
}

// ======================= DirectML 失败回退 + 预处理 =======================

/// 在缓存的会话上跑一次推理；DirectML 运行失败（显存不足、算子不兼容等）时把该模型改记为 CPU 并重跑。
/// 返回 (输出, 实际使用的提供程序)。
#[allow(clippy::too_many_arguments)]
fn run_with_cpu_fallback(
    state: &InferenceState,
    runtime_dll: &Path,
    model_path: &Path,
    ep_mode: &str,
    gpu_device_id: u32,
    dml_patch: bool,
    input: &Array4<f32>,
) -> Result<(Vec<(Vec<usize>, Vec<f32>)>, String), String> {
    let (outputs, provider) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, model_path, ep_mode, gpu_device_id, dml_patch)?;
        let provider = cached.provider.clone();
        (run_nchw_single_input(&mut cached.session, input), provider)
    };
    if provider != "CPU" {
        if let Err(_message) = outputs {
            // 显卡会话整条丢掉后换 CPU 会话重跑；失败原因不再上抛，由提供程序名称如实反映回退
            let mut guard = lock_engine(state);
            guard.mark_dml_broken(model_path);
            let cached = guard.get_or_load(runtime_dll, model_path, "cpu", 0, false)?;
            let outputs = run_nchw_single_input(&mut cached.session, input)?;
            return Ok((outputs, "CPU (GPU run failed)".to_string()));
        }
    }
    let outputs = outputs?;
    Ok((outputs, provider))
}

/// RGB 直接压方图缩放并做 ImageNet 归一化（RF-DETR 预处理）。
fn squash_rgb_imagenet(rgb: &RgbImage, out_w: u32, out_h: u32) -> Array4<f32> {
    const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
    const STD: [f32; 3] = [0.229, 0.224, 0.225];
    let resized = image::imageops::resize(rgb, out_w, out_h, image::imageops::FilterType::Triangle);
    let mut tensor = Array4::<f32>::zeros((1, 3, out_h as usize, out_w as usize));
    for y in 0..out_h {
        for x in 0..out_w {
            let px = resized.get_pixel(x, y);
            for c in 0..3 {
                tensor[[0, c, y as usize, x as usize]] = (f32::from(px[c]) / 255.0 - MEAN[c]) / STD[c];
            }
        }
    }
    tensor
}

/// 把原图中的矩形 [left, top, w, h] 双线性重采样到 `out_w` x `out_h`，出界部分按黑色处理后再归一化。
/// `bgr` 为真时通道序为 BGR（Sapiens2 系列的口径）。
fn resample_rect_tensor(
    rgb: &RgbImage,
    rect: [f32; 4],
    out_w: usize,
    out_h: usize,
    mean: [f32; 3],
    std: [f32; 3],
    bgr: bool,
) -> Array4<f32> {
    let (img_w, img_h) = (rgb.width() as usize, rgb.height() as usize);
    let inv_std = [1.0 / std[0], 1.0 / std[1], 1.0 / std[2]];
    let pad_val = [-mean[0] * inv_std[0], -mean[1] * inv_std[1], -mean[2] * inv_std[2]];
    let mut tensor = Array4::<f32>::zeros((1, 3, out_h, out_w));
    let plane_len = out_h * out_w;
    if img_w == 0 || img_h == 0 || plane_len == 0 {
        if let Some(slice) = tensor.as_slice_mut() {
            let (p0, rest) = slice.split_at_mut(plane_len);
            let (p1, p2) = rest.split_at_mut(plane_len);
            p0.fill(pad_val[0]);
            p1.fill(pad_val[1]);
            p2.fill(pad_val[2]);
        }
        return tensor;
    }
    let raw = rgb.as_raw();
    let stride = img_w * 3;
    // 横竖两个方向的可分离插值表：(源下标 i0, 源下标 i1, 权重, 是否落在图内)
    // 像素中心范围 [-0.5, limit - 0.5] 均属于源像素覆盖范围，避免放大时四周出现半像素黑边
    let axis = |count: usize, origin: f32, extent: f32, limit: usize| -> Vec<(usize, usize, f32, bool)> {
        let max_idx = (limit - 1) as f32;
        (0..count)
            .map(|i| {
                let s = origin + ((i as f32 + 0.5) * extent) / count as f32 - 0.5;
                let inside = s >= -0.5 && s <= limit as f32 - 0.5;
                let s = s.clamp(0.0, max_idx);
                let i0 = s.floor() as usize;
                (i0, (i0 + 1).min(limit - 1), s - i0 as f32, inside)
            })
            .collect()
    };
    let xs = axis(out_w, rect[0], rect[2], img_w);
    let ys = axis(out_h, rect[1], rect[3], img_h);

    let (ch0, ch1, ch2) = if bgr { (2usize, 1usize, 0usize) } else { (0usize, 1usize, 2usize) };
    let slice = tensor.as_slice_mut().expect("contiguous tensor");
    let (p0, rest) = slice.split_at_mut(plane_len);
    let (p1, p2) = rest.split_at_mut(plane_len);
    for (y, &(y0, y1, fy, row_inside)) in ys.iter().enumerate() {
        let dst = y * out_w..(y + 1) * out_w;
        if !row_inside {
            p0[dst.clone()].fill(pad_val[0]);
            p1[dst.clone()].fill(pad_val[1]);
            p2[dst].fill(pad_val[2]);
            continue;
        }
        let row0 = &raw[y0 * stride..(y0 + 1) * stride];
        let row1 = &raw[y1 * stride..(y1 + 1) * stride];
        let (d0, d1, d2) = (&mut p0[dst.clone()], &mut p1[dst.clone()], &mut p2[dst]);
        let inv_fy = 1.0 - fy;
        for (x, &(x0, x1, fx, inside)) in xs.iter().enumerate() {
            if !inside {
                d0[x] = pad_val[0];
                d1[x] = pad_val[1];
                d2[x] = pad_val[2];
                continue;
            }
            let inv_fx = 1.0 - fx;
            let base0 = x0 * 3;
            let base1 = x1 * 3;
            let v0 = (f32::from(row0[base0 + ch0]) * inv_fx + f32::from(row0[base1 + ch0]) * fx) * inv_fy
                + (f32::from(row1[base0 + ch0]) * inv_fx + f32::from(row1[base1 + ch0]) * fx) * fy;
            let v1 = (f32::from(row0[base0 + ch1]) * inv_fx + f32::from(row0[base1 + ch1]) * fx) * inv_fy
                + (f32::from(row1[base0 + ch1]) * inv_fx + f32::from(row1[base1 + ch1]) * fx) * fy;
            let v2 = (f32::from(row0[base0 + ch2]) * inv_fx + f32::from(row0[base1 + ch2]) * fx) * inv_fy
                + (f32::from(row1[base0 + ch2]) * inv_fx + f32::from(row1[base1 + ch2]) * fx) * fy;
            d0[x] = (v0 - mean[0]) * inv_std[0];
            d1[x] = (v1 - mean[1]) * inv_std[1];
            d2[x] = (v2 - mean[2]) * inv_std[2];
        }
    }
    tensor
}

// ======================= RF-DETR 人体检测 =======================

/// RF-DETR 人体检测：输入尺寸从会话读取，person 取 1 号类，阈值与去重见 `pose_formats`。
fn run_rfdetr_detector(
    state: &InferenceState,
    runtime_dll: &Path,
    detector_path: &Path,
    rgb: &RgbImage,
    ep_mode: &str,
    gpu_device_id: u32,
) -> Result<DetectorOutput, String> {
    let (orig_w, orig_h) = (rgb.width() as f32, rgb.height() as f32);
    // 各型号的输入边长不同（512~880），一律从会话读取
    let (in_h, in_w) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, detector_path, ep_mode, gpu_device_id, false)?;
        input_spatial_dims(&cached.session, 512, 512)
    };
    let tensor = squash_rgb_imagenet(rgb, in_w as u32, in_h as u32);
    let (outputs, _) = run_with_cpu_fallback(
        state,
        runtime_dll,
        detector_path,
        ep_mode,
        gpu_device_id,
        false,
        &tensor,
    )?;
    if outputs.len() < 2 {
        return Err(format!(
            "RF-DETR expected 2 outputs (pred_boxes, pred_logits), got {}",
            outputs.len()
        ));
    }
    // 输出按位置给出：[1, 300, 4] 是框，[1, 300, 91] 是 logits；用末维大小区分，不依赖输出名
    let (box_idx, logit_idx) = if outputs[0].0.last() == Some(&4) && outputs[1].0.last() != Some(&4) {
        (0, 1)
    } else if outputs[1].0.last() == Some(&4) && outputs[0].0.last() != Some(&4) {
        (1, 0)
    } else {
        return Err(format!(
            "Unexpected RF-DETR output shapes: {:?}, {:?}",
            outputs[0].0, outputs[1].0
        ));
    };
    let persons = decode_rfdetr_persons(
        &outputs[box_idx].1,
        &outputs[logit_idx].0,
        &outputs[logit_idx].1,
        orig_w,
        orig_h,
        RFDETR_PERSON_THRESHOLD,
    )?;
    let boxes: Vec<DetBox> = persons
        .into_iter()
        .filter(|(_, b)| b[2] - b[0] >= 8.0 && b[3] - b[1] >= 8.0)
        .map(|(score, [x1, y1, x2, y2])| DetBox {
            x1,
            y1,
            x2,
            y2,
            score,
        })
        .collect();
    let mut kept = nms(boxes, RFDETR_NMS_IOU);
    // 与 YOLOX 一致：按面积从大到小，最突出的人物排在前面
    kept.sort_by(|a, b| {
        let area_a = (a.x2 - a.x1) * (a.y2 - a.y1);
        let area_b = (b.x2 - b.x1) * (b.y2 - b.y1);
        area_b.total_cmp(&area_a)
    });
    let fallback = kept.is_empty();
    if fallback {
        kept.push(DetBox {
            x1: 0.0,
            y1: 0.0,
            x2: orig_w,
            y2: orig_h,
            score: 0.5,
        });
    }
    Ok(DetectorOutput {
        boxes: kept,
        fallback,
        degenerate: false,
    })
}

/// 检测器零命中时的把关：整图兜底出来的「人」得自己拿出足够多的可信关键点，否则判定画面里确实没有人。
fn drop_unconfident_fallback_people<T>(fallback: bool, people: &mut Vec<T>, body: impl Fn(&T) -> &[Keypoint2D]) {
    if fallback {
        people.retain(|person| is_confident_person(body(person), FALLBACK_MIN_SCORE));
    }
}

/// 按检测器 ID 分流到 RF-DETR 或 YOLOX。
#[allow(clippy::too_many_arguments)]
fn run_person_detector(
    state: &InferenceState,
    runtime_dll: &Path,
    detector_id: &str,
    detector_path: &Path,
    rgb: &RgbImage,
    ep_mode: &str,
    gpu_device_id: u32,
) -> Result<DetectorOutput, String> {
    let _release = release_sessions_on_exit(state, detector_path);
    if is_rfdetr_detector(detector_id) {
        run_rfdetr_detector(state, runtime_dll, detector_path, rgb, ep_mode, gpu_device_id)
    } else {
        run_yolox_detector(state, runtime_dll, detector_path, rgb, ep_mode, gpu_device_id)
    }
}

// ======================= Sapiens2 姿势 =======================

/// Sapiens2 姿势（自顶向下的单人热图模型）：逐个检测框裁剪推理；检测器零命中时按整图兜底。
/// 同时产出原生 308 点与换算好的 OpenPose 字段。
#[allow(clippy::too_many_arguments)]
fn run_sapiens2_pose(
    state: &InferenceState,
    runtime_dll: &Path,
    model_path: &Path,
    model_id: &str,
    boxes: &[DetBox],
    fallback_whole_image: bool,
    rgb: &RgbImage,
    ep_mode: &str,
    gpu_device_id: u32,
) -> Result<(Vec<DetectedPerson2D>, String), String> {
    let _release = release_sessions_on_exit(state, model_path);
    // int8 量化版只适合 CPU
    let ep_mode = if is_cpu_only(model_id) { "cpu" } else { ep_mode };
    let (in_h, in_w) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, model_path, ep_mode, gpu_device_id, needs_dml_patch(model_id))?;
        input_spatial_dims(&cached.session, 1024, 768)
    };
    // 输入为 BGR、0~255 像素值直接减均值除标准差
    const MEAN: [f32; 3] = [123.675, 116.28, 103.53];
    const STD: [f32; 3] = [58.395, 57.12, 57.375];
    let rects: Vec<[f32; 4]> = if fallback_whole_image {
        vec![sapiens2_canvas_rect(rgb.width(), rgb.height(), in_w, in_h)]
    } else {
        boxes
            .iter()
            .map(|b| sapiens2_person_rect([b.x1, b.y1, b.x2, b.y2], in_w, in_h))
            .collect()
    };

    let mut people = Vec::with_capacity(rects.len());
    let mut provider = String::from("CPU");
    for (index, rect) in rects.iter().enumerate() {
        let tensor = resample_rect_tensor(rgb, *rect, in_w, in_h, MEAN, STD, true);
        let (outputs, used) = run_with_cpu_fallback(
            state,
            runtime_dll,
            model_path,
            ep_mode,
            gpu_device_id,
            needs_dml_patch(model_id),
            &tensor,
        )?;
        if used == "CPU (GPU run failed)" || provider != "CPU (GPU run failed)" {
            provider = used;
        }
        let (shape, data) = outputs
            .first()
            .ok_or("Sapiens2 returned no heatmap output")?;
        let native: Vec<Keypoint2D> = decode_sapiens2_heatmaps(shape, data, in_w, in_h)?
            .iter()
            .map(|pt| sapiens2_to_source(pt, *rect, in_w, in_h))
            .collect();
        let body = coco17_to_openpose18(&sapiens2_coco17(&native)?);
        people.push(DetectedPerson2D {
            bbox: boxes.get(index).map(|b| [b.x1, b.y1, b.x2, b.y2]).unwrap_or([
                0.0,
                0.0,
                rgb.width() as f32,
                rgb.height() as f32,
            ]),
            score: boxes.get(index).map_or(0.5, |b| b.score),
            body,
            // 原生手序是「指尖在前、手腕在末位」，这里换成 OpenPose 手序；两套脸部点没有对应关系，留空
            left_hand: sapiens2_hand_to_openpose(&native, 42),
            right_hand: sapiens2_hand_to_openpose(&native, 21),
            face: Vec::new(),
            native: Some(NativePose {
                format: "sapiens2".to_string(),
                keypoints: native,
            }),
        });
    }
    Ok((people, provider))
}

/// 将单个人体框按 1.25 倍扩展并保持 `target_w : target_h` 纵横比做双线性采样裁剪，
/// 返回 (BGR 标准化 NCHW 张量, 映射回原图坐标的 (left, top, crop_w, crop_h))。
fn crop_person_for_simcc(
    rgb: &RgbImage,
    bbox: &DetBox,
    target_w: usize,
    target_h: usize,
) -> (Array4<f32>, [f32; 4]) {
    let cx = (bbox.x1 + bbox.x2) * 0.5;
    let cy = (bbox.y1 + bbox.y2) * 0.5;
    let mut bw = (bbox.x2 - bbox.x1).max(16.0) * 1.25;
    let mut bh = (bbox.y2 - bbox.y1).max(16.0) * 1.25;
    let aspect = target_w as f32 / target_h as f32;
    if bw > aspect * bh {
        bh = bw / aspect;
    } else {
        bw = bh * aspect;
    }
    let left = cx - bw * 0.5;
    let top = cy - bh * 0.5;

    let img_w = rgb.width() as i32;
    let img_h = rgb.height() as i32;
    let mean_bgr = [103.53_f32, 116.28, 123.675];
    let std_bgr = [57.375_f32, 57.12, 58.395];

    let mut tensor = Array4::<f32>::zeros((1, 3, target_h, target_w));
    for ty in 0..target_h {
        let sy = top + ((ty as f32 + 0.5) / target_h as f32) * bh - 0.5;
        let y0 = sy.floor() as i32;
        let fy = sy - y0 as f32;
        for tx in 0..target_w {
            let sx = left + ((tx as f32 + 0.5) / target_w as f32) * bw - 0.5;
            let x0 = sx.floor() as i32;
            let fx = sx - x0 as f32;

            let sample = |xx: i32, yy: i32| -> [f32; 3] {
                if xx < 0 || yy < 0 || xx >= img_w || yy >= img_h {
                    [0.0, 0.0, 0.0]
                } else {
                    let p = rgb.get_pixel(xx as u32, yy as u32);
                    [f32::from(p[2]), f32::from(p[1]), f32::from(p[0])]
                }
            };
            let p00 = sample(x0, y0);
            let p10 = sample(x0 + 1, y0);
            let p01 = sample(x0, y0 + 1);
            let p11 = sample(x0 + 1, y0 + 1);
            for c in 0..3 {
                let top_v = p00[c] * (1.0 - fx) + p10[c] * fx;
                let bot_v = p01[c] * (1.0 - fx) + p11[c] * fx;
                let bgr = top_v * (1.0 - fy) + bot_v * fy;
                tensor[[0, c, ty, tx]] = (bgr - mean_bgr[c]) / std_bgr[c];
            }
        }
    }
    (tensor, [left, top, bw, bh])
}

/// COCO 17 点（或 WholeBody 前 17 点）映射到标准 OpenPose 18 点（索引 1 为双肩中点 Neck）。
pub fn coco17_to_openpose18(pts: &[Keypoint2D]) -> Vec<Keypoint2D> {
    let get = |idx: usize| -> Keypoint2D {
        pts.get(idx).cloned().unwrap_or(Keypoint2D {
            x: 0.0,
            y: 0.0,
            score: 0.0,
        })
    };
    let ls = get(5);
    let rs = get(6);
    let neck = Keypoint2D {
        x: (ls.x + rs.x) * 0.5,
        y: (ls.y + rs.y) * 0.5,
        score: ls.score.min(rs.score),
    };
    vec![
        get(0),  // 0 Nose
        neck,    // 1 Neck
        rs,      // 2 RShoulder
        get(8),  // 3 RElbow
        get(10), // 4 RWrist
        ls,      // 5 LShoulder
        get(7),  // 6 LElbow
        get(9),  // 7 LWrist
        get(12), // 8 RHip
        get(14), // 9 RKnee
        get(16), // 10 RAnkle
        get(11), // 11 LHip
        get(13), // 12 LKnee
        get(15), // 13 LAnkle
        get(2),  // 14 REye
        get(1),  // 15 LEye
        get(4),  // 16 REar
        get(3),  // 17 LEar
    ]
}

fn decode_simcc_axis(slice: &[f32]) -> (f32, f32) {
    let mut best_idx = 0usize;
    let mut best_val = f32::NEG_INFINITY;
    for (i, &v) in slice.iter().enumerate() {
        if v > best_val {
            best_val = v;
            best_idx = i;
        }
    }
    (best_idx as f32, best_val.max(0.0))
}

/// 2D 姿势管线：支持 DWPose 133 点与 YOLO11s-Pose 17 点。
/// DWPose 单人推理：按检测框裁剪后跑 SimCC，返回 (OpenPose 字段, COCO17 原图坐标, 提供程序名)。
fn run_dwpose_person(
    state: &InferenceState,
    runtime_dll: &Path,
    model_path: &Path,
    rgb: &RgbImage,
    bbox: &DetBox,
    ep_mode: &str,
    gpu_device_id: u32,
) -> Result<(DetectedPerson2D, Vec<Keypoint2D>, String), String> {
    let (target_h, target_w, outputs, provider) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, model_path, ep_mode, gpu_device_id, false)?;
        let (th, tw) = input_spatial_dims(&cached.session, 384, 288);
        let (tensor, rect) = crop_person_for_simcc(rgb, bbox, tw, th);
        let provider = cached.provider.clone();
        let outputs = run_nchw_single_input(&mut cached.session, &tensor)?;
        (th, tw, (outputs, rect), provider)
    };
    let (outputs, [left, top, bw, bh]) = outputs;
    if outputs.len() < 2 {
        return Err("DWPose model expected 2 SimCC outputs (simcc_x, simcc_y)".to_string());
    }
    let (sx_shape, sx_data) = &outputs[0];
    let (sy_shape, sy_data) = &outputs[1];
    let num_kpts = *sx_shape.get(1).unwrap_or(&0);
    let x_bins = *sx_shape.get(2).unwrap_or(&1);
    let y_bins = *sy_shape.get(2).unwrap_or(&1);
    if num_kpts < 17 || sy_shape.get(1) != Some(&num_kpts) {
        return Err(format!("Unexpected DWPose output shapes: {sx_shape:?}, {sy_shape:?}"));
    }

    let split_x = (x_bins as f32 / target_w as f32).max(1.0);
    let split_y = (y_bins as f32 / target_h as f32).max(1.0);
    let mut all_kpts = Vec::with_capacity(num_kpts);
    for k in 0..num_kpts {
        let (ix, vx) = decode_simcc_axis(&sx_data[k * x_bins..(k + 1) * x_bins]);
        let (iy, vy) = decode_simcc_axis(&sy_data[k * y_bins..(k + 1) * y_bins]);
        all_kpts.push(Keypoint2D {
            x: left + ((ix / split_x) / target_w as f32) * bw,
            y: top + ((iy / split_y) / target_h as f32) * bh,
            score: vx.min(vy),
        });
    }

    let face = if num_kpts >= 91 {
        all_kpts[23..91].to_vec()
    } else {
        Vec::new()
    };
    let left_hand = if num_kpts >= 112 {
        all_kpts[91..112].to_vec()
    } else {
        Vec::new()
    };
    let right_hand = if num_kpts >= 133 {
        all_kpts[112..133].to_vec()
    } else {
        Vec::new()
    };
    let person = DetectedPerson2D {
        bbox: [bbox.x1, bbox.y1, bbox.x2, bbox.y2],
        score: bbox.score,
        body: coco17_to_openpose18(&all_kpts[..17]),
        left_hand,
        right_hand,
        face,
        native: None,
    };
    Ok((person, all_kpts[..17].to_vec(), provider))
}

fn run_pose2d_pipeline(
    state: &InferenceState,
    runtime_dll: &Path,
    model_id: &str,
    model_path: &Path,
    detector_id: Option<&str>,
    detector_path: Option<&Path>,
    image_path: &Path,
    data_dir: &Path,
    max_edge: u32,
    ep_mode: &str,
    gpu_device_id: u32,
    save_resized_to_input: bool,
) -> Result<Pose2DExtractResult, String> {
    let t0 = Instant::now();
    let (rgb, resized_input) =
        load_and_prepare_image(image_path, max_edge, Some(data_dir), save_resized_to_input)?;
    let (orig_w, orig_h) = (rgb.width(), rgb.height());

    if model_id == "yolo11s-pose" {
        return run_yolo11_pose(
            state,
            runtime_dll,
            model_path,
            &rgb,
            orig_w,
            orig_h,
            resized_input,
            ep_mode,
            gpu_device_id,
            t0,
        );
    }

    // 顶向下模型共用一个人体检测器，按检测器 ID 分流
    let det_id = detector_id.unwrap_or("");
    let det_path = detector_path
        .ok_or_else(|| "This pose model requires a shared person detector.".to_string())?;

    if is_sapiens2_pose(model_id) {
        let detection = run_person_detector(state, runtime_dll, det_id, det_path, &rgb, ep_mode, gpu_device_id)?;
        let (mut people, provider) = run_sapiens2_pose(
            state,
            runtime_dll,
            model_path,
            model_id,
            &detection.boxes,
            detection.fallback,
            &rgb,
            ep_mode,
            gpu_device_id,
        )?;
        drop_unconfident_fallback_people(detection.fallback, &mut people, |person| &person.body);
        return Ok(Pose2DExtractResult {
            width: orig_w,
            height: orig_h,
            people,
            provider,
            elapsed_ms: t0.elapsed().as_millis() as u64,
            resized_input,
            detector_fallback: detection.fallback,
            detector_degenerate: detection.degenerate,
        });
    }

    let _release = release_sessions_on_exit(state, model_path);
    // DWPose 两阶段：人体检测 + dw-ll_ucoco_384 SimCC 133 点
    let detection = run_person_detector(state, runtime_dll, det_id, det_path, &rgb, ep_mode, gpu_device_id)?;

    let mut people = Vec::with_capacity(detection.boxes.len());
    let mut final_provider = "CPU".to_string();

    for bbox in &detection.boxes {
        let (person, _coco17, provider) = run_dwpose_person(state, runtime_dll, model_path, &rgb, bbox, ep_mode, gpu_device_id)?;
        final_provider = provider;
        people.push(person);
    }

    drop_unconfident_fallback_people(detection.fallback, &mut people, |person| &person.body);
    Ok(Pose2DExtractResult {
        width: orig_w,
        height: orig_h,
        people,
        provider: final_provider,
        elapsed_ms: t0.elapsed().as_millis() as u64,
        resized_input,
        detector_fallback: detection.fallback,
        detector_degenerate: detection.degenerate,
    })
}

/// YOLO11-Pose 预处理的等比缩放 + 居中补边几何：返回 (缩放比, 有效宽, 有效高, 左右边距, 上边距)。
fn yolo11_letterbox(
    orig_w: u32,
    orig_h: u32,
    in_w: usize,
    in_h: usize,
) -> (f32, u32, u32, usize, usize) {
    let ratio = (in_w as f32 / orig_w.max(1) as f32).min(in_h as f32 / orig_h.max(1) as f32);
    let new_w = ((orig_w as f32 * ratio).round() as u32).clamp(1, in_w as u32);
    let new_h = ((orig_h as f32 * ratio).round() as u32).clamp(1, in_h as u32);
    let pad_x = in_w.saturating_sub(new_w as usize) / 2;
    let pad_y = in_h.saturating_sub(new_h as usize) / 2;
    (ratio, new_w, new_h, pad_x, pad_y)
}

fn run_yolo11_pose(
    state: &InferenceState,
    runtime_dll: &Path,
    model_path: &Path,
    rgb: &RgbImage,
    orig_w: u32,
    orig_h: u32,
    resized_input: bool,
    ep_mode: &str,
    gpu_device_id: u32,
    t0: Instant,
) -> Result<Pose2DExtractResult, String> {
    let _release = release_sessions_on_exit(state, model_path);
    // 输入尺寸以模型为准（官方导出为 640×640，unileon-robotics 导出为 480×640），不能写死正方形
    let (in_h, in_w) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, model_path, ep_mode, gpu_device_id, false)?;
        input_spatial_dims(&cached.session, 640, 640)
    };
    let (ratio, new_w, new_h, pad_x, pad_y) = yolo11_letterbox(orig_w, orig_h, in_w, in_h);

    let resized = image::imageops::resize(rgb, new_w, new_h, image::imageops::FilterType::Triangle);
    let mut tensor = Array4::<f32>::from_elem((1, 3, in_h, in_w), 114.0 / 255.0);
    for y in 0..new_h as usize {
        for x in 0..new_w as usize {
            let p = resized.get_pixel(x as u32, y as u32);
            tensor[[0, 0, y + pad_y, x + pad_x]] = f32::from(p[0]) / 255.0;
            tensor[[0, 1, y + pad_y, x + pad_x]] = f32::from(p[1]) / 255.0;
            tensor[[0, 2, y + pad_y, x + pad_x]] = f32::from(p[2]) / 255.0;
        }
    }

    let (provider, outputs) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, model_path, ep_mode, gpu_device_id, false)?;
        let provider = cached.provider.clone();
        let outputs = run_nchw_single_input(&mut cached.session, &tensor)?;
        (provider, outputs)
    };

    let (shape, data) = outputs
        .into_iter()
        .next()
        .ok_or_else(|| "YOLO11-Pose returned no outputs".to_string())?;
    // Ultralytics YOLO11-Pose 标准输出：[1, 56, 8400] (channels-first)
    let (channels, num_boxes, transposed) = match shape.as_slice() {
        [1, c, n] if *c == 56 => (*c, *n, false),
        [1, n, c] if *c == 56 => (*c, *n, true),
        other => return Err(format!("Unexpected YOLO11-Pose output shape: {other:?}")),
    };
    let read_val = |c: usize, i: usize| -> f32 {
        if transposed {
            data[i * channels + c]
        } else {
            data[c * num_boxes + i]
        }
    };

    let mut raw_cands: Vec<(DetBox, Vec<Keypoint2D>)> = Vec::new();
    for i in 0..num_boxes {
        let conf = read_val(4, i);
        if conf < 0.3 {
            continue;
        }
        let cx = read_val(0, i);
        let cy = read_val(1, i);
        let bw = read_val(2, i);
        let bh = read_val(3, i);
        let x1 = ((cx - bw * 0.5 - pad_x as f32) / ratio).clamp(0.0, orig_w as f32);
        let y1 = ((cy - bh * 0.5 - pad_y as f32) / ratio).clamp(0.0, orig_h as f32);
        let x2 = ((cx + bw * 0.5 - pad_x as f32) / ratio).clamp(0.0, orig_w as f32);
        let y2 = ((cy + bh * 0.5 - pad_y as f32) / ratio).clamp(0.0, orig_h as f32);
        if x2 - x1 < 8.0 || y2 - y1 < 8.0 {
            continue;
        }
        let mut kpts17 = Vec::with_capacity(17);
        for k in 0..17 {
            let kx = (read_val(5 + k * 3, i) - pad_x as f32) / ratio;
            let ky = (read_val(5 + k * 3 + 1, i) - pad_y as f32) / ratio;
            let ks = read_val(5 + k * 3 + 2, i);
            kpts17.push(Keypoint2D {
                x: kx,
                y: ky,
                score: ks,
            });
        }
        raw_cands.push((
            DetBox {
                x1,
                y1,
                x2,
                y2,
                score: conf,
            },
            kpts17,
        ));
    }

    raw_cands.sort_by(|a, b| b.0.score.total_cmp(&a.0.score));
    let mut kept: Vec<(DetBox, Vec<Keypoint2D>)> = Vec::new();
    for cand in raw_cands {
        if kept.iter().all(|(k, _)| iou(k, &cand.0) < 0.45) {
            kept.push(cand);
        }
    }
    kept.sort_by(|a, b| {
        let aa = (a.0.x2 - a.0.x1) * (a.0.y2 - a.0.y1);
        let ab = (b.0.x2 - b.0.x1) * (b.0.y2 - b.0.y1);
        ab.total_cmp(&aa)
    });

    let people = kept
        .into_iter()
        .map(|(b, k17)| DetectedPerson2D {
            bbox: [b.x1, b.y1, b.x2, b.y2],
            score: b.score,
            body: coco17_to_openpose18(&k17),
            left_hand: Vec::new(),
            right_hand: Vec::new(),
            face: Vec::new(),
            native: None,
        })
        .collect();

    Ok(Pose2DExtractResult {
        width: orig_w,
        height: orig_h,
        people,
        provider,
        elapsed_ms: t0.elapsed().as_millis() as u64,
        resized_input,
        detector_fallback: false,
        detector_degenerate: false,
    })
}

// ======================= 3D Pose (RTMW3D-X) =======================

/// 从 RTMW3D 的 COCO-17 3D 关键点（图像平面 X 向右、Y 向下、Z 朝向远景/相机深度）
/// 构造 Three.js 世界坐标系（X 向右、Y 向上、+Z 朝向相机、骨盆 `hip_mid` 为原点）的 15 关节点。
fn build_world15_from_coco17_3d(pts3d: &[[f32; 3]]) -> WorldPose15 {
    let p = |idx: usize| -> [f32; 3] { pts3d.get(idx).copied().unwrap_or([0.0, 0.0, 0.0]) };
    let mid = |a: [f32; 3], b: [f32; 3]| -> [f32; 3] {
        [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5]
    };

    let nose = p(0);
    let ls = p(5);
    let rs = p(6);
    let le = p(7);
    let re = p(8);
    let lw = p(9);
    let rw = p(10);
    let lh = p(11);
    let rh = p(12);
    let lk = p(13);
    let rk = p(14);
    let la = p(15);
    let ra = p(16);

    let hip_mid = mid(lh, rh);
    let neck = mid(ls, rs);

    // 统一转为相对骨盆坐标：X 向右，Y 向上（取反图像 Y），+Z 朝向相机（RTMW3D 深度越大越远，故取反 Z）
    let to_world = |v: [f32; 3]| -> [f32; 3] {
        [
            v[0] - hip_mid[0],
            -(v[1] - hip_mid[1]),
            -(v[2] - hip_mid[2]),
        ]
    };

    WorldPose15 {
        hip_mid: [0.0, 0.0, 0.0],
        neck: to_world(neck),
        head: to_world(nose),
        ls: to_world(ls),
        le: to_world(le),
        lw: to_world(lw),
        rs: to_world(rs),
        re: to_world(re),
        rw: to_world(rw),
        lh: to_world(lh),
        lk: to_world(lk),
        la: to_world(la),
        rh: to_world(rh),
        rk: to_world(rk),
        ra: to_world(ra),
    }
}

fn build_lift_points2d(body18: &[Keypoint2D]) -> HashMap<String, [f32; 2]> {
    let mut map = HashMap::new();
    let pairs = [
        ("head", 0usize),
        ("neck", 1),
        ("rs", 2),
        ("re", 3),
        ("rw", 4),
        ("ls", 5),
        ("le", 6),
        ("lw", 7),
        ("rh", 8),
        ("rk", 9),
        ("ra", 10),
        ("lh", 11),
        ("lk", 12),
        ("la", 13),
    ];
    for (name, idx) in pairs {
        if let Some(k) = body18.get(idx) {
            map.insert(name.to_string(), [k.x, k.y]);
        }
    }
    map
}

/// 3D 姿势按模型 ID 分流：Sapiens2 pointmap 走整图深度采样，其余为 RTMW3D-X。
#[allow(clippy::too_many_arguments)]
fn run_pose3d_pipeline(
    state: &InferenceState,
    runtime_dll: &Path,
    model_id: &str,
    model_path: &Path,
    detector_id: &str,
    detector_path: &Path,
    pose2d: Option<(&str, &Path)>,
    image_path: &Path,
    data_dir: &Path,
    max_edge: u32,
    ep_mode: &str,
    gpu_device_id: u32,
    save_resized_to_input: bool,
) -> Result<Pose3DExtractResult, String> {
    if is_sapiens2_pointmap(model_id) {
        let (pose2d_id, pose2d_path) = pose2d.ok_or("Pointmap needs a 2D pose model.")?;
        return run_pointmap_pipeline(
            state,
            runtime_dll,
            model_id,
            model_path,
            detector_id,
            detector_path,
            pose2d_id,
            pose2d_path,
            image_path,
            data_dir,
            max_edge,
            ep_mode,
            gpu_device_id,
            save_resized_to_input,
        );
    }
    let _release = release_sessions_on_exit(state, model_path);

    let t0 = Instant::now();
    let (rgb, resized_input) =
        load_and_prepare_image(image_path, max_edge, Some(data_dir), save_resized_to_input)?;
    let (orig_w, orig_h) = (rgb.width(), rgb.height());
    let detection = run_person_detector(state, runtime_dll, detector_id, detector_path, &rgb, ep_mode, gpu_device_id)?;

    let mut people = Vec::with_capacity(detection.boxes.len());
    let mut final_provider = "CPU".to_string();

    for bbox in &detection.boxes {
        let (target_h, target_w, outputs, rect, provider) = {
            let mut guard = lock_engine(state);
            let cached = guard.get_or_load(runtime_dll, model_path, ep_mode, gpu_device_id, false)?;
            let (th, tw) = input_spatial_dims(&cached.session, 384, 288);
            let (tensor, rect) = crop_person_for_simcc(&rgb, bbox, tw, th);
            let provider = cached.provider.clone();
            let outputs = run_nchw_single_input(&mut cached.session, &tensor)?;
            (th, tw, outputs, rect, provider)
        };
        final_provider = provider;
        let [left, top, bw, bh] = rect;

        let (all_kpts_2d, coco17_3d) = if outputs.len() >= 3 {
            // 标准 OpenMMLab RTMW3D SimCC 3 路输出: simcc_x [1, K, Wx], simcc_y [1, K, Wy], simcc_z [1, K, Wz]
            let (sx_shape, sx_data) = &outputs[0];
            let (sy_shape, sy_data) = &outputs[1];
            let (sz_shape, sz_data) = &outputs[2];
            let num_kpts = *sx_shape.get(1).unwrap_or(&0);
            let x_bins = *sx_shape.get(2).unwrap_or(&1);
            let y_bins = *sy_shape.get(2).unwrap_or(&1);
            let z_bins = *sz_shape.get(2).unwrap_or(&1);
            if num_kpts < 17 || sy_shape.get(1) != Some(&num_kpts) || sz_shape.get(1) != Some(&num_kpts) {
                return Err(format!(
                    "Unexpected RTMW3D output shapes: {sx_shape:?}, {sy_shape:?}, {sz_shape:?}"
                ));
            }
            let split_x = (x_bins as f32 / target_w as f32).max(1.0);
            let split_y = (y_bins as f32 / target_h as f32).max(1.0);
            let mut kpts2d = Vec::with_capacity(num_kpts);
            let mut pts3d = Vec::with_capacity(17);
            // 将 Z bin 尺度与人物裁剪框高度对齐到近似等比例像素空间（RTMW3D 默认 z_range ≈ 2.17m，bbox 高度对应约 1.8~2.2m）
            let z_scale = bh.max(bw);
            for k in 0..num_kpts {
                let (ix, vx) = decode_simcc_axis(&sx_data[k * x_bins..(k + 1) * x_bins]);
                let (iy, vy) = decode_simcc_axis(&sy_data[k * y_bins..(k + 1) * y_bins]);
                let (iz, _vz) = decode_simcc_axis(&sz_data[k * z_bins..(k + 1) * z_bins]);
                let px = left + ((ix / split_x) / target_w as f32) * bw;
                let py = top + ((iy / split_y) / target_h as f32) * bh;
                let pz = ((iz / z_bins as f32) - 0.5) * z_scale;
                kpts2d.push(Keypoint2D {
                    x: px,
                    y: py,
                    score: vx.min(vy),
                });
                if k < 17 {
                    pts3d.push([px, py, pz]);
                }
            }
            (kpts2d, pts3d)
        } else if outputs.len() >= 2 && outputs[0].0.last() == Some(&3) {
            // 兼容内嵌 SimCC 解码的 RTMW3D 变体：coords [1, K, 3] + scores [1, K]
            let (c_shape, c_data) = &outputs[0];
            let (_, s_data) = &outputs[1];
            let num_kpts = *c_shape.get(1).unwrap_or(&0);
            if num_kpts < 17 {
                return Err(format!("Unexpected RTMW3D decoded output shape: {c_shape:?}"));
            }
            let z_scale = bh.max(bw) / 2.0;
            let mut kpts2d = Vec::with_capacity(num_kpts);
            let mut pts3d = Vec::with_capacity(17);
            for k in 0..num_kpts {
                let cx = c_data[k * 3];
                let cy = c_data[k * 3 + 1];
                let cz = c_data[k * 3 + 2];
                let px = left + (cx / target_w as f32) * bw;
                let py = top + (cy / target_h as f32) * bh;
                let pz = cz * z_scale;
                let sc = s_data.get(k).copied().unwrap_or(0.0);
                kpts2d.push(Keypoint2D {
                    x: px,
                    y: py,
                    score: sc,
                });
                if k < 17 {
                    pts3d.push([px, py, pz]);
                }
            }
            (kpts2d, pts3d)
        } else {
            return Err(format!(
                "Unsupported RTMW3D output count: {}",
                outputs.len()
            ));
        };

        let num_kpts = all_kpts_2d.len();
        let body = coco17_to_openpose18(&all_kpts_2d[..17]);
        let face = if num_kpts >= 91 {
            all_kpts_2d[23..91].to_vec()
        } else {
            Vec::new()
        };
        let left_hand = if num_kpts >= 112 {
            all_kpts_2d[91..112].to_vec()
        } else {
            Vec::new()
        };
        let right_hand = if num_kpts >= 133 {
            all_kpts_2d[112..133].to_vec()
        } else {
            Vec::new()
        };
        let world15 = build_world15_from_coco17_3d(&coco17_3d);
        let points2d = build_lift_points2d(&body);

        people.push(DetectedPerson3D {
            bbox: [bbox.x1, bbox.y1, bbox.x2, bbox.y2],
            score: bbox.score,
            body,
            left_hand,
            right_hand,
            face,
            native: None,
            anchor: None,
            world15,
            points2d,
        });
    }

    drop_unconfident_fallback_people(detection.fallback, &mut people, |person| &person.body);
    Ok(Pose3DExtractResult {
        width: orig_w,
        height: orig_h,
        people,
        provider: final_provider,
        elapsed_ms: t0.elapsed().as_millis() as u64,
        resized_input,
        detector_fallback: detection.fallback,
        detector_degenerate: detection.degenerate,
    })
}

// ======================= 3D Pose (Sapiens2 Pointmap) =======================

/// 自顶向下的 2D 姿势逐人推理（按模型 ID 分流到 Sapiens2 或 DWPose），返回 (人物, 该人物的 COCO17 原图坐标)。
#[allow(clippy::too_many_arguments)]
fn run_topdown_pose_people(
    state: &InferenceState,
    runtime_dll: &Path,
    pose2d_id: &str,
    pose2d_path: &Path,
    boxes: &[DetBox],
    fallback_whole_image: bool,
    rgb: &RgbImage,
    ep_mode: &str,
    gpu_device_id: u32,
) -> Result<Vec<(DetectedPerson2D, Vec<Keypoint2D>)>, String> {
    if is_sapiens2_pose(pose2d_id) {
        let (people, _provider) = run_sapiens2_pose(
            state,
            runtime_dll,
            pose2d_path,
            pose2d_id,
            boxes,
            fallback_whole_image,
            rgb,
            ep_mode,
            gpu_device_id,
        )?;
        return people
            .into_iter()
            .map(|person| {
                let native = person.native.as_ref().ok_or("Sapiens2 result has no native keypoints")?;
                let coco17 = sapiens2_coco17(&native.keypoints)?;
                Ok((person, coco17))
            })
            .collect();
    }
    let _release = release_sessions_on_exit(state, pose2d_path);
    boxes
        .iter()
        .map(|bbox| {
            let (person, coco17, _provider) =
                run_dwpose_person(state, runtime_dll, pose2d_path, rgb, bbox, ep_mode, gpu_device_id)?;
            Ok((person, coco17))
        })
        .collect()
}

/// pointmap 后端的 3D 姿势：整图预测逐像素相机坐标（X 向右、Y 向下、Z 为离相机的距离，米制），
/// 再在 2D 模型给出的 COCO17 关键点处取 (x, y, z)。2D 阶段的人物框、OpenPose 字段与原生点位原样带回。
#[allow(clippy::too_many_arguments)]
fn run_pointmap_pipeline(
    state: &InferenceState,
    runtime_dll: &Path,
    model_id: &str,
    model_path: &Path,
    detector_id: &str,
    detector_path: &Path,
    pose2d_id: &str,
    pose2d_path: &Path,
    image_path: &Path,
    data_dir: &Path,
    max_edge: u32,
    ep_mode: &str,
    gpu_device_id: u32,
    save_resized_to_input: bool,
) -> Result<Pose3DExtractResult, String> {
    let _release = release_sessions_on_exit(state, model_path);
    let t0 = Instant::now();
    let (rgb, resized_input) =
        load_and_prepare_image(image_path, max_edge, Some(data_dir), save_resized_to_input)?;
    let (orig_w, orig_h) = (rgb.width(), rgb.height());
    let detection = run_person_detector(state, runtime_dll, detector_id, detector_path, &rgb, ep_mode, gpu_device_id)?;
    let people2d = run_topdown_pose_people(
        state,
        runtime_dll,
        pose2d_id,
        pose2d_path,
        &detection.boxes,
        detection.fallback,
        &rgb,
        ep_mode,
        gpu_device_id,
    )?;
    // 若兜底 2D 结果已不可信，立刻短路返回 0 人，避免白白加载数 GB 的 pointmap 模型
    let mut paired: Vec<((DetectedPerson2D, Vec<Keypoint2D>), DetBox)> =
        people2d.into_iter().zip(detection.boxes).collect();
    drop_unconfident_fallback_people(detection.fallback, &mut paired, |((person, _), _)| &person.body);
    if paired.is_empty() {
        return Ok(Pose3DExtractResult {
            width: orig_w,
            height: orig_h,
            people: Vec::new(),
            provider: "CPU".to_string(),
            elapsed_ms: t0.elapsed().as_millis() as u64,
            resized_input,
            detector_fallback: detection.fallback,
            detector_degenerate: detection.degenerate,
        });
    }

    // int8 量化版只适合 CPU
    let ep_mode = if is_cpu_only(model_id) { "cpu" } else { ep_mode };
    let (in_h, in_w) = {
        let mut guard = lock_engine(state);
        let cached = guard.get_or_load(runtime_dll, model_path, ep_mode, gpu_device_id, needs_dml_patch(model_id))?;
        input_spatial_dims(&cached.session, 1024, 768)
    };
    // 与 Sapiens2 姿势同一套预处理：BGR、0~255 像素值直接减均值除标准差；整图等比缩放后居中
    const MEAN: [f32; 3] = [123.675, 116.28, 103.53];
    const STD: [f32; 3] = [58.395, 57.12, 57.375];
    let rect = sapiens2_canvas_rect(orig_w, orig_h, in_w, in_h);
    let tensor = resample_rect_tensor(&rgb, rect, in_w, in_h, MEAN, STD, true);
    let (outputs, provider) = run_with_cpu_fallback(
        state,
        runtime_dll,
        model_path,
        ep_mode,
        gpu_device_id,
        needs_dml_patch(model_id),
        &tensor,
    )?;
    // 输出名随模型大小而变，按位置读：第 0 个是坐标图 [1, 3, H, W]，第 1 个是 scale
    let (map_shape, map_data) = outputs.first().ok_or("Pointmap returned no output")?;
    if map_shape.len() != 4
        || map_shape[1] != 3
        || map_shape[2] == 0
        || map_shape[3] == 0
        || map_data.len() < 3 * map_shape[2] * map_shape[3]
    {
        return Err(format!("Unexpected pointmap output shape: {map_shape:?}"));
    }
    let scale = outputs.get(1).and_then(|(_, data)| data.first().copied()).unwrap_or(1.0);

    let mut people = Vec::with_capacity(paired.len());
    for ((person2d, coco17), bbox) in &paired {
        let mut points: Vec<(Keypoint2D, [f32; 3])> = Vec::with_capacity(coco17.len());
        let mut off_canvas: Vec<usize> = Vec::new();
        for (index, pt) in coco17.iter().enumerate() {
            let (u, v) = source_to_sapiens2_input(pt, rect, in_w, in_h);
            match pointmap_sample(map_shape, map_data, scale, u, v, in_w, in_h) {
                Some(sample) => points.push((pt.clone(), sample)),
                None => off_canvas.push(index),
            }
        }
        // 画面外的关键点用该人物其余点的逐轴中值补位
        if !off_canvas.is_empty() && !points.is_empty() {
            let mut fill = [0.0f32; 3];
            for (axis, slot) in fill.iter_mut().enumerate() {
                let mut values: Vec<f32> = points.iter().map(|(_, p)| p[axis]).collect();
                values.sort_by(f32::total_cmp);
                *slot = values[values.len() / 2];
            }
            for index in off_canvas {
                points.insert(index, (coco17[index].clone(), fill));
            }
        }
        settle_point_depths(&mut points, 0.3);
        let pts3d: Vec<[f32; 3]> = points.iter().map(|(_, p)| *p).collect();
        people.push(DetectedPerson3D {
            bbox: [bbox.x1, bbox.y1, bbox.x2, bbox.y2],
            score: bbox.score,
            body: person2d.body.clone(),
            left_hand: person2d.left_hand.clone(),
            right_hand: person2d.right_hand.clone(),
            face: person2d.face.clone(),
            native: person2d.native.clone(),
            anchor: person_anchor(&pts3d).map(|(position, torso_length)| PersonAnchor {
                position,
                torso_length,
            }),
            world15: build_world15_from_coco17_3d(&pts3d),
            points2d: build_lift_points2d(&person2d.body),
        });
    }

    Ok(Pose3DExtractResult {
        width: orig_w,
        height: orig_h,
        people,
        provider,
        elapsed_ms: t0.elapsed().as_millis() as u64,
        resized_input,
        detector_fallback: detection.fallback,
        detector_degenerate: detection.degenerate,
    })
}

// ======================= Tauri 命令 =======================

#[tauri::command]
pub async fn list_gpu_adapters() -> Result<Vec<GpuAdapterInfo>, String> {
    tokio::task::spawn_blocking(enumerate_gpu_adapters_sync)
        .await
        .map_err(|e| format!("GPU enumeration panicked: {e}"))
}

#[tauri::command]
pub async fn extract_depth(
    state: State<'_, InferenceState>,
    runtime_dll: String,
    model_path: String,
    image_path: String,
    data_dir: String,
    max_edge: u32,
    invert: bool,
    ep_mode: String,
    gpu_device_id: Option<i32>,
    save_resized_to_input: Option<bool>,
    save_extract_to_input: Option<bool>,
) -> Result<DepthExtractResult, String> {
    let state_cloned = state.inner().clone();
    let req_dev = gpu_device_id.unwrap_or(-1);
    let keep_resize = save_resized_to_input.unwrap_or(false);
    let keep_extract = save_extract_to_input.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let dev_id = resolve_gpu_device_id(req_dev);
        run_depth_pipeline(
            &state_cloned,
            Path::new(&runtime_dll),
            Path::new(&model_path),
            Path::new(&image_path),
            Path::new(&data_dir),
            max_edge,
            invert,
            &ep_mode,
            dev_id,
            keep_resize,
            keep_extract,
        )
    })
    .await
    .map_err(|e| format!("depth extraction panicked: {e}"))?
}

#[tauri::command]
pub async fn extract_pose2d(
    state: State<'_, InferenceState>,
    runtime_dll: String,
    model_id: String,
    model_path: String,
    detector_model_id: Option<String>,
    detector_path: Option<String>,
    image_path: String,
    data_dir: String,
    max_edge: u32,
    ep_mode: String,
    gpu_device_id: Option<i32>,
    save_resized_to_input: Option<bool>,
) -> Result<Pose2DExtractResult, String> {
    let state_cloned = state.inner().clone();
    let req_dev = gpu_device_id.unwrap_or(-1);
    let keep_resize = save_resized_to_input.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let dev_id = resolve_gpu_device_id(req_dev);
        run_pose2d_pipeline(
            &state_cloned,
            Path::new(&runtime_dll),
            &model_id,
            Path::new(&model_path),
            detector_model_id.as_deref(),
            detector_path.as_deref().map(Path::new),
            Path::new(&image_path),
            Path::new(&data_dir),
            max_edge,
            &ep_mode,
            dev_id,
            keep_resize,
        )
    })
    .await
    .map_err(|e| format!("2D pose extraction panicked: {e}"))?
}

#[tauri::command]
pub async fn extract_pose3d(
    state: State<'_, InferenceState>,
    runtime_dll: String,
    model_id: String,
    model_path: String,
    detector_model_id: String,
    detector_path: String,
    pose2d_model_id: Option<String>,
    pose2d_path: Option<String>,
    image_path: String,
    data_dir: String,
    max_edge: u32,
    ep_mode: String,
    gpu_device_id: Option<i32>,
    save_resized_to_input: Option<bool>,
) -> Result<Pose3DExtractResult, String> {
    let state_cloned = state.inner().clone();
    let req_dev = gpu_device_id.unwrap_or(-1);
    let keep_resize = save_resized_to_input.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let dev_id = resolve_gpu_device_id(req_dev);
        let pose2d = match (pose2d_model_id.as_deref(), pose2d_path.as_deref()) {
            (Some(id), Some(path)) => Some((id, Path::new(path))),
            _ => None,
        };
        run_pose3d_pipeline(
            &state_cloned,
            Path::new(&runtime_dll),
            &model_id,
            Path::new(&model_path),
            &detector_model_id,
            Path::new(&detector_path),
            pose2d,
            Path::new(&image_path),
            Path::new(&data_dir),
            max_edge,
            &ep_mode,
            dev_id,
            keep_resize,
        )
    })
    .await
    .map_err(|e| format!("3D pose extraction panicked: {e}"))?
}

#[tauri::command]
pub async fn unload_inference_sessions(state: State<'_, InferenceState>) -> Result<(), String> {
    let mut guard = lock_engine(&state);
    guard.clear_sessions();
    Ok(())
}

/// 将前端渲染的 PNG（例如 2D OpenPose 骨架图）按统一日期命名落盘到 `<data_dir>/input/YYYY-MM-DD/`。
#[tauri::command]
pub async fn save_dated_extract_image(
    data_dir: String,
    kind: String,
    bytes: Vec<u8>,
    ext: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let path = save_dated_input_file(Path::new(&data_dir), &kind, &bytes, &ext)?;
        Ok::<String, String>(path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("save temp extract image panicked: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn depth_target_dims_are_multiples_of_14_and_bounded() {
        let (w, h) = depth_target_dims(1920, 1080);
        assert_eq!(w % 14, 0);
        assert_eq!(h % 14, 0);
        assert!(w <= 1036 && h <= 1036);
        assert!(w > h);

        let (pw, ph) = depth_target_dims(1080, 1920);
        assert_eq!(pw % 14, 0);
        assert_eq!(ph % 14, 0);
        assert!(ph > pw);
    }

    #[test]
    fn maps_coco17_to_openpose18_with_computed_neck() {
        let mut pts = Vec::new();
        for i in 0..17 {
            pts.push(Keypoint2D {
                x: i as f32 * 10.0,
                y: i as f32 * 20.0,
                score: 0.9,
            });
        }
        let op = coco17_to_openpose18(&pts);
        assert_eq!(op.len(), 18);
        assert_eq!(op[0].x, 0.0); // Nose
        assert!((op[1].x - 55.0).abs() < 1e-4); // Neck = mid(50, 60)
        assert!((op[1].y - 110.0).abs() < 1e-4);
        assert_eq!(op[2].x, 60.0); // RShoulder = COCO 6
        assert_eq!(op[5].x, 50.0); // LShoulder = COCO 5
    }

    #[test]
    fn converts_coco17_3d_to_pelvis_centered_y_up_world15() {
        let mut pts = [[0.0_f32; 3]; 17];
        pts[0] = [100.0, 50.0, 10.0]; // nose (higher on screen = smaller y)
        pts[5] = [110.0, 80.0, 10.0]; // left shoulder
        pts[6] = [90.0, 80.0, 10.0]; // right shoulder
        pts[11] = [105.0, 140.0, 10.0]; // left hip
        pts[12] = [95.0, 140.0, 10.0]; // right hip
        pts[9] = [120.0, 100.0, 0.0]; // left wrist closer to camera (smaller z)
        let w = build_world15_from_coco17_3d(&pts);
        assert_eq!(w.hip_mid, [0.0, 0.0, 0.0]);
        assert!(w.neck[1] > 0.0); // neck is above pelvis in Y-up
        assert!(w.head[1] > w.neck[1]);
        assert!(w.lw[2] > 0.0); // closer to camera -> +Z
    }

    #[test]
    fn picks_effective_gpu_device_and_drops_stale_indices() {
        let adapter = |index: u32, vram_mb: u64, is_software: bool| GpuAdapterInfo {
            index,
            name: String::new(),
            vram_mb,
            is_software,
        };
        // 本机实际布局：#0 核显、#1 独显；#2 是已合并掉的核显别名，不在列表里
        let adapters = vec![
            adapter(0, 128, false),
            adapter(1, 7948, false),
            adapter(3, 8192, true),
        ];
        assert_eq!(pick_effective_gpu_device(1, &adapters), 1); // 仍在列表里的序号照用
        assert_eq!(pick_effective_gpu_device(0, &adapters), 0);
        assert_eq!(pick_effective_gpu_device(2, &adapters), 1); // 失效序号回落到自动
        assert_eq!(pick_effective_gpu_device(-1, &adapters), 1); // 自动取显存最大的硬件显卡
        assert_eq!(pick_effective_gpu_device(2, &[]), 2); // 列表为空时原样交由 ORT 处理
        assert_eq!(pick_effective_gpu_device(-1, &[]), 0);
        let software_only = vec![adapter(0, 0, true)];
        assert_eq!(pick_effective_gpu_device(5, &software_only), 0);
    }

    #[test]
    fn letterboxes_yolo11_inputs_by_model_shape() {
        // 1080×1920 竖图放进 640×640
        let (ratio, w, h, pad_x, pad_y) = yolo11_letterbox(1080, 1920, 640, 640);
        assert!((ratio - 640.0 / 1920.0).abs() < 1e-6);
        assert_eq!((w, h, pad_x, pad_y), (360, 640, 140, 0));
        // 810×1080 照片放进 640×480（宽×高）的非正方形输入
        let (ratio, w, h, pad_x, pad_y) = yolo11_letterbox(810, 1080, 640, 480);
        assert!((ratio - 480.0 / 1080.0).abs() < 1e-6);
        assert_eq!((w, h, pad_x, pad_y), (360, 480, 140, 0));
        // 1920×1080 横图放进 640×480
        let (ratio, w, h, pad_x, pad_y) = yolo11_letterbox(1920, 1080, 640, 480);
        assert!((ratio - 640.0 / 1920.0).abs() < 1e-6);
        assert_eq!((w, h, pad_x, pad_y), (640, 360, 0, 60));
        // 小图放大时不得超出输入边长
        let (_, w, h, _, _) = yolo11_letterbox(100, 50, 640, 640);
        assert_eq!((w, h), (640, 320));
    }

    #[test]
    fn flags_only_constant_zero_detector_output_as_degenerate() {
        // 核显别名上观察到的异常输出：目标度恒为 0.5、类别分恒为 0，且没有任何框
        assert!(is_degenerate_detector_output(&[], 0.5, 0.0));
        assert!(is_degenerate_detector_output(&[], 0.5004, 3e-9));
        // 画面里确实没有可检出的人物：分数很小但目标度不是常数
        assert!(!is_degenerate_detector_output(&[], 0.019, 0.0001));
        assert!(!is_degenerate_detector_output(&[], 0.985, 0.0));
        // 已有正常检测框
        let kept = vec![DetBox {
            x1: 0.0,
            y1: 0.0,
            x2: 10.0,
            y2: 10.0,
            score: 0.9,
        }];
        assert!(!is_degenerate_detector_output(&kept, 0.5, 0.0));
    }

    #[test]
    fn enumerates_dxgi_gpu_adapters_and_smoke_tests_downloaded_models_if_present() {
        let gpus = enumerate_gpu_adapters_sync();
        println!("Detected DXGI GPUs: {:?}", gpus);
        // 配置里存着已不在枚举列表里的序号（例如去重后合并掉的核显别名）时，必须回落到与自动模式相同的显卡
        let auto_gpu = resolve_gpu_device_id(-1);
        let stale_gpu = gpus.iter().map(|g| g.index).max().map_or(0, |max| max + 1);
        assert_eq!(resolve_gpu_device_id(stale_gpu as i32), auto_gpu);

        // 仅当开发目录已下载模型时做端到端真推理冒烟测试（CI 或无模型环境自动跳过）
        let debug_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target").join("debug");
        let models_dir = debug_dir.join("models");
        let dll = models_dir.join("runtime").join("onnxruntime.dll");
        if !dll.is_file() {
            return;
        }
        let tmp_dir = std::env::temp_dir().join("grsai_ort_smoke");
        let _ = std::fs::create_dir_all(&tmp_dir);
        let sample_img = tmp_dir.join("sample.png");
        let img = image::RgbImage::from_fn(256, 256, |x, y| image::Rgb([(x % 255) as u8, (y % 255) as u8, 128]));
        img.save(&sample_img).unwrap();

        let best_gpu = resolve_gpu_device_id(-1);
        let state = InferenceState::default();
        let depth_model = models_dir.join("depth").join("depth-anything-v2-small-fp16.onnx");
        if depth_model.is_file() {
            let res = run_depth_pipeline(&state, &dll, &depth_model, &sample_img, &tmp_dir, 512, false, "auto", best_gpu, false, false).unwrap();
            println!("Depth smoke ok: provider={}, {}ms, path={:?}, dataUrlLen={}", res.provider, res.elapsed_ms, res.image_path, res.image_data_url.len());
            assert!(res.image_path.is_none());
            assert!(res.image_data_url.starts_with("data:image/png;base64,"));
        }
        let det_model = models_dir.join("detectors").join("yolox_s.onnx");
        let dw_model = models_dir.join("pose2d").join("dw-ll_ucoco_384.onnx");
        if det_model.is_file() && dw_model.is_file() {
            let res = run_pose2d_pipeline(&state, &dll, "dwpose-ll-384", &dw_model, Some("yolox-s"), Some(&det_model), &sample_img, &tmp_dir, 512, "auto", best_gpu, false).unwrap();
            println!("DWPose smoke ok: provider={}, {}ms, people={}", res.provider, res.elapsed_ms, res.people.len());
        }
        let yolo11 = models_dir.join("pose2d").join("yolo11s-pose.onnx");
        if yolo11.is_file() {
            // 该导出的输入是 480×640 而非正方形，尺寸必须取自模型本身
            let res = run_pose2d_pipeline(&state, &dll, "yolo11s-pose", &yolo11, None, None, &sample_img, &tmp_dir, 512, "auto", best_gpu, false).unwrap();
            println!("YOLO11-Pose smoke ok: provider={}, {}ms, people={}", res.provider, res.elapsed_ms, res.people.len());
        }
        let rf_small = models_dir.join("detectors").join("rf-detr-small.onnx");
        let sapiens = models_dir.join("pose2d").join("pose_0.4b_fp32.onnx");
        if rf_small.is_file() && sapiens.is_file() {
            // 新检测器 + 新姿势模型：DirectML 会话加载摘掉 allowzero 的内存副本，外部权重按绝对路径解析。
            // 合成渐变图里没有人：检测器零命中后的整图兜底必须被置信度把关筛掉
            let res = run_pose2d_pipeline(&state, &dll, "sapiens2-pose-0.4b", &sapiens, Some("rf-detr-small"), Some(&rf_small), &sample_img, &tmp_dir, 512, "auto", best_gpu, false).unwrap();
            println!("Sapiens2 + RF-DETR smoke ok: provider={}, {}ms, people={}", res.provider, res.elapsed_ms, res.people.len());
            assert!(res.detector_fallback && res.people.is_empty());
        }
        let rtmw3d = models_dir.join("pose3d").join("rtmw3d-x-384x288.onnx");
        if det_model.is_file() && rtmw3d.is_file() {
            let res = run_pose3d_pipeline(&state, &dll, "rtmw3d-x", &rtmw3d, "yolox-s", &det_model, None, &sample_img, &tmp_dir, 512, "auto", best_gpu, false).unwrap();
            println!("RTMW3D smoke ok: provider={}, {}ms, people={}", res.provider, res.elapsed_ms, res.people.len());
        }
        let pointmap = models_dir.join("pointmap").join("pointmap_0.4b_fp32.onnx");
        if rf_small.is_file() && sapiens.is_file() && pointmap.is_file() {
            // pointmap 后端：检测器 + Sapiens2 姿势取 2D 点，整图 pointmap 在关键点处取三维坐标
            let res = run_pose3d_pipeline(
                &state,
                &dll,
                "sapiens2-pointmap-0.4b",
                &pointmap,
                "rf-detr-small",
                &rf_small,
                Some(("sapiens2-pose-0.4b", sapiens.as_path())),
                &sample_img,
                &tmp_dir,
                512,
                "auto",
                best_gpu,
                false,
            )
            .unwrap();
            println!("Pointmap smoke ok: provider={}, {}ms, people={}", res.provider, res.elapsed_ms, res.people.len());
            assert!(res.detector_fallback && res.people.is_empty());
        }
        // 每段推理用完就放：跑完这些管线后缓存里不应剩下任何会话
        assert!(state.inner.lock().unwrap().sessions.is_empty());
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
