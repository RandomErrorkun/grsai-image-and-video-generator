import { describe, expect, it } from "vitest";
import type { Keypoint2D } from "./extractTypes";
import { UNITS_PER_METER, planPoseLayout } from "./poseLayout";

const size = { width: 1000, height: 800 };
// 拍摄镜头离取景目标 4.5 米；人偶在镜头里的大小 = zoom × 4.5 / (4.5 + 后退的米数)
const apparentZoom = (placement: { zoom: number; z: number }) =>
  (placement.zoom * 4.5) / (4.5 - placement.z / UNITS_PER_METER);

/** 18 点身体骨架：只给出用到的点（序号 2 右肩、5 左肩、8 右髋、11 左髋），其余置信度为 0。 */
function body(points: Partial<Record<number, [number, number]>>): Keypoint2D[] {
  return Array.from({ length: 18 }, (_, index) => {
    const point = points[index];
    return point ? { x: point[0], y: point[1], score: 0.8 } : { x: 0, y: 0, score: 0 };
  });
}
/** 正对镜头站直的人：两肩、两髋各自水平，躯干长 `torso` 像素。 */
function standing(axisX: number, shoulderY: number, torso: number, shoulderHalf = 30, hipHalf = 18): Keypoint2D[] {
  return body({
    5: [axisX + shoulderHalf, shoulderY],
    2: [axisX - shoulderHalf, shoulderY],
    11: [axisX + hipHalf, shoulderY + torso],
    8: [axisX - hipHalf, shoulderY + torso],
  });
}

