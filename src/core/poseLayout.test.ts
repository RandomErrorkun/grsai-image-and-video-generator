import { describe, expect, it } from "vitest";
import { planPoseLayout } from "./poseLayout";

const size = { width: 1000, height: 800 };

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
    // 两人框中心在画面 20% 与 80% 处：横向 ±1.32
    expect(left!.x).toBeCloseTo(-1.32);
    expect(right!.x).toBeCloseTo(1.32);
    expect(left!.z).toBe(0);
    expect(left!.zoom).toBe(1);
    // 一半高：缩到 0.5 并退到最大纵深，横向位置按远近放大
    expect(far!.zoom).toBe(0.5);
    expect(far!.z).toBeCloseTo(-3);
    expect(Math.abs(far!.x)).toBeCloseTo(0);
  });

  it("spreads a smaller person wider because they stand farther back", () => {
    const [front, back] = planPoseLayout([{ bbox: [0, 100, 500, 800] }, { bbox: [600, 300, 800, 600] }], size);
    expect(front!.x).toBeCloseTo(-1.1);
    // 后排的人只有前排一半不到高：缩放下限 0.5，退到 z = -4；画面位置 0.7 换算后离中心 1.76
    expect(back!.x).toBeCloseTo(1.76);
    expect(back!.z).toBeCloseTo(-4);
    expect(back!.zoom).toBe(0.5);
  });

  it("uses real camera coordinates when every person has a pointmap anchor", () => {
    const [a, b] = planPoseLayout(
      [
        { bbox: [0, 0, 1, 1], anchor: { position: [-1.0, 1.0, 3.0], torsoLength: 0.5 } },
        { bbox: [0, 0, 1, 1], anchor: { position: [1.0, 1.1, 5.0], torsoLength: 0.6 } },
      ],
      size,
    );
    // 以众人中心为原点；z 是离相机的距离，越近换算后越大
    expect(a!.x).toBeCloseTo(-1);
    expect(b!.x).toBeCloseTo(1);
    expect(a!.z).toBeCloseTo(1);
    expect(b!.z).toBeCloseTo(-1);
    // 躯干偏长的人体型略大，并限制在窄区间内
    expect(a!.zoom).toBeCloseTo(0.5 / 0.55);
    expect(b!.zoom).toBeCloseTo(0.6 / 0.55);
    expect(b!.y).toBe(0);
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
    // 只有一个人带锚点：退回按人体框估算
    const [partial, other] = planPoseLayout(
      [{ bbox: [100, 200, 300, 700], anchor: { position: [9, 1, 4], torsoLength: 0.5 } }, { bbox: [700, 200, 900, 700] }],
      size,
    );
    expect(partial!.x).toBeCloseTo(-1.32);
    expect(other!.x).toBeCloseTo(1.32);
  });

  it("returns null for unusable entries instead of guessing", () => {
    const [broken, empty] = planPoseLayout([{ bbox: [10, 10, Number.NaN, 40] }, { bbox: [] }], size);
    expect(broken).toBeNull();
    expect(empty).toBeNull();
    expect(planPoseLayout([{ bbox: [0, 0, 10, 10] }], { width: 0, height: 0 })[0]).toBeNull();
  });
});
