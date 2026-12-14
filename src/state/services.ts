/**
 * 把 core 里的各个模块接到当前运行环境上。界面层只从这里取服务，不自己拼依赖。
 */
import { DEFAULT_API_BASE_URL, type ApiSettings, type LocalFiles } from "../core/api";
import { createComicProjectStore } from "../core/comicProject";
import { DEFAULT_CONFIG } from "../core/config";
import { createHistoryStore, HISTORY_DB_FILE, type HistoryStore, type HistoryTask } from "../core/history";
import { TaskScheduler } from "../core/tasks";
import { buildEffectivePricingMap, calculateTaskUsage } from "../core/usageStats";
import {
  IMAGE_QUALITY_RANGE,
  TIMEOUT_CHAT_RANGE,
  TIMEOUT_CONNECT_RANGE,
  TIMEOUT_DOWNLOAD_RANGE,
  TIMEOUT_RESULT_RANGE,
  TIMEOUT_SITE_RANGE,
  TIMEOUT_SUBMIT_RANGE,
  clampToRange,
  compressThresholdToBytes,
  normalizeCompressThresholdUnit,
  normalizeOpaqueFormat,
  normalizeTransparentFormat,
  readNumber,
} from "../pages/settingsView";
import { platform } from "../platform";
import { diag } from "../platform/diagnostics";
import type { UploadImageEncodeOptions } from "../platform/types";
import { cfg } from "./config";
import { modelAvailability } from "./modelAvailability";
import { computeResultArtifacts } from "./thumbnail";

export interface EffectiveHttpTimeouts {
  connectTimeoutSecs: number;
  submitTimeoutSecs: number;
  resultTimeoutSecs: number;
  downloadTimeoutSecs: number;
  chatTimeoutSecs: number;
  siteTimeoutSecs: number;
}

/** 读取当前生效的各项网络超时时间（秒），保存设置后立刻生效。 */
export function readHttpTimeouts(): EffectiveHttpTimeouts {
  return {
    connectTimeoutSecs: clampToRange(
      readNumber(cfg.get("timeout_connect_secs", DEFAULT_CONFIG.timeout_connect_secs), DEFAULT_CONFIG.timeout_connect_secs),
      TIMEOUT_CONNECT_RANGE,
    ),
    submitTimeoutSecs: clampToRange(
      readNumber(cfg.get("timeout_submit_secs", DEFAULT_CONFIG.timeout_submit_secs), DEFAULT_CONFIG.timeout_submit_secs),
      TIMEOUT_SUBMIT_RANGE,
    ),
    resultTimeoutSecs: clampToRange(
      readNumber(cfg.get("timeout_result_secs", DEFAULT_CONFIG.timeout_result_secs), DEFAULT_CONFIG.timeout_result_secs),
      TIMEOUT_RESULT_RANGE,
    ),
    downloadTimeoutSecs: clampToRange(
      readNumber(cfg.get("timeout_download_secs", DEFAULT_CONFIG.timeout_download_secs), DEFAULT_CONFIG.timeout_download_secs),
      TIMEOUT_DOWNLOAD_RANGE,
    ),
    chatTimeoutSecs: clampToRange(
      readNumber(cfg.get("timeout_chat_secs", DEFAULT_CONFIG.timeout_chat_secs), DEFAULT_CONFIG.timeout_chat_secs),
      TIMEOUT_CHAT_RANGE,
    ),
    siteTimeoutSecs: clampToRange(
      readNumber(cfg.get("timeout_site_secs", DEFAULT_CONFIG.timeout_site_secs), DEFAULT_CONFIG.timeout_site_secs),
      TIMEOUT_SITE_RANGE,
    ),
  };
}

/** 读取当前生效的上传参考图格式/画质/体积阈值选项。 */
export function readUploadEncodeOptions(): UploadImageEncodeOptions {
  const opaqueFormat = normalizeOpaqueFormat(
    cfg.get("image_upload_opaque_format", DEFAULT_CONFIG.image_upload_opaque_format),
  );
  const transparentFormat = normalizeTransparentFormat(
    cfg.get("image_upload_transparent_format", DEFAULT_CONFIG.image_upload_transparent_format),
  );
  const jpegQuality = clampToRange(
    readNumber(cfg.get("image_upload_jpeg_quality", DEFAULT_CONFIG.image_upload_jpeg_quality), DEFAULT_CONFIG.image_upload_jpeg_quality),
    IMAGE_QUALITY_RANGE,
  );
  const webpQuality = clampToRange(
    readNumber(cfg.get("image_upload_webp_quality", DEFAULT_CONFIG.image_upload_webp_quality), DEFAULT_CONFIG.image_upload_webp_quality),
    IMAGE_QUALITY_RANGE,
  );
  const thresholdValue = readNumber(
    cfg.get("image_upload_compress_threshold_value", DEFAULT_CONFIG.image_upload_compress_threshold_value),
    DEFAULT_CONFIG.image_upload_compress_threshold_value,
  );
  const thresholdUnit = normalizeCompressThresholdUnit(
    cfg.get("image_upload_compress_threshold_unit", DEFAULT_CONFIG.image_upload_compress_threshold_unit),
  );
  return {
    opaqueFormat,
    transparentFormat,
    jpegQuality,
    webpQuality,
    compressThresholdBytes: compressThresholdToBytes(thresholdValue, thresholdUnit),
  };
}

