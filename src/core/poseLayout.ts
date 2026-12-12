/**
 * 提取结果 → 人偶站位（纯逻辑）：把照片里各人的左右、远近与大小关系换算成人偶的站位变换。
 * 只有 2D 人体框时按透视规律估算（画面里越大越近）；pointmap 后端带米制相机坐标时直接换算。
 */
import type { PoseTransform } from "./poseStorage";

/** 前排的人落到画面左右边缘时的世界横向偏移（人偶世界单位约等于米）。 */
const EDGE_SPREAD = 2.2;
/** 只有 2D 人体框时拉开的最大纵深：画面里只有前排一半高的人站到 `z = -DEPTH_SPAN`。 */
const DEPTH_SPAN = 3;
const PLACE_LIMIT = 12;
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
    const torsos = entries.map((entry) => entry.torso);
    const meanTorso = torsos.every((torso) => torso > 0) ? mean(torsos) : 0;
    return entries.map((entry) => ({
      x: clamp(entry.x - centerX, -PLACE_LIMIT, PLACE_LIMIT),
      y: 0,
      z: clamp(centerZ - entry.z, -PLACE_LIMIT, PLACE_LIMIT),
      zoom: meanTorso > 0 ? clamp(entry.torso / meanTorso, METRIC_ZOOM_MIN, METRIC_ZOOM_MAX) : 1,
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
    // 画面里越大越近：最大的人站在前排（zoom 1、z 0），其余按比例缩小并往后退
    const zoom = clamp(box.height / tallest, ZOOM_MIN, 1);
    // `|| 0` 把 -0 归成 0，免得序列化与比较时出现负零
    const depth = -DEPTH_SPAN * (tallest / box.height - 1) || 0;
    return {
      x: clamp(((box.u / 0.5) * EDGE_SPREAD) / zoom, -PLACE_LIMIT, PLACE_LIMIT) || 0,
      y: 0,
      z: depth,
      zoom,
    };
  });
}
