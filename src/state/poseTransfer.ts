/**
 * 3D 姿势工坊 / 提取工坊与各页面之间的跨页事件总线。
 */
import type { DetectedPerson2D, DetectedPerson3D } from "../core/extractTypes";
import type { PageKey } from "../app/navigation";

export type PoseTransferTarget = "generator" | "video" | "comic";

export interface PoseTransferPayload {
  target: PoseTransferTarget;
  /** 本次导出的本地 PNG 参考图绝对路径列表。 */
  imagePaths: string[];
  /** 可选的预制 Markdown 身份锚定提示词块；为空时不修改目标页提示词。 */
  promptBlock?: string;
}

export type ExtractToPosePayload =
  | {
      kind: "pose3d";
      people: DetectedPerson3D[];
      /**
       * 与 people 逐项对应的目标人偶：非负整数为角色索引（A=0），不存在时自动新建；"new" 表示总是追加一个新人偶。
       * 省略时退化为「只应用第 1 人到角色 A」。
       */
      targets?: ReadonlyArray<number | "new">;
      label?: string;
    }
  | {
      kind: "pose2d";
      people: DetectedPerson2D[];
      targets?: ReadonlyArray<number | "new">;
      label?: string;
    };

export type SettingsSubSection = "comic_chat" | "image_resize" | "proxy" | "local_models";

type PoseTransferListener = (payload: PoseTransferPayload) => void;
type ExtractToPoseListener = (payload: ExtractToPosePayload) => void;
type NavigateListener = (page: PageKey) => void;
type SettingsSectionListener = (section: SettingsSubSection) => void;

const transferListeners = new Set<PoseTransferListener>();
const extractToPoseListeners = new Set<ExtractToPoseListener>();
const navigateListeners = new Set<NavigateListener>();
const settingsSectionListeners = new Set<SettingsSectionListener>();

/** 当 PosePage 尚未懒加载挂载时暂存待导入的姿势，挂载后自动消费。 */
let pendingExtractToPose: ExtractToPosePayload | null = null;

export function sendPoseToPage(payload: PoseTransferPayload): void {
  for (const listener of [...transferListeners]) {
    listener(payload);
  }
}

export function subscribePoseTransfer(listener: PoseTransferListener): () => void {
  transferListeners.add(listener);
  return () => {
    transferListeners.delete(listener);
  };
}

export function sendExtractToPose(payload: ExtractToPosePayload): void {
  if (extractToPoseListeners.size === 0) {
    pendingExtractToPose = payload;
  }
  for (const listener of [...navigateListeners]) {
    listener("pose");
  }
  for (const listener of [...extractToPoseListeners]) {
    listener(payload);
  }
}

export function subscribeExtractToPose(listener: ExtractToPoseListener): () => void {
  extractToPoseListeners.add(listener);
  if (pendingExtractToPose) {
    const queued = pendingExtractToPose;
    pendingExtractToPose = null;
    queueMicrotask(() => listener(queued));
  }
  return () => {
    extractToPoseListeners.delete(listener);
  };
}

export function requestNavigate(page: PageKey): void {
  for (const listener of [...navigateListeners]) {
    listener(page);
  }
}

export function subscribeNavigateRequest(listener: NavigateListener): () => void {
  navigateListeners.add(listener);
  return () => {
    navigateListeners.delete(listener);
  };
}

export function requestOpenSettingsSection(section: SettingsSubSection): void {
  requestNavigate("settings");
  for (const listener of [...settingsSectionListeners]) {
    listener(section);
  }
}

export function subscribeSettingsSectionRequest(listener: SettingsSectionListener): () => void {
  settingsSectionListeners.add(listener);
  return () => {
    settingsSectionListeners.delete(listener);
  };
}
