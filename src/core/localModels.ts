/**
 * 本地推理引擎与提取模型声明式清单（纯逻辑层）。
 *
 * 所有组件均保存在 `<exe目录>/models/` 下，支持设置页一键下载或用户手动放入。
 * 默认直连 Hugging Face 官方站；填写镜像站地址时自动切换镜像域名。
 */

export type LocalModelCategory = "runtime" | "detector" | "depth" | "pose2d" | "pose3d";
export type ExecutionProviderMode = "auto" | "cpu";

export interface LocalModelSpec {
  readonly id: string;
  readonly category: LocalModelCategory;
  /** 相对于 `<dataDir>/models/` 的 POSIX 路径（落盘时按平台分隔符拼接）。 */
  readonly relativePath: string;
  /** 界面展示名。 */
  readonly name: string;
  /** 能力简介文案键（在 i18n 中提供中英双语说明）。 */
  readonly descriptionKey: string;
  /** 预计大小（MB），用于界面提示。 */
  readonly approxSizeMB: number;
  /** 下载源类型。 */
  readonly source: "huggingface" | "nuget";
  /** Hugging Face 仓库 ID（source === "huggingface" 时有效）。 */
  readonly hfRepo?: string;
  /** Hugging Face 仓库内文件路径（source === "huggingface" 时有效）。 */
  readonly hfPath?: string;
  /** 直链地址（source === "nuget" 时有效）。 */
  readonly directUrl?: string;
  /** 若下载产物为 ZIP/NUPKG，指定需要提取的内部条目路径。 */
  readonly zipEntry?: string;
  /** 是否依赖共享人体检测器（yolox_s / yolox_l）。 */
  readonly requiresDetector?: boolean;
  /** 是否依赖 ONNX Runtime（runtime 本身除外）。 */
  readonly requiresRuntime?: boolean;
}

export const DEFAULT_HF_ORIGIN = "https://huggingface.co";
export const RUNTIME_MODEL_ID = "ort-directml-win-x64";

export const LOCAL_MODELS: readonly LocalModelSpec[] = [
  {
    id: RUNTIME_MODEL_ID,
    category: "runtime",
    relativePath: "runtime/onnxruntime.dll",
    name: "ONNX Runtime DirectML (Win x64)",
    descriptionKey: "models.desc.runtime",
    approxSizeMB: 30,
    source: "nuget",
    directUrl:
      "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.directml/1.22.0/microsoft.ml.onnxruntime.directml.1.22.0.nupkg",
    zipEntry: "runtimes/win-x64/native/onnxruntime.dll",
    requiresRuntime: false,
  },
  {
    id: "yolox-s",
    category: "detector",
    relativePath: "detectors/yolox_s.onnx",
    name: "YOLOX-S (Person Detector)",
    descriptionKey: "models.desc.yolox_s",
    approxSizeMB: 35,
    source: "huggingface",
    hfRepo: "hr16/yolox-onnx",
    hfPath: "yolox_s.onnx",
    requiresRuntime: true,
  },
  {
    id: "yolox-l",
    category: "detector",
    relativePath: "detectors/yolox_l.onnx",
    name: "YOLOX-L (High-Accuracy Detector)",
    descriptionKey: "models.desc.yolox_l",
    approxSizeMB: 207,
    source: "huggingface",
    hfRepo: "yzd-v/DWPose",
    hfPath: "yolox_l.onnx",
    requiresRuntime: true,
  },
  {
    id: "depth-anything-v2-small",
    category: "depth",
    relativePath: "depth/depth-anything-v2-small-fp16.onnx",
    name: "Depth Anything V2 Small (FP16)",
    descriptionKey: "models.desc.depth_small",
    approxSizeMB: 50,
    source: "huggingface",
    hfRepo: "onnx-community/depth-anything-v2-small",
    hfPath: "onnx/model_fp16.onnx",
    requiresRuntime: true,
  },
  {
    id: "depth-anything-v2-base",
    category: "depth",
    relativePath: "depth/depth-anything-v2-base-fp16.onnx",
    name: "Depth Anything V2 Base (FP16)",
    descriptionKey: "models.desc.depth_base",
    approxSizeMB: 195,
    source: "huggingface",
    hfRepo: "onnx-community/depth-anything-v2-base",
    hfPath: "onnx/model_fp16.onnx",
    requiresRuntime: true,
  },
  {
    id: "depth-anything-v2-large",
    category: "depth",
    relativePath: "depth/depth-anything-v2-large-fp16.onnx",
    name: "Depth Anything V2 Large (FP16)",
    descriptionKey: "models.desc.depth_large",
    approxSizeMB: 669,
    source: "huggingface",
    hfRepo: "onnx-community/depth-anything-v2-large",
    hfPath: "onnx/model_fp16.onnx",
    requiresRuntime: true,
  },
  {
    id: "dwpose-ll-384",
    category: "pose2d",
    relativePath: "pose2d/dw-ll_ucoco_384.onnx",
    name: "DWPose WholeBody 133pt",
    descriptionKey: "models.desc.dwpose",
    approxSizeMB: 134,
    source: "huggingface",
    hfRepo: "yzd-v/DWPose",
    hfPath: "dw-ll_ucoco_384.onnx",
    requiresRuntime: true,
    requiresDetector: true,
  },
  {
    id: "yolo11s-pose",
    category: "pose2d",
    relativePath: "pose2d/yolo11s-pose.onnx",
    name: "YOLO11s-Pose (Lightweight 17pt)",
    descriptionKey: "models.desc.yolo11s_pose",
    approxSizeMB: 38,
    source: "huggingface",
    hfRepo: "unileon-robotics/YOLO11-ONNX",
    hfPath: "yolo11s-pose.onnx",
    requiresRuntime: true,
  },
  {
    id: "rtmw3d-x",
    category: "pose3d",
    relativePath: "pose3d/rtmw3d-x-384x288.onnx",
    name: "RTMW3D-X (3D WholeBody 133pt)",
    descriptionKey: "models.desc.rtmw3d_x",
    approxSizeMB: 270,
    source: "huggingface",
    hfRepo: "Soykaf/RTMW3D-x",
    hfPath: "onnx/rtmw3d-x_8xb64_cocktail14-384x288-b0a0eab7_20240626.onnx",
    requiresRuntime: true,
    requiresDetector: true,
  },
];

