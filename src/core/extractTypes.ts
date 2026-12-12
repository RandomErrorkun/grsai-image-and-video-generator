/**
 * 本地 AI 提取（深度图 / 2D Pose / 3D Pose）的共享数据结构、OpenPose 渲染调色板与 3D 关键点映射纯逻辑。
 */

export interface Keypoint2D {
  x: number;
  y: number;
  score: number;
}

export interface Keypoint3D {
  x: number;
  y: number;
  z: number;
  score: number;
}

/** 姿势模型的原生点位表：`format` 为格式名，`keypoints` 为该格式的全部点位（原图坐标）。 */
export interface NativePose {
  format: "sapiens2" | (string & {});
  keypoints: Keypoint2D[];
}

export interface DetectedPerson2D {
  bbox: [number, number, number, number];
  score: number;
  /** OpenPose 18 点身体关键点（索引 0..17）。 */
  body: Keypoint2D[];
  /** 左手 21 点（若模型不支持手部则为空数组）。 */
  leftHand: Keypoint2D[];
  /** 右手 21 点（若模型不支持手部则为空数组）。 */
  rightHand: Keypoint2D[];
  /** 人脸 68 点（若模型不支持人脸则为空数组）。 */
  face: Keypoint2D[];
  /** 模型原生的全部点位；目前只有 Sapiens2 姿势提供，其余模型为空。 */
  native?: NativePose | null;
}

/** 严格对应 `openpose-lift.mjs` 的 `WORLD_KEYPOINT_NAMES` 键集合，用于直驱 3D 人偶。 */
export interface WorldPose15 {
  hipMid: [number, number, number];
  neck: [number, number, number];
  head: [number, number, number];
  ls: [number, number, number];
  le: [number, number, number];
  lw: [number, number, number];
  rs: [number, number, number];
  re: [number, number, number];
  rw: [number, number, number];
  lh: [number, number, number];
  lk: [number, number, number];
  la: [number, number, number];
  rh: [number, number, number];
  rk: [number, number, number];
  ra: [number, number, number];
}

export interface DetectedPerson3D extends DetectedPerson2D {
  /** 已归一化为 Three.js 世界坐标系（Y 向上、+Z 朝向相机、原点在骨盆）的 15 个核心身体关节点。 */
  world15: WorldPose15;
  /** 对应的 2D 14 核心点（用于回退或对照显示）。 */
  points2d: Record<string, [number, number]>;
  /** 仅 pointmap 后端提供：髋部中点的米制相机坐标与躯干长（米），供姿势工坊按片中站位排布人偶。 */
  anchor?: PersonAnchor | null;
}

export interface PersonAnchor {
  /** 相机坐标（米）：X 向右、Y 向下、Z 为离相机的距离。 */
  position: [number, number, number];
  /** 髋部中点到颈根的距离（米）。 */
  torsoLength: number;
}

export interface DepthExtractResult {
  imagePath: string | null;
  imageDataUrl: string;
  inverted: boolean;
  width: number;
  height: number;
  provider: string;
  elapsedMs: number;
  resizedInput: boolean;
}

export interface Pose2DExtractResult {
  width: number;
  height: number;
  people: DetectedPerson2D[];
  provider: string;
  elapsedMs: number;
  resizedInput: boolean;
  /** 人体检测器零命中，已回退为整图单人提取。 */
  detectorFallback: boolean;
  /** 人体检测器输出为与画面无关的常数（多见于计算设备不兼容），结果不可信。 */
  detectorDegenerate: boolean;
}

export interface Pose3DExtractResult {
  width: number;
  height: number;
  people: DetectedPerson3D[];
  provider: string;
  elapsedMs: number;
  resizedInput: boolean;
  /** 人体检测器零命中，已回退为整图单人提取。 */
  detectorFallback: boolean;
  /** 人体检测器输出为与画面无关的常数（多见于计算设备不兼容），结果不可信。 */
  detectorDegenerate: boolean;
}

export interface OpenPoseRenderOptions {
  showBody: boolean;
  showHands: boolean;
  showFace: boolean;
  overlaySource: boolean;
  scoreThreshold: number;
  /** 可选：仅渲染数组内下标的人物，空数组表示一个都不画；不传或 null 表示渲染全部。 */
  selectedPeople?: readonly number[] | null;
  /** 可选：带原生点位的人物（Sapiens2）按哪种骨架画；发往 3D 人偶始终走换算好的 OpenPose 点位，不受此项影响。 */
  skeletonStyle?: "native" | "openpose";
  /** 可选：检出两人及以上时在每个人头顶标上人物编号（字号与人偶标号走同一套面积占比算法）。 */
  personLabels?: boolean;
}

