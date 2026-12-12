import { describe, expect, it } from "vitest";
import { MAX_POSE_CHARACTERS } from "./posePalettes";
import { applyAssignPreset, buildAssignPlan, initialAssignTargets, presetResetsCharacters } from "./poseAssign";

describe("applyAssignPreset", () => {
  it("依次套用现有人偶，人偶不够时交给引擎自动新建", () => {
    expect(applyAssignPreset("sequential", 3, 1)).toEqual([0, 1, 2]);
    expect(applyAssignPreset("sequential", 2, 5)).toEqual([0, 1]);
    expect(applyAssignPreset("sequential", 0, 1)).toEqual([]);
  });

  it("全部新建时只给人偶上限内的姿势放行", () => {
    expect(applyAssignPreset("allNew", 3, 2)).toEqual(["new", "new", "new"]);
    expect(applyAssignPreset("allNew", 3, MAX_POSE_CHARACTERS - 1)).toEqual(["new", "skip", "skip"]);
    expect(applyAssignPreset("allNew", 2, MAX_POSE_CHARACTERS)).toEqual(["skip", "skip"]);
  });

  it("清空后按图重建从 A 号人偶开始依次排", () => {
    expect(applyAssignPreset("rebuild", 3, 10)).toEqual([0, 1, 2]);
  });

  it("超出人偶上限的姿势一律跳过", () => {
    const targets = applyAssignPreset("rebuild", MAX_POSE_CHARACTERS + 2, 0);
    expect(targets).toHaveLength(MAX_POSE_CHARACTERS + 2);
    expect(targets[MAX_POSE_CHARACTERS - 1]).toBe(MAX_POSE_CHARACTERS - 1);
    expect(targets.slice(MAX_POSE_CHARACTERS)).toEqual(["skip", "skip"]);
  });

  it("只有「清空后按图重建」会清空现有人偶", () => {
    expect(presetResetsCharacters("rebuild")).toBe(true);
    expect(presetResetsCharacters("sequential")).toBe(false);
    expect(presetResetsCharacters("allNew")).toBe(false);
  });
});

describe("initialAssignTargets", () => {
  it("带初始勾选时沿用", () => {
    expect(initialAssignTargets(3, [0, "skip", 1])).toEqual([0, "skip", 1]);
    expect(initialAssignTargets(2, ["new", "new"])).toEqual(["new", "new"]);
  });

  it("没有初始勾选或长度对不上时回到依次套用", () => {
    expect(initialAssignTargets(2)).toEqual([0, 1]);
    expect(initialAssignTargets(2, null)).toEqual([0, 1]);
    expect(initialAssignTargets(3, [0, "skip"])).toEqual([0, 1, 2]);
    expect(initialAssignTargets(0)).toEqual([]);
  });
});

describe("buildAssignPlan", () => {
  it("保持与姿势一一对应，跳过项原位保留，后面的目标不前移", () => {
    expect(buildAssignPlan([0, "skip", 2, "new", "skip"], false)).toEqual({
      targets: [0, "skip", 2, "new", "skip"],
      resetAll: false,
      layout: false,
    });
    expect(buildAssignPlan([], false)).toEqual({ targets: [], resetAll: false, layout: false });
  });

  it("排布标记原样带进方案", () => {
    expect(buildAssignPlan([0, 1], false, true)).toEqual({ targets: [0, 1], resetAll: false, layout: true });
  });

  it("越界或非法的序号按跳过处理", () => {
    expect(buildAssignPlan([-1, Number.NaN, MAX_POSE_CHARACTERS, 3.9], false).targets).toEqual([
      "skip",
      "skip",
      "skip",
      3,
    ]);
  });

  it("全部跳过时没有任何可应用的目标", () => {
    const plan = buildAssignPlan(["skip", "skip"], false);
    expect(plan.targets.filter((target) => target !== "skip")).toEqual([]);
  });

  it("清空标记原样带进方案", () => {
    expect(buildAssignPlan([0, 1], true)).toEqual({ targets: [0, 1], resetAll: true, layout: false });
  });
});
