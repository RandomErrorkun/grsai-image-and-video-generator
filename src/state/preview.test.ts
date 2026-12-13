import { afterEach, describe, expect, it } from "vitest";
import {
  classifyPreviewMedia,
  closePreview,
  getPreviewTarget,
  normalizePreviewMode,
  openPreviewGallery,
  selectPreviewIndex,
  stepPreviewIndex,
} from "./preview";

afterEach(() => {
  closePreview();
});

describe("preview state helpers", () => {
  it("classifies image, gif, svg, video, audio, and unknown extensions", () => {
    expect(classifyPreviewMedia("C:\\out\\a.png")).toBe("image");
    expect(classifyPreviewMedia("C:\\out\\a.JPEG")).toBe("image");
    expect(classifyPreviewMedia("C:\\out\\a.webp")).toBe("image");
    expect(classifyPreviewMedia("C:\\out\\anim.GIF")).toBe("gif");
    expect(classifyPreviewMedia("C:\\out\\vector.svg")).toBe("svg");
    expect(classifyPreviewMedia("C:\\out\\clip.mp4")).toBe("video");
    expect(classifyPreviewMedia("C:\\out\\clip.MOV")).toBe("video");
    expect(classifyPreviewMedia("C:\\out\\voice.mp3")).toBe("audio");
    expect(classifyPreviewMedia("C:\\out\\bgm.WAV")).toBe("audio");
    expect(classifyPreviewMedia("C:\\out\\notes.txt")).toBe("other");
    expect(classifyPreviewMedia("")).toBe("other");
  });

  it("supports mixed-media galleries and index stepping", () => {
    openPreviewGallery(["C:\\out\\01.png", "C:\\out\\02.gif", "C:\\out\\03.mp4", "C:\\out\\04.mp3"], 1);
    expect(getPreviewTarget()).toMatchObject({
      path: "C:\\out\\02.gif",
      kind: "gif",
      index: 1,
    });
    expect(getPreviewTarget()?.items).toHaveLength(4);

    stepPreviewIndex(1);
    expect(getPreviewTarget()).toMatchObject({ path: "C:\\out\\03.mp4", kind: "video", index: 2 });

    selectPreviewIndex(3);
    expect(getPreviewTarget()).toMatchObject({ path: "C:\\out\\04.mp3", kind: "audio", index: 3 });

    // 边界钳制
    stepPreviewIndex(1);
    expect(getPreviewTarget()?.index).toBe(3);
  });

  it("defaults preview mode to internal and accepts system", () => {
    expect(normalizePreviewMode("internal")).toBe("internal");
    expect(normalizePreviewMode("system")).toBe("system");
    expect(normalizePreviewMode(undefined)).toBe("internal");
    expect(normalizePreviewMode("other")).toBe("internal");
  });
});
