import { describe, expect, it } from "vitest";
import type { ConfigValue } from "../core/config";
import { DEFAULT_CONFIG } from "../core/config";
import {
  ACCENT_PALETTE_IDS,
  EXTRACTION_RUNTIME_KEYS,
  FONT_FAMILIES,
  FONT_SIZE_RANGE,
  accentPaletteHasSearch,
  clampDecimalToRange,
  clampToRange,
  compressThresholdToBytes,
  detectAccentPalette,
  effectiveGpuDeviceId,
  extractionRuntimeChanged,
  filterAccentSwatches,
  getAccentPaletteEntries,
  normalizeCompressThresholdUnit,
  normalizeOpaqueFormat,
  normalizeTransparentFormat,
  parseDecimalInput,
  parseDigits,
  readFontFamily,
  readNumber,
  readSettings,
  readText,
  settingsToSave,
  type SettingsDraft,
  type SettingsReader,
} from "./settingsView";

/** 与 cfg.get 一致的假存储：键在就给原值，缺键才给默认值。 */
function storeOf(data: Record<string, unknown>): SettingsReader {
  return {
    get: (key, fallback) => (Object.prototype.hasOwnProperty.call(data, key) ? (data[key] as ConfigValue | null) : fallback),
  };
}

describe("extraction runtime keys", () => {
  it("releases inference sessions only when an extraction model or device changed", () => {
    const draft = { ...DEFAULT_CONFIG } as unknown as SettingsDraft;
    const previous = (key: (typeof EXTRACTION_RUNTIME_KEYS)[number]) => DEFAULT_CONFIG[key];
    expect(extractionRuntimeChanged(draft, previous)).toBe(false);
    expect(extractionRuntimeChanged({ ...draft, extract_pose2d_model: "sapiens2-pose-0.4b" }, previous)).toBe(true);
    expect(extractionRuntimeChanged({ ...draft, extract_gpu_device_id: (draft.extract_gpu_device_id ?? 0) + 1 }, previous)).toBe(true);
    // 与推理会话无关的设置改了不释放
    expect(extractionRuntimeChanged({ ...draft, text_font_size: 99, output_folder: "D:/out" }, previous)).toBe(false);
    // 名单里的键都必须是真实存在的提取类配置键
    for (const key of EXTRACTION_RUNTIME_KEYS) {
      expect(key in DEFAULT_CONFIG).toBe(true);
    }
  });
});

describe("clampToRange", () => {
  it.each([
    [5, 5],
    [0, 0],
    [100, 100],
    [150, 100],
    [-3, 0],
    [12.9, 12],
    [3.0, 3],
  ])("把 %s 规整成 %s（区间 0 到 100）", (value, expected) => {
    expect(clampToRange(value, { min: 0, max: 100 })).toBe(expected);
  });

  it("区间从 1 起时，0 和负数都落到下限", () => {
    expect(clampToRange(0, { min: 1, max: 10 })).toBe(1);
    expect(clampToRange(-3.5, { min: 1, max: 10 })).toBe(1);
  });
});

describe("clampDecimalToRange & parseDecimalInput", () => {
  it("supports decimal font sizes in range 1..72", () => {
    expect(FONT_SIZE_RANGE).toEqual({ min: 1, max: 72 });
    expect(clampDecimalToRange(9.5, FONT_SIZE_RANGE)).toBe(9.5);
    expect(clampDecimalToRange(0.2, FONT_SIZE_RANGE)).toBe(1);
    expect(clampDecimalToRange(99.9, FONT_SIZE_RANGE)).toBe(72);
    expect(clampDecimalToRange(10.256, FONT_SIZE_RANGE)).toBe(10.26);
    expect(parseDecimalInput("9.5")).toBe(9.5);
    expect(parseDecimalInput(" 12 ")).toBe(12);
    expect(parseDecimalInput("abc")).toBeNull();
    expect(parseDecimalInput("-3")).toBeNull();
  });
});

describe("readNumber", () => {
  it("数值原样给出，越界的也不动", () => {
    expect(readNumber(150, 5)).toBe(150);
    expect(readNumber(9.5, 5)).toBe(9.5);
  });

  it.each(["12", null, undefined, true, Number.NaN, Number.POSITIVE_INFINITY])("存的是 %s 时回落到默认值", (value) => {
    expect(readNumber(value, 5)).toBe(5);
  });
});

