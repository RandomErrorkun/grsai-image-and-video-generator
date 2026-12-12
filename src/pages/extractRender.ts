/**
 * 标准 OpenPose 骨架 Canvas 渲染器（用于提取页即时预览与导出标准 PNG 参考图）。
 * 调整身体/手部/面部开关、叠加原图、置信度阈值或人物筛选时毫秒级重绘，无需重跑推理。
 */
import {
  OPENPOSE_BODY_COLORS,
  OPENPOSE_BODY_LIMBS,
  OPENPOSE_HAND_EDGES,
  type DetectedPerson2D,
  type Keypoint2D,
  type OpenPoseRenderOptions,
} from "../core/extractTypes";
import {
  SAPIENS2_FACE_START,
  SAPIENS2_KEYPOINT_COLORS,
  SAPIENS2_LEFT_HAND,
  SAPIENS2_RIGHT_HAND,
  SAPIENS2_SKELETON,
  SAPIENS2_SKELETON_COLORS,
} from "../core/sapiensKeypoints";
import { computeFontSizeForAreaRatio } from "../core/poseConfig";

/** 人物编号的外观：字号与人偶标号走同一套面积占比算法，颜色与字体跟随人偶标号设置。 */
export interface PersonLabelStyle {
  areaRatio: number;
  color: string;
  fontFamily: string;
}

/**
 * 人物编号的落点：人体框顶边中点上方，贴边时夹回画布内（与导出图上的人偶标号同一套留白）。
 * 返回文字中心的像素坐标。
 */
export function personLabelAnchor(
  bbox: readonly number[],
  fontSize: number,
  textWidth: number,
  width: number,
  height: number,
): { x: number; y: number } | null {
  const [x1, y1, x2] = bbox;
  if (![x1, y1, x2].every((value) => typeof value === "number" && Number.isFinite(value))) return null;
  const textHeight = Math.ceil(fontSize * 1.1);
  const gap = Math.max(6, Math.round(fontSize * 0.25));
  const padX = Math.max(6, textWidth / 2 + 6);
  const padY = Math.max(6, textHeight / 2 + 6);
  return {
    x: Math.min(width - padX, Math.max(padX, (x1 as number + (x2 as number)) / 2)),
    y: Math.min(height - padY, Math.max(padY, (y1 as number) - textHeight / 2 - gap)),
  };
}

function hslColor(hueDeg: number): string {
  return `hsl(${Math.round(hueDeg % 360)} 95% 55%)`;
}

