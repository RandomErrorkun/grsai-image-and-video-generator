/**
 * 设置页的纯逻辑。
 * 所有设置项（语言、主题、主题色、预览方式、输出目录、重试/并发、提示词字体/字号、API、官网、第三方 LLM）
 * 均先在草稿中修改，只有点击「保存设置」后才统一写入 grsai_config.json 并生效，防止误改。
 */
import { normalizeThemeMode } from "../app/navigation";
import { DEFAULT_CONFIG, type AppConfig, type ConfigValue } from "../core/config";
import { normalizeExecutionProvider, normalizeModelSelection } from "../core/localModels";
import { clampOpenUnitRatio } from "../core/poseConfig";
import { PALETTE_NAMES, POSE_PALETTES, type BuiltinPaletteName } from "../core/posePalettes";
import { PROXY_PORT_MAX, PROXY_PORT_MIN, normalizeProxyHost, normalizeProxyPort, normalizeProxyProtocol } from "../core/proxy";
import { normalizeLanguage } from "../i18n";
import { normalizePreviewMode } from "../state/preview";
import { ACCENT_PALETTE, normalizeAccentColor } from "../theme";

/** 字体下拉框的选项：首位为内嵌私有等宽字体 JetBrainsMapleMono，其余与源项目一致。 */
export const FONT_FAMILIES = [
  "JetBrainsMapleMono",
  "Arial",
  "Courier New",
  "Times New Roman",
  "Verdana",
  "Georgia",
  "SimSun",
  "SimHei",
  "KaiTi",
] as const;

export interface NumberRange {
  readonly min: number;
  readonly max: number;
}

/** 数值字段的区间。字号支持 1~72（含小数）。 */
export const MAX_RETRIES_RANGE: NumberRange = { min: 0, max: 100 };
export const SUBMIT_CONCURRENCY_RANGE: NumberRange = { min: 1, max: 10 };
export const HISTORY_ITEMS_RANGE: NumberRange = { min: 1, max: 100 };
export const FONT_SIZE_RANGE: NumberRange = { min: 1, max: 72 };
export const UPLOAD_MAX_EDGE_RANGE: NumberRange = { min: 256, max: 16384 };
export const EXTRACT_MAX_EDGE_RANGE: NumberRange = { min: 256, max: 8192 };
export const IMAGE_QUALITY_RANGE: NumberRange = { min: 1, max: 100 };
export const COMPRESS_THRESHOLD_RANGE: NumberRange = { min: 0, max: 102400 };
export const PROXY_PORT_RANGE: NumberRange = { min: PROXY_PORT_MIN, max: PROXY_PORT_MAX };
export const TIMEOUT_CONNECT_RANGE: NumberRange = { min: 5, max: 180 };
export const TIMEOUT_SUBMIT_RANGE: NumberRange = { min: 15, max: 600 };
export const TIMEOUT_RESULT_RANGE: NumberRange = { min: 5, max: 180 };
export const TIMEOUT_DOWNLOAD_RANGE: NumberRange = { min: 15, max: 600 };
export const TIMEOUT_CHAT_RANGE: NumberRange = { min: 15, max: 600 };
export const TIMEOUT_SITE_RANGE: NumberRange = { min: 5, max: 120 };

export const UPLOAD_OPAQUE_FORMATS = ["jpeg", "webp", "png", "original"] as const;
export type UploadOpaqueFormat = (typeof UPLOAD_OPAQUE_FORMATS)[number];

export const UPLOAD_TRANSPARENT_FORMATS = ["png", "webp", "original", "jpeg"] as const;
export type UploadTransparentFormat = (typeof UPLOAD_TRANSPARENT_FORMATS)[number];

export const COMPRESS_THRESHOLD_UNITS = ["KB", "MB"] as const;
export type CompressThresholdUnit = (typeof COMPRESS_THRESHOLD_UNITS)[number];

export function normalizeOpaqueFormat(value: unknown): UploadOpaqueFormat {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "jpg") return "jpeg";
    if ((UPLOAD_OPAQUE_FORMATS as readonly string[]).includes(lower)) {
      return lower as UploadOpaqueFormat;
    }
  }
  return DEFAULT_CONFIG.image_upload_opaque_format;
}

