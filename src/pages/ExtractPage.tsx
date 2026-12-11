/**
 * 本地 AI 提取工作台（Extract Tab）：
 * 支持深度图（Depth Anything V2）、2D 姿势（DWPose / YOLO11-Pose）、3D 姿势（RTMW3D-X）提取与实时预览，
 * 支持一键发送到图像/视频/漫画生成页参考图区，以及将 3D/2D 姿势直接映射到 3D 姿势页的人偶上。
 * 所有提取与临时缩放产物按日期归档在 `input/YYYY-MM-DD/`，绝不写入 `history_tasks`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Checkbox, Slider, Spinner, Tooltip } from "@fluentui/react-components";
import {
  Accessibility20Regular,
  ClipboardPaste20Regular,
  Copy20Regular,
  Delete20Regular,
  Eye20Regular,
  Image20Regular,
  ImageAdd20Regular,
  Save20Regular,
  Send20Regular,
  Settings20Regular,
  Video20Regular,
} from "@fluentui/react-icons";
import ImageDropArea from "../components/ImageDropArea";
import type { ImageDropAreaHandle } from "../components/dropAreaTypes";
import { notice, noticeDetectorIssue } from "../components/Notice";
import { SegmentedHeader } from "../components/SegmentedHeader";
import { FluentSelect } from "../components/FluentSelect";
import { MAX_POSE_CHARACTERS } from "../core/posePalettes";
import { DEFAULT_CONFIG } from "../core/config";
import {
  DEFAULT_OPENPOSE_RENDER_OPTIONS,
  type DepthExtractResult,
  type DetectedPerson2D,
  type OpenPoseRenderOptions,
  type Pose2DExtractResult,
  type Pose3DExtractResult,
} from "../core/extractTypes";
import {
  RUNTIME_MODEL_ID,
  localModelSpec,
  normalizeExecutionProvider,
  normalizeModelSelection,
} from "../core/localModels";
import { useConfigValue } from "../hooks/useConfigValue";
import { useTr } from "../hooks/useLanguage";
import { platform } from "../platform";
import { runAsync } from "../platform/async";
import {
  missingAssetsFor,
  modelFilePathById,
  refreshLocalModels,
  useLocalModels,
} from "../state/localModels";
import { requestOpenSettingsSection, sendExtractToPose, sendPoseToPage, type PoseTransferTarget } from "../state/poseTransfer";
import { cfg } from "../state/config";
import { openPreview } from "../state/preview";
import { resolveOutputFolder } from "../state/services";
import { canvasToPngBytes, renderOpenPoseCanvas } from "./extractRender";
import "./ExtractPage.css";

type PreviewTab = "source" | "depth" | "pose2d" | "pose3d";

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function makeOutputStampName(kind: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  return `${kind}_${stamp}_${rand}.png`;
}

async function invertPngDataUrl(dataUrl: string): Promise<string> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("Failed to decode depth image"));
    img.src = dataUrl;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl;
  ctx.drawImage(img, 0, 0);
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = 255 - d[i];
    d[i + 1] = 255 - d[i + 1];
    d[i + 2] = 255 - d[i + 2];
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL("image/png");
}

export default function ExtractPage() {
  const t = useTr();
  const dropRef = useRef<ImageDropAreaHandle>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sourceImgRef = useRef<HTMLImageElement | null>(null);

  const extractResizeDefault =
    useConfigValue("image_resize_on_extract", DEFAULT_CONFIG.image_resize_on_extract) === true;
  const extractMaxEdgeRaw = Number(
    useConfigValue("image_resize_extract_max_edge", DEFAULT_CONFIG.image_resize_extract_max_edge),
  );
  const extractMaxEdge =
    Number.isFinite(extractMaxEdgeRaw) && extractMaxEdgeRaw > 0
      ? Math.trunc(extractMaxEdgeRaw)
      : DEFAULT_CONFIG.image_resize_extract_max_edge;

  const activeDepthModel = normalizeModelSelection(
    useConfigValue("extract_depth_model", DEFAULT_CONFIG.extract_depth_model),
    "depth",
    DEFAULT_CONFIG.extract_depth_model,
  );
  const activePose2dModel = normalizeModelSelection(
    useConfigValue("extract_pose2d_model", DEFAULT_CONFIG.extract_pose2d_model),
    "pose2d",
    DEFAULT_CONFIG.extract_pose2d_model,
  );
  const activePose3dModel = normalizeModelSelection(
    useConfigValue("extract_pose3d_model", DEFAULT_CONFIG.extract_pose3d_model),
    "pose3d",
    DEFAULT_CONFIG.extract_pose3d_model,
  );
  const activeDetectorModel = normalizeModelSelection(
    useConfigValue("extract_detector_model", DEFAULT_CONFIG.extract_detector_model),
    "detector",
    DEFAULT_CONFIG.extract_detector_model,
  );
  const epMode = normalizeExecutionProvider(
    useConfigValue("extract_execution_provider", DEFAULT_CONFIG.extract_execution_provider),
  );
  const gpuDeviceRaw = Number(useConfigValue("extract_gpu_device_id", DEFAULT_CONFIG.extract_gpu_device_id));
  const gpuDeviceId = Number.isFinite(gpuDeviceRaw) ? Math.trunc(gpuDeviceRaw) : DEFAULT_CONFIG.extract_gpu_device_id;
  const saveResizedToInput =
    useConfigValue("image_resize_save_to_input", DEFAULT_CONFIG.image_resize_save_to_input) === true;
  const saveExtractToInput =
    useConfigValue("extract_save_to_input", DEFAULT_CONFIG.extract_save_to_input) === true;

  // 订阅模型状态仓，模型下载完成后界面提示即时刷新
  useLocalModels();

  const [sourcePath, setSourcePath] = useState<string | null>(null);
  const [resizeInput, setResizeInput] = useState(extractResizeDefault);
  useEffect(() => {
    setResizeInput(extractResizeDefault);
  }, [extractResizeDefault]);

  const [previewTab, setPreviewTab] = useState<PreviewTab>("source");
  const [busyTask, setBusyTask] = useState<"depth" | "pose2d" | "pose3d" | null>(null);
  const [depthInvert, setDepthInvert] = useState(false);

  const [depthResult, setDepthResult] = useState<DepthExtractResult | null>(null);
  const [depthDisplayUrl, setDepthDisplayUrl] = useState<string | null>(null);
  const [pose2dResult, setPose2dResult] = useState<Pose2DExtractResult | null>(null);
  const [pose3dResult, setPose3dResult] = useState<Pose3DExtractResult | null>(null);
  const [lastMeta, setLastMeta] = useState<{ provider: string; elapsedMs: number } | null>(null);

  // 深度图反色选项切换时毫秒级实时翻转预览，无需重跑神经网络
  useEffect(() => {
    if (!depthResult) {
      setDepthDisplayUrl(null);
      return;
    }
    if (depthInvert === depthResult.inverted) {
      setDepthDisplayUrl(depthResult.imageDataUrl);
      return;
    }
    let cancelled = false;
    runAsync(
      invertPngDataUrl(depthResult.imageDataUrl).then(
        (flipped) => {
          if (!cancelled) setDepthDisplayUrl(flipped);
        },
        () => {
          if (!cancelled) setDepthDisplayUrl(depthResult.imageDataUrl);
        },
      ),
    );
    return () => {
      cancelled = true;
    };
  }, [depthResult, depthInvert]);

  const [renderOpts, setRenderOpts] = useState<OpenPoseRenderOptions>({ ...DEFAULT_OPENPOSE_RENDER_OPTIONS });
  const [showBadges, setShowBadges] = useState(false);
  const [selectedPeople, setSelectedPeople] = useState<number[]>([]);
  // 每个人物手动指定的目标人偶："0".."25" = 角色 A..Z，"new" = 新建人偶，"skip" = 不应用；未设置时按勾选顺序依次分配 A、B、C...
  const [targetOverrides, setTargetOverrides] = useState<Record<number, string>>({});

  /** 当前勾选（留空即全选）的人物序号。 */
  const chosenIndices = (count: number): number[] =>
    Array.from({ length: count }, (_v, i) => i).filter((i) => selectedPeople.length === 0 || selectedPeople.includes(i));

  /** 某人物的有效目标：手动覆盖优先，否则按在勾选列表中的排序依次分配。 */
  const effectiveTarget = (personIndex: number, count: number): string => {
    const override = targetOverrides[personIndex];
    if (override !== undefined) return override;
    const rank = chosenIndices(count).indexOf(personIndex);
    return rank >= 0 ? String(Math.min(rank, MAX_POSE_CHARACTERS - 1)) : "skip";
  };

  const targetOptions = useMemo(
    () => [
      ...Array.from({ length: MAX_POSE_CHARACTERS }, (_v, i) => ({
        value: String(i),
        label: t("extract.target_char", { name: String.fromCharCode(65 + i) }),
      })),
      { value: "new", label: t("extract.target_new") },
      { value: "skip", label: t("extract.target_skip") },
    ],
    [t],
  );

  const activePosePeople: readonly DetectedPerson2D[] = useMemo(() => {
    if (previewTab === "pose3d" && pose3dResult) return pose3dResult.people;
    if (previewTab === "pose2d" && pose2dResult) return pose2dResult.people;
    return [];
  }, [previewTab, pose2dResult, pose3dResult]);

  const activePoseDims = useMemo(() => {
    if (previewTab === "pose3d" && pose3dResult) return { w: pose3dResult.width, h: pose3dResult.height };
    if (previewTab === "pose2d" && pose2dResult) return { w: pose2dResult.width, h: pose2dResult.height };
    return { w: 0, h: 0 };
  }, [previewTab, pose2dResult, pose3dResult]);

  // 原图变化时清空旧提取结果并预加载 Image 供原图叠加使用
  const onSourceChange = useCallback((paths: string[]) => {
    const next = paths[0] ?? null;
    setSourcePath((prev) => {
      if (prev !== next) {
        setDepthResult(null);
        setPose2dResult(null);
        setPose3dResult(null);
        setSelectedPeople([]);
        setTargetOverrides({});
        setPreviewTab("source");
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (!sourcePath) {
      sourceImgRef.current = null;
      return;
    }
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = platform.media.url(sourcePath);
    img.onload = () => {
      sourceImgRef.current = img;
      // 如果当前正处于叠加原图状态，重绘一次
      if (canvasRef.current && activePoseDims.w > 0) {
        renderOpenPoseCanvas(
          canvasRef.current,
          activePoseDims.w,
          activePoseDims.h,
          activePosePeople,
          { ...renderOpts, selectedPeople },
          img,
          showBadges,
        );
      }
    };
    sourceImgRef.current = img;
  }, [sourcePath]);

  // 实时重绘 2D / 3D 骨架预览 Canvas
  useEffect(() => {
    if ((previewTab !== "pose2d" && previewTab !== "pose3d") || !canvasRef.current) return;
    if (activePoseDims.w <= 0 || activePoseDims.h <= 0) return;
    renderOpenPoseCanvas(
      canvasRef.current,
      activePoseDims.w,
      activePoseDims.h,
      activePosePeople,
      { ...renderOpts, selectedPeople },
      sourceImgRef.current,
      showBadges,
    );
  }, [previewTab, activePoseDims, activePosePeople, renderOpts, selectedPeople, showBadges]);

  const checkMissingAndWarn = async (modelId: string): Promise<boolean> => {
    await refreshLocalModels({ verifyOnline: false });
    const missing = missingAssetsFor(modelId, activeDetectorModel);
    if (missing.length === 0) return true;
    const names = missing.map((id) => localModelSpec(id)?.name ?? id).join(", ");
    notice("warning", t("extract.model_missing_title"), t("extract.model_missing_msg", { models: names }));
    return false;
  };

  const ensureSource = (): string | null => {
    if (!sourcePath) {
      notice("warning", t("common.warning"), t("extract.no_source_warning"));
      return null;
    }
    return sourcePath;
  };

  const runDepth = async () => {
    const imgPath = ensureSource();
    if (!imgPath || busyTask) return;
    if (!(await checkMissingAndWarn(activeDepthModel))) return;
    const runtimeDll = modelFilePathById(RUNTIME_MODEL_ID);
    const modelPath = modelFilePathById(activeDepthModel);
    if (!runtimeDll || !modelPath) return;

    setBusyTask("depth");
    try {
      const res = await platform.extract.extractDepth({
        runtimeDll,
        modelPath,
        imagePath: imgPath,
        maxEdge: resizeInput ? extractMaxEdge : 0,
        invert: depthInvert,
        epMode,
        gpuDeviceId,
        saveResizedToInput,
        saveExtractToInput,
      });
      setDepthResult(res);
      setLastMeta({ provider: res.provider, elapsedMs: res.elapsedMs });
      setPreviewTab("depth");
      notice("success", t("common.success"), t("extract.depth_done", { ms: res.elapsedMs, device: res.provider }));
    } catch (error) {
      notice("warning", t("extract.failed_title"), error instanceof Error ? error.message : String(error));
    } finally {
      setBusyTask(null);
    }
  };

  const runPose2D = async () => {
    const imgPath = ensureSource();
    if (!imgPath || busyTask) return;
    if (!(await checkMissingAndWarn(activePose2dModel))) return;
    const runtimeDll = modelFilePathById(RUNTIME_MODEL_ID);
    const modelPath = modelFilePathById(activePose2dModel);
    const spec = localModelSpec(activePose2dModel);
    const detectorPath = spec?.requiresDetector ? modelFilePathById(activeDetectorModel) : null;
    if (!runtimeDll || !modelPath) return;

    setBusyTask("pose2d");
    try {
      const res = await platform.extract.extractPose2D({
        runtimeDll,
        modelId: activePose2dModel,
        modelPath,
        detectorPath,
        imagePath: imgPath,
        maxEdge: resizeInput ? extractMaxEdge : 0,
        epMode,
        gpuDeviceId,
        saveResizedToInput,
      });
      setPose2dResult(res);
      setSelectedPeople([]);
      setTargetOverrides({});
      setLastMeta({ provider: res.provider, elapsedMs: res.elapsedMs });
      setPreviewTab("pose2d");
      if (saveExtractToInput && res.width > 0 && res.height > 0) {
        const offscreen = document.createElement("canvas");
        renderOpenPoseCanvas(offscreen, res.width, res.height, res.people, { ...renderOpts, selectedPeople: [] }, sourceImgRef.current, false);
        const bytes = await canvasToPngBytes(offscreen);
        await platform.extract.saveDatedImage("pose2d", bytes, "png").catch(() => {});
      }
      notice(
        "success",
        t("common.success"),
        t("extract.pose2d_done", { count: res.people.length, ms: res.elapsedMs, device: res.provider }),
      );
      noticeDetectorIssue(res, t);
    } catch (error) {
      notice("warning", t("extract.failed_title"), error instanceof Error ? error.message : String(error));
    } finally {
      setBusyTask(null);
    }
  };

  const runPose3D = async () => {
    const imgPath = ensureSource();
    if (!imgPath || busyTask) return;
    if (!(await checkMissingAndWarn(activePose3dModel))) return;
    const runtimeDll = modelFilePathById(RUNTIME_MODEL_ID);
    const modelPath = modelFilePathById(activePose3dModel);
    const detectorPath = modelFilePathById(activeDetectorModel);
    if (!runtimeDll || !modelPath || !detectorPath) return;

    setBusyTask("pose3d");
    try {
      const res = await platform.extract.extractPose3D({
        runtimeDll,
        modelPath,
        detectorPath,
        imagePath: imgPath,
        maxEdge: resizeInput ? extractMaxEdge : 0,
        epMode,
        gpuDeviceId,
        saveResizedToInput,
      });
      setPose3dResult(res);
      setSelectedPeople([]);
      setTargetOverrides({});
      setLastMeta({ provider: res.provider, elapsedMs: res.elapsedMs });
      setPreviewTab("pose3d");
      if (saveExtractToInput && res.width > 0 && res.height > 0) {
        const offscreen = document.createElement("canvas");
        renderOpenPoseCanvas(offscreen, res.width, res.height, res.people, { ...renderOpts, selectedPeople: [] }, sourceImgRef.current, false);
        const bytes = await canvasToPngBytes(offscreen);
        await platform.extract.saveDatedImage("pose3d", bytes, "png").catch(() => {});
      }
      notice(
        "success",
        t("common.success"),
        t("extract.pose3d_done", { count: res.people.length, ms: res.elapsedMs, device: res.provider }),
      );
      noticeDetectorIssue(res, t);
    } catch (error) {
      notice("warning", t("extract.failed_title"), error instanceof Error ? error.message : String(error));
    } finally {
      setBusyTask(null);
    }
  };

  /** 生成当前 2D/3D 姿势视图的离屏 Canvas（不带编号徽标）。 */
  const renderCurrentPoseOffscreen = (): HTMLCanvasElement | null => {
    if ((previewTab !== "pose2d" && previewTab !== "pose3d") || activePoseDims.w <= 0) return null;
    const offscreen = document.createElement("canvas");
    renderOpenPoseCanvas(
      offscreen,
      activePoseDims.w,
      activePoseDims.h,
      activePosePeople,
      { ...renderOpts, selectedPeople },
      sourceImgRef.current,
      false,
    );
    return offscreen;
  };

  /** 仅在发往其他页面参考图区（需要磁盘路径）时，按需落盘一份 PNG 到 input/YYYY-MM-DD/。 */
  const materializePathForTransfer = async (): Promise<string | null> => {
    if (previewTab === "source") return sourcePath;
    if (previewTab === "depth") {
      if (!depthResult || !depthDisplayUrl) return null;
      if (depthResult.imagePath && depthInvert === depthResult.inverted) {
        return depthResult.imagePath;
      }
      return platform.extract.saveDatedImage("depth", dataUrlToBytes(depthDisplayUrl), "png");
    }
    const offscreen = renderCurrentPoseOffscreen();
    if (offscreen) {
      const bytes = await canvasToPngBytes(offscreen);
      return platform.extract.saveDatedImage(previewTab, bytes, "png");
    }
    return null;
  };

  /** 灯箱大图预览：默认纯内存打开，不向 input/ 写临时文件。 */
  const openCurrentInLightbox = async () => {
    if (previewTab === "source") {
      if (sourcePath) openPreview(sourcePath);
      return;
    }
    if (previewTab === "depth") {
      if (!depthDisplayUrl) return;
      if (depthResult?.imagePath && depthInvert === depthResult.inverted) {
        openPreview(depthResult.imagePath);
      } else {
        openPreview(depthDisplayUrl, t("extract.tab.depth"));
      }
      return;
    }
    const offscreen = renderCurrentPoseOffscreen();
    if (!offscreen) return;
    openPreview(offscreen.toDataURL("image/png"), t(previewTab === "pose3d" ? "extract.tab.pose3d" : "extract.tab.pose2d"));
  };

  /** 复制图片到剪贴板：全程纯内存，不向 input/ 写临时文件。 */
  const copyCurrentImage = async () => {
    let canvas: HTMLCanvasElement | null = null;
    if (previewTab === "pose2d" || previewTab === "pose3d") {
      canvas = renderCurrentPoseOffscreen();
    } else {
      const imgSrc =
        previewTab === "source"
          ? sourcePath
            ? platform.media.url(sourcePath)
            : null
          : depthDisplayUrl;
      if (imgSrc) {
        const img = new Image();
        img.crossOrigin = "anonymous";
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("Failed to load image for clipboard"));
          img.src = imgSrc;
        });
        canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext("2d");
        if (ctx) ctx.drawImage(img, 0, 0);
      }
    }
    if (!canvas) {
      notice("warning", t("common.warning"), t("extract.no_result_warning"));
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    await platform.clipboard.writeImage(new Uint8Array(data.data), canvas.width, canvas.height);
    notice("success", t("common.success"), t("extract.copied"));
  };

  /** 直接保存到用户配置的输出目录，不经过 input/。 */
  const saveCurrentToOutput = async () => {
    const outDir = String(resolveOutputFolder(cfg.get("output_folder", DEFAULT_CONFIG.output_folder)));
    await platform.fs.makeDirs(outDir);
    if (previewTab === "source") {
      if (!sourcePath) {
        notice("warning", t("common.warning"), t("extract.no_result_warning"));
        return;
      }
      const dest = platform.paths.join(outDir, platform.paths.basename(sourcePath));
      await platform.fs.copyFile(sourcePath, dest);
      notice("success", t("common.success"), t("extract.saved_to", { path: dest }));
      return;
    }
    if (previewTab === "depth") {
      if (!depthDisplayUrl) {
        notice("warning", t("common.warning"), t("extract.no_result_warning"));
        return;
      }
      const dest = platform.paths.join(outDir, makeOutputStampName("depth"));
      await platform.fs.write(dest, dataUrlToBytes(depthDisplayUrl));
      notice("success", t("common.success"), t("extract.saved_to", { path: dest }));
      return;
    }
    const offscreen = renderCurrentPoseOffscreen();
    if (!offscreen) {
      notice("warning", t("common.warning"), t("extract.no_result_warning"));
      return;
    }
    const bytes = await canvasToPngBytes(offscreen);
    const dest = platform.paths.join(outDir, makeOutputStampName(previewTab));
    await platform.fs.write(dest, bytes);
    notice("success", t("common.success"), t("extract.saved_to", { path: dest }));
  };

  const sendCurrentToTarget = async (target: PoseTransferTarget) => {
    const path = await materializePathForTransfer();
    if (!path) {
      notice("warning", t("common.warning"), t("extract.no_result_warning"));
      return;
    }
    sendPoseToPage({ target, imagePaths: [path] });
    notice("success", t("common.success"), t("extract.sent_to_page"));
  };

  const applyPoseTo3DStudio = () => {
    // 优先使用当前所在的 2D/3D 视图结果；停在原图/深度图时优先 3D，其次 2D
    const kind: "pose3d" | "pose2d" | null =
      previewTab === "pose3d" && pose3dResult && pose3dResult.people.length > 0
        ? "pose3d"
        : previewTab === "pose2d" && pose2dResult && pose2dResult.people.length > 0
          ? "pose2d"
          : pose3dResult && pose3dResult.people.length > 0
            ? "pose3d"
            : pose2dResult && pose2dResult.people.length > 0
              ? "pose2d"
              : null;
    if (!kind) {
      notice("warning", t("common.warning"), t("extract.no_pose_to_apply"));
      return;
    }
    const all = kind === "pose3d" ? pose3dResult!.people : pose2dResult!.people;
    const keptIndices: number[] = [];
    const targets: Array<number | "new"> = [];
    for (let i = 0; i < all.length; i += 1) {
      const raw = effectiveTarget(i, all.length);
      if (raw === "skip") continue;
      keptIndices.push(i);
      targets.push(raw === "new" ? "new" : Number(raw));
    }
    if (keptIndices.length === 0) {
      notice("warning", t("common.warning"), t("extract.no_person_selected"));
      return;
    }
    const label = sourcePath ? platform.paths.basename(sourcePath) : kind === "pose3d" ? "3D Extract" : "2D Extract";
    if (kind === "pose3d") {
      sendExtractToPose({ kind, people: keptIndices.map((i) => pose3dResult!.people[i]), targets, label });
    } else {
      sendExtractToPose({ kind, people: keptIndices.map((i) => pose2dResult!.people[i]), targets, label });
    }
  };

  const togglePerson = (index: number) => {
    setSelectedPeople((prev) =>
      prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index].sort((a, b) => a - b),
    );
  };

  const hasCurrentResult =
    (previewTab === "source" && Boolean(sourcePath)) ||
    (previewTab === "depth" && Boolean(depthResult)) ||
    (previewTab === "pose2d" && Boolean(pose2dResult)) ||
    (previewTab === "pose3d" && Boolean(pose3dResult));

  const canApplyPose = Boolean(
    (pose3dResult && pose3dResult.people.length > 0) || (pose2dResult && pose2dResult.people.length > 0),
  );

  return (
    <div className="page extract-page">
      <div className="extract-page__left">
        <div className="extract-card">
          <div className="extract-card__header">
            <span className="extract-card__title">{t("extract.source_title")}</span>
            <div className="extract-card__tools">
              <Tooltip content={t("extract.resize_tooltip", { max: extractMaxEdge })} relationship="label">
                <Checkbox
                  size="medium"
                  label={t("drop.resize_upload", { max: extractMaxEdge })}
                  checked={resizeInput}
                  onChange={(_e, data) => setResizeInput(data.checked === true)}
                />
              </Tooltip>
              <Tooltip content={t("drop.tooltip.paste")} relationship="label">
                <Button
                  appearance="transparent"
                  size="small"
                  icon={<ClipboardPaste20Regular />}
                  aria-label={t("drop.tooltip.paste")}
                  onClick={() => runAsync(dropRef.current?.pasteFromClipboard() ?? Promise.resolve())}
                />
              </Tooltip>
              <Tooltip content={t("drop.tooltip.clear")} relationship="label">
                <Button
                  appearance="transparent"
                  size="small"
                  icon={<Delete20Regular />}
                  aria-label={t("drop.tooltip.clear")}
                  onClick={() => dropRef.current?.clearImages()}
                />
              </Tooltip>
            </div>
          </div>
          <ImageDropArea
            ref={dropRef}
            maxImages={1}
            className="extract-page__drop"
            onChange={onSourceChange}
          />
        </div>

        <div className="extract-card">
          <div className="extract-card__header">
            <span className="extract-card__title">{t("extract.actions_title")}</span>
            <Button
              size="small"
              appearance="subtle"
              icon={<Settings20Regular />}
              onClick={() => requestOpenSettingsSection("local_models")}
            >
              {t("extract.manage_models")}
            </Button>
          </div>
          <div className="extract-actions">
            <Button
              appearance="primary"
              disabled={!sourcePath || busyTask !== null}
              icon={busyTask === "depth" ? <Spinner size="tiny" /> : <Image20Regular />}
              onClick={() => runAsync(runDepth())}
            >
              {t("extract.btn_depth")}
            </Button>
            <Button
              appearance="primary"
              disabled={!sourcePath || busyTask !== null}
              icon={busyTask === "pose2d" ? <Spinner size="tiny" /> : <ImageAdd20Regular />}
              onClick={() => runAsync(runPose2D())}
            >
              {t("extract.btn_pose2d")}
            </Button>
            <Button
              appearance="primary"
              disabled={!sourcePath || busyTask !== null}
              icon={busyTask === "pose3d" ? <Spinner size="tiny" /> : <Accessibility20Regular />}
              onClick={() => runAsync(runPose3D())}
            >
              {t("extract.btn_pose3d")}
            </Button>
          </div>
          <div className="extract-active-models">
            <div>{`${t("settings.models.cat.depth")}: ${localModelSpec(activeDepthModel)?.name ?? activeDepthModel}`}</div>
            <div>{`${t("settings.models.cat.pose2d")}: ${localModelSpec(activePose2dModel)?.name ?? activePose2dModel}`}</div>
            <div>{`${t("settings.models.cat.pose3d")}: ${localModelSpec(activePose3dModel)?.name ?? activePose3dModel}`}</div>
          </div>
        </div>

        <div className="extract-card">
          <span className="extract-card__title">{t("extract.options_title")}</span>
          <div className="extract-options">
            {previewTab === "source" || previewTab === "depth" ? (
              <div className="extract-options__section">
                {previewTab === "source" ? (
                  <span className="extract-options__sublabel">{t("extract.tab.depth")}</span>
                ) : null}
                <Checkbox
                  label={t("extract.opt_depth_invert")}
                  checked={depthInvert}
                  onChange={(_e, data) => setDepthInvert(data.checked === true)}
                />
              </div>
            ) : null}

            {previewTab === "source" || previewTab === "pose2d" || previewTab === "pose3d" ? (
              <div className="extract-options__section">
                {previewTab === "source" ? (
                  <span className="extract-options__sublabel">{t("extract.opt_pose_group")}</span>
                ) : null}
                <div className="extract-options__row">
                  <Checkbox
                    label={t("extract.opt_body")}
                    checked={renderOpts.showBody}
                    onChange={(_e, data) => setRenderOpts((o) => ({ ...o, showBody: data.checked === true }))}
                  />
                  <Checkbox
                    label={t("extract.opt_hands")}
                    checked={renderOpts.showHands}
                    onChange={(_e, data) => setRenderOpts((o) => ({ ...o, showHands: data.checked === true }))}
                  />
                  <Checkbox
                    label={t("extract.opt_face")}
                    checked={renderOpts.showFace}
                    onChange={(_e, data) => setRenderOpts((o) => ({ ...o, showFace: data.checked === true }))}
                  />
                </div>
                <div className="extract-options__row">
                  <Checkbox
                    label={t("extract.opt_overlay")}
                    checked={renderOpts.overlaySource}
                    onChange={(_e, data) => setRenderOpts((o) => ({ ...o, overlaySource: data.checked === true }))}
                  />
                  <Checkbox
                    label={t("extract.opt_badges")}
                    checked={showBadges}
                    onChange={(_e, data) => setShowBadges(data.checked === true)}
                  />
                </div>
                <div className="extract-slider-row">
                  <span>{`${t("extract.opt_threshold")}: ${renderOpts.scoreThreshold.toFixed(2)}`}</span>
                  <Slider
                    min={0.05}
                    max={0.9}
                    step={0.05}
                    value={renderOpts.scoreThreshold}
                    aria-label={t("extract.opt_threshold")}
                    onChange={(_e, data) => setRenderOpts((o) => ({ ...o, scoreThreshold: data.value }))}
                  />
                </div>

                {activePosePeople.length > 0 ? (
                  <div className="extract-people">
                    <span className="extract-people__label">
                      {t("extract.people_found", { count: activePosePeople.length })}
                    </span>
                    {activePosePeople.length > 1 ? (
                      <div className="extract-people__chips">
                        {activePosePeople.map((_person, idx) => (
                          <Checkbox
                            key={idx}
                            size="medium"
                            label={`#${idx + 1}`}
                            checked={selectedPeople.length === 0 || selectedPeople.includes(idx)}
                            onChange={() => togglePerson(idx)}
                          />
                        ))}
                      </div>
                    ) : null}
                    <span className="extract-people__label">{t("extract.assign_title")}</span>
                    <div className="extract-assign">
                      {activePosePeople.map((_person, idx) => (
                        <div key={idx} className="extract-assign__row">
                          <span className="extract-assign__who">{`#${idx + 1}`}</span>
                          <FluentSelect
                            className="extract-assign__select"
                            size="small"
                            value={effectiveTarget(idx, activePosePeople.length)}
                            options={targetOptions}
                            ariaLabel={t("extract.assign_title")}
                            onChange={(value) => setTargetOverrides((prev) => ({ ...prev, [idx]: value }))}
                          />
                        </div>
                      ))}
                    </div>
                    <span className="extract-assign__hint">{t("extract.assign_hint")}</span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="extract-card extract-card--status">
          <span className="extract-status-text">
            {lastMeta
              ? t("extract.status_meta", { device: lastMeta.provider, ms: lastMeta.elapsedMs })
              : t("extract.status_idle")}
          </span>
          <Button
            size="small"
            appearance="subtle"
            onClick={() =>
              runAsync(
                platform.extract.unloadSessions().then(() => {
                  notice("info", t("common.info"), t("extract.vram_released"));
                }),
              )
            }
          >
            {t("extract.release_vram")}
          </Button>
        </div>
      </div>

      <div className="extract-page__right">
        <div className="extract-preview__header">
          <SegmentedHeader
            items={[
              { key: "source", label: "extract.tab.source" },
              { key: "depth", label: "extract.tab.depth" },
              { key: "pose2d", label: "extract.tab.pose2d" },
              { key: "pose3d", label: "extract.tab.pose3d" },
            ]}
            value={previewTab}
            onChange={(key) => setPreviewTab(key as PreviewTab)}
          />
          <Tooltip content={t("extract.preview_lightbox")} relationship="label">
            <Button
              appearance="subtle"
              size="small"
              disabled={!hasCurrentResult}
              icon={<Eye20Regular />}
              onClick={() => runAsync(openCurrentInLightbox())}
            >
              {t("extract.preview_lightbox")}
            </Button>
          </Tooltip>
        </div>

        <div className="extract-stage">
          {previewTab === "source" ? (
            sourcePath ? (
              <img
                className="extract-stage__media"
                src={platform.media.url(sourcePath)}
                alt="source"
                onClick={() => openPreview(sourcePath)}
              />
            ) : (
              <div className="extract-stage__empty">{t("extract.stage_empty_source")}</div>
            )
          ) : previewTab === "depth" ? (
            depthDisplayUrl ? (
              <img
                className="extract-stage__media"
                src={depthDisplayUrl}
                alt="depth"
                onClick={() => runAsync(openCurrentInLightbox())}
              />
            ) : (
              <div className="extract-stage__empty">{t("extract.stage_empty_depth")}</div>
            )
          ) : activePoseDims.w > 0 ? (
            <canvas
              ref={canvasRef}
              className="extract-stage__media"
              onClick={() => runAsync(openCurrentInLightbox())}
            />
          ) : (
            <div className="extract-stage__empty">
              {previewTab === "pose3d" ? t("extract.stage_empty_pose3d") : t("extract.stage_empty_pose2d")}
            </div>
          )}
        </div>

        <div className="extract-footer">
          <div className="extract-footer__group">
            <Button
              size="small"
              disabled={!hasCurrentResult}
              icon={<Save20Regular />}
              onClick={() => runAsync(saveCurrentToOutput())}
            >
              {t("extract.save_image")}
            </Button>
            <Button
              size="small"
              disabled={!hasCurrentResult}
              icon={<Copy20Regular />}
              onClick={() => runAsync(copyCurrentImage())}
            >
              {t("extract.copy_image")}
            </Button>
          </div>
          <div className="extract-footer__group">
            <Button
              size="small"
              disabled={!hasCurrentResult}
              icon={<Send20Regular />}
              onClick={() => runAsync(sendCurrentToTarget("generator"))}
            >
              {t("extract.send_generator")}
            </Button>
            <Button
              size="small"
              disabled={!hasCurrentResult}
              icon={<Video20Regular />}
              onClick={() => runAsync(sendCurrentToTarget("video"))}
            >
              {t("extract.send_video")}
            </Button>
            <Button
              size="small"
              disabled={!hasCurrentResult}
              icon={<Image20Regular />}
              onClick={() => runAsync(sendCurrentToTarget("comic"))}
            >
              {t("extract.send_comic")}
            </Button>
            <Button
              size="small"
              appearance="primary"
              disabled={!canApplyPose}
              icon={<Accessibility20Regular />}
              onClick={applyPoseTo3DStudio}
            >
              {t("extract.apply_to_pose")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
