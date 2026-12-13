/**
 * 提取结果 → 人偶站位（纯逻辑）：把照片里各人的左右、远近与大小关系换算成人偶的站位变换。
 * 只有 2D 结果时按「人人等高」的透视规律还原（画面里越大越近）；pointmap 后端带米制相机坐标时直接换算。
 * 人偶场景以分米建模（内置人体 rest 姿势约 17 单位高），米制量一律乘 `UNITS_PER_METER` 再下发。
 */
import type { Keypoint2D } from "./extractTypes";
import type { PoseTransform } from "./poseStorage";

/** 人偶场景单位与米的换算：MakeHuman 人体以分米建模，1 米 = 10 单位。 */
export const UNITS_PER_METER = 10;
/** 人偶身高（米）：rest 姿势约 17 单位。 */
const MANNEQUIN_HEIGHT = 1.7;
/** 拍摄镜头固定离取景目标 45 单位，合 4.5 米；最近的人最多站到离镜头 1 米处。 */
const CAPTURE_DISTANCE = 4.5;
const NEAREST_LIMIT = 3.5;
/** 站位偏离众人中点的上限（米），与渲染核心的夹取范围一致：横向 ±50 单位，纵深 ±40 单位。 */
const X_LIMIT = 5;
const Z_LIMIT = 4;
/** 纵深跨度过大时整组人偶等比缩小的下限。 */
const SCALE_MIN = 0.5;
const ZOOM_MIN = 0.5;
const METRIC_ZOOM_MIN = 0.8;
const METRIC_ZOOM_MAX = 1.25;
/** 身体关键点可信的最低置信度（与骨架预览的默认阈值一致）。 */
const MIN_SCORE = 0.3;
/** 站直的全身照里，人体框高度约为躯干长（颈根到髋部中点）的这个倍数。 */
const BOX_HEIGHT_PER_TORSO = 3.7;
/** 框高不到躯干长的这个倍数，说明下半身被裁掉、被前景挡住或人物坐着，框高不能再当身高用。 */
const FULL_BOX_MIN_RATIO = 2.6;
// OpenPose 18 点序号
const RIGHT_SHOULDER = 2;
const LEFT_SHOULDER = 5;
const RIGHT_HIP = 8;
const LEFT_HIP = 11;

export interface LayoutPerson {
  /** 原图像素坐标的人体框 `[x1, y1, x2, y2]`。 */
  bbox: readonly number[];
  /** OpenPose 18 点身体关键点（原图像素坐标）；有则用肩与髋定身体中轴和尺度，比检测框稳。 */
  body?: readonly Keypoint2D[] | null;
  /** pointmap 给出的髋部中点相机坐标（米）：X 向右、Y 向下、Z 为离相机的距离。 */
  anchor?: { position: readonly number[]; torsoLength: number } | null;
}

interface Measured {
  /** 身体中轴在原图里的横向像素位置。 */
  axisX: number;
  boxHeight: number;
  torso: number;
  /** 人体框装下了整个身体，框高可以直接当身高用。 */
  fullBox: boolean;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
// `|| 0` 把 -0 归成 0，免得序列化与比较时出现负零
const toUnits = (meters: number, limit: number) => clamp(meters, -limit, limit) * UNITS_PER_METER || 0;

/** 从一个人身上量出身体中轴、框高与躯干长；人体框无效时返回 `null`。 */
function measurePerson(person: LayoutPerson): Measured | null {
  const [x1, y1, x2, y2] = person.bbox ?? [];
  if (![x1, y1, x2, y2].every((value) => typeof value === "number" && Number.isFinite(value))) return null;
  if (!(x2 > x1) || !(y2 > y1)) return null;
  const point = (index: number) => {
    const key = person.body?.[index];
    return key && key.score >= MIN_SCORE && Number.isFinite(key.x) && Number.isFinite(key.y) ? key : null;
  };
  const midpoint = (a: Keypoint2D, b: Keypoint2D) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const distance = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);
  const leftShoulder = point(LEFT_SHOULDER);
  const rightShoulder = point(RIGHT_SHOULDER);
  const leftHip = point(LEFT_HIP);
  const rightHip = point(RIGHT_HIP);
  const shoulders = leftShoulder && rightShoulder ? midpoint(leftShoulder, rightShoulder) : null;
  const hips = leftHip && rightHip ? midpoint(leftHip, rightHip) : null;
  // 躯干长：颈根（肩中点）到髋部中点；只测到一侧时用同一侧的肩与髋
  const torso =
    shoulders && hips
      ? distance(shoulders, hips)
      : leftShoulder && leftHip
        ? distance(leftShoulder, leftHip)
        : rightShoulder && rightHip
          ? distance(rightShoulder, rightHip)
          : 0;
  const axes = [shoulders?.x, hips?.x].filter((value): value is number => typeof value === "number");
  const boxHeight = y2 - y1;
  return {
    // 身体中轴取肩中点与髋部中点的平均。检测框在搭出去的手臂、伸出的饰物和前后遮挡处会被截偏，不能当身体中轴用
    axisX: axes.length > 0 ? mean(axes) : (x1 + x2) / 2,
    boxHeight,
    torso,
    fullBox: torso > 0 && boxHeight >= FULL_BOX_MIN_RATIO * torso,
  };
}

