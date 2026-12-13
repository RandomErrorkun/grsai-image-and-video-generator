// Generates src/core/sapiensKeypoints.ts from the official Sapiens2 keypoints308.py (static text parsing, no Python).
// Usage: node gen-sapiens-keypoints.mjs <path/to/keypoints308.py> <out.ts>
import { readFileSync, writeFileSync } from "node:fs";

const [pyPath, outPath] = process.argv.slice(2);
const src = readFileSync(pyPath, "utf8");
// 文件里先给出一套 133 点的 COCO-WholeBody 表，Goliath 的 344 点表在其后，取最后一块。
const kpStart = src.lastIndexOf("keypoint_info={");
const skStart = src.indexOf("skeleton_info={", kpStart);
if (kpStart < 0 || skStart < 0) throw new Error("keypoint_info / skeleton_info blocks not found");
const kpBlock = src.slice(kpStart, skStart);
const skEnd = src.indexOf("\n    }", skStart);
if (skEnd < 0) throw new Error("skeleton_info closing brace not found");
const skBlock = src.slice(skStart, skEnd);

const keypointRe = /(\d+):\s*dict\(\s*name="([^"]+)",\s*id=(\d+),\s*color=\[([^\]]+)\],\s*type="[^"]*",\s*swap="([^"]*)"/g;
const entries = [];
for (const m of kpBlock.matchAll(keypointRe)) {
  entries.push({
    id: Number(m[1]),
    name: m[2],
    declaredId: Number(m[3]),
    color: m[4].split(",").map((v) => Number(v.trim())),
    swap: m[5],
  });
}
if (entries.length !== 344) throw new Error(`expected 344 keypoint entries, got ${entries.length}`);
if (entries.some((e) => e.id !== e.declaredId)) throw new Error("dict key and declared id disagree");
const teeth = entries.filter((e) => e.name.startsWith("teeth_")).map((e) => e.id);
const maxTeeth = Math.max(...teeth);
const byName = new Map();
const final = new Map();
for (const e of entries) {
  if (teeth.includes(e.id)) continue;
  const id = e.id > maxTeeth ? e.id - teeth.length : e.id;
  final.set(id, e);
  byName.set(e.name, id);
}
if (final.size !== 308) throw new Error(`expected 308 final keypoints, got ${final.size}`);

const hex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
const names = [];
const colors = [];
const swap = [];
for (let id = 0; id < 308; id += 1) {
  const e = final.get(id);
  if (!e) throw new Error(`missing final keypoint ${id}`);
  names.push(e.name);
  colors.push(hex(e.color));
  if (e.swap) {
    const swapId = byName.get(e.swap);
    if (swapId === undefined) throw new Error(`unknown swap target ${e.swap} for ${e.name}`);
    swap.push([id, swapId]);
  }
}

const linkRe = /(\d+):\s*dict\(\s*link=\(\s*"([^"]+)",\s*"([^"]+)"\s*\),\s*id=(\d+),\s*color=\[([^\]]+)\]/g;
const links = [];
const linkColors = [];
for (const m of skBlock.matchAll(linkRe)) {
  const a = byName.get(m[2]);
  const b = byName.get(m[3]);
  if (a === undefined || b === undefined) throw new Error(`unknown link endpoints ${m[2]} / ${m[3]}`);
  links.push([a, b]);
  linkColors.push(hex(m[5].split(",").map((v) => Number(v.trim()))));
}
if (links.length !== 65) throw new Error(`expected 65 skeleton links, got ${links.length}`);

const name = (n) => {
  const id = byName.get(n);
  if (id === undefined) throw new Error(`missing COCO17 keypoint ${n}`);
  return id;
};
const coco17 = ["nose", "left_eye", "right_eye", "left_ear", "right_ear", "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist", "left_hip", "right_hip", "left_knee", "right_knee", "left_ankle", "right_ankle"].map(name);
const fingers = ["thumb", "forefinger", "middle_finger", "ring_finger", "pinky_finger"];
const handToOpenPose = [20];
// 每根手指在原生点序里占 4 个点（从末节到第一节），手腕排在这只手的最后一位
for (const f of fingers) for (const j of [1, 2, 3, 4]) handToOpenPose.push(fingers.indexOf(f) * 4 + (4 - j));

const wrap = (items, indent, perLine) => {
  const lines = [];
  for (let i = 0; i < items.length; i += perLine) lines.push(`${indent}${items.slice(i, i + perLine).join(", ")},`);
  return lines.join("\n");
};
const q = (s) => JSON.stringify(s);

const out = `/**
 * Sapiens2 姿势模型的原生点位表（Goliath 308 点）。
 * 由官方 keypoints308.py 离线生成（scripts/prepare-sapiens-keypoints.mjs），请勿手改。
 * 顺序：身体 0-14，双脚 15-20，右手 21-41（41 为右腕），左手 42-62（62 为左腕），附加点 63-69，其余为脸部。
 */
export const SAPIENS2_KEYPOINT_COUNT = 308;

export const SAPIENS2_KEYPOINT_NAMES: readonly string[] = [
${wrap(names.map(q), "  ", 6)}
];

export const SAPIENS2_KEYPOINT_COLORS: readonly string[] = [
${wrap(colors.map(q), "  ", 8)}
];

/** 官方骨架连线（起止点下标）。 */
export const SAPIENS2_SKELETON: readonly (readonly [number, number])[] = [
${wrap(links.map((l) => `[${l[0]}, ${l[1]}]`), "  ", 10)}
];

export const SAPIENS2_SKELETON_COLORS: readonly string[] = [
${wrap(linkColors.map(q), "  ", 10)}
];

/** 左右对称的点位（用于骨架配色与镜像判断）。 */
export const SAPIENS2_SWAP: Readonly<Record<number, number>> = {
${wrap(swap.map(([a, b]) => `${a}: ${b}`), "  ", 12)}
};

/** 原生点序到 COCO17 的下标对照。 */
export const SAPIENS2_TO_COCO17: readonly number[] = [${coco17.join(", ")}];

/** 原生手部 21 点（指尖在前、手腕在末位）到 OpenPose 手序（手腕、拇指到小指各 4 节）的下标对照。 */
export const SAPIENS2_HAND_TO_OPENPOSE: readonly number[] = [${handToOpenPose.join(", ")}];

/** 右手、左手在原生点序中的闭区间；脸部点位从 70 号开始。 */
export const SAPIENS2_RIGHT_HAND: readonly [number, number] = [21, 41];
export const SAPIENS2_LEFT_HAND: readonly [number, number] = [42, 62];
export const SAPIENS2_FACE_START = 70;
`;
writeFileSync(outPath, out);
console.log(`names=${names.length} colors=${colors.length} links=${links.length} swap=${swap.length} coco17=[${coco17.join(",")}] hand=[${handToOpenPose.join(",")}]`);