export function apiSettings(): ApiSettings {
  return { apiBaseUrl: cfg.get("api_base_url", DEFAULT_API_BASE_URL), apiKey: cfg.get("api_key", "") };
}

/** 输出文件夹：相对路径按数据目录解析，对应源项目按工作目录解析。 */
export function resolveOutputFolder(folder: unknown): unknown {
  return typeof folder === "string" ? platform.paths.absolute(folder, platform.dataDir) : folder;
}

/** 提交并发闸的取值：不是正整数时按 1 处理。 */
function submitConcurrency(): number {
  const value = Number(cfg.get("submit_concurrency", DEFAULT_CONFIG.submit_concurrency));
  return Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 1;
}

/** 短时上传编码结果缓存（仅用于同一批并行任务共享参考图编码，避免重复 Lanczos3 与转码）。 */
const UPLOAD_ENCODE_CACHE_TTL_MS = 4000;
const UPLOAD_ENCODE_CACHE_MAX = 24;
const uploadEncodeCache = new Map<string, { expiresAt: number; promise: Promise<{ dataUri: string; mime: string } | null> }>();

function pruneUploadEncodeCache(now: number): void {
  for (const [key, entry] of uploadEncodeCache.entries()) {
    if (entry.expiresAt <= now) uploadEncodeCache.delete(key);
  }
  while (uploadEncodeCache.size >= UPLOAD_ENCODE_CACHE_MAX) {
    const oldest = uploadEncodeCache.keys().next().value;
    if (oldest === undefined) break;
    uploadEncodeCache.delete(oldest);
  }
}

export const localFiles: LocalFiles = {
  isFile: (path) => platform.fs.isFile(path),
  read: async (path) => {
    try {
      return await platform.fs.read(path);
    } catch {
      return null;
    }
  },
  readImage: async (path, maxEdge) => {
    try {
      if (typeof maxEdge === "number" && Number.isFinite(maxEdge) && maxEdge > 0) {
        const edge = Math.trunc(maxEdge);
        const saveToInput = cfg.get("image_resize_save_to_input", DEFAULT_CONFIG.image_resize_save_to_input) === true;
        const options = readUploadEncodeOptions();
        const cacheKey = `${path}|${edge}|${saveToInput ? 1 : 0}|${options.opaqueFormat}|${options.transparentFormat}|${options.jpegQuality}|${options.webpQuality}|${options.compressThresholdBytes}`;
        const now = Date.now();
        const cached = uploadEncodeCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
          return await cached.promise;
        }
        pruneUploadEncodeCache(now);
        const work = platform.imageProc
          .resizeForUpload(path, edge, saveToInput, options)
          .then((res) => ({ dataUri: res.dataUri, mime: res.mime }))
          .catch(() => null);
        uploadEncodeCache.set(cacheKey, { expiresAt: now + UPLOAD_ENCODE_CACHE_TTL_MS, promise: work });
        const result = await work;
        if (!result) uploadEncodeCache.delete(cacheKey);
        return result;
      }
      return null;
    } catch {
      return null;
    }
  },
};

let historyPromise: Promise<HistoryStore> | null = null;

/** 历史库在数据目录里，第一次用到时建表并迁移旧数据。 */
export function openHistory(): Promise<HistoryStore> {
  historyPromise ??= (async () => {
    const store = createHistoryStore({
      db: await platform.openDatabase(platform.paths.join(platform.dataDir, HISTORY_DB_FILE)),
      dataDir: platform.dataDir,
      join: platform.paths.join,
      files: platform.fs,
    });
    await store.ensureSchema();
    await store.migrateLegacyJson();
    return store;
  })();
  return historyPromise;
}

const historyListeners = new Set<() => void>();

/** 订阅历史库变更通知（如任务完成、接续任务结束、再获取更新状态时刷新历史页）。 */
export function subscribeHistoryChanged(listener: () => void): () => void {
  historyListeners.add(listener);
  return () => {
    historyListeners.delete(listener);
  };
}

export function notifyHistoryChanged(): void {
  for (const listener of [...historyListeners]) listener();
}