export function normalizeTransparentFormat(value: unknown): UploadTransparentFormat {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "jpg") return "jpeg";
    if ((UPLOAD_TRANSPARENT_FORMATS as readonly string[]).includes(lower)) {
      return lower as UploadTransparentFormat;
    }
  }
  return DEFAULT_CONFIG.image_upload_transparent_format;
}

export function normalizeCompressThresholdUnit(value: unknown): CompressThresholdUnit {
  if (typeof value === "string") {
    const upper = value.trim().toUpperCase();
    if (upper === "KB" || upper === "MB") return upper;
  }
  return DEFAULT_CONFIG.image_upload_compress_threshold_unit;
}

/** 把「阈值数值 + 单位 (KB/MB)」换算成字节数（0 表示始终触发转换）。 */
export function compressThresholdToBytes(value: number, unit: CompressThresholdUnit): number {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  const factor = unit === "MB" ? 1024 * 1024 : 1024;
  return Math.max(0, Math.round(safe * factor));
}

/** 设置页草稿覆盖的全部配置键；点击「保存设置」时统一写入 grsai_config.json。 */
export type SettingsDraft = Pick<
  AppConfig,
  | "language"
  | "theme"
  | "accent_color"
  | "preview_mode"
  | "output_folder"
  | "api_base_url"
  | "api_key"
  | "grsai_site_url"
  | "max_retries"
  | "submit_concurrency"
  | "vip_moderation_auto_retry"
  | "history_items_per_page"
  | "text_format_enabled"
  | "text_font_size"
  | "text_font_family"
  | "text_auto_wrap"
  | "pose_watermark_area_ratio"
  | "pose_label_area_ratio"
  | "image_resize_upload_max_edge"
  | "image_resize_on_upload"
  | "image_upload_opaque_format"
  | "image_upload_transparent_format"
  | "image_upload_jpeg_quality"
  | "image_upload_webp_quality"
  | "image_upload_compress_threshold_value"
  | "image_upload_compress_threshold_unit"
  | "image_resize_extract_max_edge"
  | "image_resize_on_extract"
  | "image_resize_save_to_input"
  | "timeout_connect_secs"
  | "timeout_submit_secs"
  | "timeout_result_secs"
  | "timeout_download_secs"
  | "timeout_chat_secs"
  | "timeout_site_secs"
  | "proxy_enabled"
  | "proxy_all"
  | "proxy_for_grsai_api"
  | "proxy_for_grsai_site"
  | "proxy_for_custom_llm"
  | "proxy_for_models"
  | "proxy_protocol"
  | "proxy_host"
  | "proxy_port"
  | "proxy_username"
  | "proxy_password"
  | "hf_mirror_url"
  | "extract_depth_model"
  | "extract_pose2d_model"
  | "extract_pose3d_model"
  | "extract_detector_model"
  | "extract_execution_provider"
  | "extract_gpu_device_id"
  | "extract_save_to_input"
  | "comic_custom_chat_base_url"
  | "comic_custom_chat_endpoint"
  | "comic_custom_chat_api_key"
  | "comic_custom_chat_model"
  | "comic_custom_chat_body"
>;

/** 一键清空第三方 LLM 配置时写回草稿的空字段集合。 */
export const EMPTY_CUSTOM_CHAT_CONFIG: Pick<
  SettingsDraft,
  | "comic_custom_chat_base_url"
  | "comic_custom_chat_endpoint"
  | "comic_custom_chat_api_key"
  | "comic_custom_chat_model"
  | "comic_custom_chat_body"
> = {
  comic_custom_chat_base_url: "",
  comic_custom_chat_endpoint: "",
  comic_custom_chat_api_key: "",
  comic_custom_chat_model: "",
  comic_custom_chat_body: "",
};

/** 只用到 cfg.get 的「键在就返回原值、缺键才给默认值」这一条，单测里可以换成普通对象。 */
export interface SettingsReader {
  get(key: string, fallback: ConfigValue): ConfigValue | null | undefined;
}

