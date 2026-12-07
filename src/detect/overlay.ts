/**
 * T12 检测叠加：把检测结果绘制到画布上。
 *
 * 与 paintHalf 的 contain 居中策略保持一致：
 * 源图像（左/右半屏）等比缩放进画布后居中，检测框按同样的映射绘制。
 */
import type { Detection } from "./yolo";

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