/** 与 `people` 逐项对应的站位；该项数据无效时为 `null`。 */
export function planPoseLayout(
  people: readonly LayoutPerson[],
  size: { width: number; height: number },
): (PoseTransform | null)[] {
  const metric = people.map((person) => {
    const [x, , z] = person.anchor?.position ?? [];
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    return { x: x as number, z: z as number, torso: person.anchor?.torsoLength ?? 0 };
  });
  // pointmap 后端：每人都有相机坐标时按真实关系换算，取众人的中心为原点，越近 z 越大
  if (metric.length > 0 && metric.every((entry) => entry !== null)) {
    const entries = metric as { x: number; z: number; torso: number }[];
    const centerX = mean(entries.map((entry) => entry.x));
    const centerZ = mean(entries.map((entry) => entry.z));
    // 离镜头最近的人到众人中点的纵深；超过 NEAREST_LIMIT 才需要整组等比缩小
    // 显式判断是否大于 NEAREST_LIMIT，避免全员同深度时浮点误差令 centerZ - nearest 为极小负数而误夹到 SCALE_MIN
    const nearest = Math.min(...entries.map((entry) => entry.z));
    const forward = centerZ - nearest;
    const scale = forward > NEAREST_LIMIT ? clamp(NEAREST_LIMIT / forward, SCALE_MIN, 1) : 1;
    const torsos = entries.map((entry) => entry.torso);
    const meanTorso = torsos.every((torso) => Number.isFinite(torso) && torso > 0) ? mean(torsos) : 0;
    return entries.map((entry) => ({
      x: toUnits((entry.x - centerX) * scale, X_LIMIT),
      y: 0,
      z: toUnits((centerZ - entry.z) * scale, Z_LIMIT),
      zoom: (meanTorso > 0 ? clamp(entry.torso / meanTorso, METRIC_ZOOM_MIN, METRIC_ZOOM_MAX) : 1) * scale,
    }));
  }

  if (!(size.width > 0 && size.height > 0)) return people.map(() => null);
  const measured = people.map(measurePerson);
  const usable = measured.filter((entry): entry is Measured => entry !== null);
  if (usable.length === 0) return people.map(() => null);
  // 等效身高（像素）：框完整的人直接用框高；框不完整的人按躯干长换算，
  // 倍数取这张图里框完整者的实测值（人人等高），没有人框完整时用站直全身的经验值
  const boxHeightPerTorso = usable.some((entry) => entry.fullBox)
    ? mean(usable.filter((entry) => entry.fullBox).map((entry) => entry.boxHeight / entry.torso))
    : BOX_HEIGHT_PER_TORSO;
  const heights = measured.map((entry) =>
    entry ? (entry.fullBox ? entry.boxHeight : entry.torso > 0 ? entry.torso * boxHeightPerTorso : entry.boxHeight) : 0,
  );
  const tallest = Math.max(0, ...heights);
  if (!(tallest > 0)) return people.map(() => null);
  return measured.map((entry, index) => {
    if (!entry) return null;
    // 人人等高、画面里越大越近：最大的人站在取景目标平面上（z 0），其余按高度比退到后排
    const ratio = clamp(heights[index] / tallest, ZOOM_MIN, 1);
    const depth = Math.min(CAPTURE_DISTANCE * (1 / ratio - 1), Z_LIMIT);
    // 后退距离封顶时差的那一截用身体缩放补回来；横向位置按相机视线公式换算，
    // 未封顶时与 `(axisX - w/2) / height * MANNEQUIN_HEIGHT` 完全等价，封顶时也不因 ratio 下限把横向距离放大
    const scale = ((CAPTURE_DISTANCE + depth) * ratio) / CAPTURE_DISTANCE;
    return {
      x: toUnits(
        ((entry.axisX - size.width / 2) / tallest) * ((CAPTURE_DISTANCE + depth) / CAPTURE_DISTANCE) * MANNEQUIN_HEIGHT,
        X_LIMIT,
      ),
      y: 0,
      z: toUnits(-depth, Z_LIMIT),
      zoom: scale,
    };
  });
}
