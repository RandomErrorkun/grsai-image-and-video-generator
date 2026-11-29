/**
 * 纯 TypeScript 同步 SHA-256 与任务 ID 16 位小写短哈希工具。
 *
 * - 零 DOM / Node / 异步依赖，供 core 层同步生成与校验结果文件名；
 * - 仅输出 0-9 / a-f 小写字符，适配 Windows 大小写不敏感文件系统；
 * - 64 bit 摘要叠加秒级时间戳后，单机冲突概率趋近于 0，同时支持通过 taskId 反算校验归属。
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT: readonly number[] = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

/** 标准 FIPS 180-4 SHA-256，返回 64 位小写十六进制字符串（0-9, a-f）。 */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  // 补齐 0x80 + 0x00 直到长度 ≡ 56 (mod 64)，再附 8 字节大端位长度
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let [h0, h1, h2, h3, h4, h5, h6, h7] = SHA256_INIT;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export const TASK_ID_HASH_LENGTH = 16;

/** 计算任务 ID 的 16 位小写哈希（仅含 0-9、a-f，大小写不敏感安全）。 */
export function taskIdHash(taskId: string): string {
  return sha256Hex(taskId.trim()).slice(0, TASK_ID_HASH_LENGTH);
}

/** 从完整路径或文件名中提取纯文件名（同时兼容 Windows 反斜杠与 POSIX 正斜杠）。 */
export function extractFileName(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  const sep = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  const name = sep >= 0 ? trimmed.slice(sep + 1) : trimmed;
  return name || null;
}

/**
 * 匹配新命名格式 `grsai_<...>_<16位小写十六进制哈希>[_<序号或防重计数>]`。
 * 旧格式（纯时间戳 `grsai_2026-11-26-12-00-00` 或带连字符的截断 UUID）均不含纯 16 位十六进制段，不会误判。
 */
const HASHED_RESULT_STEM = /^grsai_.*_([0-9a-f]{16})(?:_\d+)*$/i;

export type FilenameHashCheck = "match" | "mismatch" | "legacy";

/**
 * 检验结果文件名末尾的 16 位任务 ID 哈希是否与指定 taskId 一致：
 * - `match`：文件名含 16 位任务哈希且与 `taskIdHash(taskId)` 一致；
 * - `mismatch`：文件名含 16 位任务哈希，但属于另一个任务；
 * - `legacy`：旧版未带任务哈希的文件名（或路径为空），保留向后兼容。
 */
export function inspectResultFileTaskHash(
  filePathOrName: string | null | undefined,
  taskId: string,
): FilenameHashCheck {
  const fileName = extractFileName(filePathOrName);
  if (!fileName || !taskId.trim()) return "legacy";
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const match = HASHED_RESULT_STEM.exec(stem);
  if (!match) return "legacy";
  const token = match[1].toLowerCase();
  if (token === taskIdHash(taskId)) return "match";
  // 兼容旧版 deterministicResultStem（截取清洗后 taskId 前 16 位）：
  // 若旧 taskId 恰好前 16 位都是十六进制字符，仍按 legacy 放行，避免误判为 mismatch
  const legacySafePrefix = taskId.replace(/[^0-9A-Za-z_-]/g, "").slice(0, TASK_ID_HASH_LENGTH).toLowerCase();
  if (legacySafePrefix.length === TASK_ID_HASH_LENGTH && token === legacySafePrefix) return "legacy";
  return "mismatch";
}
