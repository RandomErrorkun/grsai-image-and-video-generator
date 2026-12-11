/**
 * 本地推理引擎与提取模型声明式清单（纯逻辑层）。
 *
 * 所有组件均保存在 `<exe目录>/models/` 下，支持设置页一键下载或用户手动放入。
 * 默认直连 Hugging Face 官方站；填写镜像站地址时自动切换镜像域名。
 */

export type LocalModelCategory = "runtime" | "detector" | "depth" | "pose2d" | "pose3d";
export type ExecutionProviderMode = "auto" | "cpu";

/** 多文件模型中的一个文件（例如 `.onnx` 图与 `.onnx.data` 外部权重）。 */
export interface LocalModelFileSpec {
  /** 相对于 `<dataDir>/models/` 的 POSIX 路径。 */
  readonly relativePath: string;
  /** Hugging Face 仓库内文件路径。 */
  readonly hfPath: string;
  /** 预计大小（MB）。 */
  readonly approxSizeMB: number;
}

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
  /** 是否依赖共享人体检测器（yolox_s / yolox_l / rf-detr-*）。 */
  readonly requiresDetector?: boolean;
  /** 是否依赖自顶向下的 2D 姿势模型（pointmap 只在 2D 关键点处取三维坐标）。 */
  readonly requiresPose2d?: boolean;
  /** 是否依赖 ONNX Runtime（runtime 本身除外）。 */
  readonly requiresRuntime?: boolean;
  /** 多文件模型的全部文件；缺省表示单文件模型（即 relativePath 与 hfPath 本身）。 */
  readonly files?: readonly LocalModelFileSpec[];
  /** 只适合 CPU 推理（int8 量化），无论计算设备怎么选都走 CPU 会话。 */
  readonly cpuOnly?: boolean;
  /** 不提供应用内下载：只给出下载地址，由用户自行下载后放入目录。 */
  readonly manualDownload?: boolean;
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
    id: "rf-detr-small",
    category: "detector",
    relativePath: "detectors/rf-detr-small.onnx",
    name: "RF-DETR Small (Person Detector)",
    descriptionKey: "models.desc.rf_detr_small",
    approxSizeMB: 114,
    source: "huggingface",
    hfRepo: "PierreMarieCurie/rf-detr-onnx",
    hfPath: "rf-detr-small.onnx",
    requiresRuntime: true,
  },
  {
    id: "rf-detr-medium",
    category: "detector",
    relativePath: "detectors/rf-detr-medium.onnx",
    name: "RF-DETR Medium (Person Detector)",
    descriptionKey: "models.desc.rf_detr_medium",
    approxSizeMB: 121,
    source: "huggingface",
    hfRepo: "PierreMarieCurie/rf-detr-onnx",
    hfPath: "rf-detr-medium.onnx",
    requiresRuntime: true,
  },
  {
    id: "rf-detr-large",
    category: "detector",
    relativePath: "detectors/rf-detr-large-2026.onnx",
    name: "RF-DETR Large (Person Detector)",
    descriptionKey: "models.desc.rf_detr_large",
    approxSizeMB: 122,
    source: "huggingface",
    hfRepo: "PierreMarieCurie/rf-detr-onnx",
    hfPath: "rf-detr-large-2026.onnx",
    requiresRuntime: true,
  },
  {
    // Roboflow 平台模型许可，不提供应用内下载，只给出地址
    id: "rf-detr-xlarge",
    category: "detector",
    relativePath: "detectors/rf-detr-xlarge.onnx",
    name: "RF-DETR X-Large (Manual)",
    descriptionKey: "models.desc.rf_detr_xlarge",
    approxSizeMB: 458,
    source: "huggingface",
    hfRepo: "PierreMarieCurie/rf-detr-onnx",
    hfPath: "rf-detr-xlarge.onnx",
    requiresRuntime: true,
    manualDownload: true,
  },
  {
    // Roboflow 平台模型许可，同上
    id: "rf-detr-xxlarge",
    category: "detector",
    relativePath: "detectors/rf-detr-xxlarge.onnx",
    name: "RF-DETR XX-Large (Manual)",
    descriptionKey: "models.desc.rf_detr_xxlarge",
    approxSizeMB: 460,
    source: "huggingface",
    hfRepo: "PierreMarieCurie/rf-detr-onnx",
    hfPath: "rf-detr-xxlarge.onnx",
    requiresRuntime: true,
    manualDownload: true,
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
    id: "sapiens2-pose-0.4b",
    category: "pose2d",
    relativePath: "pose2d/pose_0.4b_fp32.onnx",
    name: "Sapiens2 Pose 0.4B (308pt)",
    descriptionKey: "models.desc.sapiens2_pose_04b",
    approxSizeMB: 1707,
    source: "huggingface",
    hfRepo: "WeReCooking/sapiens2-onnx",
    hfPath: "pose/pose_0.4b_fp32.onnx",
    requiresRuntime: true,
    requiresDetector: true,
    files: [
      { relativePath: "pose2d/pose_0.4b_fp32.onnx", hfPath: "pose/pose_0.4b_fp32.onnx", approxSizeMB: 4 },
      { relativePath: "pose2d/pose_0.4b_fp32.onnx.data", hfPath: "pose/pose_0.4b_fp32.onnx.data", approxSizeMB: 1703 },
    ],
  },
  {
    id: "sapiens2-pose-0.8b",
    category: "pose2d",
    relativePath: "pose2d/pose_0.8b_fp32.onnx",
    name: "Sapiens2 Pose 0.8B (308pt)",
    descriptionKey: "models.desc.sapiens2_pose_08b",
    approxSizeMB: 3400,
    source: "huggingface",
    hfRepo: "WeReCooking/sapiens2-onnx",
    hfPath: "pose/pose_0.8b_fp32.onnx",
    requiresRuntime: true,
    requiresDetector: true,
    files: [
      { relativePath: "pose2d/pose_0.8b_fp32.onnx", hfPath: "pose/pose_0.8b_fp32.onnx", approxSizeMB: 5 },
      { relativePath: "pose2d/pose_0.8b_fp32.onnx.data", hfPath: "pose/pose_0.8b_fp32.onnx.data", approxSizeMB: 3395 },
    ],
  },
  {
    id: "sapiens2-pose-1b",
    category: "pose2d",
    relativePath: "pose2d/pose_1b_fp32.onnx",
    name: "Sapiens2 Pose 1B (308pt)",
    descriptionKey: "models.desc.sapiens2_pose_1b",
    approxSizeMB: 6086,
    source: "huggingface",
    hfRepo: "WeReCooking/sapiens2-onnx",
    hfPath: "pose/pose_1b_fp32.onnx",
    requiresRuntime: true,
    requiresDetector: true,
    files: [
      { relativePath: "pose2d/pose_1b_fp32.onnx", hfPath: "pose/pose_1b_fp32.onnx", approxSizeMB: 6 },
      { relativePath: "pose2d/pose_1b_fp32.onnx.data", hfPath: "pose/pose_1b_fp32.onnx.data", approxSizeMB: 6080 },
    ],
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
  {
    id: "sapiens2-pointmap-0.4b",
    category: "pose3d",
    relativePath: "pointmap/pointmap_0.4b_fp32.onnx",
    name: "Sapiens2 Pointmap 0.4B (3D)",
    descriptionKey: "models.desc.sapiens2_pointmap_04b",
    approxSizeMB: 2119,
    source: "huggingface",
    hfRepo: "WeReCooking/sapiens2-onnx",
    hfPath: "pointmap/pointmap_0.4b_fp32.onnx",
    requiresRuntime: true,
    requiresDetector: true,
    requiresPose2d: true,
    files: [
      { relativePath: "pointmap/pointmap_0.4b_fp32.onnx", hfPath: "pointmap/pointmap_0.4b_fp32.onnx", approxSizeMB: 4 },
      { relativePath: "pointmap/pointmap_0.4b_fp32.onnx.data", hfPath: "pointmap/pointmap_0.4b_fp32.onnx.data", approxSizeMB: 2115 },
    ],
  },
  {
    id: "sapiens2-pointmap-0.8b",
    category: "pose3d",
    relativePath: "pointmap/pointmap_0.8b_fp32.onnx",
    name: "Sapiens2 Pointmap 0.8B (3D)",
    descriptionKey: "models.desc.sapiens2_pointmap_08b",
    approxSizeMB: 3875,
    source: "huggingface",
    hfRepo: "WeReCooking/sapiens2-onnx",
    hfPath: "pointmap/pointmap_0.8b_fp32.onnx",
    requiresRuntime: true,
    requiresDetector: true,
    requiresPose2d: true,
    files: [
      { relativePath: "pointmap/pointmap_0.8b_fp32.onnx", hfPath: "pointmap/pointmap_0.8b_fp32.onnx", approxSizeMB: 5 },
      { relativePath: "pointmap/pointmap_0.8b_fp32.onnx.data", hfPath: "pointmap/pointmap_0.8b_fp32.onnx.data", approxSizeMB: 3870 },
    ],
  },
  {
    id: "sapiens2-pointmap-1b",
    category: "pose3d",
    relativePath: "pointmap/pointmap_1b_fp32.onnx",
    name: "Sapiens2 Pointmap 1B (3D)",
    descriptionKey: "models.desc.sapiens2_pointmap_1b",
    approxSizeMB: 6525,
    source: "huggingface",
    hfRepo: "WeReCooking/sapiens2-onnx",
    hfPath: "pointmap/pointmap_1b_fp32.onnx",
    requiresRuntime: true,
    requiresDetector: true,
    requiresPose2d: true,
    files: [
      { relativePath: "pointmap/pointmap_1b_fp32.onnx", hfPath: "pointmap/pointmap_1b_fp32.onnx", approxSizeMB: 6 },
      { relativePath: "pointmap/pointmap_1b_fp32.onnx.data", hfPath: "pointmap/pointmap_1b_fp32.onnx.data", approxSizeMB: 6519 },
    ],
  },
  {
    id: "sapiens2-pointmap-5b-int8",
    category: "pose3d",
    relativePath: "pointmap/pointmap_5b_int8.onnx",
    name: "Sapiens2 Pointmap 5B INT8 (3D, CPU)",
    descriptionKey: "models.desc.sapiens2_pointmap_5b",
    approxSizeMB: 6212,
    source: "huggingface",
    hfRepo: "WeReCooking/sapiens2-onnx",
    hfPath: "pointmap/pointmap_5b_int8.onnx",
    requiresRuntime: true,
    requiresDetector: true,
    requiresPose2d: true,
    cpuOnly: true,
    files: [
      { relativePath: "pointmap/pointmap_5b_int8.onnx", hfPath: "pointmap/pointmap_5b_int8.onnx", approxSizeMB: 17 },
      { relativePath: "pointmap/pointmap_5b_int8.onnx.data", hfPath: "pointmap/pointmap_5b_int8.onnx.data", approxSizeMB: 6195 },
    ],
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

/** 模型包含的全部文件：单文件模型即其自身。 */
export function localModelFiles(spec: LocalModelSpec): readonly LocalModelFileSpec[] {
  return (
    spec.files ?? [
      { relativePath: spec.relativePath, hfPath: spec.hfPath ?? "", approxSizeMB: spec.approxSizeMB },
    ]
  );
}

/** 检查与下载时使用的分文件 ID：第 0 个文件沿用模型 ID，其余为 `模型ID#序号`。 */
export function modelFileId(modelId: string, fileIndex: number): string {
  return fileIndex === 0 ? modelId : `${modelId}#${fileIndex}`;
}

/** 从分文件 ID 还原模型 ID。 */
export function modelIdOf(fileId: string): string {
  return fileId.split("#")[0] ?? fileId;
}

/** 单个文件的检查结果（与平台层返回的结构一致）。 */
export interface ModelFileCheck {
  status: string;
  sizeBytes: number;
  localSha256: string | null;
  remoteSha256: string | null;
}

/** 把模型各文件的状态合成整体状态：缺任一文件即缺失，任一文件哈希不符即不符，全部通过校验才算已校验。 */
export function mergeModelFileStatus(statuses: readonly string[]): string {
  if (statuses.length === 0 || statuses.includes("missing")) return "missing";
  if (statuses.includes("hash_mismatch")) return "hash_mismatch";
  if (statuses.every((status) => status === "verified")) return "verified";
  return "unverified";
}

/** 计算某个文件的下载地址（HF 模型跟随镜像站设置，NuGet 直链直接走全局代理）。 */
export function resolveModelDownloadUrl(spec: LocalModelSpec, hfMirrorUrl?: unknown, hfPath?: string): string {
  if (spec.source === "nuget") {
    return spec.directUrl ?? "";
  }
  const origin = resolveHfOrigin(hfMirrorUrl);
  return `${origin}/${spec.hfRepo}/resolve/main/${hfPath ?? spec.hfPath}`;
}

/** pointmap 取三维坐标时使用的 2D 姿势模型：必须是自顶向下的（逐人出关键点，依赖检测器）。
 *  YOLO11-Pose 是自底向上的，没法逐人裁剪推理，换成 DWPose。 */
export function topDownPose2dModel(activePose2dId: string): string {
  const spec = localModelSpec(activePose2dId);
  return spec?.category === "pose2d" && spec.requiresDetector ? spec.id : "dwpose-ll-384";
}

/** 给出执行该模型前需要准备好的全部组件 ID（按依赖顺序：runtime -> detector -> 2D pose -> model）。 */
export function requiredAssetIds(modelId: string, activeDetectorId: string, activePose2dId?: string): string[] {
  const spec = localModelSpec(modelId);
  if (!spec) return [];
  const ids: string[] = [];
  if (spec.requiresRuntime) ids.push(RUNTIME_MODEL_ID);
  if (spec.requiresDetector) {
    const det = localModelSpec(activeDetectorId)?.category === "detector" ? activeDetectorId : "yolox-s";
    ids.push(det);
  }
  if (spec.requiresPose2d) ids.push(topDownPose2dModel(activePose2dId ?? ""));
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
