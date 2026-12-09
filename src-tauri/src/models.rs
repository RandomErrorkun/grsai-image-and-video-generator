//! 本地模型与推理引擎（onnxruntime.dll）下载、ZIP 提取、取消与静默官方哈希校验。
//!
//! 关键策略：
//! - 所有下载与校验请求复用 `ApiState::client(...)`，自动走全局网络代理；
//! - 普通 `.onnx` 使用 `.part` 临时文件 + HTTP `Range` 断点续传 + 进度事件推送；
//! - NuGet `.nupkg`（ZIP）先下载临时包再流式提取 `runtimes/win-x64/native/onnxruntime.dll` 原子落盘；
//! - 静默哈希校验：优先向官方/镜像源发轻量 `HEAD` 读取 LFS SHA-256（`x-linked-etag` 等），
//!   若能获取到官方哈希且与本地一致记 `verified`、明确不一致记 `hash_mismatch`；
//!   若因离线/网络失败/未返回校验头而无法验证，记 `unverified` 并默认视为可用（推理报错时再提示）。

use std::{
    collections::HashMap,
    fs::File,
    io::{BufReader, Read},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Instant, UNIX_EPOCH},
};

use reqwest::header::{CONTENT_LENGTH, CONTENT_RANGE, RANGE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncWriteExt;

use crate::api::ApiState;

const PROGRESS_EMIT_INTERVAL_MS: u128 = 120;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDownloadProgress {
    pub id: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub stage: String, // "downloading" | "extracting" | "done" | "cancelled" | "error"
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInspectRequest {
    pub id: String,
    pub path: String,
    pub url: String,
    pub is_hf: bool,
    pub verify_online: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInspectResult {
    pub id: String,
    /// "missing" | "verified" | "unverified" | "hash_mismatch"
    pub status: String,
    pub size_bytes: u64,
    pub local_sha256: Option<String>,
    pub remote_sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct VerifyCacheKey {
    path: String,
    size_bytes: u64,
    mtime_secs: u64,
}

#[derive(Debug, Clone)]
struct VerifyCacheEntry {
    status: String,
    local_sha256: Option<String>,
    remote_sha256: Option<String>,
}

#[derive(Default)]
pub struct ModelManagerState {
    cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
    verify_cache: Mutex<HashMap<VerifyCacheKey, VerifyCacheEntry>>,
}

impl ModelManagerState {
    fn register_download(&self, id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.cancels.lock() {
            if let Some(prev) = guard.insert(id.to_string(), flag.clone()) {
                prev.store(true, Ordering::SeqCst);
            }
        }
        flag
    }

    fn finish_download(&self, id: &str, flag: &Arc<AtomicBool>) {
        if let Ok(mut guard) = self.cancels.lock() {
            if guard.get(id).is_some_and(|cur| Arc::ptr_eq(cur, flag)) {
                guard.remove(id);
            }
        }
    }

    fn cancel(&self, id: &str) -> bool {
        if let Ok(guard) = self.cancels.lock() {
            if let Some(flag) = guard.get(id) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    fn invalidate_cache_for(&self, path: &str) {
        if let Ok(mut guard) = self.verify_cache.lock() {
            guard.retain(|k, _| k.path != path);
        }
    }
}

fn is_hex_sha256(value: &str) -> Option<String> {
    let trimmed = value
        .trim()
        .trim_start_matches("W/")
        .trim()
        .trim_matches('"');
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(trimmed.to_ascii_lowercase());
    }
    None
}

/// 从 Hugging Face / 镜像站第一跳（未重定向）的 HEAD 响应头中提取官方 LFS SHA-256。
/// 注意：严禁回落读取普通 `etag`，因为 CDN（如 Xet/CloudFront）的 ETag 常为非文件 SHA-256 的 64 位哈希，会导致误报不匹配。
fn extract_hf_sha256(headers: &reqwest::header::HeaderMap) -> Option<String> {
    for name in [
        "x-linked-etag",
        "x-amz-checksum-sha256",
        "x-checksum-sha256",
        "content-sha256",
    ] {
        if let Some(val) = headers.get(name).and_then(|v| v.to_str().ok()) {
            if let Some(hex) = is_hex_sha256(val) {
                return Some(hex);
            }
        }
    }
    None
}

/// 用 2 MB 缓冲区顺序计算大文件 SHA-256（小写 64 位十六进制）。
fn compute_sha256_sync(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|e| format!("failed to open file for sha256: {e}"))?;
    let mut reader = BufReader::with_capacity(2 * 1024 * 1024, file);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 2 * 1024 * 1024];
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("failed to read file for sha256: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    use std::fmt::Write;
    for b in digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

fn parse_total_from_content_range(header: &str) -> Option<u64> {
    // e.g. "bytes 100-199/500"
    let slash = header.rfind('/')?;
    header[slash + 1..].trim().parse::<u64>().ok()
}

fn emit_progress(app: &AppHandle, progress: ModelDownloadProgress) {
    let _ = app.emit("model:download-progress", progress);
}

fn extract_zip_entry_sync(zip_path: &Path, entry_name: &str, dest_path: &Path) -> Result<(), String> {
    let file = File::open(zip_path).map_err(|e| format!("failed to open downloaded archive: {e}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| format!("downloaded file is not a valid archive: {e}"))?;
    let target_norm = entry_name.replace('\\', "/").to_ascii_lowercase();

    let mut found_index = None;
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("failed to inspect zip entry: {e}"))?;
        if entry.name().replace('\\', "/").to_ascii_lowercase() == target_norm {
            found_index = Some(i);
            break;
        }
    }
    let index = found_index.ok_or_else(|| format!("entry '{entry_name}' not found in archive"))?;
    let mut entry = archive
        .by_index(index)
        .map_err(|e| format!("failed to open zip entry: {e}"))?;

    if let Some(parent) = dest_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create destination directory: {e}"))?;
    }
    let tmp_out = dest_path.with_extension("dll.extracting");
    let mut out = File::create(&tmp_out)
        .map_err(|e| format!("failed to create extracted file: {e}"))?;
    std::io::copy(&mut entry, &mut out)
        .map_err(|e| format!("failed to extract archive entry: {e}"))?;
    drop(out);

    if dest_path.exists() {
        let _ = std::fs::remove_file(dest_path);
    }
    std::fs::rename(&tmp_out, dest_path)
        .map_err(|e| format!("failed to finalize extracted file: {e}"))?;
    Ok(())
}

/// 下载模型文件或运行时包（支持 Range 断点续传、取消、自动走全局代理与进度推送）。
#[tauri::command]
pub async fn model_download_file(
    app: AppHandle,
    api_state: State<'_, ApiState>,
    mgr_state: State<'_, ModelManagerState>,
    id: String,
    url: String,
    dest_path: String,
    zip_entry: Option<String>,
) -> Result<(), String> {
    let dest = PathBuf::from(&dest_path);
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("failed to create model directory: {e}"))?;
    }

    let cancel_flag = mgr_state.register_download(&id);
    let result = download_inner(
        &app,
        &api_state,
        &id,
        &url,
        &dest,
        zip_entry.as_deref(),
        &cancel_flag,
    )
    .await;
    mgr_state.finish_download(&id, &cancel_flag);
    mgr_state.invalidate_cache_for(&dest_path);

    match result {
        Ok(()) => {
            emit_progress(
                &app,
                ModelDownloadProgress {
                    id,
                    downloaded: 0,
                    total: None,
                    stage: "done".to_string(),
                    error: None,
                },
            );
            Ok(())
        }
        Err(err) if err == "__CANCELLED__" => {
            emit_progress(
                &app,
                ModelDownloadProgress {
                    id,
                    downloaded: 0,
                    total: None,
                    stage: "cancelled".to_string(),
                    error: None,
                },
            );
            Err("Download cancelled".to_string())
        }
        Err(err) => {
            emit_progress(
                &app,
                ModelDownloadProgress {
                    id,
                    downloaded: 0,
                    total: None,
                    stage: "error".to_string(),
                    error: Some(err.clone()),
                },
            );
            Err(err)
        }
    }
}

async fn download_inner(
    app: &AppHandle,
    api_state: &ApiState,
    id: &str,
    url: &str,
    dest: &Path,
    zip_entry: Option<&str>,
    cancel_flag: &AtomicBool,
) -> Result<(), String> {
    let client = api_state
        .client_for_scope(20, 120, "models")
        .map_err(|o| match o {
            crate::api::HttpOutcome::NotSent { message }
            | crate::api::HttpOutcome::Unknown { message, .. } => message,
            crate::api::HttpOutcome::Responded { status, .. } => format!("HTTP {status}"),
        })?;

    let part_path = PathBuf::from(format!("{}.part", dest.to_string_lossy()));
    let mut existing_len = tokio::fs::metadata(&part_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    let mut req = client.get(url);
    if existing_len > 0 {
        req = req.header(RANGE, format!("bytes={existing_len}-"));
    }

    let mut resp = req
        .send()
        .await
        .map_err(|e| format!("download request failed: {e}"))?;

    // 416 表示断点偏移超出远端长度，清空 .part 从头下载
    if resp.status().as_u16() == 416 && existing_len > 0 {
        let _ = tokio::fs::remove_file(&part_path).await;
        existing_len = 0;
        resp = client
            .get(url)
            .send()
            .await
            .map_err(|e| format!("download retry failed: {e}"))?;
    }

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }

    let is_partial = status.as_u16() == 206 && existing_len > 0;
    let total_size = if is_partial {
        resp.headers()
            .get(CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_total_from_content_range)
            .or_else(|| {
                resp.headers()
                    .get(CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok())
                    .map(|rem| rem + existing_len)
            })
    } else {
        existing_len = 0;
        resp.headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
    };

    let mut file = if is_partial {
        tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part_path)
            .await
            .map_err(|e| format!("failed to open part file: {e}"))?
    } else {
        tokio::fs::File::create(&part_path)
            .await
            .map_err(|e| format!("failed to create part file: {e}"))?
    };

    let mut downloaded = existing_len;
    let mut last_emit = Instant::now();
    emit_progress(
        app,
        ModelDownloadProgress {
            id: id.to_string(),
            downloaded,
            total: total_size,
            stage: "downloading".to_string(),
            error: None,
        },
    );

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("download stream interrupted: {e}"))?
    {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = file.flush().await;
            return Err("__CANCELLED__".to_string());
        }
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("failed to write download chunk: {e}"))?;
        downloaded += chunk.len() as u64;
        if last_emit.elapsed().as_millis() >= PROGRESS_EMIT_INTERVAL_MS {
            last_emit = Instant::now();
            emit_progress(
                app,
                ModelDownloadProgress {
                    id: id.to_string(),
                    downloaded,
                    total: total_size,
                    stage: "downloading".to_string(),
                    error: None,
                },
            );
        }
    }

    file.flush()
        .await
        .map_err(|e| format!("failed to flush downloaded file: {e}"))?;
    drop(file);

    if let Some(expected) = total_size {
        if downloaded != expected {
            return Err(format!(
                "incomplete download: received {downloaded} bytes, expected {expected} bytes"
            ));
        }
    }
    if downloaded == 0 {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err("downloaded file is empty".to_string());
    }

    if let Some(entry_name) = zip_entry {
        emit_progress(
            app,
            ModelDownloadProgress {
                id: id.to_string(),
                downloaded,
                total: total_size,
                stage: "extracting".to_string(),
                error: None,
            },
        );
        let part_clone = part_path.clone();
        let entry_owned = entry_name.to_string();
        let dest_clone = dest.to_path_buf();
        tokio::task::spawn_blocking(move || extract_zip_entry_sync(&part_clone, &entry_owned, &dest_clone))
            .await
            .map_err(|e| format!("extract task panicked: {e}"))??;
        let _ = tokio::fs::remove_file(&part_path).await;
    } else {
        if tokio::fs::try_exists(dest).await.unwrap_or(false) {
            let _ = tokio::fs::remove_file(dest).await;
        }
        tokio::fs::rename(&part_path, dest)
            .await
            .map_err(|e| format!("failed to finalize model file: {e}"))?;
    }

    Ok(())
}