/** 钳到整数区间并取整。 */
export function clampToRange(value: number, range: NumberRange): number {
  return Math.min(range.max, Math.max(range.min, Math.trunc(value)));
}

/** 钳到小数区间（最多保留 2 位小数，用于字号等支持小数的设置）。 */
export function clampDecimalToRange(value: number, range: NumberRange): number {
  const safe = Number.isFinite(value) ? value : range.min;
  const clamped = Math.min(range.max, Math.max(range.min, safe));
  return Math.round(clamped * 100) / 100;
}

/** 解析非负小数输入（如 "9"、"9.5"、"10.25"、".02"）；非法时返回 null。 */
export function parseDecimalInput(text: string | undefined): number | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

/** 配置里的数值：是有限数值就原样给，其余类型回落到默认值。 */
export function readNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** 配置里的文本：不是字符串就用默认值。 */
export function readText(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/** 字体只认下拉框里的项；存了列表外的名字时回落到第一项 JetBrainsMapleMono。 */
export function readFontFamily(value: unknown): string {
  return typeof value === "string" && (FONT_FAMILIES as readonly string[]).includes(value) ? value : FONT_FAMILIES[0];
}

/**
 * 显卡列表按 LUID 与硬件签名去重后，旧配置里保存的序号可能已失效（例如被合并掉的核显别名）。
 * 列表已加载却找不到的序号按「自动」处理，与后端解析实际设备的回落规则一致；列表尚未加载时原样返回。
 */
export function effectiveGpuDeviceId(stored: number, adapters: readonly { index: number }[]): number {
  if (adapters.length === 0 || stored < 0) return stored;
  return adapters.some((gpu) => gpu.index === stored) ? stored : -1;
}

/** 输入框里提交上来的整数文字：只有数字才认，其余返回 null。 */
export function parseDigits(text: string | undefined): number | null {
  if (!text || !/^\d+$/.test(text)) return null;
  return Number(text);
}

/** 页面打开时从配置里读出各字段的初值。 */
export function readSettings(store: SettingsReader): SettingsDraft {
  const text = (
    key:
      | "output_folder"
      | "api_base_url"
      | "api_key"
      | "grsai_site_url"
      | "proxy_host"
      | "proxy_username"
      | "proxy_password"
      | "hf_mirror_url"
      | "comic_custom_chat_base_url"
      | "comic_custom_chat_endpoint"
      | "comic_custom_chat_api_key"
      | "comic_custom_chat_model"
      | "comic_custom_chat_body",
  ) => readText(store.get(key, DEFAULT_CONFIG[key]), DEFAULT_CONFIG[key]);
  const number = (
    key:
      | "max_retries"
      | "submit_concurrency"
      | "history_items_per_page"
      | "text_font_size"
      | "pose_watermark_area_ratio"
      | "pose_label_area_ratio"
      | "image_resize_upload_max_edge"
      | "image_upload_jpeg_quality"
      | "image_upload_webp_quality"
      | "image_upload_compress_threshold_value"
      | "image_resize_extract_max_edge"
      | "timeout_connect_secs"
      | "timeout_submit_secs"
      | "timeout_result_secs"
      | "timeout_download_secs"
      | "timeout_chat_secs"
      | "timeout_site_secs"
      | "proxy_port"
      | "extract_gpu_device_id",
  ) => readNumber(store.get(key, DEFAULT_CONFIG[key]), DEFAULT_CONFIG[key]);
  return {
    language: normalizeLanguage(store.get("language", DEFAULT_CONFIG.language)),
    theme: normalizeThemeMode(store.get("theme", DEFAULT_CONFIG.theme)),
    accent_color:
      normalizeAccentColor(store.get("accent_color", DEFAULT_CONFIG.accent_color)) ??
      DEFAULT_CONFIG.accent_color.toLowerCase(),
    preview_mode: normalizePreviewMode(store.get("preview_mode", DEFAULT_CONFIG.preview_mode)),
    output_folder: text("output_folder"),
    api_base_url: text("api_base_url"),
    api_key: text("api_key"),
    grsai_site_url: text("grsai_site_url"),
    max_retries: number("max_retries"),
    submit_concurrency: number("submit_concurrency"),
    vip_moderation_auto_retry: Boolean(store.get("vip_moderation_auto_retry", DEFAULT_CONFIG.vip_moderation_auto_retry)),
    history_items_per_page: number("history_items_per_page"),
    text_format_enabled: Boolean(store.get("text_format_enabled", DEFAULT_CONFIG.text_format_enabled)),
    text_font_size: number("text_font_size"),
    text_font_family: readFontFamily(store.get("text_font_family", DEFAULT_CONFIG.text_font_family)),
    text_auto_wrap: Boolean(store.get("text_auto_wrap", DEFAULT_CONFIG.text_auto_wrap)),
    pose_watermark_area_ratio: number("pose_watermark_area_ratio"),
    pose_label_area_ratio: number("pose_label_area_ratio"),
    image_resize_upload_max_edge: number("image_resize_upload_max_edge"),
    image_resize_on_upload: Boolean(store.get("image_resize_on_upload", DEFAULT_CONFIG.image_resize_on_upload)),
    image_upload_opaque_format: normalizeOpaqueFormat(
      store.get("image_upload_opaque_format", DEFAULT_CONFIG.image_upload_opaque_format),
    ),
    image_upload_transparent_format: normalizeTransparentFormat(
      store.get("image_upload_transparent_format", DEFAULT_CONFIG.image_upload_transparent_format),
    ),
    image_upload_jpeg_quality: clampToRange(number("image_upload_jpeg_quality"), IMAGE_QUALITY_RANGE),
    image_upload_webp_quality: clampToRange(number("image_upload_webp_quality"), IMAGE_QUALITY_RANGE),
    image_upload_compress_threshold_value: clampDecimalToRange(
      number("image_upload_compress_threshold_value"),
      COMPRESS_THRESHOLD_RANGE,
    ),
    image_upload_compress_threshold_unit: normalizeCompressThresholdUnit(
      store.get("image_upload_compress_threshold_unit", DEFAULT_CONFIG.image_upload_compress_threshold_unit),
    ),
    image_resize_extract_max_edge: number("image_resize_extract_max_edge"),
    image_resize_on_extract: Boolean(store.get("image_resize_on_extract", DEFAULT_CONFIG.image_resize_on_extract)),
    image_resize_save_to_input: Boolean(
      store.get("image_resize_save_to_input", DEFAULT_CONFIG.image_resize_save_to_input),
    ),
    timeout_connect_secs: number("timeout_connect_secs"),
    timeout_submit_secs: number("timeout_submit_secs"),
    timeout_result_secs: number("timeout_result_secs"),
    timeout_download_secs: number("timeout_download_secs"),
    timeout_chat_secs: number("timeout_chat_secs"),
    timeout_site_secs: number("timeout_site_secs"),
    proxy_enabled: Boolean(store.get("proxy_enabled", DEFAULT_CONFIG.proxy_enabled)),
    proxy_all: Boolean(store.get("proxy_all", DEFAULT_CONFIG.proxy_all)),
    proxy_for_grsai_api: Boolean(store.get("proxy_for_grsai_api", DEFAULT_CONFIG.proxy_for_grsai_api)),
    proxy_for_grsai_site: Boolean(store.get("proxy_for_grsai_site", DEFAULT_CONFIG.proxy_for_grsai_site)),
    proxy_for_custom_llm: Boolean(store.get("proxy_for_custom_llm", DEFAULT_CONFIG.proxy_for_custom_llm)),
    proxy_for_models: Boolean(store.get("proxy_for_models", DEFAULT_CONFIG.proxy_for_models)),
    proxy_protocol: normalizeProxyProtocol(store.get("proxy_protocol", DEFAULT_CONFIG.proxy_protocol)),
    proxy_host: text("proxy_host"),
    proxy_port: normalizeProxyPort(number("proxy_port")),
    proxy_username: text("proxy_username"),
    proxy_password: text("proxy_password"),
    hf_mirror_url: text("hf_mirror_url"),
    extract_depth_model: normalizeModelSelection(
      store.get("extract_depth_model", DEFAULT_CONFIG.extract_depth_model),
      "depth",
      DEFAULT_CONFIG.extract_depth_model,
    ),
    extract_pose2d_model: normalizeModelSelection(
      store.get("extract_pose2d_model", DEFAULT_CONFIG.extract_pose2d_model),
      "pose2d",
      DEFAULT_CONFIG.extract_pose2d_model,
    ),
    extract_pose3d_model: normalizeModelSelection(
      store.get("extract_pose3d_model", DEFAULT_CONFIG.extract_pose3d_model),
      "pose3d",
      DEFAULT_CONFIG.extract_pose3d_model,
    ),
    extract_detector_model: normalizeModelSelection(
      store.get("extract_detector_model", DEFAULT_CONFIG.extract_detector_model),
      "detector",
      DEFAULT_CONFIG.extract_detector_model,
    ),
    extract_execution_provider: normalizeExecutionProvider(
      store.get("extract_execution_provider", DEFAULT_CONFIG.extract_execution_provider),
    ),
    extract_gpu_device_id: Math.max(-1, Math.trunc(number("extract_gpu_device_id"))),
    extract_save_to_input: Boolean(store.get("extract_save_to_input", DEFAULT_CONFIG.extract_save_to_input)),
    comic_custom_chat_base_url: text("comic_custom_chat_base_url"),
    comic_custom_chat_endpoint: text("comic_custom_chat_endpoint"),
    comic_custom_chat_api_key: text("comic_custom_chat_api_key"),
    comic_custom_chat_model: text("comic_custom_chat_model"),
    comic_custom_chat_body: text("comic_custom_chat_body"),
  };
}

/** 保存时实际写回的内容。文本去首尾空白，整数与小数字号分别钳到各自区间。 */
export function settingsToSave(draft: SettingsDraft): SettingsDraft {
  return {
    language: normalizeLanguage(draft.language),
    theme: normalizeThemeMode(draft.theme),
    accent_color:
      normalizeAccentColor(draft.accent_color) ?? DEFAULT_CONFIG.accent_color.toLowerCase(),
    preview_mode: normalizePreviewMode(draft.preview_mode),
    output_folder: draft.output_folder.trim() || DEFAULT_CONFIG.output_folder,
    api_base_url: draft.api_base_url.trim(),
    api_key: draft.api_key.trim(),
    grsai_site_url: draft.grsai_site_url.trim() || DEFAULT_CONFIG.grsai_site_url,
    max_retries: clampToRange(draft.max_retries, MAX_RETRIES_RANGE),
    submit_concurrency: clampToRange(draft.submit_concurrency, SUBMIT_CONCURRENCY_RANGE),
    vip_moderation_auto_retry: draft.vip_moderation_auto_retry,
    history_items_per_page: clampToRange(draft.history_items_per_page, HISTORY_ITEMS_RANGE),
    text_format_enabled: draft.text_format_enabled,
    text_font_size: clampDecimalToRange(draft.text_font_size, FONT_SIZE_RANGE),
    text_font_family: readFontFamily(draft.text_font_family),
    text_auto_wrap: draft.text_auto_wrap,
    pose_watermark_area_ratio: clampOpenUnitRatio(
      draft.pose_watermark_area_ratio,
      DEFAULT_CONFIG.pose_watermark_area_ratio,
    ),
    pose_label_area_ratio: clampOpenUnitRatio(
      draft.pose_label_area_ratio,
      DEFAULT_CONFIG.pose_label_area_ratio,
    ),
    image_resize_upload_max_edge: clampToRange(draft.image_resize_upload_max_edge, UPLOAD_MAX_EDGE_RANGE),
    image_resize_on_upload: draft.image_resize_on_upload,
    image_upload_opaque_format: normalizeOpaqueFormat(draft.image_upload_opaque_format),
    image_upload_transparent_format: normalizeTransparentFormat(draft.image_upload_transparent_format),
    image_upload_jpeg_quality: clampToRange(draft.image_upload_jpeg_quality, IMAGE_QUALITY_RANGE),
    image_upload_webp_quality: clampToRange(draft.image_upload_webp_quality, IMAGE_QUALITY_RANGE),
    image_upload_compress_threshold_value: clampDecimalToRange(
      draft.image_upload_compress_threshold_value,
      COMPRESS_THRESHOLD_RANGE,
    ),
    image_upload_compress_threshold_unit: normalizeCompressThresholdUnit(draft.image_upload_compress_threshold_unit),
    image_resize_extract_max_edge: clampToRange(draft.image_resize_extract_max_edge, EXTRACT_MAX_EDGE_RANGE),
    image_resize_on_extract: draft.image_resize_on_extract,
    image_resize_save_to_input: draft.image_resize_save_to_input,
    timeout_connect_secs: clampToRange(draft.timeout_connect_secs, TIMEOUT_CONNECT_RANGE),
    timeout_submit_secs: clampToRange(draft.timeout_submit_secs, TIMEOUT_SUBMIT_RANGE),
    timeout_result_secs: clampToRange(draft.timeout_result_secs, TIMEOUT_RESULT_RANGE),
    timeout_download_secs: clampToRange(draft.timeout_download_secs, TIMEOUT_DOWNLOAD_RANGE),
    timeout_chat_secs: clampToRange(draft.timeout_chat_secs, TIMEOUT_CHAT_RANGE),
    timeout_site_secs: clampToRange(draft.timeout_site_secs, TIMEOUT_SITE_RANGE),
    proxy_enabled: draft.proxy_enabled,
    proxy_all: draft.proxy_all,
    proxy_for_grsai_api: draft.proxy_for_grsai_api,
    proxy_for_grsai_site: draft.proxy_for_grsai_site,
    proxy_for_custom_llm: draft.proxy_for_custom_llm,
    proxy_for_models: draft.proxy_for_models,
    proxy_protocol: normalizeProxyProtocol(draft.proxy_protocol),
    proxy_host: normalizeProxyHost(draft.proxy_host),
    proxy_port: normalizeProxyPort(draft.proxy_port),
    proxy_username: draft.proxy_username.trim(),
    proxy_password: draft.proxy_password,
    hf_mirror_url: draft.hf_mirror_url.trim(),
    extract_depth_model: normalizeModelSelection(draft.extract_depth_model, "depth", DEFAULT_CONFIG.extract_depth_model),
    extract_pose2d_model: normalizeModelSelection(draft.extract_pose2d_model, "pose2d", DEFAULT_CONFIG.extract_pose2d_model),
    extract_pose3d_model: normalizeModelSelection(draft.extract_pose3d_model, "pose3d", DEFAULT_CONFIG.extract_pose3d_model),
    extract_detector_model: normalizeModelSelection(draft.extract_detector_model, "detector", DEFAULT_CONFIG.extract_detector_model),
    extract_execution_provider: normalizeExecutionProvider(draft.extract_execution_provider),
    extract_gpu_device_id: Math.max(-1, Math.trunc(Number.isFinite(draft.extract_gpu_device_id) ? draft.extract_gpu_device_id : -1)),
    extract_save_to_input: draft.extract_save_to_input,
    comic_custom_chat_base_url: draft.comic_custom_chat_base_url.trim(),
    comic_custom_chat_endpoint: draft.comic_custom_chat_endpoint.trim(),
    comic_custom_chat_api_key: draft.comic_custom_chat_api_key.trim(),
    comic_custom_chat_model: draft.comic_custom_chat_model.trim(),
    comic_custom_chat_body: draft.comic_custom_chat_body.trim(),
  };
}

/** 改动后必须释放旧推理会话（显存）的提取类设置：换了模型、计算显卡或执行方式。 */
export const EXTRACTION_RUNTIME_KEYS = [
  "extract_detector_model",
  "extract_depth_model",
  "extract_pose2d_model",
  "extract_pose3d_model",
  "extract_gpu_device_id",
  "extract_execution_provider",
] as const satisfies readonly (keyof SettingsDraft)[];

/** 本次保存是否动了提取用的模型或计算设备；`previous` 读取保存前的生效值。 */
export function extractionRuntimeChanged(
  saved: SettingsDraft,
  previous: (key: (typeof EXTRACTION_RUNTIME_KEYS)[number]) => unknown,
): boolean {
  return EXTRACTION_RUNTIME_KEYS.some((key) => previous(key) !== saved[key]);
}

/** 主题色可选色板：经典 16 色 + 全部内置色板（含 Tableau / Rainbow / CSS / Jmol 彩蛋）。 */
export type AccentPaletteId = "classic" | BuiltinPaletteName;

export interface AccentSwatch {
  readonly name: string;
  /** 统一小写 #rrggbb，便于与 normalizeAccentColor 对齐比较。 */
  readonly hex: string;
}

export const ACCENT_PALETTE_IDS: readonly AccentPaletteId[] = ["classic", ...PALETTE_NAMES];

const CLASSIC_ACCENT_SWATCHES: readonly AccentSwatch[] = ACCENT_PALETTE.map((hex) => ({
  name: hex.toUpperCase(),
  hex: normalizeAccentColor(hex) ?? hex.toLowerCase(),
}));

const BUILTIN_ACCENT_SWATCHES: Readonly<Record<BuiltinPaletteName, readonly AccentSwatch[]>> = {
  Tableau10: POSE_PALETTES.Tableau10.map((entry) => ({
    name: entry.name,
    hex: normalizeAccentColor(entry.hex) ?? entry.hex.toLowerCase(),
  })),
  Tableau20: POSE_PALETTES.Tableau20.map((entry) => ({
    name: entry.name,
    hex: normalizeAccentColor(entry.hex) ?? entry.hex.toLowerCase(),
  })),
  Rainbow_type1: POSE_PALETTES.Rainbow_type1.map((entry) => ({
    name: entry.name,
    hex: normalizeAccentColor(entry.hex) ?? entry.hex.toLowerCase(),
  })),
  Rainbow_type2: POSE_PALETTES.Rainbow_type2.map((entry) => ({
    name: entry.name,
    hex: normalizeAccentColor(entry.hex) ?? entry.hex.toLowerCase(),
  })),
  CSS_148_colors: POSE_PALETTES.CSS_148_colors.map((entry) => ({
    name: entry.name,
    hex: normalizeAccentColor(entry.hex) ?? entry.hex.toLowerCase(),
  })),
  Jmol_elements: POSE_PALETTES.Jmol_elements.map((entry) => ({
    name: entry.name,
    hex: normalizeAccentColor(entry.hex) ?? entry.hex.toLowerCase(),
  })),
  Jmol_aminos: POSE_PALETTES.Jmol_aminos.map((entry) => ({
    name: entry.name,
    hex: normalizeAccentColor(entry.hex) ?? entry.hex.toLowerCase(),
  })),
};

/** 取出指定主题色板下的所有色块条目。 */
export function getAccentPaletteEntries(paletteId: AccentPaletteId): readonly AccentSwatch[] {
  return paletteId === "classic" ? CLASSIC_ACCENT_SWATCHES : BUILTIN_ACCENT_SWATCHES[paletteId];
}

/** 较大的或按专业名称索引的色板提供搜索过滤栏，方便快速定位。 */
export function accentPaletteHasSearch(paletteId: AccentPaletteId): boolean {
  return paletteId === "CSS_148_colors" || paletteId === "Jmol_elements" || paletteId === "Jmol_aminos";
}

/** 按颜色名称或 HEX 关键字过滤色块列表（大小写不敏感）。 */
export function filterAccentSwatches(entries: readonly AccentSwatch[], query: string): readonly AccentSwatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter((entry) => entry.name.toLowerCase().includes(q) || entry.hex.toLowerCase().includes(q));
}

/** 根据已保存的主题色反查命中的首个色板与条目；自定义色回落到 classic 且 match 为 null。 */
export function detectAccentPalette(accentHex: string): {
  paletteId: AccentPaletteId;
  match: AccentSwatch | null;
} {
  const normalized = normalizeAccentColor(accentHex);
  if (!normalized) return { paletteId: "classic", match: null };
  for (const paletteId of ACCENT_PALETTE_IDS) {
    const found = getAccentPaletteEntries(paletteId).find((entry) => entry.hex === normalized);
    if (found) return { paletteId, match: found };
  }
  return { paletteId: "classic", match: null };
}
