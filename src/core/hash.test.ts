import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  TASK_ID_HASH_LENGTH,
  extractFileName,
  inspectResultFileTaskHash,
  sha256Hex,
  taskIdHash,
} from "./hash";

describe("sha256Hex & taskIdHash", () => {
  it("matches Node crypto SHA-256 on standard vectors and real Grsai task IDs", () => {
    const samples = [
      "",
      "abc",
      "3-7f8ec7a1-e753-4cac-98f5-4f40ca2a5ef3",
      "15-d79a87ab-3c2b-4ccb-85fb-1e896981c68a",
      "3-a41d6a39-c314-4259-b3a0-22f938de302b",
      "中文任务ID-テスト-🚀",
      "a".repeat(128),
    ];
    for (const sample of samples) {
      const expected = createHash("sha256").update(sample, "utf8").digest("hex");
      expect(sha256Hex(sample)).toBe(expected);
    }
  });

  it("produces 16-char strictly lowercase alphanumeric hashes that distinguish Grsai task IDs", () => {
    const ids = [
      "3-7f8ec7a1-e753-4cac-98f5-4f40ca2a5ef3",
      "15-d79a87ab-3c2b-4ccb-85fb-1e896981c68a",
      "3-a41d6a39-c314-4259-b3a0-22f938de302b",
    ];
    const hashes = ids.map((id) => taskIdHash(id));
    for (const hash of hashes) {
      expect(hash).toHaveLength(TASK_ID_HASH_LENGTH);
      expect(hash).toMatch(/^[0-9a-z]{16}$/);
    }
    expect(new Set(hashes).size).toBe(ids.length);
  });
});

describe("extractFileName & inspectResultFileTaskHash", () => {
  it("extracts basename across Windows and POSIX separators", () => {
    expect(extractFileName("E:\\ai\\output\\grsai_2026-11-30-04-20-00_abc.png")).toBe(
      "grsai_2026-11-30-04-20-00_abc.png",
    );
    expect(extractFileName("/tmp/out/video.mp4")).toBe("video.mp4");
    expect(extractFileName("plain.jpg")).toBe("plain.jpg");
    expect(extractFileName(null)).toBeNull();
    expect(extractFileName("")).toBeNull();
  });

  it("distinguishes matching, mismatched, and legacy filenames", () => {
    const taskA = "3-7f8ec7a1-e753-4cac-98f5-4f40ca2a5ef3";
    const taskB = "15-d79a87ab-3c2b-4ccb-85fb-1e896981c68a";
    const hashA = taskIdHash(taskA);
    const hashB = taskIdHash(taskB);

    expect(inspectResultFileTaskHash(`E:\\out\\grsai_2026-11-30-04-20-00_${hashA}.png`, taskA)).toBe("match");
    expect(inspectResultFileTaskHash(`E:\\out\\grsai_2026-11-30-04-20-00_${hashA}_1.png`, taskA)).toBe("match");
    // 多文件 8 位前导零序号新命名格式
    expect(inspectResultFileTaskHash(`E:\\out\\grsai_2026-12-13-21-30-00_00000001_${hashA}.png`, taskA)).toBe("match");
    expect(inspectResultFileTaskHash(`E:\\out\\grsai_2026-12-13-21-30-00_00000002_${hashA}_1.mp4`, taskA)).toBe("match");
    expect(inspectResultFileTaskHash(`E:\\out\\grsai_2026-12-13-21-30-00_00000001_${hashB}.png`, taskA)).toBe("mismatch");
    expect(inspectResultFileTaskHash(`E:\\out\\grsai_grsai_page_01_2026-11-30-04-20-00_${hashA}.png`, taskA)).toBe(
      "match",
    );
    // Windows 下大小写不敏感同样识别
    expect(inspectResultFileTaskHash(`E:\\out\\grsai_2026-11-30-04-20-00_${hashA.toUpperCase()}.png`, taskA)).toBe(
      "match",
    );

    // 属于另一任务的哈希 -> mismatch
    expect(inspectResultFileTaskHash(`E:\\out\\grsai_2026-11-30-04-20-00_${hashB}.png`, taskA)).toBe("mismatch");
    expect(inspectResultFileTaskHash(`E:\\out\\grsai_2026-11-30-04-20-00_${hashB}_2.png`, taskA)).toBe("mismatch");

    // 历史旧命名（纯时间戳、截断 UUID、以及旧版 deterministicResultStem 截取的纯 16 位十六进制 taskId）-> legacy，保持向后兼容
    expect(inspectResultFileTaskHash("E:\\out\\grsai_2026-11-26-12-00-00.png", taskA)).toBe("legacy");
    expect(inspectResultFileTaskHash("E:\\out\\grsai_2026-11-26-12-00-00_1.png", taskA)).toBe("legacy");
    expect(inspectResultFileTaskHash("E:\\out\\grsai_2026-11-26-12-00-00_3-7f8ec7a1-e753.png", taskA)).toBe("legacy");
    expect(
      inspectResultFileTaskHash("E:\\out\\grsai_2026-11-26-12-00-00_deadbeef01234567.png", "deadbeef0123456789abcdef"),
    ).toBe("legacy");
    expect(inspectResultFileTaskHash(null, taskA)).toBe("legacy");
  });
});
