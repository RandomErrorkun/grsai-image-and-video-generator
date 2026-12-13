/**
 * 本地模型与 ONNX Runtime 状态仓（供设置页、提取页、3D 姿势页共享）。
 *
 * 负责：
 * - 解析 `<dataDir>/models/...` 绝对路径；
 * - 启动/打开设置页时扫描本地存在状态并异步静默校验官方 SHA-256；
 * - 管理下载进度、取消下载、自动连带下载依赖（runtime / detector）与删除本地模型。
 */
import { useSyncExternalStore } from "react";
import { DEFAULT_CONFIG } from "../core/config";
import {
  LOCAL_MODELS,
  localModelFiles,
  localModelSpec,
  mergeModelFileStatus,
  modelFileId,
  modelIdOf,
  requiredAssetIds,
  resolveModelDownloadUrl,
  type LocalModelSpec,
} from "../core/localModels";
import { platform } from "../platform";
import type {
  LocalModelDownloadProgress,
  LocalModelInspectRequest,
  LocalModelInspectResult,
  LocalModelVerifyStatus,
} from "../platform/types";
import { cfg } from "./config";

export interface LocalModelEntryState {
  status: LocalModelVerifyStatus;
  sizeBytes: number;
  localSha256: string | null;
  remoteSha256: string | null;
  downloading: boolean;
  verifying: boolean;
  stage: LocalModelDownloadProgress["stage"] | null;
  downloaded: number;
  total: number | null;
  error: string | null;
  /** 多文件模型当前下载到的分片序号（0 起）与总文件数。 */
  fileIndex?: number;
  fileCount?: number;
}

export interface LocalModelsSnapshot {
  entries: Readonly<Record<string, LocalModelEntryState>>;
  refreshing: boolean;
}

const DEFAULT_ENTRY: LocalModelEntryState = {
  status: "missing",
  sizeBytes: 0,
  localSha256: null,
  remoteSha256: null,
  downloading: false,
  verifying: false,
  stage: null,
  downloaded: 0,
  total: null,
  error: null,
};

const listeners = new Set<() => void>();
let entries: Record<string, LocalModelEntryState> = Object.fromEntries(
  LOCAL_MODELS.map((m) => [m.id, { ...DEFAULT_ENTRY }]),
);
let refreshing = false;
let snapshot: LocalModelsSnapshot = { entries, refreshing };
let progressBound = false;
/** 记录前端主动点击取消的模型 ID，防止多文件下载在分片切换空窗期继续发起下一片。 */
const cancelledModels = new Set<string>();