describe("pose layout", () => {
  it("estimates left, right, near and far from boxes alone when there are no keypoints", () => {
    const [left, right, far] = planPoseLayout(
      [
        { bbox: [100, 200, 300, 700] }, // 左边，最高（前排）
        { bbox: [700, 200, 900, 700] }, // 右边，同样高
        { bbox: [450, 400, 550, 650] }, // 中间，只有一半高（后排）
      ],
      size,
    );
    // 人偶场景以分米建模，1 米 = 10 单位；横向位置以本人身高为单位：框中心离中轴 300 像素 = 0.6 个身长 = 1.02 米
    expect(UNITS_PER_METER).toBe(10);
    expect(left!.x).toBeCloseTo(-10.2);
    expect(right!.x).toBeCloseTo(10.2);
    expect(left!.z).toBe(0);
    expect(left!.zoom).toBe(1);
    // 一半高：按人人等高的透视规律退到 4 米外（纵深上限），镜头里仍是 0.5
    expect(far!.z).toBeCloseTo(-40);
    expect(far!.zoom).toBeCloseTo((8.5 * 0.5) / 4.5);
    expect(apparentZoom(far!)).toBeCloseTo(0.5);
    expect(Math.abs(far!.x)).toBeCloseTo(0);
  });

  it("keeps a smaller person's screen position and size when they move back", () => {
    const [front, back] = planPoseLayout([{ bbox: [0, 100, 500, 800] }, { bbox: [600, 300, 800, 600] }], size);
    expect(front!.x).toBeCloseTo(-6.07, 1);
    // 后排的人不到前排一半高：缩放与纵深都到下限，退到 z = -40，身体略缩来补封顶差的那一截；
    // 横向仍严格落在照片 x=700 的相机射线上，不再因 ratio 下限被外推
    expect(back!.z).toBeCloseTo(-40);
    expect(apparentZoom(back!)).toBeCloseTo(0.5);
    expect(back!.x).toBeCloseTo(((700 - 500) / 700) * (8.5 / 4.5) * 17, 1);
  });

  it("takes the body axis from shoulders and hips when the box is cut off by an arm on a neighbour", () => {
    // 三人肩膀贴肩膀，身体中轴各隔 127 像素（0.43 个身长）。左边那人搭出去的手臂被算给了旁边的人，
    // 检测框在那一侧被截断，框中心因此向左偏了 115 像素
    const trio = [
      { bbox: [70, 100, 300, 600], body: standing(300, 190, 150) },
      { bbox: [250, 100, 604, 600], body: standing(427, 190, 150) },
      { bbox: [380, 100, 728, 600], body: standing(554, 190, 150) },
    ];
    const [left, middle, right] = planPoseLayout(trio, { width: 1000, height: 1000 });
    // 中轴取肩髋中点：三人相距各 0.43 米，肩宽 0.4 米的人偶正好肩贴肩
    expect(left!.x).toBeCloseTo(-6.8);
    expect(middle!.x).toBeCloseTo(-2.482);
    expect(right!.x).toBeCloseTo(1.836);
    expect(middle!.x - left!.x).toBeCloseTo(right!.x - middle!.x);
    expect(left!.z).toBe(0);
    expect(left!.zoom).toBe(1);
    // 没有关键点时只能退回框中心：左与中被拉到 0.82 米
    const [boxed] = planPoseLayout(trio.map(({ body: _body, ...person }) => person), { width: 1000, height: 1000 });
    expect(boxed!.x).toBeCloseTo(-10.71);
  });

  it("stops using the box height as height when the lower body is hidden", () => {
    // 三人下半身被前景挡住：框高只有躯干长的两倍上下（站直的全身约 3.7 倍），按框高量会把横向距离整个放大
    const [a, b, c] = planPoseLayout(
      [
        { bbox: [100, 100, 420, 400], body: standing(200, 200, 160) },
        { bbox: [270, 100, 480, 390], body: standing(375, 200, 150) },
        { bbox: [440, 100, 725, 385], body: standing(545, 200, 150) },
      ],
      { width: 1000, height: 1000 },
    );
    // 没有人框完整：统一按站直全身的经验倍数 3.7 把躯干长换算成身高，592 / 555 / 555 像素
    expect(a!.x).toBeCloseTo(-8.615);
    expect(b!.x).toBeCloseTo(-3.829);
    expect(c!.x).toBeCloseTo(1.378);
    // 后两人比第一人矮 6%，退到 0.3 米外；人偶等高，大小差别全由远近产生
    expect(a!.z).toBe(0);
    expect(b!.z).toBeCloseTo(-3);
    expect(b!.zoom).toBe(1);
  });

  it("converts a seated person with the standing person's measured box-to-torso ratio", () => {
    const [standing_, seated] = planPoseLayout(
      [
        { bbox: [50, 100, 550, 625], body: standing(300, 200, 150) }, // 框高是躯干长的 3.5 倍：全身都在框里
        { bbox: [560, 150, 840, 430], body: standing(700, 200, 150) }, // 坐着，框高不到躯干长的两倍
      ],
      { width: 1000, height: 1000 },
    );
    // 两人躯干一样长：坐着的人同样高，只是没站直，不该被判成更远或更小
    expect(standing_!.z).toBe(0);
    expect(seated!.z).toBe(0);
    expect(seated!.zoom).toBe(1);
    expect(standing_!.x).toBeCloseTo(-6.476);
    expect(seated!.x).toBeCloseTo(6.476);
  });

  it("falls back to the box centre for the axis when only one side is measured", () => {
    // 只测到左肩与左髋：躯干照量，中轴没有着落，退回框中心
    const [person] = planPoseLayout(
      [
        {
          bbox: [200, 100, 400, 400],
          body: body({ 5: [300, 200], 11: [310, 350] }),
        },
      ],
      { width: 1000, height: 1000 },
    );
    // 框高 300 不到躯干长 150.3 的 2.6 倍：身高像素取 150.3 × 3.7
    expect(person!.x).toBeCloseTo(-6.113);
  });

  it("keeps neighbours that touch in the photo adjacent", () => {
    // 两个同样高的人，框中心只隔 200 像素（三分之一个身长）：还原后相距 0.57 米，仍是挨着的
    const [left, right] = planPoseLayout([{ bbox: [330, 200, 470, 800] }, { bbox: [530, 200, 670, 800] }], {
      width: 1000,
      height: 1000,
    });
    expect(left!.x).toBeCloseTo(-2.83, 1);
    expect(right!.x).toBeCloseTo(2.83, 1);
    expect(right!.z).toBe(0);
    expect(right!.zoom).toBe(1);
  });

  it("keeps every placement inside the range the viewport accepts", () => {
    // 远景里的小个子人落到画面边上会算出 5 米开外：夹到渲染核心的范围内（横向 ±50 单位，纵深 ±40 单位）
    const [front, edge] = planPoseLayout([{ bbox: [450, 100, 550, 900] }, { bbox: [0, 600, 40, 700] }], {
      width: 1000,
      height: 1000,
    });
    expect(front!.x).toBe(0);
    expect(edge!.x).toBeCloseTo(((20 - 500) / 800) * (8.5 / 4.5) * 17, 1);
    expect(edge!.z).toBeCloseTo(-40);
  });

  it("keeps scale at 1 when three or more pointmap anchors share an identical depth", () => {
    // 浮点累加 (0.7 + 0.7 + 0.7) / 3 = 0.6999999999999998 < 0.7，曾导致 scale 误落到 0.5
    const group = planPoseLayout(
      [
        { bbox: [0, 0, 1, 1], anchor: { position: [-1, 1, 0.7], torsoLength: 0.5 } },
        { bbox: [0, 0, 1, 1], anchor: { position: [0, 1, 0.7], torsoLength: 0.5 } },
        { bbox: [0, 0, 1, 1], anchor: { position: [1, 1, 0.7], torsoLength: 0.5 } },
      ],
      size,
    );
    expect(group[0]!.zoom).toBe(1);
    expect(group[1]!.zoom).toBe(1);
    expect(group[2]!.zoom).toBe(1);
    expect(group[0]!.x).toBeCloseTo(-10);
    expect(group[2]!.x).toBeCloseTo(10);
  });

  it("uses real camera coordinates when every person has a pointmap anchor", () => {
    const [a, b] = planPoseLayout(
      [
        { bbox: [0, 0, 1, 1], anchor: { position: [-1.0, 1.0, 3.0], torsoLength: 0.5 } },
        { bbox: [0, 0, 1, 1], anchor: { position: [1.0, 1.1, 5.0], torsoLength: 0.6 } },
      ],
      size,
    );
    // 以众人中心为原点；z 是离相机的距离，越近换算后越大；米制坐标同样换成场景单位
    expect(a!.x).toBeCloseTo(-10);
    expect(b!.x).toBeCloseTo(10);
    expect(a!.z).toBeCloseTo(10);
    expect(b!.z).toBeCloseTo(-10);
    // 躯干偏长的人体型略大，并限制在窄区间内
    expect(a!.zoom).toBeCloseTo(0.5 / 0.55);
    expect(b!.zoom).toBeCloseTo(0.6 / 0.55);
    expect(b!.y).toBe(0);
  });

  it("shrinks the whole group when the nearest person would sit on the camera", () => {
    const [near, farLeft, farRight] = planPoseLayout(
      [
        { bbox: [0, 0, 1, 1], anchor: { position: [0, 1, 1], torsoLength: 0.5 } },
        { bbox: [0, 0, 1, 1], anchor: { position: [-2, 1, 7], torsoLength: 0.5 } },
        { bbox: [0, 0, 1, 1], anchor: { position: [2, 1, 7], torsoLength: 0.5 } },
      ],
      size,
    );
    // 中点离镜头 5 米，最近的人比中点靠前 4 米，超过 3.5 米：整组缩到 0.875，最近的人停在离取景目标 3.5 米处
    expect(near!.z).toBeCloseTo(35);
    expect(near!.zoom).toBeCloseTo(0.875);
    expect(farLeft!.x).toBeCloseTo(-17.5);
    expect(farRight!.x).toBeCloseTo(17.5);
    expect(farLeft!.z).toBeCloseTo(-17.5);
  });

  it("clamps real positions to the range the viewport accepts", () => {
    const [left, right] = planPoseLayout(
      [
        { bbox: [0, 0, 1, 1], anchor: { position: [-30, 1, 4], torsoLength: 0.5 } },
        { bbox: [0, 0, 1, 1], anchor: { position: [30, 1, 4], torsoLength: 0.5 } },
      ],
      size,
    );
    expect(left!.x).toBe(-50);
    expect(right!.x).toBe(50);
  });

  it("keeps zoom at 1 when torso lengths are unusable and falls back when anchors are incomplete", () => {
    const [a, b] = planPoseLayout(
      [
        { bbox: [0, 0, 1, 1], anchor: { position: [0, 1, 4], torsoLength: 0 } },
        { bbox: [0, 0, 1, 1], anchor: { position: [2, 1, 4], torsoLength: 0.5 } },
      ],
      size,
    );
    expect(a!.zoom).toBe(1);
    expect(b!.zoom).toBe(1);
    // 以两人中点为原点：各离中轴 1 米
    expect(a!.x).toBe(-10);
    expect(b!.x).toBe(10);
    // 只有一个人带锚点：退回按人体框估算
    const [partial, other] = planPoseLayout(
      [{ bbox: [100, 200, 300, 700], anchor: { position: [9, 1, 4], torsoLength: 0.5 } }, { bbox: [700, 200, 900, 700] }],
      size,
    );
    expect(partial!.x).toBeCloseTo(-10.2);
    expect(other!.x).toBeCloseTo(10.2);
  });

  it("returns null for unusable entries instead of guessing", () => {
    const [broken, empty] = planPoseLayout([{ bbox: [10, 10, Number.NaN, 40] }, { bbox: [] }], size);
    expect(broken).toBeNull();
    expect(empty).toBeNull();
    expect(planPoseLayout([{ bbox: [0, 0, 10, 10] }], { width: 0, height: 0 })[0]).toBeNull();
  });
});