#[tauri::command]
pub async fn model_cancel_download(
    mgr_state: State<'_, ModelManagerState>,
    id: String,
) -> Result<bool, String> {
    Ok(mgr_state.cancel(&id))
}

/// 批量检查本地模型是否存在，并静默尝试与远端官方哈希核对。
/// 无法获取官方哈希（离线/无代理/无响应头）时返回 `unverified`，界面默认视为可用。
#[tauri::command]
pub async fn model_inspect_batch(
    api_state: State<'_, ApiState>,
    mgr_state: State<'_, ModelManagerState>,
    items: Vec<ModelInspectRequest>,
) -> Result<Vec<ModelInspectResult>, String> {
    let mut results = Vec::with_capacity(items.len());
    for item in items {
        let path = PathBuf::from(&item.path);
        let meta = match tokio::fs::metadata(&path).await {
            Ok(m) if m.is_file() && m.len() > 0 => m,
            _ => {
                results.push(ModelInspectResult {
                    id: item.id,
                    status: "missing".to_string(),
                    size_bytes: 0,
                    local_sha256: None,
                    remote_sha256: None,
                });
                continue;
            }
        };
        let size_bytes = meta.len();
        let mtime_secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let cache_key = VerifyCacheKey {
            path: item.path.clone(),
            size_bytes,
            mtime_secs,
        };

        if let Ok(guard) = mgr_state.verify_cache.lock() {
            if let Some(cached) = guard.get(&cache_key) {
                // 若此前已验证（verified / hash_mismatch），或当前不需要在线复检，直接命中缓存
                if cached.status != "unverified" || !item.verify_online {
                    results.push(ModelInspectResult {
                        id: item.id,
                        status: cached.status.clone(),
                        size_bytes,
                        local_sha256: cached.local_sha256.clone(),
                        remote_sha256: cached.remote_sha256.clone(),
                    });
                    continue;
                }
            }
        }

        let mut remote_sha256: Option<String> = None;
        if item.verify_online && item.is_hf && !item.url.is_empty() {
            // 禁用自动重定向，直接读取 Hugging Face / hf-mirror 第一跳 302 响应头中的官方 LFS x-linked-etag
            if let Ok(client) = api_state.client_no_redirect_for_scope(6, 8, "models") {
                if let Ok(resp) = client.head(&item.url).send().await {
                    if resp.status().is_success() || resp.status().is_redirection() {
                        remote_sha256 = extract_hf_sha256(resp.headers());
                    }
                }
            }
        }

        let (status, local_sha256) = if let Some(ref expected) = remote_sha256 {
            let path_clone = path.clone();
            match tokio::task::spawn_blocking(move || compute_sha256_sync(&path_clone)).await {
                Ok(Ok(actual)) => {
                    let st = if actual == *expected {
                        "verified"
                    } else {
                        "hash_mismatch"
                    };
                    (st.to_string(), Some(actual))
                }
                _ => ("unverified".to_string(), None),
            }
        } else {
            ("unverified".to_string(), None)
        };

        if let Ok(mut guard) = mgr_state.verify_cache.lock() {
            guard.insert(
                cache_key,
                VerifyCacheEntry {
                    status: status.clone(),
                    local_sha256: local_sha256.clone(),
                    remote_sha256: remote_sha256.clone(),
                },
            );
        }

        results.push(ModelInspectResult {
            id: item.id,
            status,
            size_bytes,
            local_sha256,
            remote_sha256,
        });
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderMap, HeaderValue};
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn parses_hf_lfs_sha256_from_headers_and_ignores_weak_etags() {
        let mut headers = HeaderMap::new();
        let sha = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
        headers.insert("x-linked-etag", HeaderValue::from_str(&format!("\"{sha}\"")).unwrap());
        assert_eq!(extract_hf_sha256(&headers).as_deref(), Some(sha));

        let mut weak = HeaderMap::new();
        weak.insert("etag", HeaderValue::from_static("W/\"12345-678\""));
        assert_eq!(extract_hf_sha256(&weak), None);

        // 普通 CDN etag 即使长度为 64 位 hex 也不应被误当成官方文件 SHA-256
        let mut cdn_etag = HeaderMap::new();
        cdn_etag.insert("etag", HeaderValue::from_str(&format!("\"{sha}\"")).unwrap());
        assert_eq!(extract_hf_sha256(&cdn_etag), None);
    }

    #[test]
    fn extracts_target_entry_from_nupkg_zip_archive() {
        let dir = std::env::temp_dir().join("grsai_models_zip_test");
        let _ = std::fs::create_dir_all(&dir);
        let zip_path = dir.join("test.nupkg");
        let out_path = dir.join("onnxruntime.dll");

        {
            let f = File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            zw.start_file("runtimes/win-x64/native/onnxruntime.dll", SimpleFileOptions::default())
                .unwrap();
            zw.write_all(b"MZ-fake-ort-dll").unwrap();
            zw.finish().unwrap();
        }

        extract_zip_entry_sync(&zip_path, "runtimes/win-x64/native/onnxruntime.dll", &out_path).unwrap();
        assert_eq!(std::fs::read(&out_path).unwrap(), b"MZ-fake-ort-dll");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
