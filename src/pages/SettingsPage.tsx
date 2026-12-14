/**
 * 设置页（对应 ui/settings_page.py，v0.3.0 升级为「主设置 + 二级子页面 + 底部浮动保存提示条」）。
 *
 * 交互规范：
 * - 所有配置项均在草稿中编辑，只有点击「保存设置」（底部按钮或浮动提示条按钮）后才统一写入 grsai_config.json 并生效；
 * - 「漫画自定义对话接口」「图像缩放」「网络代理」「本地提取模型」收拢为 4 个二级子视图，
 *   子视图内独立暂存草稿，点击「确定」合并回主草稿并触发浮动保存提示，点击「取消」或返回则丢弃该子页修改；
 * - 一旦发生任意修改，即使后续手动改回原值，也保持显示底部浮动保存提示条，提醒用户显式保存；
 * - 未保存直接切换至其他顶层 Tab（进入二级子视图不算离开）时，自动放弃全部未保存修改，下次进入仍显示当前生效配置且不显示提示条。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ComponentType, type FormEvent, type ReactNode } from "react";
import { Button, Input, ProgressBar, Slider, SpinButton, Spinner, Switch, Tooltip } from "@fluentui/react-components";
import {
  ArrowDownload20Regular,
  ArrowLeft20Regular,
  ArrowSync20Regular,
  ArrowUpload20Regular,
  ChevronRight20Regular,
  Clock20Regular,
  Color20Regular,
  Copy20Regular,
  Delete20Regular,
  Dismiss20Regular,
  Edit20Regular,
  Eye20Regular,
  Folder20Regular,
  FolderOpen20Regular,
  Globe20Regular,
  History20Regular,
  Image20Regular,
  Info20Regular,
  PaintBrush20Regular,
  Pulse20Regular,
  Save20Regular,
  ShieldKeyhole20Regular,
  TextAlignLeft20Regular,
  TextFont20Regular,
} from "@fluentui/react-icons";
import { APP_VERSION } from "../app/version";
import { FluentSelect } from "../components/FluentSelect";
import { notice } from "../components/Notice";
import { buildModelsListRequest, parseModelsListResponse } from "../core/comicPlanner";
import { DEFAULT_CONFIG } from "../core/config";
import {
  LOCAL_MODELS,
  localModelFiles,
  localModelsByCategory,
  normalizeExecutionProvider,
  resolveModelDownloadUrl,
  type LocalModelSpec,
} from "../core/localModels";
import { resolveGrsaiSiteOrigin } from "../core/modelAvailability";
import { VIP_MODELS } from "../core/modelCatalog";
import { clampOpenUnitRatio } from "../core/poseConfig";
import {
  PROXY_PROTOCOLS,
  formatProxySummary,
  normalizeProxyConfig,
  normalizeProxyProtocol,
} from "../core/proxy";
import { useTr } from "../hooks/useLanguage";
import { languageItems, normalizeLanguage, translate } from "../i18n";
import { platform } from "../platform";
import { runAsync } from "../platform/async";
import type { GpuAdapterInfo } from "../platform/types";
import { syncGrsaiSiteData } from "../state/announcements";
import { cfg, syncHttpProxy } from "../state/config";
import {
  cancelModelDownload,
  deleteLocalModel,
  downloadModelWithDeps,
  modelsRootDir,
  refreshLocalModels,
  useLocalModels,
} from "../state/localModels";
import { subscribeSettingsSectionRequest, type SettingsSubSection } from "../state/poseTransfer";
import { normalizePreviewMode } from "../state/preview";
import { resolveOutputFolder } from "../state/services";
import { normalizeAccentColor } from "../theme";
import {
  ACCENT_PALETTE_IDS,
  COMPRESS_THRESHOLD_RANGE,
  COMPRESS_THRESHOLD_UNITS,
  EMPTY_CUSTOM_CHAT_CONFIG,
  EXTRACT_MAX_EDGE_RANGE,
  FONT_FAMILIES,
  FONT_SIZE_RANGE,
  HISTORY_ITEMS_RANGE,
  IMAGE_QUALITY_RANGE,
  MAX_RETRIES_RANGE,
  PROXY_PORT_RANGE,
  SUBMIT_CONCURRENCY_RANGE,
  TIMEOUT_CHAT_RANGE,
  TIMEOUT_CONNECT_RANGE,
  TIMEOUT_DOWNLOAD_RANGE,
  TIMEOUT_RESULT_RANGE,
  TIMEOUT_SITE_RANGE,
  TIMEOUT_SUBMIT_RANGE,
  UPLOAD_MAX_EDGE_RANGE,
  UPLOAD_OPAQUE_FORMATS,
  UPLOAD_TRANSPARENT_FORMATS,
  accentPaletteHasSearch,
  clampDecimalToRange,
  clampToRange,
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
  readSettings,
  settingsToSave,
  type AccentPaletteId,
  type NumberRange,
  type SettingsDraft,
} from "./settingsView";
import "./SettingsPage.css";

const THEME_MODES = ["auto", "light", "dark"] as const;

const SUB_SECTION_KEYS: Readonly<Record<SettingsSubSection, readonly (keyof SettingsDraft)[]>> = {
  comic_chat: [
    "comic_custom_chat_base_url",
    "comic_custom_chat_endpoint",
    "comic_custom_chat_api_key",
    "comic_custom_chat_model",
    "comic_custom_chat_body",
  ],
  image_resize: [
    "image_resize_on_upload",
    "image_resize_upload_max_edge",
    "image_upload_opaque_format",
    "image_upload_transparent_format",
    "image_upload_jpeg_quality",
    "image_upload_webp_quality",
    "image_upload_compress_threshold_value",
    "image_upload_compress_threshold_unit",
    "image_resize_on_extract",
    "image_resize_extract_max_edge",
    "image_resize_save_to_input",
  ],
  timeouts: [
    "timeout_connect_secs",
    "timeout_submit_secs",
    "timeout_result_secs",
    "timeout_download_secs",
    "timeout_chat_secs",
    "timeout_site_secs",
  ],
  proxy: [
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
  ],
  local_models: [
    "hf_mirror_url",
    "extract_execution_provider",
    "extract_gpu_device_id",
    "extract_save_to_input",
    "extract_depth_model",
    "extract_pose2d_model",
    "extract_pose3d_model",
    "extract_detector_model",
  ],
};

interface SettingCardProps {
  icon: ComponentType<{ className?: string }>;
  title: string;
  /** 标题下面的说明行。 */
  content?: ReactNode;
  children: ReactNode;
}

/** 一张设置卡片：左边图标，中间标题和说明，右边是控件。 */
function SettingCard({ icon: Icon, title, content, children }: SettingCardProps) {
  return (
    <div className="settings-card">
      <Icon className="settings-card__icon" />
      <div className="settings-card__text">
        <span className="settings-card__title">{title}</span>
        {content ? <div className="settings-card__content">{content}</div> : null}
      </div>
      <div className="settings-card__control">{children}</div>
    </div>
  );
}

interface NumberRangeFieldProps {
  label: string;
  value: number;
  range: NumberRange;
  onChange(value: number): void;
}

/** 滑块卡片，对应源项目的三张滑块卡片：数值在左，隔 10 像素是滑块。 */
function SliderField({
  label,
  value,
  range,
  defaultValue,
  fixedValueWidth,
  valueLabel,
  onChange,
}: NumberRangeFieldProps & { defaultValue?: number; fixedValueWidth?: boolean; valueLabel?: string }) {
  return (
    <div
      className="settings-slider"
      onDoubleClick={() => {
        if (defaultValue !== undefined) onChange(defaultValue);
      }}
    >
      <span className={fixedValueWidth ? "settings-slider__value settings-slider__value--fixed" : "settings-slider__value"}>
        {valueLabel ?? value}
      </span>
      <Slider
        className="settings-slider__track"
        aria-label={label}
        min={range.min}
        max={range.max}
        step={1}
        value={clampToRange(value, range)}
        onChange={(_event, data) => onChange(data.value)}
      />
    </div>
  );
}

/** 步进框：只收数字，提交时钳到区间。 */
function NumberField({ label, value, range, onChange }: NumberRangeFieldProps) {
  return (
    <SpinButton
      className="settings-card__number"
      aria-label={label}
      value={value}
      min={range.min}
      max={range.max}
      step={1}
      inputMode="numeric"
      onBeforeInput={(event: FormEvent<HTMLInputElement>) => {
        const data = (event.nativeEvent as InputEvent).data;
        if (data && !/^\d+$/.test(data)) event.preventDefault();
      }}
      onChange={(_event, data) => {
        const next = data.value ?? parseDigits(data.displayValue);
        if (next !== null) onChange(clampToRange(next, range));
      }}
    />
  );
}

interface FlagSwitchProps {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange(checked: boolean): void;
}

/** 开关带 On / Off 字样，字在指示条左边，与源项目的 SwitchSettingCard 一致。 */
function FlagSwitch({ label, checked, disabled = false, onChange }: FlagSwitchProps) {
  return (
    <Switch
      checked={checked}
      disabled={disabled}
      labelPosition="before"
      label={checked ? "On" : "Off"}
      aria-label={label}
      onChange={(_event, data) => onChange(data.checked)}
    />
  );
}

export interface SettingsPageProps {
  /** 当前主窗口是否停留在设置 Tab；切到其他顶层 Tab 时为 false，自动放弃未保存修改。 */
  active?: boolean;
}

