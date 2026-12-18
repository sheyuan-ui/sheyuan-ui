/**
 * T12 检测叠加：把检测结果绘制到画布上。
 *
 * 与 paintHalf 的 contain 居中策略保持一致：
 * 源图像（左/右半屏）等比缩放进画布后居中，检测框按同样的映射绘制。
 */
import type { Detection } from "./yolo";
import type { HandSkeleton } from "../algo/frames";

/** COCO 类别配色（取 80 类的近似可区分色） */
const COLORS = [
  "#ff3838", "#ffa502", "#fffa65", "#7bed9f", "#2ed573", "#1e90ff", "#5352ed",
  "#ff4757", "#eccc68", "#70a1ff", "#a55eea", "#e84393", "#00b894", "#fdcb6e",
];

function colorFor(classId: number): string {
  return COLORS[classId % COLORS.length] ?? "#2ed573";
}

/**
 * 在画布上叠加检测框。
 *
 * @param canvas 目标画布（已由 paintHalf 绘制视频帧）
 * @param detections 检测结果（源图像坐标系）
 * @param sw 源图像宽（左/右半屏宽）
 * @param sh 源图像高
 */
export function paintDetections(
  canvas: HTMLCanvasElement | null,
  detections: Detection[],
  sw: number,
  sh: number,
): void {
  if (canvas === null || detections.length === 0) return;
  const ctx = canvas.getContext("2d");
  if (ctx === null) return;

  const cw = canvas.width;
  const ch = canvas.height;
  if (cw <= 0 || ch <= 0 || sw <= 0 || sh <= 0) return;

  // 与 paintHalf 一致的 contain 缩放
  const scale = Math.min(cw / sw, ch / sh);
  const dw = sw * scale;
  const dh = sh * scale;
  const dx = (cw - dw) / 2;
  const dy = (ch - dh) / 2;

  ctx.lineWidth = 2;
  ctx.font = "12px 'Roboto Mono', monospace";
  ctx.textBaseline = "top";

  for (const d of detections) {
    const x = dx + d.x * scale;
    const y = dy + d.y * scale;
    const w = d.width * scale;
    const h = d.height * scale;
    if (w < 1 || h < 1) continue;

    const color = colorFor(d.classId);
    ctx.strokeStyle = color;
    ctx.strokeRect(x, y, w, h);

    // 标签背景
    const label = `${d.label} ${(d.confidence * 100).toFixed(0)}%`;
    const metrics = ctx.measureText(label);
    const pad = 3;
    const tw = metrics.width + pad * 2;
    const th = 16;
    const ty = y - th < 0 ? y : y - th;
    ctx.fillStyle = color;
    ctx.fillRect(x, ty, tw, th);
    ctx.fillStyle = "#04090f";
    ctx.fillText(label, x + pad, ty + 2);
  }
}

/** 21 点手部拓扑（MediaPipe Hand 标准连线） */
const HAND_LINKS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

/** 拇指与食指用绿色，其余用红色（与算法端渲染保持一致） */
const HAND_GREEN = new Set<string>(["0-1", "1-2", "2-3", "3-4", "0-5", "5-6", "6-7", "7-8"]);
const COLOR_GREEN = "#2ed573";
const COLOR_RED = "#ff3838";
const COLOR_BOX = "#00d8e0";

/**
 * 在画布上叠加手部骨架：外接框 + 关键点连线 + 左右手/置信度标签。
 *
 * 坐标映射与 paintDetections 完全一致（contain 居中）。
 */
export function paintHands(
  canvas: HTMLCanvasElement | null,
  hands: HandSkeleton[],
  sw: number,
  sh: number,
): void {
  if (canvas === null || hands.length === 0) return;
  const ctx = canvas.getContext("2d");
  if (ctx === null) return;

  const cw = canvas.width;
  const ch = canvas.height;
  if (cw <= 0 || ch <= 0 || sw <= 0 || sh <= 0) return;

  const scale = Math.min(cw / sw, ch / sh);
  const dw = sw * scale;
  const dh = sh * scale;
  const dx = (cw - dw) / 2;
  const dy = (ch - dh) / 2;

  ctx.lineWidth = 2;
  ctx.font = "12px 'Roboto Mono', monospace";

  for (const hand of hands) {
    const pts = hand.points.map((p) => ({ x: dx + p.x * scale, y: dy + p.y * scale }));

    // 外接框
    if (hand.bbox !== null) {
      const bx = dx + hand.bbox.x1 * scale;
      const by = dy + hand.bbox.y1 * scale;
      const bw = (hand.bbox.x2 - hand.bbox.x1) * scale;
      const bh = (hand.bbox.y2 - hand.bbox.y1) * scale;
      if (bw > 1 && bh > 1) {
        ctx.strokeStyle = COLOR_BOX;
        ctx.strokeRect(bx, by, bw, bh);

        // 左上角标签：R 0.73 / L 0.91
        const side = hand.handedness === null ? "?" : hand.handedness.charAt(0).toUpperCase();
        const label = hand.score === null ? side : `${side} ${hand.score.toFixed(2)}`;
        ctx.textBaseline = "bottom";
        ctx.fillStyle = COLOR_BOX;
        ctx.fillText(label, bx + 2, by - 3);
      }
    }

    // 骨架连线
    for (const [a, b] of HAND_LINKS) {
      const from = pts[a];
      const to = pts[b];
      if (from === undefined || to === undefined) continue;
      ctx.strokeStyle = HAND_GREEN.has(`${a}-${b}`) ? COLOR_GREEN : COLOR_RED;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    }

    // 关节点
    for (const point of pts) {
      ctx.fillStyle = COLOR_GREEN;
      ctx.beginPath();
      ctx.arc(point.x, point.y, 2.4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
