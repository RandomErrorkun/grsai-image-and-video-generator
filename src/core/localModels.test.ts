import { describe, expect, it } from "vitest";
import {
  DEFAULT_HF_ORIGIN,
  LOCAL_MODELS,
  RUNTIME_MODEL_ID,
  localModelFiles,
  localModelSpec,
  localModelsByCategory,
  mergeModelFileStatus,
  modelFileId,
  modelIdOf,
  normalizeExecutionProvider,
  normalizeModelSelection,
  requiredAssetIds,
  resolveHfOrigin,
  resolveModelDownloadUrl,
} from "./localModels";

describe("local model catalog", () => {
  it("resolves Hugging Face origin with default fallback and custom mirror normalization", () => {
    expect(resolveHfOrigin("")).toBe(DEFAULT_HF_ORIGIN);
    expect(resolveHfOrigin("   ")).toBe(DEFAULT_HF_ORIGIN);
    expect(resolveHfOrigin("hf-mirror.com")).toBe("https://hf-mirror.com");
    expect(resolveHfOrigin("https://hf-mirror.com/some/path/")).toBe("https://hf-mirror.com");
  });

  it("builds mirror-aware download URLs for HF models and preserves NuGet URL for runtime", () => {
    const depth = localModelSpec("depth-anything-v2-small")!;
    expect(resolveModelDownloadUrl(depth, "")).toBe(
      "https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_fp16.onnx",
    );
    expect(resolveModelDownloadUrl(depth, "hf-mirror.com")).toBe(
      "https://hf-mirror.com/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_fp16.onnx",
    );

    const runtime = localModelSpec(RUNTIME_MODEL_ID)!;
    expect(resolveModelDownloadUrl(runtime, "hf-mirror.com")).toContain("api.nuget.org");
  });

  it("computes dependency order correctly for detector-backed and standalone models", () => {
    expect(requiredAssetIds("dwpose-ll-384", "yolox-s")).toEqual([RUNTIME_MODEL_ID, "yolox-s", "dwpose-ll-384"]);
    expect(requiredAssetIds("rtmw3d-x", "yolox-l")).toEqual([RUNTIME_MODEL_ID, "yolox-l", "rtmw3d-x"]);
    expect(requiredAssetIds("yolo11s-pose", "yolox-s")).toEqual([RUNTIME_MODEL_ID, "yolo11s-pose"]);
    expect(requiredAssetIds("depth-anything-v2-small", "yolox-s")).toEqual([RUNTIME_MODEL_ID, "depth-anything-v2-small"]);
    expect(requiredAssetIds(RUNTIME_MODEL_ID, "yolox-s")).toEqual([RUNTIME_MODEL_ID]);
  });

  it("covers all expected categories and normalizes invalid selections", () => {
    expect(localModelsByCategory("runtime")).toHaveLength(1);
    expect(localModelsByCategory("detector").length).toBeGreaterThanOrEqual(2);
    expect(localModelsByCategory("depth").length).toBeGreaterThanOrEqual(2);
    expect(localModelsByCategory("pose2d").length).toBeGreaterThanOrEqual(2);
    expect(localModelsByCategory("pose3d").length).toBeGreaterThanOrEqual(1);
    expect(new Set(LOCAL_MODELS.map((m) => m.id)).size).toBe(LOCAL_MODELS.length);
    expect(normalizeModelSelection("bogus", "depth", "depth-anything-v2-small")).toBe("depth-anything-v2-small");
    expect(normalizeExecutionProvider("cpu")).toBe("cpu");
    expect(normalizeExecutionProvider("gpu")).toBe("auto");
  });

  it("declares the RF-DETR detectors and the multi-file Sapiens2 pose models", () => {
    expect(localModelSpec("rf-detr-xlarge")).toMatchObject({ category: "detector", manualDownload: true });
    expect(localModelSpec("rf-detr-xxlarge")?.manualDownload).toBe(true);
    expect(localModelSpec("rf-detr-small")?.manualDownload).toBeUndefined();
    expect(requiredAssetIds("sapiens2-pose-0.4b", "rf-detr-small")).toEqual([
      RUNTIME_MODEL_ID,
      "rf-detr-small",
      "sapiens2-pose-0.4b",
    ]);

    const sapiens = localModelSpec("sapiens2-pose-0.4b")!;
    expect(sapiens.files?.map((file) => file.relativePath)).toEqual([
      "pose2d/pose_0.4b_fp32.onnx",
      "pose2d/pose_0.4b_fp32.onnx.data",
    ]);
    expect(
      localModelFiles(sapiens).map((file) => resolveModelDownloadUrl(sapiens, "hf-mirror.com", file.hfPath)),
    ).toEqual([
      "https://hf-mirror.com/WeReCooking/sapiens2-onnx/resolve/main/pose/pose_0.4b_fp32.onnx",
      "https://hf-mirror.com/WeReCooking/sapiens2-onnx/resolve/main/pose/pose_0.4b_fp32.onnx.data",
    ]);
    // 单文件模型沿用原来的相对路径与下载地址
    const depth = localModelSpec("depth-anything-v2-small")!;
    expect(localModelFiles(depth).map((file) => file.relativePath)).toEqual([depth.relativePath]);
    expect(resolveModelDownloadUrl(depth, "", depth.hfPath)).toBe(resolveModelDownloadUrl(depth, ""));
    // 每个多文件模型的主文件路径都是它的第一个文件
    for (const spec of LOCAL_MODELS) {
      expect(localModelFiles(spec)[0]?.relativePath).toBe(spec.relativePath);
    }
  });

  it("splits multi-file model ids and merges per-file status", () => {
    expect(modelFileId("model", 0)).toBe("model");
    expect(modelFileId("model", 1)).toBe("model#1");
    expect(modelIdOf("model#1")).toBe("model");
    expect(modelIdOf("model")).toBe("model");
    expect(mergeModelFileStatus([])).toBe("missing");
    expect(mergeModelFileStatus(["verified", "missing"])).toBe("missing");
    expect(mergeModelFileStatus(["hash_mismatch", "verified"])).toBe("hash_mismatch");
    expect(mergeModelFileStatus(["verified", "unverified"])).toBe("unverified");
    expect(mergeModelFileStatus(["verified", "verified"])).toBe("verified");
  });
});