export const DEFAULT_OPENPOSE_RENDER_OPTIONS: OpenPoseRenderOptions = {
  showBody: true,
  showHands: true,
  showFace: true,
  overlaySource: false,
  scoreThreshold: 0.3,
  selectedPeople: null,
  skeletonStyle: "native",
  personLabels: true,
};

/** 标准 OpenPose 18 点肢体连线（0-based）。 */
export const OPENPOSE_BODY_LIMBS: ReadonlyArray<readonly [number, number]> = [
  [1, 2], [1, 5], [2, 3], [3, 4], [5, 6], [6, 7],
  [1, 8], [8, 9], [9, 10], [1, 11], [11, 12], [12, 13],
  [1, 0], [0, 14], [14, 16], [0, 15], [15, 17],
];

/** 标准 OpenPose 18 点配色（与 ControlNet / DWPose 完全一致）。 */
export const OPENPOSE_BODY_COLORS: readonly string[] = [
  "#ff0000", "#ff5500", "#ffaa00", "#ffff00", "#aaff00", "#55ff00",
  "#00ff00", "#00ff55", "#00ffaa", "#00ffff", "#00aaff", "#0055ff",
  "#0000ff", "#5500ff", "#aa00ff", "#ff00ff", "#ff00aa", "#ff0055",
];

/** 手部 21 点骨骼连线（5 根手指）。 */
export const OPENPOSE_HAND_EDGES: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [0, 9], [9, 10], [10, 11], [11, 12],
  [0, 13], [13, 14], [14, 15], [15, 16],
  [0, 17], [17, 18], [18, 19], [19, 20],
];

/**
 * 将 OpenPose 18 点（DetectedPerson2D.body）转为 `liftOpenPose` 所需的 14 核心 2D 关键点字典。
 * 若关键身体关节缺失过多返回 null。
 */
export function body18ToLiftPoints(body: readonly Keypoint2D[]): Record<string, [number, number]> | null {
  if (body.length < 14) return null;
  const pt = (idx: number): [number, number] | null => {
    const k = body[idx];
    if (!k || !Number.isFinite(k.x) || !Number.isFinite(k.y)) return null;
    return [k.x, k.y];
  };
  const nose = pt(0);
  const neck = pt(1);
  const rs = pt(2);
  const re = pt(3);
  const rw = pt(4);
  const ls = pt(5);
  const le = pt(6);
  const lw = pt(7);
  const rh = pt(8);
  const rk = pt(9);
  const ra = pt(10);
  const lh = pt(11);
  const lk = pt(12);
  const la = pt(13);
  if (!neck || !ls || !rs || !lh || !rh) return null;
  const fallbackHead: [number, number] = nose ?? [neck[0], neck[1] - Math.hypot(ls[0] - rs[0], ls[1] - rs[1]) * 0.45];
  return {
    head: fallbackHead,
    neck,
    ls,
    le: le ?? ls,
    lw: lw ?? le ?? ls,
    rs,
    re: re ?? rs,
    rw: rw ?? re ?? rs,
    lh,
    lk: lk ?? lh,
    la: la ?? lk ?? lh,
    rh,
    rk: rk ?? rh,
    ra: ra ?? rk ?? rh,
  };
}

/**
 * 将 RTMW3D 输出的 15 个相对世界坐标按人偶的参考躯干长度进行等比缩放，
 * 确保直接喂给 `PoseViewerCore.applyWorldKeypointImport` 时姿态比例自然不畸变。
 */
export function scaleWorldPoseToMannequin(
  world15: WorldPose15,
  rest: Record<string, number[]>,
): Record<string, [number, number, number]> {
  const dist3 = (a: readonly number[], b: readonly number[]) =>
    Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0), (a[2] ?? 0) - (b[2] ?? 0));

  const restTorso = dist3(rest.hipMid, rest.neck);
  const srcTorso = dist3(world15.hipMid, world15.neck);
  const restShoulder = dist3(rest.ls, rest.rs);
  const srcShoulder = dist3(world15.ls, world15.rs);

  let scale = 1;
  if (srcTorso > 1e-4 && restTorso > 1e-4) {
    scale = restTorso / srcTorso;
  } else if (srcShoulder > 1e-4 && restShoulder > 1e-4) {
    scale = restShoulder / srcShoulder;
  }

  const origin = world15.hipMid;
  const keys = Object.keys(world15) as Array<keyof WorldPose15>;
  const out: Record<string, [number, number, number]> = {};
  for (const key of keys) {
    const p = world15[key];
    out[key] = [
      (p[0] - origin[0]) * scale,
      (p[1] - origin[1]) * scale,
      (p[2] - origin[2]) * scale,
    ];
  }
  return out;
}