describe("readText", () => {
  it("字符串原样给出，连首尾空白一起保留", () => {
    expect(readText("  a  ", "x")).toBe("  a  ");
  });

  it.each([null, 5, true])("存的是 %s 时回落到默认值", (value) => {
    expect(readText(value, "x")).toBe("x");
  });
});

describe("readFontFamily", () => {
  it("列表里的字体保持不变", () => {
    for (const family of FONT_FAMILIES) expect(readFontFamily(family)).toBe(family);
  });

  it.each(["Segoe UI", "arial", "", 123, null])("存的是 %s 时落在第一项 JetBrainsMapleMono", (value) => {
    expect(readFontFamily(value)).toBe("JetBrainsMapleMono");
  });
});

describe("parseDigits", () => {
  it.each([
    ["12", 12],
    ["007", 7],
    ["0", 0],
  ])("%s 解析成 %s", (text, expected) => {
    expect(parseDigits(text)).toBe(expected);
  });

  it.each(["", undefined, "12a", "-3", "1.5", " 12", "１２"])("%s 不认", (text) => {
    expect(parseDigits(text)).toBeNull();
  });
});

describe("readSettings", () => {
  it("配置是空的时候每一项都是默认值", () => {
    expect(readSettings(storeOf({}))).toEqual({
      language: DEFAULT_CONFIG.language,
      theme: DEFAULT_CONFIG.theme,
      accent_color: DEFAULT_CONFIG.accent_color.toLowerCase(),
      preview_mode: DEFAULT_CONFIG.preview_mode,
      output_folder: DEFAULT_CONFIG.output_folder,
      api_base_url: DEFAULT_CONFIG.api_base_url,
      api_key: DEFAULT_CONFIG.api_key,
      grsai_site_url: DEFAULT_CONFIG.grsai_site_url,
      max_retries: DEFAULT_CONFIG.max_retries,
      submit_concurrency: DEFAULT_CONFIG.submit_concurrency,
      vip_moderation_auto_retry: DEFAULT_CONFIG.vip_moderation_auto_retry,
      history_items_per_page: DEFAULT_CONFIG.history_items_per_page,
      text_format_enabled: DEFAULT_CONFIG.text_format_enabled,
      text_font_size: DEFAULT_CONFIG.text_font_size,
      text_font_family: DEFAULT_CONFIG.text_font_family,
      text_auto_wrap: DEFAULT_CONFIG.text_auto_wrap,
      pose_watermark_area_ratio: DEFAULT_CONFIG.pose_watermark_area_ratio,
      pose_label_area_ratio: DEFAULT_CONFIG.pose_label_area_ratio,
      image_resize_upload_max_edge: DEFAULT_CONFIG.image_resize_upload_max_edge,
      image_resize_on_upload: DEFAULT_CONFIG.image_resize_on_upload,
      image_upload_opaque_format: DEFAULT_CONFIG.image_upload_opaque_format,
      image_upload_transparent_format: DEFAULT_CONFIG.image_upload_transparent_format,
      image_upload_jpeg_quality: DEFAULT_CONFIG.image_upload_jpeg_quality,
      image_upload_webp_quality: DEFAULT_CONFIG.image_upload_webp_quality,
      image_upload_compress_threshold_value: DEFAULT_CONFIG.image_upload_compress_threshold_value,
      image_upload_compress_threshold_unit: DEFAULT_CONFIG.image_upload_compress_threshold_unit,
      image_resize_extract_max_edge: DEFAULT_CONFIG.image_resize_extract_max_edge,
      image_resize_on_extract: DEFAULT_CONFIG.image_resize_on_extract,
      image_resize_save_to_input: DEFAULT_CONFIG.image_resize_save_to_input,
      timeout_connect_secs: DEFAULT_CONFIG.timeout_connect_secs,
      timeout_submit_secs: DEFAULT_CONFIG.timeout_submit_secs,
      timeout_result_secs: DEFAULT_CONFIG.timeout_result_secs,
      timeout_download_secs: DEFAULT_CONFIG.timeout_download_secs,
      timeout_chat_secs: DEFAULT_CONFIG.timeout_chat_secs,
      timeout_site_secs: DEFAULT_CONFIG.timeout_site_secs,
      proxy_enabled: DEFAULT_CONFIG.proxy_enabled,
      proxy_all: DEFAULT_CONFIG.proxy_all,
      proxy_for_grsai_api: DEFAULT_CONFIG.proxy_for_grsai_api,
      proxy_for_grsai_site: DEFAULT_CONFIG.proxy_for_grsai_site,
      proxy_for_custom_llm: DEFAULT_CONFIG.proxy_for_custom_llm,
      proxy_for_models: DEFAULT_CONFIG.proxy_for_models,
      proxy_protocol: DEFAULT_CONFIG.proxy_protocol,
      proxy_host: DEFAULT_CONFIG.proxy_host,
      proxy_port: DEFAULT_CONFIG.proxy_port,
      proxy_username: DEFAULT_CONFIG.proxy_username,
      proxy_password: DEFAULT_CONFIG.proxy_password,
      hf_mirror_url: DEFAULT_CONFIG.hf_mirror_url,
      extract_depth_model: DEFAULT_CONFIG.extract_depth_model,
      extract_pose2d_model: DEFAULT_CONFIG.extract_pose2d_model,
      extract_pose3d_model: DEFAULT_CONFIG.extract_pose3d_model,
      extract_detector_model: DEFAULT_CONFIG.extract_detector_model,
      extract_execution_provider: DEFAULT_CONFIG.extract_execution_provider,
      extract_gpu_device_id: DEFAULT_CONFIG.extract_gpu_device_id,
      extract_save_to_input: DEFAULT_CONFIG.extract_save_to_input,
      comic_custom_chat_base_url: DEFAULT_CONFIG.comic_custom_chat_base_url,
      comic_custom_chat_endpoint: DEFAULT_CONFIG.comic_custom_chat_endpoint,
      comic_custom_chat_api_key: DEFAULT_CONFIG.comic_custom_chat_api_key,
      comic_custom_chat_model: DEFAULT_CONFIG.comic_custom_chat_model,
      comic_custom_chat_body: DEFAULT_CONFIG.comic_custom_chat_body,
    });
  });

  it("所有设置页字段（含语言、主题、主题色、预览方式、输出文件夹）统一进草稿", () => {
    const draft = readSettings(
      storeOf({
        language: "zh",
        theme: "dark",
        accent_color: "#FF00AA",
        preview_mode: "system",
        output_folder: "D:/out",
      }),
    );
    expect(draft.language).toBe("zh");
    expect(draft.theme).toBe("dark");
    expect(draft.accent_color).toBe("#ff00aa");
    expect(draft.preview_mode).toBe("system");
    expect(draft.output_folder).toBe("D:/out");
  });

  it("数值位存了字符串或 null 时回落到默认值，不让整页打不开", () => {
    const draft = readSettings(storeOf({ max_retries: "12", text_font_size: null, history_items_per_page: "5" }));
    expect(draft.max_retries).toBe(DEFAULT_CONFIG.max_retries);
    expect(draft.text_font_size).toBe(DEFAULT_CONFIG.text_font_size);
    expect(draft.history_items_per_page).toBe(DEFAULT_CONFIG.history_items_per_page);
  });

  it("字体不在下拉框列表里时显示第一项", () => {
    expect(readSettings(storeOf({ text_font_family: "Segoe UI" })).text_font_family).toBe("JetBrainsMapleMono");
    expect(readSettings(storeOf({ text_font_family: "KaiTi" })).text_font_family).toBe("KaiTi");
  });
});

