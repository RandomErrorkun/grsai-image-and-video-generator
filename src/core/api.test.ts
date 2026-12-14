import { describe, expect, it } from "vitest";
import { buildGeneratePayload, convertPathsToDataUris, type GenerateParams } from "./api";
import { videoMaxVideos, videoModelSpec } from "./modelCatalog";

const base: GenerateParams = {
  prompt: "a cat",
  model: "wan-3.0",
  aspectRatio: "16:9",
  imageSize: "720p",
  duration: 5,
  seed: 7,
};

describe("reference videos in the request body", () => {
  it("are objects with a url only for wan-3.0, which documents no other field", () => {
    const payload = buildGeneratePayload({ ...base, refVideos: ["https://ex/a.mp4"] });
    expect(payload?.videos).toEqual([{ url: "https://ex/a.mp4" }]);
  });

  it("carry startSeconds and requireAudio for agnes-video-2.5, one entry per video", () => {
    const payload = buildGeneratePayload({
      ...base,
      model: "agnes-video-2.5",
      imageSize: "720p",
      refVideos: ["https://ex/a.mp4", "https://ex/b.mp4"],
      videoOptions: [{ startSeconds: 3, requireAudio: true }, { requireAudio: false }],
    });
    expect(payload?.videos).toEqual([
      { url: "https://ex/a.mp4", startSeconds: 3, requireAudio: true },
      { url: "https://ex/b.mp4", requireAudio: false },
    ]);
  });

  it("leave startSeconds out when it is not given, so the server uses its default", () => {
    const payload = buildGeneratePayload({
      ...base,
      model: "agnes-video-2.5",
      refVideos: ["https://ex/a.mp4"],
      videoOptions: [{ startSeconds: null }],
    });
    expect(payload?.videos).toEqual([{ url: "https://ex/a.mp4", requireAudio: false }]);
  });

  it("never add the two extra fields to a model that does not take them", () => {
    const payload = buildGeneratePayload({
      ...base,
      refVideos: ["https://ex/a.mp4"],
      videoOptions: [{ startSeconds: 9, requireAudio: true }],
    });
    expect(payload?.videos).toEqual([{ url: "https://ex/a.mp4" }]);
  });

  it("are left out when there is no video", () => {
    expect(buildGeneratePayload({ ...base, refVideos: [] })).not.toHaveProperty("videos");
    expect(buildGeneratePayload({ ...base, refVideos: null })).not.toHaveProperty("videos");
  });

  it("match the limits written in the catalog", () => {
    expect(videoMaxVideos("minimax-h3")).toBe(0);
    expect(videoMaxVideos("wan-3.0")).toBe(5);
    expect(videoMaxVideos("happywan")).toBe(10);
    expect(videoMaxVideos("agnes-video-2.5")).toBe(5);
    expect(videoModelSpec("wan-3.0").maxVideoSeconds).toBe(15);
    expect(videoModelSpec("happywan").maxVideoSeconds).toBe(45);
    expect(videoModelSpec("wan-3.0").videoFields).toBeUndefined();
    expect(videoModelSpec("happywan").videoFields).toBeUndefined();
    expect(videoModelSpec("agnes-video-2.5").videoFields).toEqual(["startSeconds", "requireAudio"]);
  });

  it("builds nano-banana-3 and happywan payloads with extended limits and frame/video mutual exclusion", () => {
    const banana3 = buildGeneratePayload({
      prompt: "split animal layers with transparent background",
      model: "nano-banana-3",
      aspectRatio: "1:8",
      imageSize: "4K",
      refImageUrls: ["https://ex/a.png"],
    });
    expect(banana3).toEqual({
      model: "nano-banana-3",
      prompt: "split animal layers with transparent background",
      aspectRatio: "1:8",
      imageSize: "4K",
      images: ["https://ex/a.png"],
    });
    // nano-banana-3 不支持 8K，非法尺寸自动回退到 1K
    expect(
      buildGeneratePayload({ prompt: "test", model: "nano-banana-3", aspectRatio: "1:1", imageSize: "8K" })?.imageSize,
    ).toBe("1K");

    const happy = buildGeneratePayload({
      prompt: "cinema shot",
      model: "happywan",
      aspectRatio: "adaptive",
      imageSize: "1080p",
      duration: 45,
      seed: 42,
      refVideos: ["https://ex/v.mp4"],
    });
    expect(happy).toEqual({
      model: "happywan",
      prompt: "cinema shot",
      aspectRatio: "adaptive",
      images: [],
      audios: [],
      videos: [{ url: "https://ex/v.mp4" }],
      seed: 42,
      resolution: "1080p",
      duration: 45,
    });

    // 首尾帧模式下，images、audios、videos 必须全部互斥剔除
    const framesOnly = buildGeneratePayload({
      prompt: "transition",
      model: "happywan",
      aspectRatio: "16:9",
      imageSize: "720p",
      duration: 10,
      seed: 7,
      firstFrame: "https://ex/first.png",
      refImageUrls: ["https://ex/ref.png"],
      refAudios: ["https://ex/a.mp3"],
      refVideos: ["https://ex/v.mp4"],
    });
    expect(framesOnly).toEqual({
      model: "happywan",
      prompt: "transition",
      aspectRatio: "16:9",
      firstFrame: "https://ex/first.png",
      seed: 7,
      resolution: "720p",
      duration: 10,
    });
  });
});

describe("optional upload image resizing", () => {
  it("uses readImage when resizeMaxEdge is set and falls back to raw read when null", async () => {
    const calls: Array<{ path: string; maxEdge: number | null | undefined }> = [];
    const files = {
      isFile: async (path: string) => path.endsWith(".png"),
      read: async () => new Uint8Array([1, 2, 3]),
      readImage: async (path: string, maxEdge?: number | null) => {
        calls.push({ path, maxEdge });
        return { bytes: new Uint8Array([9, 8]), mime: "image/jpeg" };
      },
    };
    const resized = await convertPathsToDataUris(["C:\\big.png"], "image", files, 4096);
    expect(resized).toEqual(["data:image/jpeg;base64,CQg="]);
    expect(calls).toEqual([{ path: "C:\\big.png", maxEdge: 4096 }]);

    const untouched = await convertPathsToDataUris(["C:\\big.png"], "image", files, null);
    expect(untouched).toEqual(["data:image/png;base64,AQID"]);

    // Rust 侧直接返回 dataUri 时应原样使用，不重复做 base64
    const directUri = await convertPathsToDataUris(
      ["C:\\big.png"],
      "image",
      {
        isFile: async () => true,
        read: async () => new Uint8Array([1, 2, 3]),
        readImage: async () => ({ dataUri: "data:image/webp;base64,UklGRg==", mime: "image/webp" }),
      },
      2048,
    );
    expect(directUri).toEqual(["data:image/webp;base64,UklGRg=="]);
  });
});
