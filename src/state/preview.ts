/**
 * 媒体预览状态仓：统一接管所有图片/GIF/SVG/视频预览入口。
 * 按配置 preview_mode 决定：默认 "internal" 弹出软件内灯箱；"system" 交给系统默认软件打开。
 */
import { platform } from "../platform";
import { runAsync } from "../platform/async";
import { cfg } from "./config";

export type PreviewMode = "internal" | "system";
export type PreviewMediaKind = "image" | "gif" | "svg" | "video" | "audio" | "other";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "bmp", "ico", "avif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "mkv", "avi"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg"]);

export function normalizePreviewMode(value: unknown): PreviewMode {
  return value === "system" ? "system" : "internal";
}

export function classifyPreviewMedia(path: string): PreviewMediaKind {
  const trimmed = path.trim();
  if (/^data:image\/svg\+xml/i.test(trimmed)) return "svg";
  if (/^data:image\/gif/i.test(trimmed)) return "gif";
  if (/^data:image\//i.test(trimmed)) return "image";
  if (/^data:audio\//i.test(trimmed)) return "audio";
  if (/^data:video\//i.test(trimmed)) return "video";
  const match = /\.([^.\\/]+)$/.exec(trimmed);
  const ext = match ? match[1].toLowerCase() : "";
  if (ext === "gif") return "gif";
  if (ext === "svg") return "svg";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "other";
}

export interface PreviewItem {
  path: string;
  kind: Exclude<PreviewMediaKind, "other">;
  /** 可选显示标题（内存 data URL 预览时避免把整段 base64 当文件名展示）。 */
  label?: string;
}

export interface PreviewTarget extends PreviewItem {
  /** 多文件画廊列表（单文件时省略或长度为 1）；可混搭图片、GIF、SVG、视频与音频。 */
  items?: readonly PreviewItem[];
  /** 当前展示条目在 items 中的 0 起下标。 */
  index?: number;
}

let currentTarget: PreviewTarget | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

export function subscribePreview(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPreviewTarget(): PreviewTarget | null {
  return currentTarget;
}

export function closePreview(): void {
  if (currentTarget === null) return;
  currentTarget = null;
  notify();
}

/** 统一预览入口：默认在程序主窗口内弹出灯箱（可按 F11/按钮/右键切换全屏子窗口）；preview_mode="system" 或不支持的类型交给系统默认程序。 */
export function openPreview(path: string, label?: string): void {
  if (!path) return;
  const kind = classifyPreviewMedia(path);
  const isMemoryDataUrl = path.startsWith("data:");
  const mode = normalizePreviewMode(cfg.get("preview_mode", "internal"));
  if (!isMemoryDataUrl && (mode === "system" || kind === "other")) {
    runAsync(platform.opener.openPath(path));
    return;
  }
  if (kind === "other") return;
  currentTarget = { path, kind, label };
  notify();
}

export type PreviewGalleryEntry = string | { path: string; label?: string };

/**
 * 多文件画廊预览入口（兼容图片、GIF、SVG、视频、音频任意混搭）：
 * - preview_mode="system" 时用系统默认程序打开点击的那一项；
 * - 只有 1 个受支持条目时等价于 openPreview；
 * - 2 个及以上时以画廊模式打开灯箱，支持左右切换与缩略图条跳转。
 */
export function openPreviewGallery(entries: readonly PreviewGalleryEntry[], startIndex = 0): void {
  const normalized = entries
    .map((entry) => (typeof entry === "string" ? { path: entry } : entry))
    .filter((entry) => Boolean(entry.path));
  if (normalized.length === 0) return;

  const clampedRaw = Math.max(0, Math.min(normalized.length - 1, Math.trunc(startIndex)));
  const requested = normalized[clampedRaw];
  const mode = normalizePreviewMode(cfg.get("preview_mode", "internal"));
  if (!requested.path.startsWith("data:") && mode === "system") {
    runAsync(platform.opener.openPath(requested.path));
    return;
  }

  const items: PreviewItem[] = [];
  let mappedIndex = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const entry = normalized[i];
    const kind = classifyPreviewMedia(entry.path);
    if (kind === "other") continue;
    if (i === clampedRaw) mappedIndex = items.length;
    items.push({ path: entry.path, kind, label: entry.label });
  }

  if (items.length === 0) {
    if (!requested.path.startsWith("data:")) {
      runAsync(platform.opener.openPath(requested.path));
    }
    return;
  }
  if (items.length === 1) {
    currentTarget = items[0];
    notify();
    return;
  }
  const active = items[mappedIndex] ?? items[0];
  currentTarget = { ...active, items, index: mappedIndex };
  notify();
}

/** 在多文件画廊内切换到指定下标。 */
export function selectPreviewIndex(nextIndex: number): void {
  if (!currentTarget?.items || currentTarget.items.length <= 1) return;
  const clamped = Math.max(0, Math.min(currentTarget.items.length - 1, Math.trunc(nextIndex)));
  if (clamped === (currentTarget.index ?? 0)) return;
  const active = currentTarget.items[clamped];
  currentTarget = { ...active, items: currentTarget.items, index: clamped };
  notify();
}

/** 在多文件画廊内前移/后移一项。 */
export function stepPreviewIndex(delta: -1 | 1): void {
  if (!currentTarget?.items || currentTarget.items.length <= 1) return;
  selectPreviewIndex((currentTarget.index ?? 0) + delta);
}

/** 强制以主窗口内嵌灯箱打开指定文件（用于从全屏子窗口切回窗口内灯箱）。 */
export function openInlinePreview(path: string): void {
  if (!path) return;
  const kind = classifyPreviewMedia(path);
  if (kind === "other") return;
  currentTarget = { path, kind };
  notify();
}

/** 从窗口内灯箱切换到全屏独立子窗口（Tauri 桌面端先关内嵌灯箱再拉起全屏子窗口）。 */
export function openFullscreenPreview(path: string): void {
  if (!path) return;
  if (platform.isTauri && platform.previewWindow) {
    closePreview();
    runAsync(platform.previewWindow.open(path));
  }
}