function drawStick(
  ctx: CanvasRenderingContext2D,
  a: Keypoint2D,
  b: Keypoint2D,
  color: string,
  width: number,
  alpha: number,
): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const mx = (a.x + b.x) * 0.5;
  const my = (a.y + b.y) * 0.5;
  const angle = Math.atan2(dy, dx);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.translate(mx, my);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.ellipse(0, 0, len * 0.5, width, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawHand(
  ctx: CanvasRenderingContext2D,
  hand: readonly Keypoint2D[],
  threshold: number,
  strokeWidth: number,
  dotRadius: number,
): void {
  if (hand.length < 21) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineWidth = strokeWidth;
  for (let i = 0; i < OPENPOSE_HAND_EDGES.length; i += 1) {
    const [u, v] = OPENPOSE_HAND_EDGES[i];
    const a = hand[u];
    const b = hand[v];
    if (!a || !b || a.score < threshold || b.score < threshold) continue;
    ctx.strokeStyle = hslColor((i / OPENPOSE_HAND_EDGES.length) * 360);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.fillStyle = "#0000ff";
  for (const pt of hand) {
    if (pt.score < threshold) continue;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, dotRadius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawFace(
  ctx: CanvasRenderingContext2D,
  face: readonly Keypoint2D[],
  threshold: number,
  dotRadius: number,
): void {
  if (face.length === 0) return;
  ctx.save();
  ctx.fillStyle = "#ffffff";
  for (const pt of face) {
    if (pt.score < threshold) continue;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, dotRadius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** 点位归属：手、脸或身体。 */
type NativePart = "body" | "hand" | "face";

function nativePart(id: number): NativePart {
  if (id >= SAPIENS2_RIGHT_HAND[0] && id <= SAPIENS2_LEFT_HAND[1]) return "hand";
  return id >= SAPIENS2_FACE_START ? "face" : "body";
}

function nativePartEnabled(part: NativePart, options: OpenPoseRenderOptions): boolean {
  if (part === "hand") return options.showHands;
  if (part === "face") return options.showFace;
  return options.showBody;
}

/** Sapiens2 原生 308 点骨架：按官方连线与配色渲染，手与脸的开关沿用 OpenPose 一侧的设置。 */
function drawNativePose(
  ctx: CanvasRenderingContext2D,
  pts: readonly Keypoint2D[],
  options: OpenPoseRenderOptions,
  stickHalfWidth: number,
  jointRadius: number,
  handStroke: number,
  handDot: number,
  faceDot: number,
): void {
  const threshold = options.scoreThreshold;
  ctx.save();
  ctx.lineCap = "round";
  for (let i = 0; i < SAPIENS2_SKELETON.length; i += 1) {
    const [u, v] = SAPIENS2_SKELETON[i];
    const a = pts[u];
    const b = pts[v];
    if (!a || !b || a.score < threshold || b.score < threshold) continue;
    const part = nativePart(u);
    if (!nativePartEnabled(part, options)) continue;
    ctx.strokeStyle = SAPIENS2_SKELETON_COLORS[i % SAPIENS2_SKELETON_COLORS.length];
    ctx.lineWidth = part === "body" ? stickHalfWidth * 2 : handStroke;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  for (let i = 0; i < pts.length; i += 1) {
    const pt = pts[i];
    if (!pt || pt.score < threshold) continue;
    const part = nativePart(i);
    if (!nativePartEnabled(part, options)) continue;
    ctx.fillStyle = SAPIENS2_KEYPOINT_COLORS[i % SAPIENS2_KEYPOINT_COLORS.length];
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, part === "body" ? jointRadius : part === "hand" ? handDot : faceDot, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** 将检测到的多人关键点渲染到指定 Canvas 上。 */
export function renderOpenPoseCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  people: readonly DetectedPerson2D[],
  options: OpenPoseRenderOptions,
  sourceImage?: HTMLImageElement | null,
  showPersonBadges = false,
  personLabels?: PersonLabelStyle | null,
): void {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  if (canvas.width !== safeW || canvas.height !== safeH) {
    canvas.width = safeW;
    canvas.height = safeH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.clearRect(0, 0, safeW, safeH);
  const overlaying = options.overlaySource && sourceImage && sourceImage.complete && sourceImage.naturalWidth > 0;
  if (overlaying) {
    ctx.drawImage(sourceImage, 0, 0, safeW, safeH);
    ctx.fillStyle = "rgba(0, 0, 0, 0.28)";
    ctx.fillRect(0, 0, safeW, safeH);
  } else {
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, safeW, safeH);
  }

  const scale = Math.max(1, Math.min(safeW, safeH) / 512);
  const stickHalfWidth = Math.max(2.2, 3.6 * scale);
  const jointRadius = Math.max(2.6, 4.2 * scale);
  const handStroke = Math.max(1.2, 2.0 * scale);
  const handDot = Math.max(1.5, 2.2 * scale);
  const faceDot = Math.max(1.2, 1.8 * scale);

  // 传了数组就只画其中的人（空数组一个都不画）；null 表示全部
  const selectedSet = options.selectedPeople ? new Set(options.selectedPeople) : null;

  for (let personIdx = 0; personIdx < people.length; personIdx += 1) {
    if (selectedSet && !selectedSet.has(personIdx)) continue;
    const person = people[personIdx];
    // 带原生点位的人物按原生骨架画，其余人物（或用户切到 OpenPose 样式时）走下面的 OpenPose 画法
    const nativeKeypoints =
      options.skeletonStyle !== "openpose" && person.native?.format === "sapiens2"
        ? person.native.keypoints
        : null;
    if (nativeKeypoints) {
      drawNativePose(
        ctx,
        nativeKeypoints,
        options,
        stickHalfWidth,
        jointRadius,
        handStroke,
        handDot,
        faceDot,
      );
    }

    if (!nativeKeypoints && options.showBody && person.body.length >= 14) {
      for (let i = 0; i < OPENPOSE_BODY_LIMBS.length; i += 1) {
        const [u, v] = OPENPOSE_BODY_LIMBS[i];
        const a = person.body[u];
        const b = person.body[v];
        if (!a || !b || a.score < options.scoreThreshold || b.score < options.scoreThreshold) continue;
        drawStick(
          ctx,
          a,
          b,
          OPENPOSE_BODY_COLORS[i % OPENPOSE_BODY_COLORS.length],
          stickHalfWidth,
          0.72,
        );
      }
      for (let i = 0; i < person.body.length; i += 1) {
        const pt = person.body[i];
        if (!pt || pt.score < options.scoreThreshold) continue;
        ctx.fillStyle = OPENPOSE_BODY_COLORS[i % OPENPOSE_BODY_COLORS.length];
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, jointRadius, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (!nativeKeypoints && options.showHands) {
      drawHand(ctx, person.leftHand, options.scoreThreshold, handStroke, handDot);
      drawHand(ctx, person.rightHand, options.scoreThreshold, handStroke, handDot);
    }

    if (!nativeKeypoints && options.showFace) {
      drawFace(ctx, person.face, options.scoreThreshold, faceDot);
    }

    if (showPersonBadges) {
      const [bx1, by1] = person.bbox;
      const badgeSize = Math.max(14, Math.round(16 * scale));
      const label = `#${personIdx + 1}`;
      ctx.save();
      ctx.font = `700 ${badgeSize}px "Segoe UI", sans-serif`;
      const tw = ctx.measureText(label).width;
      const px = Math.max(4, bx1 + 4);
      const py = Math.max(4, by1 + 4);
      ctx.fillStyle = "rgba(0, 120, 212, 0.88)";
      ctx.fillRect(px, py, tw + 12, badgeSize + 8);
      ctx.fillStyle = "#ffffff";
      ctx.textBaseline = "top";
      ctx.fillText(label, px + 6, py + 4);
      ctx.restore();
    }

    // 人物编号：只有一个人时没必要区分，不标；编号沿用检测序号，勾掉谁都不影响其余人的号码
    if (personLabels && people.length > 1) {
      const text = String(personIdx + 1);
      const fontSize = Math.max(8, computeFontSizeForAreaRatio(safeW, safeH, personLabels.areaRatio, text));
      ctx.save();
      ctx.font = `700 ${fontSize}px "${personLabels.fontFamily}", "JetBrainsMapleMono", "Microsoft YaHei", sans-serif`;
      const anchor = personLabelAnchor(person.bbox, fontSize, ctx.measureText(text).width, safeW, safeH);
      if (anchor) {
        ctx.translate(anchor.x, anchor.y);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.lineJoin = "round";
        ctx.lineWidth = Math.max(2, Math.round(fontSize * 0.14));
        ctx.strokeStyle = overlaying ? "rgba(255, 255, 255, 0.94)" : "rgba(0, 0, 0, 0.88)";
        ctx.fillStyle = personLabels.color;
        ctx.strokeText(text, 0, 0);
        ctx.fillText(text, 0, 0);
      }
      ctx.restore();
    }
  }
}

export function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) {
        reject(new Error("Failed to encode rendered canvas to PNG"));
        return;
      }
      resolve(new Uint8Array(await blob.arrayBuffer()));
    }, "image/png");
  });
}