describe("effectiveGpuDeviceId", () => {
  it("keeps indices still in the list and sends stale ones back to auto", () => {
    const adapters = [{ index: 0 }, { index: 1 }];
    expect(effectiveGpuDeviceId(1, adapters)).toBe(1);
    expect(effectiveGpuDeviceId(0, adapters)).toBe(0);
    expect(effectiveGpuDeviceId(-1, adapters)).toBe(-1);
    // 旧配置里的 2 号是列表去重后已合并掉的核显别名
    expect(effectiveGpuDeviceId(2, adapters)).toBe(-1);
  });

  it("leaves the stored value alone until the adapter list has loaded", () => {
    expect(effectiveGpuDeviceId(2, [])).toBe(2);
    expect(effectiveGpuDeviceId(-1, [])).toBe(-1);
  });
});

describe("settingsToSave", () => {
  const touched: SettingsDraft = {
    language: "zh",
    theme: "dark",
    accent_color: "#0078D4",
    preview_mode: "system",
    output_folder: "  D:/custom-out  ",
    api_base_url: "  https://example.invalid/base  ",
    api_key: "  probe  ",
    grsai_site_url: "  https://grsai.com/  ",
    max_retries: 150,
    submit_concurrency: 0,
    vip_moderation_auto_retry: true,
    history_items_per_page: 0,
    text_format_enabled: false,
    text_font_size: 9.5,
    text_font_family: "KaiTi",
    text_auto_wrap: false,
    pose_watermark_area_ratio: 0.02555,
    pose_label_area_ratio: 0,
    image_resize_upload_max_edge: 99999,
    image_resize_on_upload: false,
    image_upload_opaque_format: "webp",
    image_upload_transparent_format: "webp",
    image_upload_jpeg_quality: 120,
    image_upload_webp_quality: 0,
    image_upload_compress_threshold_value: 2.5,
    image_upload_compress_threshold_unit: "KB",
    image_resize_extract_max_edge: 100,
    image_resize_on_extract: true,
    image_resize_save_to_input: true,
    timeout_connect_secs: 999,
    timeout_submit_secs: 1,
    timeout_result_secs: 500,
    timeout_download_secs: 10,
    timeout_chat_secs: 900,
    timeout_site_secs: 2,
    proxy_enabled: true,
    proxy_all: false,
    proxy_for_grsai_api: true,
    proxy_for_grsai_site: false,
    proxy_for_custom_llm: false,
    proxy_for_models: true,
    proxy_protocol: "SOCKS5H",
    proxy_host: "  http://127.0.0.1/  ",
    proxy_port: 99999,
    proxy_username: "  alice  ",
    proxy_password: "p@ss",
    hf_mirror_url: "  https://hf-mirror.com  ",
    extract_depth_model: "depth-anything-v2-base",
    extract_pose2d_model: "yolo11s-pose",
    extract_pose3d_model: "rtmw3d-x",
    extract_detector_model: "yolox-l",
    extract_execution_provider: "cpu",
    extract_gpu_device_id: 1,
    extract_save_to_input: true,
    comic_custom_chat_base_url: "  https://api.example.invalid/v1  ",
    comic_custom_chat_endpoint: "  /chat/completions  ",
    comic_custom_chat_api_key: "  k-test  ",
    comic_custom_chat_model: "  gpt-4o  ",
    comic_custom_chat_body: '  {"temperature":0.7}  ',
  };

  it("文本去掉首尾空白，整数钳到区间，字号保留小数并钳在 1..72", () => {
    expect(settingsToSave(touched)).toEqual({
      language: "zh",
      theme: "dark",
      accent_color: "#0078d4",
      preview_mode: "system",
      output_folder: "D:/custom-out",
      api_base_url: "https://example.invalid/base",
      api_key: "probe",
      grsai_site_url: "https://grsai.com/",
      max_retries: 100,
      submit_concurrency: 1,
      vip_moderation_auto_retry: true,
      history_items_per_page: 1,
      text_format_enabled: false,
      text_font_size: 9.5,
      text_font_family: "KaiTi",
      text_auto_wrap: false,
      pose_watermark_area_ratio: 0.0256,
      pose_label_area_ratio: 0.0001,
      image_resize_upload_max_edge: 16384,
      image_resize_on_upload: false,
      image_upload_opaque_format: "webp",
      image_upload_transparent_format: "webp",
      image_upload_jpeg_quality: 100,
      image_upload_webp_quality: 1,
      image_upload_compress_threshold_value: 2.5,
      image_upload_compress_threshold_unit: "KB",
      image_resize_extract_max_edge: 256,
      image_resize_on_extract: true,
      image_resize_save_to_input: true,
      timeout_connect_secs: 180,
      timeout_submit_secs: 15,
      timeout_result_secs: 180,
      timeout_download_secs: 15,
      timeout_chat_secs: 600,
      timeout_site_secs: 5,
      proxy_enabled: true,
      proxy_all: false,
      proxy_for_grsai_api: true,
      proxy_for_grsai_site: false,
      proxy_for_custom_llm: false,
      proxy_for_models: true,
      proxy_protocol: "socks5h",
      proxy_host: "127.0.0.1",
      proxy_port: 65535,
      proxy_username: "alice",
      proxy_password: "p@ss",
      hf_mirror_url: "https://hf-mirror.com",
      extract_depth_model: "depth-anything-v2-base",
      extract_pose2d_model: "yolo11s-pose",
      extract_pose3d_model: "rtmw3d-x",
      extract_detector_model: "yolox-l",
      extract_execution_provider: "cpu",
      extract_gpu_device_id: 1,
      extract_save_to_input: true,
      comic_custom_chat_base_url: "https://api.example.invalid/v1",
      comic_custom_chat_endpoint: "/chat/completions",
      comic_custom_chat_api_key: "k-test",
      comic_custom_chat_model: "gpt-4o",
      comic_custom_chat_body: '{"temperature":0.7}',
    });
  });

  it("没改过的草稿保存后原样写回，不改动任何值", () => {
    const draft = readSettings(storeOf({}));
    expect(settingsToSave(draft)).toEqual(draft);
  });

  it("字号越界时钳到 1..72，字体非法时落到第一项，面积占比钳到 (0, 1) 四位小数", () => {
    expect(settingsToSave({ ...touched, text_font_size: 0.2 }).text_font_size).toBe(1);
    expect(settingsToSave({ ...touched, text_font_size: 120.5 }).text_font_size).toBe(72);
    expect(settingsToSave({ ...touched, text_font_family: "Segoe UI" }).text_font_family).toBe("JetBrainsMapleMono");
    expect(settingsToSave({ ...touched, pose_watermark_area_ratio: 1 }).pose_watermark_area_ratio).toBe(0.9999);
    expect(settingsToSave({ ...touched, pose_label_area_ratio: -0.2 }).pose_label_area_ratio).toBe(0.0001);
  });
});