function fileIndexOf(progressId: string): number {
  const hash = progressId.indexOf("#");
  if (hash < 0) return 0;
  const parsed = Number.parseInt(progressId.slice(hash + 1), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function notify(): void {
  snapshot = { entries: { ...entries }, refreshing };
  for (const listener of [...listeners]) listener();
}

function bindProgress(): void {
  if (progressBound) return;
  progressBound = true;
  platform.localModels.onProgress((progress) => {
    // 多文件模型的进度事件带 `模型ID#序号`，这里统一归并到模型本身
    const modelId = modelIdOf(progress.id);
    const spec = localModelSpec(modelId);
    const fileCount = spec ? localModelFiles(spec).length : 1;
    const fileIndex = fileIndexOf(progress.id);
    const prev = entries[modelId] ?? { ...DEFAULT_ENTRY };
    const isFinalFile = fileIndex >= fileCount - 1;
    const isActive =
      progress.stage === "downloading" ||
      progress.stage === "extracting" ||
      (progress.stage === "done" && !isFinalFile);
    // 只有最后一个文件下载结束时才切入 verifying 态，避免多文件模型在首片完成后提前闪烁为「正在验证」且隐藏取消按钮
    const nextVerifying = progress.stage === "done" && isFinalFile;
    entries = {
      ...entries,
      [modelId]: {
        ...prev,
        downloading: isActive,
        verifying: nextVerifying,
        stage: progress.stage,
        downloaded: progress.downloaded,
        total: progress.total,
        error: progress.error,
        fileIndex,
        fileCount,
      },
    };
    notify();
  });
}

export function modelsRootDir(): string {
  return platform.paths.join(platform.dataDir, "models");
}

function modelPathFor(relativePath: string): string {
  const segments = relativePath.split("/").filter(Boolean);
  return platform.paths.join(modelsRootDir(), ...segments);
}

export function modelFilePath(spec: LocalModelSpec): string {
  return modelPathFor(spec.relativePath);
}

/** 一个模型的全部文件对应的检查条目（逐文件核对存在性与 SHA-256）。 */
function modelInspectItems(
  spec: LocalModelSpec,
  mirror: string,
  verifyOnline: boolean,
): LocalModelInspectRequest[] {
  return localModelFiles(spec).map((file, index) => ({
    id: modelFileId(spec.id, index),
    path: modelPathFor(file.relativePath),
    url: resolveModelDownloadUrl(spec, mirror, file.hfPath),
    isHf: spec.source === "huggingface",
    verifyOnline,
  }));
}

/** 把一批检查结果按模型归并写入状态：模型状态由它全部文件的状态合成。 */
function applyInspectResults(
  results: readonly LocalModelInspectResult[],
  extra: Partial<LocalModelEntryState> = {},
): void {
  const rows = new Map(results.map((row) => [row.id, row]));
  const next = { ...entries };
  for (const spec of LOCAL_MODELS) {
    const checks = localModelFiles(spec).map((_file, index) => rows.get(modelFileId(spec.id, index)));
    if (!checks.some(Boolean)) continue;
    const prev = next[spec.id] ?? { ...DEFAULT_ENTRY };
    next[spec.id] = {
      ...prev,
      ...extra,
      status: mergeModelFileStatus(checks.map((check) => check?.status ?? "missing")) as LocalModelVerifyStatus,
      sizeBytes: checks.reduce((sum, check) => sum + (check?.sizeBytes ?? 0), 0),
      localSha256: checks[0]?.localSha256 ?? null,
      remoteSha256: checks[0]?.remoteSha256 ?? null,
    };
  }
  entries = next;
}

export function modelFilePathById(id: string): string | null {
  const spec = localModelSpec(id);
  return spec ? modelFilePath(spec) : null;
}

/** 扫描 `models/` 本地状态；`verifyOnline=true` 时静默尝试向远端核对官方 SHA-256（失败默认可用）。 */
export async function refreshLocalModels(options: { verifyOnline?: boolean; mirrorOverride?: string } = {}): Promise<void> {
  bindProgress();
  const mirror =
    options.mirrorOverride !== undefined
      ? options.mirrorOverride
      : String(cfg.get("hf_mirror_url", DEFAULT_CONFIG.hf_mirror_url) ?? "");
  const verifyOnline = options.verifyOnline ?? false;
  refreshing = true;
  notify();
  try {
    const items = LOCAL_MODELS.flatMap((spec) => modelInspectItems(spec, mirror, verifyOnline));
    const results: LocalModelInspectResult[] = await platform.localModels.inspectBatch(items);
    applyInspectResults(results);
  } finally {
    refreshing = false;
    notify();
  }
}

/** 判断指定模型（或其全部依赖组件）是否已在本地存在（`verified` / `unverified` 均视为可用）。 */
export function isModelReady(id: string): boolean {
  const st = entries[id]?.status ?? "missing";
  return st === "verified" || st === "unverified" || st === "hash_mismatch";
}

/** 找出运行该模型时还缺失的组件 ID 列表（包含 runtime、共享 detector 与 pointmap 所需的 2D 姿势模型）。 */
export function missingAssetsFor(modelId: string, activeDetectorId: string, activePose2dId?: string): string[] {
  return requiredAssetIds(modelId, activeDetectorId, activePose2dId).filter((id) => !isModelReady(id));
}

/** 仅校验单个模型文件（下载完成后只算当前文件的 SHA-256，避免重复扫描其他已安装大文件）。 */
export async function refreshSingleModel(
  id: string,
  options: { verifyOnline?: boolean; mirrorOverride?: string } = {},
): Promise<void> {
  bindProgress();
  const spec = localModelSpec(id);
  if (!spec) return;
  const mirror =
    options.mirrorOverride !== undefined
      ? options.mirrorOverride
      : String(cfg.get("hf_mirror_url", DEFAULT_CONFIG.hf_mirror_url) ?? "");
  const verifyOnline = options.verifyOnline ?? true;

  entries = {
    ...entries,
    [id]: {
      ...(entries[id] ?? { ...DEFAULT_ENTRY }),
      downloading: false,
      verifying: true,
    },
  };
  notify();

  try {
    const results: LocalModelInspectResult[] = await platform.localModels.inspectBatch(
      modelInspectItems(spec, mirror, verifyOnline),
    );
    applyInspectResults(results, { downloading: false, verifying: false });
  } finally {
    const cur = entries[id];
    if (cur && cur.verifying) {
      entries = {
        ...entries,
        [id]: { ...cur, downloading: false, verifying: false },
      };
    }
    notify();
  }
}

/** 下载单个模型文件（下载完成后无缝进入「正在验证」态并仅对当前模型做官方 SHA-256 核对）。 */
export async function downloadSingleModel(id: string, mirrorOverride?: string): Promise<void> {
  bindProgress();
  const spec = localModelSpec(id);
  if (!spec) throw new Error(`Unknown model: ${id}`);
  if (spec.manualDownload) {
    throw new Error(`${spec.name} requires manual download`);
  }
  const current = entries[id];
  if (current?.downloading || current?.verifying) return;
  cancelledModels.delete(id);
  const mirror =
    mirrorOverride !== undefined
      ? mirrorOverride
      : String(cfg.get("hf_mirror_url", DEFAULT_CONFIG.hf_mirror_url) ?? "");
  const files = localModelFiles(spec);

  entries = {
    ...entries,
    [id]: {
      ...(entries[id] ?? { ...DEFAULT_ENTRY }),
      downloading: true,
      verifying: false,
      stage: "downloading",
      downloaded: 0,
      total: null,
      error: null,
      fileIndex: 0,
      fileCount: files.length,
    },
  };
  notify();

  let succeeded = false;
  try {
    // 多文件模型按顺序逐个下载（图在前、外部权重在后）
    for (const [index, file] of files.entries()) {
      if (cancelledModels.has(id)) {
        throw new Error("Download cancelled");
      }
      await platform.localModels.downloadFile({
        id: modelFileId(id, index),
        url: resolveModelDownloadUrl(spec, mirror, file.hfPath),
        destPath: modelPathFor(file.relativePath),
        zipEntry: spec.zipEntry ?? null,
      });
    }
    succeeded = true;
  } finally {
    cancelledModels.delete(id);
    if (succeeded) {
      await refreshSingleModel(id, { verifyOnline: true, mirrorOverride: mirror }).catch(() => {});
    } else {
      await refreshSingleModel(id, { verifyOnline: false, mirrorOverride: mirror }).catch(() => {});
    }
  }
}

/** 下载某个模型及其缺失的全部依赖（先 runtime、再 detector、然后 2D 姿势模型、最后模型本体）。 */
export async function downloadModelWithDeps(
  modelId: string,
  activeDetectorId: string,
  mirrorOverride?: string,
  activePose2dId?: string,
): Promise<void> {
  await refreshLocalModels({ verifyOnline: false, mirrorOverride });
  const required = requiredAssetIds(modelId, activeDetectorId, activePose2dId);
  for (const id of required) {
    // 若用户点击的就是该模型本身（例如重新下载校验不匹配的文件），即使已存在也强制重下；
    // 依赖项若属于仅允许手动下载的许可受限型号（如 RF-DETR X-Large / XX-Large），跳过应用内自动下载
    if (id !== modelId && (isModelReady(id) || localModelSpec(id)?.manualDownload)) continue;
    await downloadSingleModel(id, mirrorOverride);
  }
}

export async function cancelModelDownload(id: string): Promise<void> {
  cancelledModels.add(id);
  const spec = localModelSpec(id);
  const fileCount = spec ? localModelFiles(spec).length : 1;
  for (let index = 0; index < fileCount; index += 1) {
    await platform.localModels.cancelDownload(modelFileId(id, index));
  }
}

export async function deleteLocalModel(id: string): Promise<void> {
  const spec = localModelSpec(id);
  if (!spec) return;
  for (const file of localModelFiles(spec)) {
    const path = modelPathFor(file.relativePath);
    if (await platform.fs.exists(path)) {
      await platform.fs.remove(path);
    }
    const partPath = `${path}.part`;
    if (await platform.fs.exists(partPath)) {
      await platform.fs.remove(partPath);
    }
  }
  await refreshLocalModels({ verifyOnline: false });
}

export function getLocalModelsSnapshot(): LocalModelsSnapshot {
  return snapshot;
}

export function useLocalModels(): LocalModelsSnapshot {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getLocalModelsSnapshot,
  );
}