/** 按当前实时定价快照计算该任务的计费积分并写入独立用量台账 usage_events。 */
export async function syncTaskToUsageLedger(
  task: HistoryTask | null,
  options: { ignoreIfExists?: boolean } = {},
): Promise<void> {
  if (!task) return;
  const pricing = buildEffectivePricingMap(modelAvailability.getSnapshot().models);
  const usage = calculateTaskUsage(task, pricing);
  if (!usage) return;
  // 只记录已结算状态（succeeded / failed / violation），避免 running 写 0 锁住
  if (usage.status === "running") return;
  const history = await openHistory();
  await history.recordUsageEvent({
    taskId: usage.taskId,
    date: usage.date,
    model: usage.model,
    kind: usage.kind,
    credits: usage.credits,
    status: usage.status,
    createdAt: task.created_at,
    ignoreIfExists: options.ignoreIfExists,
  });
}

let backfillInFlight: Promise<void> | null = null;

/** 把尚未写入 usage_events 的历史已完成/失败记录一次性补录进台账（已有记录保持原快照不覆盖）；并发调用自动合流。 */
export function backfillUsageLedger(): Promise<void> {
  if (backfillInFlight) return backfillInFlight;
  const run = (async () => {
    const history = await openHistory();
    const [tasks, existing] = await Promise.all([history.getAllTasks(), history.getUsageEvents()]);
    const recordedIds = new Set(existing.map((row) => row.task_id));
    const pricing = buildEffectivePricingMap(modelAvailability.getSnapshot().models);
    for (const task of tasks) {
      if (recordedIds.has(task.id)) continue;
      const usage = calculateTaskUsage(task, pricing);
      if (!usage || usage.status === "running") continue;
      await history.recordUsageEvent({
        taskId: usage.taskId,
        date: usage.date,
        model: usage.model,
        kind: usage.kind,
        credits: usage.credits,
        status: usage.status,
        createdAt: task.created_at,
        ignoreIfExists: true,
      });
    }
  })().finally(() => {
    backfillInFlight = null;
  });
  backfillInFlight = run;
  return run;
}

let scheduler: TaskScheduler | null = null;

/** 全应用只有一个调度器，提交和轮询都从它这里走。 */
export function taskScheduler(): TaskScheduler {
  scheduler ??= new TaskScheduler(
    {
      settings: () => {
        const timeouts = readHttpTimeouts();
        return {
          apiBaseUrl: cfg.get("api_base_url", DEFAULT_API_BASE_URL),
          apiKey: cfg.get("api_key", ""),
          outputFolder: resolveOutputFolder(cfg.get("output_folder", "./output")),
          connectTimeoutSecs: timeouts.connectTimeoutSecs,
          submitTimeoutSecs: timeouts.submitTimeoutSecs,
          resultTimeoutSecs: timeouts.resultTimeoutSecs,
        };
      },
      files: {
        ...localFiles,
        exists: (path) => platform.fs.exists(path),
        makeDirs: (path) => platform.fs.makeDirs(path),
        join: platform.paths.join,
      },
      history: {
        addTask: (input) =>
          openHistory()
            .then((history) => history.addTask(input))
            .then((task) => {
              notifyHistoryChanged();
              return task;
            }),
        updateTask: (taskId, status, update) =>
          openHistory()
            .then((history) => history.updateTask(taskId, status, update))
            .then(async (task) => {
              await syncTaskToUsageLedger(task).catch(() => {});
              notifyHistoryChanged();
              return task;
            }),
      },
      http: {
        submit: (request) => platform.http.request(request),
        query: (request) => platform.http.request(request),
        download: (url, destPath) => {
          const timeouts = readHttpTimeouts();
          return platform.http.download(url, destPath, {
            connectTimeoutSecs: timeouts.connectTimeoutSecs,
            readTimeoutSecs: timeouts.downloadTimeoutSecs,
          });
        },
      },
      artifacts: computeResultArtifacts,
      // 调度器只在轮询出错和下载出错时写日志，实机测试时要能在日志文件里看到
      log: diag,
    },
    { submitConcurrency: submitConcurrency },
  );
  return scheduler;
}

let projects: ReturnType<typeof createComicProjectStore> | null = null;

/** 漫画项目都在输出文件夹下。 */
export function comicProjects() {
  projects ??= createComicProjectStore({
    outputFolder: () => String(resolveOutputFolder(cfg.get("output_folder", "./output"))),
    fs: {
      ...platform.fs,
      join: platform.paths.join,
      relative: (from, to) => platform.paths.relative(from, to, platform.dataDir),
      absolute: (path) => platform.paths.absolute(path, platform.dataDir),
      splitExt: platform.paths.splitExt,
    },
  });
  return projects;
}