export default function SettingsPage({ active = true }: SettingsPageProps) {
  const t = useTr();

  // 主设置草稿与显式 dirty 标志（一旦修改过，即使手动改回原值也继续提醒保存）
  const [draft, setDraft] = useState<SettingsDraft>(() => readSettings(cfg));
  const [dirty, setDirty] = useState(false);

  // 二级子视图状态（子页草稿独立暂存，点「确定」合并回主草稿，点「取消」丢弃）
  const [activeSub, setActiveSub] = useState<SettingsSubSection | null>(null);
  const [subDraft, setSubDraft] = useState<SettingsDraft>(() => readSettings(cfg));
  const [subDirty, setSubDirty] = useState(false);

  const [fontSizeText, setFontSizeText] = useState(() => String(draft.text_font_size));
  const [watermarkRatioText, setWatermarkRatioText] = useState(() => String(draft.pose_watermark_area_ratio));
  const [labelRatioText, setLabelRatioText] = useState(() => String(draft.pose_label_area_ratio));
  const [compressThresholdText, setCompressThresholdText] = useState(() =>
    String(draft.image_upload_compress_threshold_value),
  );
  const accent = normalizeAccentColor(draft.accent_color) ?? DEFAULT_CONFIG.accent_color.toLowerCase();
  const [accentPaletteId, setAccentPaletteId] = useState<AccentPaletteId>(() => detectAccentPalette(accent).paletteId);
  const [accentSearch, setAccentSearch] = useState("");
  const [accentHexInput, setAccentHexInput] = useState(() => accent.toUpperCase());
  const [selectedSwatchName, setSelectedSwatchName] = useState<string | null>(() => {
    const detected = detectAccentPalette(accent);
    return detected.paletteId !== "classic" ? (detected.match?.name ?? null) : null;
  });

  const [customModels, setCustomModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchingSiteData, setFetchingSiteData] = useState(false);
  const [testingProxy, setTestingProxy] = useState(false);
  const [gpuAdapters, setGpuAdapters] = useState<GpuAdapterInfo[]>([]);
  const [probingGpus, setProbingGpus] = useState(false);
  const localModels = useLocalModels();

  const mainScrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);
  const restoreScrollPendingRef = useRef(false);

  const draftRef = useRef(draft);
  draftRef.current = draft;

  const refreshGpuAdapters = useCallback(async () => {
    setProbingGpus(true);
    try {
      const list = await platform.extract.listGpuAdapters();
      setGpuAdapters(list);
    } finally {
      setProbingGpus(false);
    }
  }, []);

  const resetAllFromConfig = useCallback(() => {
    const fresh = readSettings(cfg);
    const freshAccent = normalizeAccentColor(fresh.accent_color) ?? DEFAULT_CONFIG.accent_color.toLowerCase();
    const detected = detectAccentPalette(freshAccent);
    setDraft(fresh);
    setDirty(false);
    setActiveSub(null);
    setSubDraft(fresh);
    setSubDirty(false);
    setFontSizeText(String(fresh.text_font_size));
    setWatermarkRatioText(String(fresh.pose_watermark_area_ratio));
    setLabelRatioText(String(fresh.pose_label_area_ratio));
    setCompressThresholdText(String(fresh.image_upload_compress_threshold_value));
    setAccentPaletteId(detected.paletteId);
    setAccentSearch("");
    setAccentHexInput(freshAccent.toUpperCase());
    setSelectedSwatchName(detected.paletteId !== "classic" ? (detected.match?.name ?? null) : null);
    setCustomModels([]);
  }, []);

  // 切走其他顶层 Tab 时立即放弃未保存修改；切回设置 Tab 时同步当前已生效配置且不显示保存提示
  const prevActiveRef = useRef(active);
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (wasActive && !active) {
      resetAllFromConfig();
    } else if (!wasActive && active) {
      // 防止在外部页面通过导航栏切主题等改了 cfg，切回来时刷新正在使用的最新设置
      const fresh = readSettings(cfg);
      const freshAccent = normalizeAccentColor(fresh.accent_color) ?? DEFAULT_CONFIG.accent_color.toLowerCase();
      const detected = detectAccentPalette(freshAccent);
      setDraft(fresh);
      setSubDraft(fresh);
      setDirty(false);
      setSubDirty(false);
      setFontSizeText(String(fresh.text_font_size));
      setWatermarkRatioText(String(fresh.pose_watermark_area_ratio));
      setLabelRatioText(String(fresh.pose_label_area_ratio));
      setCompressThresholdText(String(fresh.image_upload_compress_threshold_value));
      setAccentPaletteId(detected.paletteId);
      setAccentHexInput(freshAccent.toUpperCase());
      setSelectedSwatchName(detected.paletteId !== "classic" ? (detected.match?.name ?? null) : null);
    }
  }, [active, resetAllFromConfig]);

  // 响应其他页面（如提取页「管理模型」）直接跳转进入某个二级子页
  useEffect(
    () =>
      subscribeSettingsSectionRequest((section) => {
        setSubDraft({ ...draftRef.current });
        setCompressThresholdText(String(draftRef.current.image_upload_compress_threshold_value));
        setSubDirty(false);
        setActiveSub(section);
        if (section === "local_models") {
          runAsync(refreshLocalModels({ verifyOnline: true, mirrorOverride: draftRef.current.hf_mirror_url }));
          runAsync(refreshGpuAdapters());
        }
      }),
    [refreshGpuAdapters],
  );

  useEffect(() => {
    runAsync(refreshLocalModels({ verifyOnline: true }));
    runAsync(refreshGpuAdapters());
  }, [refreshGpuAdapters]);

  // 从二级子视图返回主设置视图时，精确恢复点击入口按钮前的滚动位置
  useLayoutEffect(() => {
    if (activeSub === null && restoreScrollPendingRef.current) {
      restoreScrollPendingRef.current = false;
      if (mainScrollRef.current) {
        mainScrollRef.current.scrollTop = savedScrollTopRef.current;
      }
    }
  }, [activeSub]);

  const accentEntries = useMemo(() => getAccentPaletteEntries(accentPaletteId), [accentPaletteId]);
  const filteredAccentSwatches = useMemo(
    () => filterAccentSwatches(accentEntries, accentSearch),
    [accentEntries, accentSearch],
  );
  const globalAccentMatch = useMemo(() => detectAccentPalette(accent), [accent]);
  const inAnyPalette = globalAccentMatch.match !== null;
  const activeSwatchName = useMemo(() => {
    if (selectedSwatchName) {
      const exact = accentEntries.find((entry) => entry.name === selectedSwatchName && entry.hex === accent);
      if (exact) return accentPaletteId !== "classic" ? exact.name : null;
    }
    const inCurrent = accentEntries.find((entry) => entry.hex === accent);
    if (inCurrent) return accentPaletteId !== "classic" ? inCurrent.name : null;
    if (globalAccentMatch.match && globalAccentMatch.paletteId !== "classic") {
      return globalAccentMatch.match.name;
    }
    return null;
  }, [accent, accentEntries, accentPaletteId, globalAccentMatch, selectedSwatchName]);

  const accentPaletteOptions = useMemo(
    () =>
      ACCENT_PALETTE_IDS.map((id) => {
        const count = getAccentPaletteEntries(id).length;
        const label = id === "classic" ? `${t("settings.accent_color.palette_classic")} (${count})` : `${id} (${count})`;
        return { value: id, label };
      }),
    [t],
  );

  /** 更新主设置草稿并显式标记为已修改（即便手动改回原值也继续提示保存）。 */
  const update = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
  };

  /** 更新当前二级子视图局部草稿。 */
  const updateSub = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => {
    setSubDraft((current) => ({ ...current, [key]: value }));
    setSubDirty(true);
  };

  const openSubSection = (section: SettingsSubSection) => {
    savedScrollTopRef.current = mainScrollRef.current?.scrollTop ?? 0;
    setSubDraft({ ...draft });
    setCompressThresholdText(String(draft.image_upload_compress_threshold_value));
    setSubDirty(false);
    setActiveSub(section);
    if (section === "local_models") {
      runAsync(refreshLocalModels({ verifyOnline: true, mirrorOverride: draft.hf_mirror_url }));
      runAsync(refreshGpuAdapters());
    }
  };

  const cancelSubSection = () => {
    restoreScrollPendingRef.current = true;
    setActiveSub(null);
    setSubDirty(false);
  };

  const confirmSubSection = () => {
    if (!activeSub) return;
    const keys = SUB_SECTION_KEYS[activeSub];
    const parsedThreshold = activeSub === "image_resize" ? parseDecimalInput(compressThresholdText) : null;
    const effectiveThreshold =
      parsedThreshold !== null
        ? clampDecimalToRange(parsedThreshold, COMPRESS_THRESHOLD_RANGE)
        : clampDecimalToRange(subDraft.image_upload_compress_threshold_value, COMPRESS_THRESHOLD_RANGE);
    // 仅在退出「提取相关」子页时校验显卡序号，避免在其他子页误改 extract_gpu_device_id 或误触发未保存提醒
    const normalizedGpuId = effectiveGpuDeviceId(subDraft.extract_gpu_device_id, gpuAdapters);
    const gpuIdChanged =
      activeSub === "local_models" && normalizedGpuId !== subDraft.extract_gpu_device_id;
    setDraft((current) => {
      const next: SettingsDraft = { ...current };
      for (const key of keys) {
        (next as Record<string, unknown>)[key] = subDraft[key];
      }
      return {
        ...next,
        ...(activeSub === "image_resize" ? { image_upload_compress_threshold_value: effectiveThreshold } : {}),
        ...(gpuIdChanged ? { extract_gpu_device_id: normalizedGpuId } : {}),
      };
    });
    if (subDirty || gpuIdChanged) {
      setDirty(true);
    }
    restoreScrollPendingRef.current = true;
    setActiveSub(null);
    setSubDirty(false);
  };

  const copyDownloadUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      notice("success", t("common.success"), t("settings.models.url_copied"));
    } catch {
      notice("info", t("common.info"), url);
    }
  };

  const openModelsFolder = async () => {
    const dir = modelsRootDir();
    await platform.fs.makeDirs(dir);
    await platform.opener.openPath(dir);
  };

  const startModelDownload = async (spec: LocalModelSpec) => {
    // 手动下载的型号不提供应用内下载
    if (spec.manualDownload) return;
    const mirror = activeSub === "local_models" ? subDraft.hf_mirror_url : draft.hf_mirror_url;
    const detector = activeSub === "local_models" ? subDraft.extract_detector_model : draft.extract_detector_model;
    const pose2d = activeSub === "local_models" ? subDraft.extract_pose2d_model : draft.extract_pose2d_model;
    try {
      await downloadModelWithDeps(spec.id, detector, mirror, pose2d);
      notice("success", t("common.success"), t("settings.models.download_done", { name: spec.name }));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.toLowerCase().includes("cancel")) {
        notice("info", t("common.info"), t("settings.models.download_cancelled", { name: spec.name }));
      } else {
        notice("warning", t("common.warning"), t("settings.models.download_failed", { name: spec.name, reason: msg }));
      }
    }
  };

  const removeModel = async (spec: LocalModelSpec) => {
    await deleteLocalModel(spec.id);
    notice("info", t("common.info"), t("settings.models.deleted", { name: spec.name }));
  };

  const fetchGrsaiSiteData = async (siteUrl: string) => {
    if (fetchingSiteData) return;
    setFetchingSiteData(true);
    try {
      const { models, announcements } = await syncGrsaiSiteData({ force: true, siteUrl });
      const modelsOk = models.kind === "ok";
      const annOk = announcements.kind === "ok";
      if (modelsOk || annOk) {
        notice(
          "success",
          t("common.success"),
          t("settings.grsai_site.fetch_done", {
            models: modelsOk ? models.total : 0,
            announcements: annOk ? announcements.count : 0,
          }),
        );
      } else {
        const reason = models.kind === "error" ? models.message : announcements.kind === "error" ? announcements.message : "";
        notice("warning", t("common.warning"), t("settings.grsai_site.fetch_failed", { reason }));
      }
    } finally {
      setFetchingSiteData(false);
    }
  };

  const clearCustomLlm = () => {
    setSubDraft((current) => ({ ...current, ...EMPTY_CUSTOM_CHAT_CONFIG }));
    setSubDirty(true);
    setCustomModels([]);
    notice("info", t("common.info"), t("settings.comic_chat.cleared"));
  };

  const fetchCustomModels = async () => {
    const baseUrl = subDraft.comic_custom_chat_base_url.trim();
    if (!baseUrl) {
      notice("warning", t("common.warning"), t("settings.comic_chat.base_url_required"));
      return;
    }
    setFetchingModels(true);
    try {
      const outcome = await platform.http.request(
        buildModelsListRequest(baseUrl, subDraft.comic_custom_chat_api_key, {
          connectTimeoutSecs: draft.timeout_connect_secs,
          readTimeoutSecs: draft.timeout_result_secs,
        }),
      );
      if (outcome.outcome !== "responded") {
        notice("warning", t("common.warning"), outcome.message);
        return;
      }
      const parsed = parseModelsListResponse(outcome.status, outcome.body);
      if (!parsed.ok) {
        notice("warning", t("common.warning"), parsed.message);
        return;
      }
      setCustomModels(parsed.models);
      if (!subDraft.comic_custom_chat_model.trim() && parsed.models.length > 0) {
        updateSub("comic_custom_chat_model", parsed.models[0]);
      }
      notice("success", t("common.success"), t("settings.comic_chat.models_loaded", { count: parsed.models.length }));
    } finally {
      setFetchingModels(false);
    }
  };

  const chooseFolder = async () => {
    const folder = await platform.dialog.pickDirectory({
      title: t("settings.dialog.select_folder"),
      defaultPath: String(resolveOutputFolder(draft.output_folder)),
    });
    if (!folder) return;
    update("output_folder", folder);
  };

  const testProxy = async () => {
    if (testingProxy) return;
    const proxy = normalizeProxyConfig({
      enabled: true,
      protocol: subDraft.proxy_protocol,
      host: subDraft.proxy_host,
      port: subDraft.proxy_port,
      username: subDraft.proxy_username,
      password: subDraft.proxy_password,
    });
    if (!proxy.host) {
      notice("warning", t("common.warning"), t("settings.proxy.host_required"));
      return;
    }
    setTestingProxy(true);
    try {
      const targetUrl = resolveGrsaiSiteOrigin(draft.grsai_site_url);
      const outcome = await platform.http.testProxy(proxy, targetUrl);
      if (outcome.outcome === "responded") {
        notice("success", t("common.success"), t("settings.proxy.test_ok", { status: outcome.status }));
      } else {
        notice("warning", t("common.warning"), t("settings.proxy.test_failed", { reason: outcome.message }));
      }
    } finally {
      setTestingProxy(false);
    }
  };

  const save = () => {
    const previousOrigin = resolveGrsaiSiteOrigin(cfg.get("grsai_site_url", DEFAULT_CONFIG.grsai_site_url));
    const parsedSize = parseDecimalInput(fontSizeText);
    const parsedWatermarkRatio = parseDecimalInput(watermarkRatioText);
    const parsedLabelRatio = parseDecimalInput(labelRatioText);
    const nextDraft: SettingsDraft = {
      ...draft,
      text_font_size: parsedSize !== null ? parsedSize : draft.text_font_size,
      pose_watermark_area_ratio:
        parsedWatermarkRatio !== null ? parsedWatermarkRatio : draft.pose_watermark_area_ratio,
      pose_label_area_ratio:
        parsedLabelRatio !== null ? parsedLabelRatio : draft.pose_label_area_ratio,
    };
    const saved = settingsToSave(nextDraft);
    // 换了提取用的模型或计算设备就释放旧会话，旧模型不再占着显存
    const unloadSessions = extractionRuntimeChanged(saved, (key) => cfg.get(key, DEFAULT_CONFIG[key]));
    for (const [key, value] of Object.entries(saved)) cfg.set(key, value);
    if (unloadSessions) runAsync(platform.extract.unloadSessions());
    runAsync(
      syncHttpProxy(
        normalizeProxyConfig({
          enabled: saved.proxy_enabled,
          allTraffic: saved.proxy_all,
          forGrsaiApi: saved.proxy_for_grsai_api,
          forGrsaiSite: saved.proxy_for_grsai_site,
          forCustomLlm: saved.proxy_for_custom_llm,
          forModels: saved.proxy_for_models,
          protocol: saved.proxy_protocol,
          host: saved.proxy_host,
          port: saved.proxy_port,
          username: saved.proxy_username,
          password: saved.proxy_password,
        }),
      ),
    );
    runAsync(platform.media.allow([String(resolveOutputFolder(saved.output_folder))], true));
    setDraft(saved);
    setSubDraft(saved);
    setDirty(false);
    setSubDirty(false);
    setAccentHexInput(saved.accent_color.toUpperCase());
    setFontSizeText(String(saved.text_font_size));
    setWatermarkRatioText(String(saved.pose_watermark_area_ratio));
    setLabelRatioText(String(saved.pose_label_area_ratio));
    setCompressThresholdText(String(saved.image_upload_compress_threshold_value));
    const savedLang = normalizeLanguage(saved.language);
    notice("success", translate(savedLang, "settings.saved_title"), translate(savedLang, "settings.saved_content"));
    if (resolveGrsaiSiteOrigin(saved.grsai_site_url) !== previousOrigin) {
      runAsync(fetchGrsaiSiteData(saved.grsai_site_url));
    }
  };

  // 主设置页 4 张二级子页入口的摘要文本
  const comicSummary = draft.comic_custom_chat_base_url.trim()
    ? t("settings.sub.summary.comic_set", {
        target: draft.comic_custom_chat_model.trim() || draft.comic_custom_chat_base_url.trim(),
      })
    : t("settings.sub.summary.comic_unset");

  const resizeSummary = t("settings.sub.summary.resize", {
    upload: draft.image_resize_on_upload
      ? `${t("settings.sub.summary.resize_on", { max: draft.image_resize_upload_max_edge })} (${draft.image_upload_opaque_format.toUpperCase()}/${draft.image_upload_transparent_format.toUpperCase()})`
      : t("settings.sub.summary.resize_off"),
    extract: draft.image_resize_on_extract
      ? t("settings.sub.summary.resize_on", { max: draft.image_resize_extract_max_edge })
      : t("settings.sub.summary.resize_off"),
  });

  const timeoutsSummary = t("settings.sub.summary.timeouts", {
    connect: draft.timeout_connect_secs,
    submit: draft.timeout_submit_secs,
    result: draft.timeout_result_secs,
    download: draft.timeout_download_secs,
  });

  const proxySummary = draft.proxy_enabled
    ? t("settings.sub.summary.proxy_on", {
        summary: formatProxySummary(
          normalizeProxyConfig({
            enabled: draft.proxy_enabled,
            allTraffic: draft.proxy_all,
            forGrsaiApi: draft.proxy_for_grsai_api,
            forGrsaiSite: draft.proxy_for_grsai_site,
            forCustomLlm: draft.proxy_for_custom_llm,
            forModels: draft.proxy_for_models,
            protocol: draft.proxy_protocol,
            host: draft.proxy_host,
            port: draft.proxy_port,
            username: draft.proxy_username,
            password: draft.proxy_password,
          }),
        ),
      })
    : t("settings.sub.summary.proxy_off");

  const gpuSelectOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: "-1", label: t("settings.models.gpu.auto") },
    ];
    for (const gpu of gpuAdapters) {
      const mem = gpu.vramMb > 0 ? ` (${gpu.vramMb} MB)` : "";
      opts.push({ value: String(gpu.index), label: `#${gpu.index}: ${gpu.name}${mem}` });
    }
    return opts;
  }, [gpuAdapters, t]);

  const activeGpuLabel = useMemo(() => {
    if (draft.extract_execution_provider === "cpu") return "CPU";
    if (draft.extract_gpu_device_id < 0) return "Auto GPU";
    const found = gpuAdapters.find((g) => g.index === draft.extract_gpu_device_id);
    if (found) return `#${found.index} ${found.name}`;
    // 列表已加载却找不到：序号已失效，后端会按自动处理
    return gpuAdapters.length > 0 ? "Auto GPU" : `GPU #${draft.extract_gpu_device_id}`;
  }, [draft.extract_execution_provider, draft.extract_gpu_device_id, gpuAdapters]);

  const installedModelsCount = LOCAL_MODELS.filter((m) => {
    const st = localModels.entries[m.id]?.status ?? "missing";
    return st !== "missing";
  }).length;
  const modelsSummary = t("settings.sub.summary.models", {
    ready: installedModelsCount,
    total: LOCAL_MODELS.length,
    ep: activeGpuLabel,
  });

  // ======================= 二级子视图渲染 =======================
  if (activeSub !== null) {
    const subTitleKey =
      activeSub === "comic_chat"
        ? "settings.comic_chat"
        : activeSub === "image_resize"
          ? "settings.image_resize"
          : activeSub === "timeouts"
            ? "settings.timeouts"
            : activeSub === "proxy"
              ? "settings.proxy"
              : "settings.models";

    return (
      <div className="page settings-page settings-page--sub">
        <div className="settings-subpage__header">
          <div className="settings-subpage__header-left">
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowLeft20Regular />}
              onClick={cancelSubSection}
            >
              {t("settings.sub.back")}
            </Button>
            <h2 className="settings-subpage__title">{t(subTitleKey)}</h2>
          </div>
          <div className="settings-subpage__header-actions">
            {activeSub === "comic_chat" ? (
              <Button size="small" appearance="subtle" icon={<Delete20Regular />} onClick={clearCustomLlm}>
                {t("settings.comic_chat.clear")}
              </Button>
            ) : null}
            {activeSub === "local_models" ? (
              <>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FolderOpen20Regular />}
                  onClick={() => runAsync(openModelsFolder())}
                >
                  {t("settings.models.open_dir")}
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<ArrowSync20Regular />}
                  disabled={localModels.refreshing}
                  onClick={() =>
                    runAsync(refreshLocalModels({ verifyOnline: true, mirrorOverride: subDraft.hf_mirror_url }))
                  }
                >
                  {localModels.refreshing ? t("settings.models.refreshing") : t("settings.models.refresh")}
                </Button>
              </>
            ) : null}
          </div>
        </div>

        <div className="settings-page__scroll">
          {activeSub === "comic_chat" ? (
            <div className="settings-group__cards">
              <SettingCard
                icon={Globe20Regular}
                title={t("settings.comic_chat.base_url.title")}
                content={t("settings.comic_chat.base_url.content")}
              >
                <Input
                  className="settings-card__input"
                  aria-label={t("settings.comic_chat.base_url.title")}
                  placeholder="https://api.openai.com/v1"
                  value={subDraft.comic_custom_chat_base_url}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(_event, data) => updateSub("comic_custom_chat_base_url", data.value)}
                />
              </SettingCard>
              <SettingCard
                icon={Globe20Regular}
                title={t("settings.comic_chat.endpoint.title")}
                content={t("settings.comic_chat.endpoint.content")}
              >
                <Input
                  className="settings-card__input"
                  aria-label={t("settings.comic_chat.endpoint.title")}
                  placeholder="/chat/completions"
                  value={subDraft.comic_custom_chat_endpoint}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(_event, data) => updateSub("comic_custom_chat_endpoint", data.value)}
                />
              </SettingCard>
              <SettingCard
                icon={ShieldKeyhole20Regular}
                title={t("settings.comic_chat.api_key.title")}
                content={t("settings.comic_chat.api_key.content")}
              >
                <form autoComplete="off" onSubmit={(event) => event.preventDefault()}>
                  <Input
                    className="settings-card__input"
                    type="password"
                    aria-label={t("settings.comic_chat.api_key.title")}
                    value={subDraft.comic_custom_chat_api_key}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(_event, data) => updateSub("comic_custom_chat_api_key", data.value)}
                  />
                </form>
              </SettingCard>
              <SettingCard
                icon={Edit20Regular}
                title={t("settings.comic_chat.model.title")}
                content={t("settings.comic_chat.model.content")}
              >
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  {customModels.length > 0 ? (
                    <FluentSelect
                      className="settings-card__select"
                      ariaLabel={t("settings.comic_chat.model.title")}
                      value={subDraft.comic_custom_chat_model}
                      placeholder="--"
                      options={customModels}
                      onChange={(value) => {
                        if (value) updateSub("comic_custom_chat_model", value);
                      }}
                    />
                  ) : (
                    <Input
                      className="settings-card__select"
                      aria-label={t("settings.comic_chat.model.title")}
                      value={subDraft.comic_custom_chat_model}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(_event, data) => updateSub("comic_custom_chat_model", data.value)}
                    />
                  )}
                  <Button disabled={fetchingModels} onClick={() => runAsync(fetchCustomModels())}>
                    {t("settings.comic_chat.fetch_models")}
                  </Button>
                </div>
              </SettingCard>
              <SettingCard
                icon={Edit20Regular}
                title={t("settings.comic_chat.body.title")}
                content={t("settings.comic_chat.body.content")}
              >
                <Input
                  className="settings-card__input"
                  aria-label={t("settings.comic_chat.body.title")}
                  placeholder='{"temperature": 0.8}'
                  value={subDraft.comic_custom_chat_body}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(_event, data) => updateSub("comic_custom_chat_body", data.value)}
                />
              </SettingCard>
            </div>
          ) : null}

          {activeSub === "image_resize" ? (
            <div className="settings-group__cards">
              <SettingCard
                icon={Image20Regular}
                title={t("settings.image_resize.upload_enabled.title")}
                content={t("settings.image_resize.upload_enabled.content")}
              >
                <FlagSwitch
                  label={t("settings.image_resize.upload_enabled.title")}
                  checked={subDraft.image_resize_on_upload}
                  onChange={(checked) => updateSub("image_resize_on_upload", checked)}
                />
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.image_resize.upload_max_edge.title")}
                content={t("settings.image_resize.upload_max_edge.content")}
              >
                <NumberField
                  label={t("settings.image_resize.upload_max_edge.title")}
                  value={subDraft.image_resize_upload_max_edge}
                  range={UPLOAD_MAX_EDGE_RANGE}
                  onChange={(value) => updateSub("image_resize_upload_max_edge", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.image_resize.opaque_format.title")}
                content={t("settings.image_resize.opaque_format.content")}
              >
                <FluentSelect
                  className="settings-card__select"
                  value={subDraft.image_upload_opaque_format}
                  options={UPLOAD_OPAQUE_FORMATS.map((fmt) => ({
                    value: fmt,
                    label: t(`settings.image_resize.format.${fmt}`),
                  }))}
                  ariaLabel={t("settings.image_resize.opaque_format.title")}
                  onChange={(value) => updateSub("image_upload_opaque_format", normalizeOpaqueFormat(value))}
                />
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.image_resize.transparent_format.title")}
                content={t("settings.image_resize.transparent_format.content")}
              >
                <FluentSelect
                  className="settings-card__select"
                  value={subDraft.image_upload_transparent_format}
                  options={UPLOAD_TRANSPARENT_FORMATS.map((fmt) => ({
                    value: fmt,
                    label: t(`settings.image_resize.format.${fmt}`),
                  }))}
                  ariaLabel={t("settings.image_resize.transparent_format.title")}
                  onChange={(value) => updateSub("image_upload_transparent_format", normalizeTransparentFormat(value))}
                />
              </SettingCard>
              {subDraft.image_upload_opaque_format === "jpeg" || subDraft.image_upload_transparent_format === "jpeg" ? (
                <SettingCard
                  icon={Image20Regular}
                  title={t("settings.image_resize.jpeg_quality.title")}
                  content={t("settings.image_resize.jpeg_quality.content")}
                >
                  <SliderField
                    label={t("settings.image_resize.jpeg_quality.title")}
                    value={subDraft.image_upload_jpeg_quality}
                    range={IMAGE_QUALITY_RANGE}
                    defaultValue={DEFAULT_CONFIG.image_upload_jpeg_quality}
                    onChange={(value) => updateSub("image_upload_jpeg_quality", value)}
                  />
                </SettingCard>
              ) : null}
              {subDraft.image_upload_opaque_format === "webp" || subDraft.image_upload_transparent_format === "webp" ? (
                <SettingCard
                  icon={Image20Regular}
                  title={t("settings.image_resize.webp_quality.title")}
                  content={t("settings.image_resize.webp_quality.content")}
                >
                  <SliderField
                    label={t("settings.image_resize.webp_quality.title")}
                    value={subDraft.image_upload_webp_quality}
                    range={IMAGE_QUALITY_RANGE}
                    defaultValue={DEFAULT_CONFIG.image_upload_webp_quality}
                    valueLabel={
                      subDraft.image_upload_webp_quality >= 100
                        ? t("settings.image_resize.webp_lossless_badge")
                        : String(subDraft.image_upload_webp_quality)
                    }
                    onChange={(value) => updateSub("image_upload_webp_quality", value)}
                  />
                </SettingCard>
              ) : null}
              <SettingCard
                icon={Image20Regular}
                title={t("settings.image_resize.compress_threshold.title")}
                content={t("settings.image_resize.compress_threshold.content")}
              >
                <div className="settings-threshold-control">
                  <Input
                    className="settings-threshold-control__input"
                    type="text"
                    inputMode="decimal"
                    aria-label={t("settings.image_resize.compress_threshold.title")}
                    placeholder="1"
                    value={compressThresholdText}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(_event, data) => {
                      const next = data.value;
                      if (next === "" || /^\d*\.?\d*$/.test(next)) {
                        setCompressThresholdText(next);
                        setSubDirty(true);
                        const parsed = parseDecimalInput(next);
                        if (parsed !== null) {
                          updateSub("image_upload_compress_threshold_value", parsed);
                        }
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseDecimalInput(compressThresholdText);
                      const clamped = clampDecimalToRange(
                        parsed ?? subDraft.image_upload_compress_threshold_value,
                        COMPRESS_THRESHOLD_RANGE,
                      );
                      updateSub("image_upload_compress_threshold_value", clamped);
                      setCompressThresholdText(String(clamped));
                    }}
                  />
                  <FluentSelect
                    className="settings-threshold-control__unit"
                    value={subDraft.image_upload_compress_threshold_unit}
                    options={COMPRESS_THRESHOLD_UNITS}
                    ariaLabel={t("settings.image_resize.compress_threshold.title")}
                    onChange={(value) =>
                      updateSub("image_upload_compress_threshold_unit", normalizeCompressThresholdUnit(value))
                    }
                  />
                </div>
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.image_resize.extract_enabled.title")}
                content={t("settings.image_resize.extract_enabled.content")}
              >
                <FlagSwitch
                  label={t("settings.image_resize.extract_enabled.title")}
                  checked={subDraft.image_resize_on_extract}
                  onChange={(checked) => updateSub("image_resize_on_extract", checked)}
                />
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.image_resize.extract_max_edge.title")}
                content={t("settings.image_resize.extract_max_edge.content")}
              >
                <NumberField
                  label={t("settings.image_resize.extract_max_edge.title")}
                  value={subDraft.image_resize_extract_max_edge}
                  range={EXTRACT_MAX_EDGE_RANGE}
                  onChange={(value) => updateSub("image_resize_extract_max_edge", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Folder20Regular}
                title={t("settings.image_resize.save_to_input.title")}
                content={t("settings.image_resize.save_to_input.content")}
              >
                <FlagSwitch
                  label={t("settings.image_resize.save_to_input.title")}
                  checked={subDraft.image_resize_save_to_input}
                  onChange={(checked) => updateSub("image_resize_save_to_input", checked)}
                />
              </SettingCard>
            </div>
          ) : null}

          {activeSub === "timeouts" ? (
            <div className="settings-group__cards">
              <SettingCard
                icon={Clock20Regular}
                title={t("settings.timeouts.connect.title")}
                content={t("settings.timeouts.connect.content")}
              >
                <NumberField
                  label={t("settings.timeouts.connect.title")}
                  value={subDraft.timeout_connect_secs}
                  range={TIMEOUT_CONNECT_RANGE}
                  onChange={(value) => updateSub("timeout_connect_secs", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Clock20Regular}
                title={t("settings.timeouts.submit.title")}
                content={t("settings.timeouts.submit.content")}
              >
                <NumberField
                  label={t("settings.timeouts.submit.title")}
                  value={subDraft.timeout_submit_secs}
                  range={TIMEOUT_SUBMIT_RANGE}
                  onChange={(value) => updateSub("timeout_submit_secs", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Clock20Regular}
                title={t("settings.timeouts.result.title")}
                content={t("settings.timeouts.result.content")}
              >
                <NumberField
                  label={t("settings.timeouts.result.title")}
                  value={subDraft.timeout_result_secs}
                  range={TIMEOUT_RESULT_RANGE}
                  onChange={(value) => updateSub("timeout_result_secs", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Clock20Regular}
                title={t("settings.timeouts.download.title")}
                content={t("settings.timeouts.download.content")}
              >
                <NumberField
                  label={t("settings.timeouts.download.title")}
                  value={subDraft.timeout_download_secs}
                  range={TIMEOUT_DOWNLOAD_RANGE}
                  onChange={(value) => updateSub("timeout_download_secs", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Clock20Regular}
                title={t("settings.timeouts.chat.title")}
                content={t("settings.timeouts.chat.content")}
              >
                <NumberField
                  label={t("settings.timeouts.chat.title")}
                  value={subDraft.timeout_chat_secs}
                  range={TIMEOUT_CHAT_RANGE}
                  onChange={(value) => updateSub("timeout_chat_secs", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Clock20Regular}
                title={t("settings.timeouts.site.title")}
                content={t("settings.timeouts.site.content")}
              >
                <NumberField
                  label={t("settings.timeouts.site.title")}
                  value={subDraft.timeout_site_secs}
                  range={TIMEOUT_SITE_RANGE}
                  onChange={(value) => updateSub("timeout_site_secs", value)}
                />
              </SettingCard>
            </div>
          ) : null}

          {activeSub === "proxy" ? (
            <div className="settings-group__cards">
              <SettingCard
                icon={Globe20Regular}
                title={t("settings.proxy.enabled.title")}
                content={t("settings.proxy.enabled.content")}
              >
                <FlagSwitch
                  label={t("settings.proxy.enabled.title")}
                  checked={subDraft.proxy_enabled}
                  onChange={(checked) => updateSub("proxy_enabled", checked)}
                />
              </SettingCard>
              <div className={subDraft.proxy_enabled ? "settings-proxy-tier" : "settings-proxy-tier settings-proxy-tier--disabled"}>
                <SettingCard
                  icon={Globe20Regular}
                  title={t("settings.proxy.all.title")}
                  content={t("settings.proxy.all.content")}
                >
                  <FlagSwitch
                    label={t("settings.proxy.all.title")}
                    checked={subDraft.proxy_all}
                    disabled={!subDraft.proxy_enabled}
                    onChange={(checked) => updateSub("proxy_all", checked)}
                  />
                </SettingCard>
                <div
                  className={
                    subDraft.proxy_enabled && !subDraft.proxy_all
                      ? "settings-proxy-scopes"
                      : "settings-proxy-scopes settings-proxy-tier--disabled"
                  }
                >
                  <SettingCard
                    icon={Globe20Regular}
                    title={t("settings.proxy.scope_grsai_api.title")}
                    content={t("settings.proxy.scope_grsai_api.content")}
                  >
                    <FlagSwitch
                      label={t("settings.proxy.scope_grsai_api.title")}
                      checked={subDraft.proxy_for_grsai_api}
                      disabled={!subDraft.proxy_enabled || subDraft.proxy_all}
                      onChange={(checked) => updateSub("proxy_for_grsai_api", checked)}
                    />
                  </SettingCard>
                  <SettingCard
                    icon={Globe20Regular}
                    title={t("settings.proxy.scope_grsai_site.title")}
                    content={t("settings.proxy.scope_grsai_site.content")}
                  >
                    <FlagSwitch
                      label={t("settings.proxy.scope_grsai_site.title")}
                      checked={subDraft.proxy_for_grsai_site}
                      disabled={!subDraft.proxy_enabled || subDraft.proxy_all}
                      onChange={(checked) => updateSub("proxy_for_grsai_site", checked)}
                    />
                  </SettingCard>
                  <SettingCard
                    icon={Edit20Regular}
                    title={t("settings.proxy.scope_custom_llm.title")}
                    content={t("settings.proxy.scope_custom_llm.content")}
                  >
                    <FlagSwitch
                      label={t("settings.proxy.scope_custom_llm.title")}
                      checked={subDraft.proxy_for_custom_llm}
                      disabled={!subDraft.proxy_enabled || subDraft.proxy_all}
                      onChange={(checked) => updateSub("proxy_for_custom_llm", checked)}
                    />
                  </SettingCard>
                  <SettingCard
                    icon={ArrowDownload20Regular}
                    title={t("settings.proxy.scope_models.title")}
                    content={t("settings.proxy.scope_models.content")}
                  >
                    <FlagSwitch
                      label={t("settings.proxy.scope_models.title")}
                      checked={subDraft.proxy_for_models}
                      disabled={!subDraft.proxy_enabled || subDraft.proxy_all}
                      onChange={(checked) => updateSub("proxy_for_models", checked)}
                    />
                  </SettingCard>
                </div>
              </div>
              <SettingCard
                icon={Globe20Regular}
                title={t("settings.proxy.protocol.title")}
                content={t("settings.proxy.protocol.content")}
              >
                <FluentSelect
                  className="settings-card__select"
                  value={subDraft.proxy_protocol}
                  options={PROXY_PROTOCOLS.map((proto) => ({ value: proto, label: proto.toUpperCase() }))}
                  ariaLabel={t("settings.proxy.protocol.title")}
                  onChange={(value) => updateSub("proxy_protocol", normalizeProxyProtocol(value))}
                />
              </SettingCard>
              <SettingCard
                icon={Globe20Regular}
                title={t("settings.proxy.host.title")}
                content={t("settings.proxy.host.content")}
              >
                <Input
                  className="settings-card__input"
                  aria-label={t("settings.proxy.host.title")}
                  placeholder="127.0.0.1"
                  value={subDraft.proxy_host}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(_event, data) => updateSub("proxy_host", data.value)}
                />
              </SettingCard>
              <SettingCard
                icon={Globe20Regular}
                title={t("settings.proxy.port.title")}
                content={t("settings.proxy.port.content")}
              >
                <NumberField
                  label={t("settings.proxy.port.title")}
                  value={subDraft.proxy_port}
                  range={PROXY_PORT_RANGE}
                  onChange={(value) => updateSub("proxy_port", value)}
                />
              </SettingCard>
              <SettingCard
                icon={ShieldKeyhole20Regular}
                title={t("settings.proxy.username.title")}
                content={t("settings.proxy.username.content")}
              >
                <Input
                  className="settings-card__input"
                  aria-label={t("settings.proxy.username.title")}
                  value={subDraft.proxy_username}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(_event, data) => updateSub("proxy_username", data.value)}
                />
              </SettingCard>
              <SettingCard
                icon={ShieldKeyhole20Regular}
                title={t("settings.proxy.password.title")}
                content={t("settings.proxy.password.content")}
              >
                <form autoComplete="off" onSubmit={(event) => event.preventDefault()}>
                  <Input
                    className="settings-card__input"
                    type="password"
                    aria-label={t("settings.proxy.password.title")}
                    value={subDraft.proxy_password}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(_event, data) => updateSub("proxy_password", data.value)}
                  />
                </form>
              </SettingCard>
              <SettingCard
                icon={Pulse20Regular}
                title={t("settings.proxy.test.title")}
                content={t("settings.proxy.test.content")}
              >
                <Button disabled={testingProxy} onClick={() => runAsync(testProxy())}>
                  {testingProxy ? t("settings.proxy.testing") : t("settings.proxy.test_btn")}
                </Button>
              </SettingCard>
            </div>
          ) : null}

          {activeSub === "local_models" ? (
            <div className="settings-group__cards">
              <SettingCard
                icon={Globe20Regular}
                title={t("settings.models.mirror.title")}
                content={t("settings.models.mirror.content")}
              >
                <Input
                  className="settings-card__input"
                  aria-label={t("settings.models.mirror.title")}
                  placeholder="https://huggingface.co (e.g. https://hf-mirror.com)"
                  value={subDraft.hf_mirror_url}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(_event, data) => updateSub("hf_mirror_url", data.value)}
                />
              </SettingCard>
              <SettingCard
                icon={Pulse20Regular}
                title={t("settings.models.ep.title")}
                content={t("settings.models.ep.content")}
              >
                <FluentSelect
                  className="settings-card__select"
                  value={subDraft.extract_execution_provider}
                  options={[
                    { value: "auto", label: t("settings.models.ep.auto") },
                    { value: "cpu", label: t("settings.models.ep.cpu") },
                  ]}
                  ariaLabel={t("settings.models.ep.title")}
                  onChange={(value) => updateSub("extract_execution_provider", normalizeExecutionProvider(value))}
                />
              </SettingCard>
              <SettingCard
                icon={Pulse20Regular}
                title={t("settings.models.gpu.title")}
                content={
                  gpuAdapters.length > 0
                    ? t("settings.models.gpu.content")
                    : t("settings.models.gpu_none")
                }
              >
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <FluentSelect
                    className="settings-card__select"
                    value={String(effectiveGpuDeviceId(subDraft.extract_gpu_device_id, gpuAdapters))}
                    options={gpuSelectOptions}
                    disabled={subDraft.extract_execution_provider === "cpu"}
                    ariaLabel={t("settings.models.gpu.title")}
                    onChange={(value) => {
                      const n = Number(value);
                      updateSub("extract_gpu_device_id", Number.isFinite(n) ? Math.trunc(n) : -1);
                    }}
                  />
                  <Button
                    size="small"
                    appearance="subtle"
                    className="settings-nowrap-btn"
                    icon={<ArrowSync20Regular />}
                    disabled={probingGpus}
                    onClick={() => runAsync(refreshGpuAdapters())}
                  >
                    {t("settings.models.gpu.refresh")}
                  </Button>
                </div>
              </SettingCard>
              <SettingCard
                icon={Folder20Regular}
                title={t("settings.models.save_to_input.title")}
                content={t("settings.models.save_to_input.content")}
              >
                <FlagSwitch
                  label={t("settings.models.save_to_input.title")}
                  checked={subDraft.extract_save_to_input}
                  onChange={(checked) => updateSub("extract_save_to_input", checked)}
                />
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.models.active_depth.title")}
                content={t("settings.models.active_depth.content")}
              >
                <FluentSelect
                  className="settings-card__select"
                  value={subDraft.extract_depth_model}
                  options={localModelsByCategory("depth").map((m) => ({ value: m.id, label: m.name }))}
                  ariaLabel={t("settings.models.active_depth.title")}
                  onChange={(value) => updateSub("extract_depth_model", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.models.active_pose2d.title")}
                content={t("settings.models.active_pose2d.content")}
              >
                <FluentSelect
                  className="settings-card__select"
                  value={subDraft.extract_pose2d_model}
                  options={localModelsByCategory("pose2d").map((m) => ({ value: m.id, label: m.name }))}
                  ariaLabel={t("settings.models.active_pose2d.title")}
                  onChange={(value) => updateSub("extract_pose2d_model", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.models.active_pose3d.title")}
                content={t("settings.models.active_pose3d.content")}
              >
                <FluentSelect
                  className="settings-card__select"
                  value={subDraft.extract_pose3d_model}
                  options={localModelsByCategory("pose3d").map((m) => ({ value: m.id, label: m.name }))}
                  ariaLabel={t("settings.models.active_pose3d.title")}
                  onChange={(value) => updateSub("extract_pose3d_model", value)}
                />
              </SettingCard>
              <SettingCard
                icon={Image20Regular}
                title={t("settings.models.active_detector.title")}
                content={t("settings.models.active_detector.content")}
              >
                <FluentSelect
                  className="settings-card__select"
                  value={subDraft.extract_detector_model}
                  options={localModelsByCategory("detector").map((m) => ({ value: m.id, label: m.name }))}
                  ariaLabel={t("settings.models.active_detector.title")}
                  onChange={(value) => updateSub("extract_detector_model", value)}
                />
              </SettingCard>

              <div className="settings-models-list">
                {LOCAL_MODELS.map((spec) => {
                  const entry = localModels.entries[spec.id];
                  const status = entry?.status ?? "missing";
                  const downloading = entry?.downloading === true;
                  const verifying = !downloading && entry?.verifying === true;
                  const ratio =
                    entry && entry.total && entry.total > 0
                      ? Math.min(1, entry.downloaded / entry.total)
                      : undefined;
                  const sizeLabel =
                    status !== "missing" && entry && entry.sizeBytes > 0
                      ? `${(entry.sizeBytes / (1024 * 1024)).toFixed(1)} MB`
                      : `~${spec.approxSizeMB} MB`;
                  const partPrefix =
                    entry && (entry.fileCount ?? 1) > 1
                      ? `(${Math.min((entry.fileIndex ?? 0) + 1, entry.fileCount ?? 1)}/${entry.fileCount}) `
                      : "";
                  const statusKey =
                    downloading
                      ? entry?.stage === "extracting"
                        ? "settings.models.status.extracting"
                        : "settings.models.status.downloading"
                      : verifying
                        ? "settings.models.status.verifying"
                        : status === "verified"
                          ? "settings.models.status.verified"
                          : status === "unverified"
                            ? "settings.models.status.unverified"
                            : status === "hash_mismatch"
                              ? "settings.models.status.mismatch"
                              : "settings.models.status.missing";
                  const statusClass =
                    downloading || verifying
                      ? "model-badge model-badge--busy"
                      : status === "verified" || status === "unverified"
                        ? "model-badge model-badge--ok"
                        : status === "hash_mismatch"
                          ? "model-badge model-badge--warn"
                          : "model-badge model-badge--missing";
                  return (
                    <div key={spec.id} className="settings-model-row">
                      <div className="settings-model-row__main">
                        <div className="settings-model-row__title-line">
                          <span className="settings-model-row__name">{spec.name}</span>
                          <span className="settings-model-row__cat">{t(`settings.models.cat.${spec.category}`)}</span>
                          <span className={statusClass}>{t(statusKey)}</span>
                          <span className="settings-model-row__size">{sizeLabel}</span>
                        </div>
                        <div className="settings-model-row__desc">{t(spec.descriptionKey)}</div>
                        <div className="settings-model-row__path">{`models/${spec.relativePath}`}</div>
                        {localModelFiles(spec).map((file) => {
                          const fileUrl = resolveModelDownloadUrl(spec, subDraft.hf_mirror_url, file.hfPath);
                          return (
                            <div key={file.relativePath} className="settings-model-row__url-line">
                              <span className="settings-model-row__url" title={fileUrl}>{fileUrl}</span>
                              <Tooltip content={t("settings.models.copy_url")} relationship="label">
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  className="settings-model-row__copy-btn"
                                  icon={<Copy20Regular />}
                                  aria-label={t("settings.models.copy_url")}
                                  onClick={() => runAsync(copyDownloadUrl(fileUrl))}
                                />
                              </Tooltip>
                            </div>
                          );
                        })}
                        {downloading || verifying ? (
                          <div className="settings-model-row__progress">
                            <ProgressBar value={verifying ? undefined : ratio} />
                            <span className="settings-model-row__progress-text">
                              {verifying
                                ? t("settings.models.status.verifying")
                                : entry?.stage === "extracting"
                                  ? t("settings.models.status.extracting")
                                  : entry?.total
                                    ? `${partPrefix}${(entry.downloaded / (1024 * 1024)).toFixed(1)} / ${(entry.total / (1024 * 1024)).toFixed(1)} MB`
                                    : `${partPrefix}${((entry?.downloaded ?? 0) / (1024 * 1024)).toFixed(1)} MB`}
                            </span>
                          </div>
                        ) : null}
                      </div>
                      <div className="settings-model-row__actions">
                        {downloading ? (
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<Dismiss20Regular />}
                            onClick={() => runAsync(cancelModelDownload(spec.id))}
                          >
                            {t("settings.models.cancel")}
                          </Button>
                        ) : verifying ? (
                          <Button
                            size="small"
                            appearance="subtle"
                            disabled
                            icon={<Spinner size="tiny" />}
                          >
                            {t("settings.models.status.verifying")}
                          </Button>
                        ) : (
                          <>
                            {spec.manualDownload ? (
                              status === "missing" ? (
                                <span className="settings-model-row__manual">{t("settings.models.manual_hint")}</span>
                              ) : null
                            ) : (
                              <Button
                                size="small"
                                appearance={status === "missing" || status === "hash_mismatch" ? "primary" : "subtle"}
                                icon={<ArrowDownload20Regular />}
                                onClick={() => runAsync(startModelDownload(spec))}
                              >
                                {status === "missing"
                                  ? t("settings.models.download")
                                  : t("settings.models.redownload")}
                              </Button>
                            )}
                            {status !== "missing" ? (
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={<Delete20Regular />}
                                onClick={() => runAsync(removeModel(spec))}
                              >
                                {t("settings.models.delete")}
                              </Button>
                            ) : null}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        <div className="settings-subpage__footer">
          <span className="settings-subpage__hint">{t("settings.sub.staged_hint")}</span>
          <div className="settings-subpage__footer-actions">
            <Button appearance="secondary" onClick={cancelSubSection}>
              {t("settings.sub.cancel")}
            </Button>
            <Button appearance="primary" onClick={confirmSubSection}>
              {t("settings.sub.confirm")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // ======================= 主设置视图渲染 =======================
  return (
    <div className="page settings-page">
      <div
        ref={mainScrollRef}
        className={dirty ? "settings-page__scroll settings-page__scroll--with-banner" : "settings-page__scroll"}
      >
        <section className="settings-group">
          <h2 className="settings-group__title">{t("settings.general")}</h2>
          <div className="settings-group__cards">
            <SettingCard icon={Globe20Regular} title={t("settings.language.title")} content={t("settings.language.content")}>
              <FluentSelect
                className="settings-card__select"
                value={draft.language}
                options={languageItems().map(({ code, label }) => ({ value: code, label }))}
                ariaLabel={t("settings.language.title")}
                onChange={(value) => update("language", normalizeLanguage(value))}
              />
            </SettingCard>
            <SettingCard icon={PaintBrush20Regular} title={t("settings.theme.title")} content={t("settings.theme.content")}>
              <FluentSelect
                className="settings-card__select"
                value={draft.theme}
                options={THEME_MODES.map((mode) => ({ value: mode, label: t(`theme.${mode}`) }))}
                ariaLabel={t("settings.theme.title")}
                onChange={(value) => update("theme", value)}
              />
            </SettingCard>
            <div className="settings-card settings-card--accent">
              <div className="settings-card__header">
                <Color20Regular className="settings-card__icon" />
                <div className="settings-card__text">
                  <span className="settings-card__title">{t("settings.accent_color.title")}</span>
                  <div className="settings-card__content">{t("settings.accent_color.content")}</div>
                </div>
                <div className="settings-card__control accent-controls">
                  <span className="accent-current" title={activeSwatchName ? `${activeSwatchName} (${accent.toUpperCase()})` : accent.toUpperCase()}>
                    <i className="accent-current__dot" style={{ backgroundColor: accent }} />
                    {activeSwatchName ? <span className="accent-current__name">{activeSwatchName}</span> : null}
                    <span className="accent-current__hex">{accent.toUpperCase()}</span>
                  </span>
                  <FluentSelect
                    className="accent-palette-select"
                    value={accentPaletteId}
                    options={accentPaletteOptions}
                    ariaLabel={t("settings.accent_color.palette")}
                    onChange={(value) => {
                      setAccentPaletteId(value as AccentPaletteId);
                      setAccentSearch("");
                      setSelectedSwatchName(null);
                    }}
                  />
                  <label
                    className={inAnyPalette ? "accent-swatch accent-swatch--custom" : "accent-swatch accent-swatch--custom accent-swatch--active"}
                    title={`${t("settings.accent_color.custom")} (${accent.toUpperCase()})`}
                  >
                    <input
                      type="color"
                      value={accent}
                      aria-label={t("settings.accent_color.custom")}
                      onChange={(event) => {
                        const next = normalizeAccentColor(event.target.value);
                        if (!next) return;
                        update("accent_color", next);
                        setAccentHexInput(next.toUpperCase());
                        setSelectedSwatchName(null);
                      }}
                    />
                  </label>
                  <Input
                    className="accent-hex-input"
                    size="small"
                    aria-label={t("settings.accent_color.custom")}
                    placeholder={t("settings.accent_color.hex_placeholder")}
                    value={accentHexInput}
                    maxLength={7}
                    onChange={(_event, data) => {
                      const raw = data.value;
                      setAccentHexInput(raw);
                      setDirty(true);
                      const trimmed = raw.trim();
                      if (/^#?[0-9a-f]{6}$/i.test(trimmed)) {
                        const normalized = normalizeAccentColor(trimmed.startsWith("#") ? trimmed : `#${trimmed}`);
                        if (normalized) {
                          update("accent_color", normalized);
                          setSelectedSwatchName(null);
                        }
                      }
                    }}
                    onBlur={() => {
                      const trimmed = accentHexInput.trim();
                      const candidate = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
                      const normalized = normalizeAccentColor(candidate);
                      if (normalized) {
                        if (normalized !== accent) update("accent_color", normalized);
                        setAccentHexInput(normalized.toUpperCase());
                        setSelectedSwatchName(null);
                      } else {
                        setAccentHexInput(accent.toUpperCase());
                      }
                    }}
                  />
                </div>
              </div>
              <div className="accent-tray">
                {accentPaletteHasSearch(accentPaletteId) ? (
                  <div className="accent-search-row">
                    <Input
                      className="accent-search-input"
                      size="small"
                      value={accentSearch}
                      placeholder={t("pose.color.search")}
                      aria-label={t("pose.color.search")}
                      onChange={(_event, data) => setAccentSearch(data.value)}
                    />
                    <span className="accent-search-count">
                      {accentSearch.trim()
                        ? `${filteredAccentSwatches.length} / ${accentEntries.length}`
                        : String(accentEntries.length)}
                    </span>
                  </div>
                ) : null}
                {filteredAccentSwatches.length > 0 ? (
                  <div className="accent-palette" role="radiogroup" aria-label={t("settings.accent_color.title")}>
                    {(() => {
                      const firstMatchName = accentEntries.find((item) => item.hex === accent)?.name;
                      return filteredAccentSwatches.map((entry) => {
                        const activeSwatch =
                          entry.hex === accent &&
                          (selectedSwatchName ? entry.name === selectedSwatchName : firstMatchName === entry.name);
                        const tooltip =
                          accentPaletteId === "classic"
                            ? entry.hex.toUpperCase()
                            : `${entry.name} (${entry.hex.toUpperCase()})`;
                        return (
                          <button
                            key={`${accentPaletteId}-${entry.name}`}
                            type="button"
                            role="radio"
                            aria-checked={activeSwatch}
                            aria-label={tooltip}
                            title={tooltip}
                            className={activeSwatch ? "accent-swatch accent-swatch--active" : "accent-swatch"}
                            style={{ "--swatch": entry.hex } as CSSProperties}
                            onClick={() => {
                              update("accent_color", entry.hex);
                              setAccentHexInput(entry.hex.toUpperCase());
                              setSelectedSwatchName(entry.name);
                            }}
                          />
                        );
                      });
                    })()}
                  </div>
                ) : (
                  <div className="accent-empty">{t("settings.accent_color.no_match")}</div>
                )}
              </div>
            </div>
            <SettingCard
              icon={Eye20Regular}
              title={t("settings.preview_mode.title")}
              content={t("settings.preview_mode.content")}
            >
              <FluentSelect
                className="settings-card__select"
                value={draft.preview_mode}
                options={[
                  { value: "internal", label: t("settings.preview_mode.internal") },
                  { value: "system", label: t("settings.preview_mode.system") },
                ]}
                ariaLabel={t("settings.preview_mode.title")}
                onChange={(value) => update("preview_mode", normalizePreviewMode(value))}
              />
            </SettingCard>
            <SettingCard icon={ArrowSync20Regular} title={t("settings.retries.title")} content={t("settings.retries.content")}>
              <SliderField
                label={t("settings.retries.title")}
                value={draft.max_retries}
                range={MAX_RETRIES_RANGE}
                defaultValue={DEFAULT_CONFIG.max_retries}
                onChange={(value) => update("max_retries", value)}
              />
            </SettingCard>
            <SettingCard
              icon={ArrowUpload20Regular}
              title={t("settings.submit_concurrency.title")}
              content={t("settings.submit_concurrency.content")}
            >
              <NumberField
                label={t("settings.submit_concurrency.title")}
                value={draft.submit_concurrency}
                range={SUBMIT_CONCURRENCY_RANGE}
                onChange={(value) => update("submit_concurrency", value)}
              />
            </SettingCard>
            <SettingCard
              icon={ArrowSync20Regular}
              title={t("settings.vip_retry.title")}
              content={
                <>
                  {t("settings.vip_retry.content")}
                  <br />
                  {t("settings.vip_retry.models", { models: VIP_MODELS.join(", ") })}
                </>
              }
            >
              <FlagSwitch
                label={t("settings.vip_retry.title")}
                checked={draft.vip_moderation_auto_retry}
                onChange={(checked) => update("vip_moderation_auto_retry", checked)}
              />
            </SettingCard>
            <SettingCard icon={History20Regular} title={t("settings.history.title")} content={t("settings.history.content")}>
              <SliderField
                label={t("settings.history.title")}
                value={draft.history_items_per_page}
                range={HISTORY_ITEMS_RANGE}
                defaultValue={DEFAULT_CONFIG.history_items_per_page}
                onChange={(value) => update("history_items_per_page", value)}
              />
            </SettingCard>
          </div>
        </section>

        <section className="settings-group">
          <h2 className="settings-group__title">{t("settings.format")}</h2>
          <div className="settings-group__cards">
            <SettingCard icon={Edit20Regular} title={t("settings.format_enable.title")} content={t("settings.format_enable.content")}>
              <FlagSwitch
                label={t("settings.format_enable.title")}
                checked={draft.text_format_enabled}
                onChange={(checked) => update("text_format_enabled", checked)}
              />
            </SettingCard>
            <SettingCard icon={TextFont20Regular} title={t("settings.font_size.title")} content={t("settings.font_size.content")}>
              <Input
                className="settings-card__number"
                type="text"
                inputMode="decimal"
                aria-label={t("settings.font_size.title")}
                placeholder="9"
                value={fontSizeText}
                autoComplete="off"
                spellCheck={false}
                onChange={(_event, data) => {
                  const next = data.value;
                  if (next === "" || /^\d*\.?\d*$/.test(next)) {
                    setFontSizeText(next);
                    setDirty(true);
                    const parsed = parseDecimalInput(next);
                    if (parsed !== null) {
                      update("text_font_size", parsed);
                    }
                  }
                }}
                onBlur={() => {
                  const parsed = parseDecimalInput(fontSizeText);
                  const clamped = clampDecimalToRange(parsed ?? draft.text_font_size, FONT_SIZE_RANGE);
                  if (clamped !== draft.text_font_size) update("text_font_size", clamped);
                  setFontSizeText(String(clamped));
                }}
              />
            </SettingCard>
            <SettingCard icon={TextFont20Regular} title={t("settings.font_family.title")} content={t("settings.font_family.content")}>
              <FluentSelect
                className="settings-card__select"
                value={draft.text_font_family}
                options={FONT_FAMILIES}
                ariaLabel={t("settings.font_family.title")}
                onChange={(value) => update("text_font_family", value)}
              />
            </SettingCard>
            <SettingCard icon={TextAlignLeft20Regular} title={t("settings.wrap.title")} content={t("settings.wrap.content")}>
              <FlagSwitch
                label={t("settings.wrap.title")}
                checked={draft.text_auto_wrap}
                onChange={(checked) => update("text_auto_wrap", checked)}
              />
            </SettingCard>
            <SettingCard
              icon={TextFont20Regular}
              title={t("settings.pose_watermark_ratio.title")}
              content={t("settings.pose_watermark_ratio.content")}
            >
              <Input
                className="settings-card__number"
                type="text"
                inputMode="decimal"
                aria-label={t("settings.pose_watermark_ratio.title")}
                placeholder="0.02"
                value={watermarkRatioText}
                autoComplete="off"
                spellCheck={false}
                onChange={(_event, data) => {
                  const next = data.value;
                  if (next === "" || /^(?:0(?:\.\d{0,4})?|\.\d{0,4})$/.test(next)) {
                    setWatermarkRatioText(next);
                    setDirty(true);
                    const parsed = parseDecimalInput(next);
                    if (parsed !== null && parsed > 0 && parsed < 1) {
                      update("pose_watermark_area_ratio", parsed);
                    }
                  }
                }}
                onBlur={() => {
                  const parsed = parseDecimalInput(watermarkRatioText);
                  const clamped = clampOpenUnitRatio(
                    parsed ?? draft.pose_watermark_area_ratio,
                    DEFAULT_CONFIG.pose_watermark_area_ratio,
                  );
                  if (clamped !== draft.pose_watermark_area_ratio) update("pose_watermark_area_ratio", clamped);
                  setWatermarkRatioText(String(clamped));
                }}
              />
            </SettingCard>
            <SettingCard
              icon={TextFont20Regular}
              title={t("settings.pose_label_ratio.title")}
              content={t("settings.pose_label_ratio.content")}
            >
              <Input
                className="settings-card__number"
                type="text"
                inputMode="decimal"
                aria-label={t("settings.pose_label_ratio.title")}
                placeholder="0.003"
                value={labelRatioText}
                autoComplete="off"
                spellCheck={false}
                onChange={(_event, data) => {
                  const next = data.value;
                  if (next === "" || /^(?:0(?:\.\d{0,4})?|\.\d{0,4})$/.test(next)) {
                    setLabelRatioText(next);
                    setDirty(true);
                    const parsed = parseDecimalInput(next);
                    if (parsed !== null && parsed > 0 && parsed < 1) {
                      update("pose_label_area_ratio", parsed);
                    }
                  }
                }}
                onBlur={() => {
                  const parsed = parseDecimalInput(labelRatioText);
                  const clamped = clampOpenUnitRatio(
                    parsed ?? draft.pose_label_area_ratio,
                    DEFAULT_CONFIG.pose_label_area_ratio,
                  );
                  if (clamped !== draft.pose_label_area_ratio) update("pose_label_area_ratio", clamped);
                  setLabelRatioText(String(clamped));
                }}
              />
            </SettingCard>
          </div>
        </section>

        <section className="settings-group">
          <h2 className="settings-group__title">{t("settings.api")}</h2>
          <div className="settings-group__cards">
            <SettingCard icon={Globe20Regular} title={t("settings.api_url.title")} content={t("settings.api_url.content")}>
              <Input
                className="settings-card__input"
                aria-label={t("settings.api_url.title")}
                value={draft.api_base_url}
                autoComplete="off"
                spellCheck={false}
                onChange={(_event, data) => update("api_base_url", data.value)}
              />
            </SettingCard>
            <SettingCard icon={ShieldKeyhole20Regular} title={t("settings.api_key.title")} content={t("settings.api_key.content")}>
              <form autoComplete="off" onSubmit={(event) => event.preventDefault()}>
                <Input
                  className="settings-card__input"
                  type="password"
                  aria-label={t("settings.api_key.title")}
                  value={draft.api_key}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(_event, data) => update("api_key", data.value)}
                />
              </form>
            </SettingCard>
            <SettingCard icon={Globe20Regular} title={t("settings.grsai_site.title")} content={t("settings.grsai_site.content")}>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <Input
                  className="settings-card__select"
                  aria-label={t("settings.grsai_site.title")}
                  placeholder="grsai.ai"
                  value={draft.grsai_site_url}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(_event, data) => update("grsai_site_url", data.value)}
                />
                <Button
                  icon={<Pulse20Regular />}
                  disabled={fetchingSiteData}
                  onClick={() => runAsync(fetchGrsaiSiteData(draft.grsai_site_url))}
                >
                  {fetchingSiteData ? t("settings.grsai_site.fetching") : t("settings.grsai_site.fetch")}
                </Button>
              </div>
            </SettingCard>
          </div>
        </section>

        <section className="settings-group">
          <h2 className="settings-group__title">{t("settings.advanced_group")}</h2>
          <div className="settings-group__cards">
            <SettingCard icon={Edit20Regular} title={t("settings.comic_chat")} content={comicSummary}>
              <Button
                appearance="secondary"
                icon={<ChevronRight20Regular />}
                iconPosition="after"
                onClick={() => openSubSection("comic_chat")}
              >
                {t("settings.sub.open")}
              </Button>
            </SettingCard>
            <SettingCard icon={Image20Regular} title={t("settings.image_resize")} content={resizeSummary}>
              <Button
                appearance="secondary"
                icon={<ChevronRight20Regular />}
                iconPosition="after"
                onClick={() => openSubSection("image_resize")}
              >
                {t("settings.sub.open")}
              </Button>
            </SettingCard>
            <SettingCard icon={Clock20Regular} title={t("settings.timeouts")} content={timeoutsSummary}>
              <Button
                appearance="secondary"
                icon={<ChevronRight20Regular />}
                iconPosition="after"
                onClick={() => openSubSection("timeouts")}
              >
                {t("settings.sub.open")}
              </Button>
            </SettingCard>
            <SettingCard icon={Globe20Regular} title={t("settings.proxy")} content={proxySummary}>
              <Button
                appearance="secondary"
                icon={<ChevronRight20Regular />}
                iconPosition="after"
                onClick={() => openSubSection("proxy")}
              >
                {t("settings.sub.open")}
              </Button>
            </SettingCard>
            <SettingCard icon={ArrowDownload20Regular} title={t("settings.models")} content={modelsSummary}>
              <Button
                appearance="secondary"
                icon={<ChevronRight20Regular />}
                iconPosition="after"
                onClick={() => openSubSection("local_models")}
              >
                {t("settings.sub.open")}
              </Button>
            </SettingCard>
          </div>
        </section>

        <section className="settings-group">
          <h2 className="settings-group__title">{t("settings.output")}</h2>
          <div className="settings-group__cards">
            <SettingCard icon={Folder20Regular} title={t("settings.output.title")} content={draft.output_folder}>
              <Button icon={<FolderOpen20Regular />} onClick={() => runAsync(chooseFolder())}>
                {t("settings.output.choose")}
              </Button>
            </SettingCard>
          </div>
        </section>

        <section className="settings-group">
          <h2 className="settings-group__title">{t("settings.about")}</h2>
          <div className="settings-group__cards">
            <SettingCard icon={Info20Regular} title={t("settings.version.title")} content={t("main.title")}>
              <span className="settings-card__version">{`v${APP_VERSION}`}</span>
            </SettingCard>
          </div>
        </section>

        <div className="settings-page__footer">
          <Button appearance="primary" className="settings-page__save" onClick={save}>
            {t("settings.save")}
          </Button>
        </div>
      </div>

      {dirty ? (
        <div className="settings-dirty-banner" role="status" aria-live="polite">
          <div className="settings-dirty-banner__text">
            <Info20Regular className="settings-dirty-banner__icon" />
            <span>{t("settings.dirty_banner.message")}</span>
          </div>
          <Button appearance="primary" size="small" icon={<Save20Regular />} onClick={save}>
            {t("settings.save")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
