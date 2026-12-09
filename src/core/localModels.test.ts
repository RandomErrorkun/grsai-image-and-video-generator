import { describe, expect, it } from "vitest";
import {
  DEFAULT_HF_ORIGIN,
  LOCAL_MODELS,
  RUNTIME_MODEL_ID,
  localModelSpec,
  localModelsByCategory,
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
});
