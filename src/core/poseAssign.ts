/**
 * 姿势指派规划（纯逻辑）：把「依次套用现有人偶 / 全部新建人偶 / 清空后按图重建」等意图
 * 换算成与姿势逐项对应的目标列表，并处理人偶数量上限。
 */
import { MAX_POSE_CHARACTERS } from "./posePalettes";

/** 单个姿势的目标：数字为角色索引（A=0，不存在时自动新建），"new" 追加一个新人偶，"skip" 不应用。 */
export type PoseAssignTarget = number | "new" | "skip";

export type PoseAssignPreset = "sequential" | "allNew" | "rebuild";

export interface PoseAssignPlan {
  /** 与姿势逐项对应、长度一致；"skip" 表示该姿势不应用（原位保留，后面的目标不会前移错位）。 */
  targets: ReadonlyArray<PoseAssignTarget>;
  /** true 时先把全部人偶重置为初始状态（仅保留 1 个默认人偶），再按目标应用。 */
  resetAll: boolean;
  /** true 时按片中各人的左右、远近与大小关系给套用的人偶排站位（见 `poseLayout`）。 */
  layout: boolean;
}

/**
 * 按预设生成逐项目标。
 * - sequential / rebuild：第 k 个姿势落到第 k 个人偶（不够时由引擎自动新建）；
 * - allNew：每个姿势都追加新人偶，只给人偶上限内的姿势放行；
 * - 超出人偶上限的姿势一律标记为 "skip"。
 */
export function applyAssignPreset(
  preset: PoseAssignPreset,
  poseCount: number,
  characterCount: number,
): PoseAssignTarget[] {
  const targets: PoseAssignTarget[] = [];
  for (let i = 0; i < poseCount; i += 1) {
    if (preset === "allNew") {
      targets.push(i < MAX_POSE_CHARACTERS - characterCount ? "new" : "skip");
    } else {
      targets.push(i < MAX_POSE_CHARACTERS ? i : "skip");
    }
  }
  return targets;
}

/** 该预设是否会清空现有人偶：只有「清空后按图重建」会这样做。 */
export function presetResetsCharacters(preset: PoseAssignPreset): boolean {
  return preset === "rebuild";
}

/** 对话框的初始目标：带初始勾选且长度对得上时沿用，否则默认依次套用。 */
export function initialAssignTargets(
  poseCount: number,
  initial?: ReadonlyArray<PoseAssignTarget> | null,
): PoseAssignTarget[] {
  if (initial && initial.length === poseCount) return [...initial];
  return applyAssignPreset("sequential", poseCount, 0);
}

/** 把逐项目标整理成引擎可执行的方案：保持与姿势一一对应，越界或非法的序号按 "skip" 处理。 */
export function buildAssignPlan(targets: ReadonlyArray<PoseAssignTarget>, resetAll: boolean, layout = false): PoseAssignPlan {
  const plan = targets.map((target): PoseAssignTarget => {
    if (target === "new" || target === "skip") return target;
    if (!Number.isFinite(target)) return "skip";
    const index = Math.trunc(target);
    return index >= 0 && index < MAX_POSE_CHARACTERS ? index : "skip";
  });
  return { targets: plan, resetAll, layout };
}
