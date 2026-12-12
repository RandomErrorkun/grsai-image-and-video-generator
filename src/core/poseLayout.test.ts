import { describe, expect, it } from "vitest";
import { UNITS_PER_METER, planPoseLayout } from "./poseLayout";

const size = { width: 1000, height: 800 };
// 拍摄镜头离取景目标 4.5 米；人偶在镜头里的大小 = zoom × 4.5 / (4.5 + 后退的米数)
const apparentZoom = (placement: { zoom: number; z: number }) =>
  (placement.zoom * 4.5) / (4.5 - placement.z / UNITS_PER_METER);

describe("pose layout", () => {
  it("estimates left, right, near and far from 2D boxes alone", () => {
    const [left, right, far] = planPoseLayout(
      [
        { bbox: [100, 200, 300, 700] }, // 左边，最高（前排）
        { bbox: [700, 200, 900, 700] }, // 右边，同样高
        { bbox: [450, 400, 550, 650] }, // 中间，只有一半高（后排）
      ],
      size,
    );
    // 两人框中心在画面 20% 与 80% 处：离中轴 1.32 米；人偶场景以分米建模，1 米 = 10 单位
    expect(UNITS_PER_METER).toBe(10);
    expect(left!.x).toBeCloseTo(-13.2);
    expect(right!.x).toBeCloseTo(13.2);
    expect(left!.z).toBe(0);
    expect(left!.zoom).toBe(1);
    // 一半高：退到 3 米外；身体放大 7.5/4.5 抵消纵深带来的缩小，镜头里仍是 0.5
    expect(far!.z).toBeCloseTo(-30);
    expect(far!.zoom).toBeCloseTo(0.5 * (7.5 / 4.5));
    expect(apparentZoom(far!)).toBeCloseTo(0.5);
    expect(Math.abs(far!.x)).toBeCloseTo(0);
  });

  it("spreads a smaller person wider because they stand farther back", () => {
    const [front, back] = planPoseLayout([{ bbox: [0, 100, 500, 800] }, { bbox: [600, 300, 800, 600] }], size);
    expect(front!.x).toBeCloseTo(-11);
    // 后排的人不到前排一半高：缩放与纵深都到下限，退到 z = -30；画面位置 0.2 换算后离中轴 1.47 米
    expect(back!.x).toBeCloseTo(14.67, 1);
    expect(back!.z).toBeCloseTo(-30);
    expect(apparentZoom(back!)).toBeCloseTo(0.5);
  });

  it("keeps every placement inside the range the viewport accepts", () => {
    // 画面最边上只有前排一半高的人：横向与纵深都不超出渲染核心的夹取范围（±50 与 ±40 单位）
    const [front, edge] = planPoseLayout([{ bbox: [200, 0, 300, 1000] }, { bbox: [0, 0, 100, 500] }], {
      width: 500,
      height: 1000,
    });
    expect(front!.x).toBe(0);
    expect(edge!.x).toBeCloseTo(-29.33, 1);
    expect(edge!.z).toBeCloseTo(-30);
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
    expect(partial!.x).toBeCloseTo(-13.2);
    expect(other!.x).toBeCloseTo(13.2);
  });

  it("returns null for unusable entries instead of guessing", () => {
    const [broken, empty] = planPoseLayout([{ bbox: [10, 10, Number.NaN, 40] }, { bbox: [] }], size);
    expect(broken).toBeNull();
    expect(empty).toBeNull();
    expect(planPoseLayout([{ bbox: [0, 0, 10, 10] }], { width: 0, height: 0 })[0]).toBeNull();
  });
});
