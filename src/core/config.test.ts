import { describe, expect, it, vi } from "vitest";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG,
  createConfigStore,
  packSectionedConfig,
  serializeConfig,
  type ConfigStorage,
} from "./config";
import { DEFAULT_POSE_CONFIG } from "./poseConfig";

/** 内存里的配置文件，行为和真实文件一致：没写过就是不存在。 */
function memoryStorage(initial?: string) {
  let text: string | null = initial ?? null;
  const storage: ConfigStorage = {
    read: () => text,
    write: (next) => {
      text = next;
    },
  };
  return {
    storage,
    get text() {
      return text;
    },
  };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** 重写版新增的配置键，源项目的配置文件里没有。 */
const REWRITE_ONLY_KEYS = [
  "grsai_site_url",
  "submit_concurrency",
  "accent_color",
  "preview_mode",
  "comic_custom_chat_base_url",
  "comic_custom_chat_endpoint",
  "comic_custom_chat_api_key",
  "comic_custom_chat_model",
  "comic_custom_chat_body",
  "pose_watermark_area_ratio",
  "pose_label_area_ratio",
  "image_resize_upload_max_edge",
  "image_resize_on_upload",
  "image_upload_opaque_format",
  "image_upload_transparent_format",
  "image_upload_jpeg_quality",
  "image_upload_webp_quality",
  "image_upload_compress_threshold_value",
  "image_upload_compress_threshold_unit",
  "image_resize_extract_max_edge",
  "image_resize_on_extract",
  "image_resize_save_to_input",
  "timeout_connect_secs",
  "timeout_submit_secs",
  "timeout_result_secs",
  "timeout_download_secs",
  "timeout_chat_secs",
  "timeout_site_secs",
  "proxy_enabled",
  "proxy_all",
  "proxy_for_grsai_api",
  "proxy_for_grsai_site",
  "proxy_for_custom_llm",
  "proxy_for_models",
  "proxy_protocol",
  "proxy_host",
  "proxy_port",
  "proxy_username",
  "proxy_password",
  "hf_mirror_url",
  "extract_depth_model",
  "extract_pose2d_model",
  "extract_pose3d_model",
  "extract_detector_model",
  "extract_execution_provider",
  "extract_gpu_device_id",
  "extract_save_to_input",
];

describe("config defaults", () => {
  it("has the 42 keys of the source project plus the ones the rewrite adds", () => {
    expect(Object.keys(DEFAULT_CONFIG)).toHaveLength(42 + REWRITE_ONLY_KEYS.length);
    expect(Object.keys(DEFAULT_CONFIG).filter((key) => !REWRITE_ONLY_KEYS.includes(key))).toHaveLength(42);
    expect(DEFAULT_CONFIG.submit_concurrency).toBe(3);
    expect(DEFAULT_CONFIG.accent_color).toBe("#0078D4");
    expect(DEFAULT_CONFIG.api_base_url).toBe("https://grsai.dakka.com.cn");
    expect(DEFAULT_CONFIG.output_folder).toBe("./output");
    expect(DEFAULT_CONFIG.last_model).toBe("nano-banana-2-lite");
    expect(DEFAULT_CONFIG.last_tab).toBe("banana_pro");
    expect(DEFAULT_CONFIG.theme).toBe("auto");
    expect(DEFAULT_CONFIG.language).toBe("en");
    expect(DEFAULT_CONFIG.max_retries).toBe(5);
    expect(DEFAULT_CONFIG.comic_parallel_tasks).toBe(2);
    expect(DEFAULT_CONFIG.video_parallel_tasks).toBe(1);
    expect(DEFAULT_CONFIG.history_items_per_page).toBe(5);
    expect(DEFAULT_CONFIG.video_frames_mode).toBe(false);
  });

  it("serializes as sectioned v2 JSON with 4-space indentation", () => {
    const store = createConfigStore(memoryStorage().storage);
    const text = serializeConfig(store.data);
    expect(text).toContain('"config_version": 2');
    expect(text).toContain('\n    "settings": {\n        "api_base_url": "https://grsai.dakka.com.cn",');
    expect(JSON.parse(text)).toEqual(packSectionedConfig(DEFAULT_CONFIG, DEFAULT_POSE_CONFIG));
  });
});

describe("config store", () => {
  it("writes the defaults on first launch", async () => {
    const file = memoryStorage();
    const store = createConfigStore(file.storage);
    await store.load();
    expect(file.text).toBe(serializeConfig(DEFAULT_CONFIG, DEFAULT_POSE_CONFIG));
  });

  it("silently migrates legacy v1 flat config to v2 sectioned JSON and upgrades prompt font", async () => {
    const file = memoryStorage(
      JSON.stringify({
        theme: "dark",
        text_font_family: "Arial",
        last_model_tab_banana_pro: "nano-banana-pro",
      }),
    );
    const store = createConfigStore(file.storage);
    await store.load();
    expect(store.get("theme", "auto")).toBe("dark");
    expect(store.get("max_retries", 0)).toBe(5);
    expect(store.get("last_model_tab_banana_pro", "")).toBe("nano-banana-pro");
    expect(store.get("text_font_family", "")).toBe("JetBrainsMapleMono");
    // 检测到旧版扁平结构时自动静默重构为 v2 分块格式并落盘
    const saved = JSON.parse(file.text ?? "{}");
    expect(saved.config_version).toBe(CONFIG_SCHEMA_VERSION);
    expect(saved.settings.theme).toBe("dark");
    expect(saved.settings.text_font_family).toBe("JetBrainsMapleMono");
    expect(saved.image.last_model_tab_banana_pro).toBe("nano-banana-pro");
    expect(saved.pose.exportWidth).toBe(1920);
    expect(saved.pose.exportHeight).toBe(1080);
  });

  it("does not rewrite an already v2 sectioned config on load and keeps user-chosen font", async () => {
    const v2Text = JSON.stringify({
      config_version: 2,
      settings: { theme: "dark", text_font_family: "KaiTi" },
      image: { last_model_tab_banana_pro: "nano-banana-pro" },
      video: {},
      comic: {},
      pose: { exportWidth: 1440, exportHeight: 1080 },
    });
    const file = memoryStorage(v2Text);
    const store = createConfigStore(file.storage);
    await store.load();
    expect(store.get("theme", "auto")).toBe("dark");
    expect(store.get("text_font_family", "")).toBe("KaiTi");
    expect(store.getPoseConfig().exportWidth).toBe(1440);
    // 已是 v2 时只读入，不改写文件
    expect(file.text).toBe(v2Text);
  });

  it("falls back to defaults on a corrupted file and leaves the file untouched", async () => {
    for (const broken of ["{ not json", "[1, 2]", '"a string"']) {
      const file = memoryStorage(broken);
      const onError = vi.fn();
      const store = createConfigStore(file.storage, { onError });
      await store.load();
      expect(store.get("theme", "auto")).toBe("auto");
      expect(file.text).toBe(broken);
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it("falls back to defaults without writing when the file cannot be read", async () => {
    const onError = vi.fn();
    const write = vi.fn();
    const store = createConfigStore(
      {
        read: () => {
          throw new Error("locked");
        },
        write,
      },
      { onError },
    );
    await store.load();
    expect(store.get("language", "en")).toBe("en");
    expect(write).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("returns the fallback only when the key is missing", () => {
    const store = createConfigStore(memoryStorage().storage);
    expect(store.get("api_key")).toBe("");
    expect(store.get("last_model_tab_gpt_image", "gpt-image-2")).toBe("gpt-image-2");
    store.set("last_model_tab_gpt_image", "gpt-image-2-vip");
    expect(store.get("last_model_tab_gpt_image", "")).toBe("gpt-image-2-vip");
  });

  it("notifies subscribers on set and load, and stops after unsubscribing", async () => {
    const file = memoryStorage();
    const store = createConfigStore(file.storage);
    const seen: string[] = [];
    const unsubscribe = store.subscribe(() => seen.push(store.get("theme", "auto")));
    store.set("theme", "dark");
    expect(seen).toEqual(["dark"]);
    // 等落盘完成，重新读入时拿到的才是同样的值
    await store.save();
    await store.load();
    expect(seen).toEqual(["dark", "dark"]);
    unsubscribe();
    store.set("theme", "light");
    expect(seen).toEqual(["dark", "dark"]);
  });

  it("coalesces rapid sets and writes them in order", async () => {
    const writes: string[] = [];
    const releases: Array<() => void> = [];
    const storage: ConfigStorage = {
      read: () => null,
      write: (text) =>
        new Promise<void>((resolve) => {
          writes.push(text);
          releases.push(resolve);
        }),
    };
    const store = createConfigStore(storage);

    store.set("theme", "dark");
    store.set("theme", "light");
    store.set("theme", "auto");
    await tick();
    // 第一次写还没完成，后两次只记为待写
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]).settings.theme).toBe("dark");

    releases[0]();
    await tick();
    expect(writes).toHaveLength(2);
    expect(JSON.parse(writes[1]).settings.theme).toBe("auto");

    releases[1]();
    await tick();
    expect(writes).toHaveLength(2);
  });

  it("flush waits for queued writes without writing again", async () => {
    const writes: string[] = [];
    const releases: Array<() => void> = [];
    const storage: ConfigStorage = {
      read: () => null,
      write: (text) =>
        new Promise<void>((resolve) => {
          writes.push(text);
          releases.push(resolve);
        }),
    };
    const store = createConfigStore(storage);

    // 没有在写的直接完成，不碰存储
    await store.flush();
    expect(writes).toHaveLength(0);

    store.set("theme", "dark");
    store.set("theme", "light");
    let flushed = false;
    const flushing = store.flush().then(() => {
      flushed = true;
    });
    await tick();
    // 第二笔还排在后面，这时还不能算写完
    releases[0]();
    await tick();
    expect(flushed).toBe(false);
    expect(writes).toHaveLength(2);
    releases[1]();
    await flushing;
    expect(flushed).toBe(true);
    expect(JSON.parse(writes[1]).settings.theme).toBe("light");
  });

  it("reports a failed write instead of throwing", async () => {
    const onError = vi.fn();
    const store = createConfigStore(
      {
        read: () => null,
        write: () => Promise.reject(new Error("disk full")),
      },
      { onError },
    );
    await expect(store.load()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