const MODEL_MAP = new Map<string, LocalModelSpec>(LOCAL_MODELS.map((m) => [m.id, m]));

export function localModelSpec(id: string): LocalModelSpec | null {
  return MODEL_MAP.get(id) ?? null;
}

export function localModelsByCategory(category: LocalModelCategory): readonly LocalModelSpec[] {
  return LOCAL_MODELS.filter((m) => m.category === category);
}

/** 归一化 Hugging Face 镜像站地址；留空时返回官方站 `https://huggingface.co`。 */
export function resolveHfOrigin(mirrorUrl: unknown): string {
  const raw = typeof mirrorUrl === "string" ? mirrorUrl.trim() : "";
  if (!raw) return DEFAULT_HF_ORIGIN;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(withScheme);
    return parsed.origin.replace(/\/+$/, "");
  } catch {
    return DEFAULT_HF_ORIGIN;
  }
}

/** 计算某个模型的实际下载地址（HF 模型跟随镜像站设置，NuGet 直链直接走全局代理）。 */
export function resolveModelDownloadUrl(spec: LocalModelSpec, hfMirrorUrl?: unknown): string {
  if (spec.source === "nuget") {
    return spec.directUrl ?? "";
  }
  const origin = resolveHfOrigin(hfMirrorUrl);
  return `${origin}/${spec.hfRepo}/resolve/main/${spec.hfPath}`;
}

/** 给出执行该模型前需要准备好的全部组件 ID（按依赖顺序：runtime -> detector -> model）。 */
export function requiredAssetIds(modelId: string, activeDetectorId: string): string[] {
  const spec = localModelSpec(modelId);
  if (!spec) return [];
  const ids: string[] = [];
  if (spec.requiresRuntime) ids.push(RUNTIME_MODEL_ID);
  if (spec.requiresDetector) {
    const det = localModelSpec(activeDetectorId)?.category === "detector" ? activeDetectorId : "yolox-s";
    ids.push(det);
  }
  if (!ids.includes(spec.id)) ids.push(spec.id);
  return ids;
}

export function normalizeExecutionProvider(value: unknown): ExecutionProviderMode {
  return value === "cpu" ? "cpu" : "auto";
}

export function normalizeModelSelection(value: unknown, category: Exclude<LocalModelCategory, "runtime">, fallback: string): string {
  if (typeof value === "string") {
    const spec = localModelSpec(value);
    if (spec && spec.category === category) return spec.id;
  }
  return fallback;
}
