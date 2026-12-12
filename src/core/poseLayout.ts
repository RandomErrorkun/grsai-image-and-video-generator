/**
 * 提取结果 → 人偶站位（纯逻辑）：把照片里各人的左右、远近与大小关系换算成人偶的站位变换。
 * 只有 2D 人体框时按透视规律估算（画面里越大越近）；pointmap 后端带米制相机坐标时直接换算。
 * 人偶场景以分米建模（内置人体 rest 姿势约 17 单位高），米制量一律乘 `UNITS_PER_METER` 再下发。
 */
import type { PoseTransform } from "./poseStorage";

/** 人偶场景单位与米的换算：MakeHuman 人体以分米建模，1 米 = 10 单位。 */
export const UNITS_PER_METER = 10;
/** 前排的人落到画面左右边缘时离画面中轴的横向距离（米）。 */
const EDGE_SPREAD = 2.2;
/** 只有 2D 人体框时假定照片里的前排离镜头这么远（米）：画面里只有前排一半高的人站到两倍远处。 */
const PHOTO_DISTANCE = 3;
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

export interface LayoutPerson {
  /** 原图像素坐标的人体框 `[x1, y1, x2, y2]`。 */
  bbox: readonly number[];
  /** pointmap 给出的髋部中点相机坐标（米）：X 向右、Y 向下、Z 为离相机的距离。 */
  anchor?: { position: readonly number[]; torsoLength: number } | null;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
// `|| 0` 把 -0 归成 0，免得序列化与比较时出现负零
const toUnits = (meters: number, limit: number) => clamp(meters, -limit, limit) * UNITS_PER_METER || 0;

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
    const nearest = Math.min(...entries.map((entry) => entry.z));
    const scale = clamp(NEAREST_LIMIT / (centerZ - nearest), SCALE_MIN, 1);
    const torsos = entries.map((entry) => entry.torso);
    const meanTorso = torsos.every((torso) => torso > 0) ? mean(torsos) : 0;
    return entries.map((entry) => ({
      x: toUnits((entry.x - centerX) * scale, X_LIMIT),
      y: 0,
      z: toUnits((centerZ - entry.z) * scale, Z_LIMIT),
      zoom: (meanTorso > 0 ? clamp(entry.torso / meanTorso, METRIC_ZOOM_MIN, METRIC_ZOOM_MAX) : 1) * scale,
    }));
  }

  if (!(size.width > 0 && size.height > 0)) return people.map(() => null);
  const boxes = people.map((person) => {
    const [x1, y1, x2, y2] = person.bbox ?? [];
    if (![x1, y1, x2, y2].every((value) => typeof value === "number" && Number.isFinite(value))) return null;
    if (!(x2 > x1) || !(y2 > y1)) return null;
    // 画面横向位置归一到 -0.5 ~ 0.5（以画面中心为原点），高度即人物的表观大小
    return { u: (x1 + x2) / 2 / size.width - 0.5, height: y2 - y1 };
  });
  const tallest = Math.max(0, ...boxes.map((box) => (box ? box.height : 0)));
  if (!(tallest > 0)) return people.map(() => null);
  return boxes.map((box) => {
    if (!box) return null;
    // 画面里越大越近：最大的人站在前排（z 0），其余按高度比退到后排
    const ratio = clamp(box.height / tallest, ZOOM_MIN, 1);
    const depth = PHOTO_DISTANCE * (1 / ratio - 1);
    // 站得越远在镜头里越小：身体缩放与横向偏移同乘 `farther`，抵消纵深带来的缩小，
    // 导出图里各人的大小与左右间距才和照片一致
    const farther = (CAPTURE_DISTANCE + depth) / CAPTURE_DISTANCE;
    return {
      x: toUnits(box.u * 2 * EDGE_SPREAD * farther, X_LIMIT),
      y: 0,
      z: toUnits(-depth, Z_LIMIT),
      zoom: ratio * farther,
    };
  });
}
