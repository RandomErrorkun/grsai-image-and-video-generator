import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Image as TauriImage } from "@tauri-apps/api/image";
import { resourceDir } from "@tauri-apps/api/path";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  copyFile,
  exists,
  mkdir,
  readDir,
  readFile,
  remove,
  rename,
  stat,
  writeFile,
  writeTextFile,
  readTextFile,
} from "@tauri-apps/plugin-fs";
import { open } from "@tauri-apps/plugin-dialog";
import { readImage, readText, writeImage as writeClipboardImage } from "@tauri-apps/plugin-clipboard-manager";
import Database from "@tauri-apps/plugin-sql";
import { CONNECT_TIMEOUT_SECS, DOWNLOAD_TIMEOUT_SECS, type HttpOutcome, type HttpRequest } from "../core/api";
import { CONFIG_FILE_NAME, type ConfigStorage } from "../core/config";
import type { DepthExtractResult, Pose2DExtractResult, Pose3DExtractResult } from "../core/extractTypes";
import type { SqlExecutor } from "../core/history";
import { createPathTools } from "../core/paths";
import { formatProxySummary, type ProxyConfig } from "../core/proxy";
import type {
  ClipboardSnapshot,
  GpuAdapterInfo,
  LocalModelDownloadProgress,
  LocalModelInspectRequest,
  LocalModelInspectResult,
  NativeTheme,
  Platform,
  PoseDirScanResult,
  ResizedImageResult,
} from "./types";
import { encodePng } from "./png";
import { diag, diagOutcome } from "./diagnostics";

const paths = createPathTools("\\");
let dataDir = "";

async function isType(path: string, want: "file" | "dir"): Promise<boolean> {
  try {
    const info = await stat(path);
    return want === "file" ? info.isFile : info.isDirectory;
  } catch {
    return false;
  }
}

const configPath = () => paths.join(dataDir, CONFIG_FILE_NAME);

/**
 * 命令本身出了岔子（参数没反序列化成功、Rust 侧 panic）时的兜底。
 * 这种情况说不清请求发出去没有，按「结果不明」处理，免得盲目重试。
 * label 只写方法和路径，不含请求头和请求体。
 */
const invokeHttp = (command: "api_request" | "api_download", spec: unknown, label: string): Promise<HttpOutcome> =>
  invoke<HttpOutcome>(command, { spec }).then(
    (outcome) => {
      diag(diagOutcome(label, outcome));
      return outcome;
    },
    (error: unknown): HttpOutcome => {
      const outcome: HttpOutcome = {
        outcome: "unknown",
        message: error instanceof Error ? error.message : String(error),
        status: null,
      };
      diag(diagOutcome(label, outcome));
      return outcome;
    },
  );

/** 请求的标签：方法加路径和查询串，任务号就在查询串里。 */
const requestLabel = (request: HttpRequest): string => {
  const url = new URL(request.url);
  return `${request.method} ${url.pathname}${url.search}`;
};

/** 读剪贴板里的位图，存成 input 目录下的 PNG，返回文件路径；没有位图返回 null。 */
async function readClipboardImage(): Promise<string | null> {
  let image: Awaited<ReturnType<typeof readImage>> | null = null;
  try {
    image = await readImage();
    const { width, height } = await image.size();
    const png = await encodePng(await image.rgba(), width, height);
    const inputDir = paths.join(dataDir, "input");
    await mkdir(inputDir, { recursive: true });
    const target = paths.join(inputDir, `grsai_clipboard_${Date.now()}.png`);
    await writeFile(target, png);
    diag(`clipboard: bitmap ${width}x${height} saved to ${target}`);
    return target;
  } catch {
    diag("clipboard: no bitmap");
    return null;
  } finally {
    image?.close();
  }
}