describe("accent palettes", () => {
  it("exposes classic plus all 7 built-in palettes including Jmol Easter eggs", () => {
    expect(ACCENT_PALETTE_IDS).toEqual([
      "classic",
      "Tableau10",
      "Tableau20",
      "Rainbow_type1",
      "Rainbow_type2",
      "CSS_148_colors",
      "Jmol_elements",
      "Jmol_aminos",
    ]);
    expect(getAccentPaletteEntries("classic")).toHaveLength(16);
    expect(getAccentPaletteEntries("Jmol_elements")).toHaveLength(109);
    expect(getAccentPaletteEntries("Jmol_aminos")).toHaveLength(20);
  });

  it("enables search for CSS and Jmol palettes and filters by name or HEX", () => {
    expect(accentPaletteHasSearch("classic")).toBe(false);
    expect(accentPaletteHasSearch("Tableau20")).toBe(false);
    expect(accentPaletteHasSearch("CSS_148_colors")).toBe(true);
    expect(accentPaletteHasSearch("Jmol_elements")).toBe(true);
    expect(accentPaletteHasSearch("Jmol_aminos")).toBe(true);

    const elements = getAccentPaletteEntries("Jmol_elements");
    expect(filterAccentSwatches(elements, "gold")).toEqual([{ name: "Gold", hex: "#ffd123" }]);
    expect(filterAccentSwatches(elements, "#eb0026")).toEqual([{ name: "Meitnerium", hex: "#eb0026" }]);

    const aminos = getAccentPaletteEntries("Jmol_aminos");
    expect(filterAccentSwatches(aminos, "aspartic")).toEqual([{ name: "Aspartic_acid", hex: "#e60a0a" }]);
  });

  it("detects which palette an accent color belongs to and falls back for custom colors", () => {
    expect(detectAccentPalette("#0078D4")).toEqual({
      paletteId: "classic",
      match: { name: "#0078D4", hex: "#0078d4" },
    });
    expect(detectAccentPalette("#FFD123")).toEqual({
      paletteId: "Jmol_elements",
      match: { name: "Gold", hex: "#ffd123" },
    });
    expect(detectAccentPalette("#B45AB4")).toEqual({
      paletteId: "Jmol_aminos",
      match: { name: "Tryptophan", hex: "#b45ab4" },
    });
    expect(detectAccentPalette("#123456")).toEqual({
      paletteId: "classic",
      match: null,
    });
  });
});

describe("upload image format & threshold helpers", () => {
  it("normalizes opaque/transparent formats and threshold units with safe fallbacks", () => {
    expect(normalizeOpaqueFormat("jpg")).toBe("jpeg");
    expect(normalizeOpaqueFormat("WEBP")).toBe("webp");
    expect(normalizeOpaqueFormat("invalid")).toBe("webp");

    expect(normalizeTransparentFormat("webp")).toBe("webp");
    expect(normalizeTransparentFormat("original")).toBe("original");
    expect(normalizeTransparentFormat("unknown")).toBe("webp");

    expect(normalizeCompressThresholdUnit("kb")).toBe("KB");
    expect(normalizeCompressThresholdUnit("mb")).toBe("MB");
    expect(normalizeCompressThresholdUnit("GB")).toBe("MB");

    expect(compressThresholdToBytes(0, "MB")).toBe(0);
    expect(compressThresholdToBytes(512, "KB")).toBe(512 * 1024);
    expect(compressThresholdToBytes(1.5, "MB")).toBe(Math.round(1.5 * 1024 * 1024));
  });
});