async function readClipboard(): Promise<ClipboardSnapshot> {
  // 与源项目同序：位图、文件、文本
  const image = await readClipboardImage();
  if (image) return { kind: "image", path: image };

  const files = await invoke<string[]>("clipboard_files").catch(() => [] as string[]);
  if (files.length > 0) {
    diag(`clipboard: ${files.length} copied file(s): ${files.join("; ")}`);
    return { kind: "files", paths: files };
  }

  try {
    const text = await readText();
    if (text) {
      // 只记长度，不记内容
      diag(`clipboard: text (${text.length} chars)`);
      return { kind: "text", text };
    }
  } catch {
    // 剪贴板里没有文本
  }
  diag("clipboard: empty");
  return { kind: "empty" };
}

export const tauriPlatform: Platform = {
  isTauri: true,

  // Windows 上 Tauri 的 resource 目录就是 exe 所在目录，所以数据都落在程序目录里
  async init() {
    dataDir = await resourceDir();
  },

  get dataDir() {
    return dataDir;
  },
  paths,

  window: {
    minimize: () => getCurrentWindow().minimize(),
    toggleMaximize: () => getCurrentWindow().toggleMaximize(),
    close: () => getCurrentWindow().close(),
    destroy: () => getCurrentWindow().destroy(),
    isMaximized: () => getCurrentWindow().isMaximized(),
    setTitle: (title: string) => getCurrentWindow().setTitle(title),
    setTheme: (theme: NativeTheme | null) => getCurrentWindow().setTheme(theme),
    onResized: (listener: () => void) => {
      let unlisten: (() => void) | undefined;
      let disposed = false;
      void getCurrentWindow()
        .onResized(() => listener())
        .then((stop) => {
          if (disposed) stop();
          else unlisten = stop;
        });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
    onCloseRequested: (listener) => {
      let unlisten: (() => void) | undefined;
      let disposed = false;
      void getCurrentWindow()
        .onCloseRequested((event) => listener(event))
        .then((stop) => {
          if (disposed) stop();
          else unlisten = stop;
        });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
  },

  fs: {
    exists: (path) => exists(path),
    isFile: (path) => isType(path, "file"),
    isDir: (path) => isType(path, "dir"),
    async makeDirs(path) {
      await mkdir(path, { recursive: true });
    },
    async readDir(path) {
      return (await readDir(path)).map((entry) => entry.name).sort();
    },
    readText: (path) => readTextFile(path),
    writeText: (path, text) => writeTextFile(path, text),
    read: (path) => readFile(path),
    async write(path, bytes) {
      await writeFile(path, bytes);
    },
    copyFile: (source, dest) => copyFile(source, dest),
    rename: (from, to) => rename(from, to),
    async remove(path) {
      await remove(path, { recursive: true });
    },
    async replaceWithBackup(path, backup) {
      if (await exists(backup)) await remove(backup);
      await rename(path, backup);
    },
    async fileSize(path) {
      return (await stat(path)).size;
    },
    sha256: (path) => invoke<string>("file_sha256", { path }),
  },

  http: {
    request: (request: HttpRequest) => invokeHttp("api_request", request, requestLabel(request)),
    download: (url, destPath, timeouts) =>
      invokeHttp(
        "api_download",
        {
          url,
          headers: {},
          connectTimeoutSecs: timeouts?.connectTimeoutSecs ?? CONNECT_TIMEOUT_SECS,
          readTimeoutSecs: timeouts?.readTimeoutSecs ?? DOWNLOAD_TIMEOUT_SECS,
          destPath,
        },
        // 结果地址带签名，不记；只记落盘路径
        `download -> ${destPath}`,
      ),
    probeRemoteSha256: (url) => invoke<string | null>("api_probe_remote_sha256", { url }).catch(() => null),
    setProxy: async (config: ProxyConfig) => {
      diag(`http.setProxy -> ${formatProxySummary(config)}`);
      await invoke<void>("api_set_proxy", { config });
    },
    testProxy: async (config: ProxyConfig, targetUrl: string) =>
      invoke<HttpOutcome>("api_test_proxy", { config, targetUrl }).catch((error: unknown): HttpOutcome => ({
        outcome: "not_sent",
        message: error instanceof Error ? error.message : String(error),
      })),
  },

  configStorage: {
    // 文件在却读不了时让 readTextFile 抛错，由配置存储回落到默认值且不回写
    async read() {
      return (await exists(configPath())) ? readTextFile(configPath()) : null;
    },
    async write(text) {
      await writeTextFile(configPath(), text);
    },
  } satisfies ConfigStorage,

  async openDatabase(path) {
    // 先放一个空库文件再加载：这样插件不会去系统的应用数据目录里另建文件夹
    if (!(await exists(path))) await writeFile(path, new Uint8Array(0));
    const db = await Database.load(`sqlite:${path}`, { autoCreate: false });
    // 并发读写时等待锁释放而非立刻报 SQLITE_BUSY
    await db.execute("PRAGMA busy_timeout = 5000").catch(() => {});
    return {
      select: <T>(sql: string, params: unknown[] = []) => db.select<T[]>(sql, params),
      execute: async (sql: string, params: unknown[] = []) => ({
        rowsAffected: (await db.execute(sql, params)).rowsAffected,
      }),
    } satisfies SqlExecutor;
  },

  dialog: {
    async pickFiles(options = {}) {
      const picked = await open({
        title: options.title,
        multiple: options.multiple ?? false,
        directory: false,
        filters: options.filters,
      });
      const result = picked ? (Array.isArray(picked) ? picked : [picked]) : [];
      diag(`dialog.pickFiles -> ${result.length} file(s): ${result.join("; ")}`);
      return result;
    },
    async pickDirectory(options = {}) {
      const picked = await open({ title: options.title, directory: true, defaultPath: options.defaultPath ?? undefined });
      const result = typeof picked === "string" ? picked : null;
      diag(`dialog.pickDirectory -> ${result ?? "(cancelled)"}`);
      return result;
    },
  },

  opener: {
    // 打开本地路径的权限不在 opener 插件的默认集合里，要配一整套作用域规则；
    // 这里直接走自写的命令，它调的是插件底层的同一个函数
    openPath: async (path) => {
      diag(`open_path: ${path}`);
      await invoke<void>("open_path", { path });
      diag("open_path: handed to the system");
    },
  },

  clipboard: {
    read: readClipboard,
    async writeImage(rgba, width, height) {
      const image = await TauriImage.new(rgba, width, height);
      try {
        await writeClipboardImage(image);
        diag(`clipboard: wrote image ${width}x${height}`);
      } finally {
        await image.close();
      }
    },
  },

  dragDrop: {
    subscribe(handler) {
      let unlisten: (() => void) | undefined;
      let disposed = false;
      void getCurrentWebview()
        .onDragDropEvent(({ payload }) => {
          // Tauri 给的是物理像素，页面用的是 CSS 像素
          const ratio = window.devicePixelRatio || 1;
          // over 事件只带位置，没有路径；它来得太密，不记日志
          const paths = "paths" in payload ? payload.paths : [];
          if (payload.type === "leave") {
            diag("dragDrop leave");
            handler({ type: "leave", position: { x: -1, y: -1 }, paths: [] });
            return;
          }
          const position = { x: payload.position.x / ratio, y: payload.position.y / ratio };
          if (payload.type !== "over") {
            diag(`dragDrop ${payload.type} at ${Math.round(position.x)},${Math.round(position.y)}: ${paths.join("; ") || "(no paths)"}`);
          }
          handler({ type: payload.type, position, paths });
        })
        .then((stop) => {
          if (disposed) stop();
          else unlisten = stop;
        });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
  },

  media: {
    allow: async (mediaPaths, recursive = false) => {
      diag(`allow_paths: ${mediaPaths.length} path(s), recursive=${recursive}: ${mediaPaths.join("; ")}`);
      await invoke<void>("allow_paths", { paths: mediaPaths, recursive });
    },
    url: (path) => convertFileSrc(path),
  },

  previewWindow: {
    open: (path) => invoke<void>("open_preview_window", { path }),
    close: (returnToMain = false) => invoke<void>("close_preview_window", { returnToMain }),
    getInitialPath: () => invoke<string | null>("get_preview_path"),
    onOpen: (listener) => {
      let unlisten: (() => void) | undefined;
      let disposed = false;
      void listen<string>("preview:open", (event) => {
        if (typeof event.payload === "string" && event.payload) listener(event.payload);
      }).then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
    onClosed: (listener) => {
      let unlisten: (() => void) | undefined;
      let disposed = false;
      void listen("preview:closed", () => listener()).then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
    onRestoreInline: (listener) => {
      let unlisten: (() => void) | undefined;
      let disposed = false;
      void listen<string>("preview:restore_inline", (event) => {
        if (typeof event.payload === "string" && event.payload) listener(event.payload);
      }).then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
  },

  pose: {
    loadBodyPack: () => invoke<ArrayBuffer>("load_pose_body_pack"),
    scanPosesDir: (root) => invoke<PoseDirScanResult>("scan_poses_dir", { root }),
  },

  imageProc: {
    async resizeForUpload(path: string, maxEdge: number, saveToInput = false, options): Promise<ResizedImageResult> {
      const raw = await invoke<{
        path: string;
        dataUri: string;
        mime: string;
        byteLen: number;
        width: number;
        height: number;
        resized: boolean;
        reencoded: boolean;
      }>("resize_image_for_upload", { path, maxEdge, dataDir, saveToInput, options });
      if (saveToInput && (raw.resized || raw.reencoded) && raw.path) {
        await invoke<void>("allow_paths", { paths: [raw.path], recursive: false }).catch(() => {});
      }
      return {
        path: raw.path,
        dataUri: raw.dataUri,
        mime: raw.mime,
        byteLen: raw.byteLen,
        width: raw.width,
        height: raw.height,
        resized: raw.resized,
        reencoded: raw.reencoded,
      };
    },
  },

  localModels: {
    inspectBatch: (items: readonly LocalModelInspectRequest[]) =>
      invoke<LocalModelInspectResult[]>("model_inspect_batch", { items }),
    downloadFile: ({ id, url, destPath, zipEntry }) =>
      invoke<void>("model_download_file", {
        id,
        url,
        destPath,
        zipEntry: zipEntry ?? null,
      }),
    cancelDownload: (id: string) => invoke<boolean>("model_cancel_download", { id }),
    onProgress: (listener) => {
      let unlisten: (() => void) | undefined;
      let disposed = false;
      void listen<LocalModelDownloadProgress>("model:download-progress", (event) => {
        if (event.payload) listener(event.payload);
      }).then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
  },

  extract: {
    listGpuAdapters: () => invoke<GpuAdapterInfo[]>("list_gpu_adapters").catch(() => []),
    async extractDepth(params) {
      const res = await invoke<DepthExtractResult>("extract_depth", {
        ...params,
        dataDir,
      });
      if (res.imagePath) {
        await invoke<void>("allow_paths", { paths: [res.imagePath], recursive: false }).catch(() => {});
      }
      return res;
    },
    extractPose2D: (params) => invoke<Pose2DExtractResult>("extract_pose2d", { ...params, dataDir }),
    extractPose3D: (params) => invoke<Pose3DExtractResult>("extract_pose3d", { ...params, dataDir }),
    unloadSessions: () => invoke<void>("unload_inference_sessions"),
    async saveDatedImage(kind: string, bytes: Uint8Array, ext: string): Promise<string> {
      const savedPath = await invoke<string>("save_dated_extract_image", {
        dataDir,
        kind,
        bytes: Array.from(bytes),
        ext,
      });
      await invoke<void>("allow_paths", { paths: [savedPath], recursive: false }).catch(() => {});
      return savedPath;
    },
  },
};
