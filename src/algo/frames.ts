/**
 * 算法端检测结果接入：把 frame 消息解析成画布可用的检测框。
 *
 * 兼容两种外层结构：
 *   1) 算法原始 JSON：{ frame_id, image, chicken_result: { detections } }
 *   2) 设备端补齐后：{ type: "frame", frame_id, image, models: [{ model_id: "chicken", result: { detections } }] }
 *
 * 检测框字段同样做兼容：bbox 数组、x/y/w/h、x1/y1/x2/y2、归一化坐标。
 */
import type { Detection } from "../detect/yolo";

type Json = Record<string, unknown>;

export interface AlgoFrame {
  frameId: number | null;
  imageWidth: number | null;
  imageHeight: number | null;
  /** 源图像素坐标 */
  boxes: Detection[];
  /** 手部骨架（源图像素坐标，21 点手部拓扑） */
  hands: HandSkeleton[];
  receivedAt: number;
}

/** 手部关键点（源图像素坐标） */
export interface HandPoint {
  x: number;
  y: number;
}

/** 一只手的骨架 */
export interface HandSkeleton {
  points: HandPoint[];
  /** 手部外接框（源图像素坐标） */
  bbox: { x1: number; y1: number; x2: number; y2: number } | null;
  score: number | null;
  handedness: string | null;
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function pickNumber(obj: Json, keys: string[]): number | null {
  for (const key of keys) {
    const value = asNumber(obj[key]);
    if (value !== null) return value;
  }
  return null;
}

function pickString(obj: Json, keys: string[]): string | null {
  for (const key of keys) {
    const value = asString(obj[key]);
    if (value !== null) return value;
  }
  return null;
}

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function boxFromArray(value: unknown): Box | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const x1 = asNumber(value[0]);
  const y1 = asNumber(value[1]);
  const x2 = asNumber(value[2]);
  const y2 = asNumber(value[3]);
  if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
  return { x1, y1, x2, y2 };
}

function readBox(item: Json): Box | null {
  // 板端 yolo_decode 输出的就是 bbox_xyxy（归一化）
  const fromArray =
    boxFromArray(item.bbox_xyxy) ??
    boxFromArray(item.bbox) ??
    boxFromArray(item.box) ??
    boxFromArray(item.rect);
  if (fromArray !== null) return fromArray;

  const x1 = pickNumber(item, ["x1", "left"]);
  const y1 = pickNumber(item, ["y1", "top"]);
  const x2 = pickNumber(item, ["x2", "right"]);
  const y2 = pickNumber(item, ["y2", "bottom"]);
  if (x1 !== null && y1 !== null && x2 !== null && y2 !== null) return { x1, y1, x2, y2 };

  const x = pickNumber(item, ["x", "left"]);
  const y = pickNumber(item, ["y", "top"]);
  const w = pickNumber(item, ["w", "width"]);
  const h = pickNumber(item, ["h", "height"]);
  if (x !== null && y !== null && w !== null && h !== null) {
    return { x1: x, y1: y, x2: x + w, y2: y + h };
  }
  return null;
}

/** 归一化坐标（0～1）换算到像素 */
function denormalize(box: Box, imageWidth: number | null, imageHeight: number | null): Box {
  if (imageWidth === null || imageHeight === null) return box;
  const normalized =
    Math.abs(box.x1) <= 1.0001 &&
    Math.abs(box.y1) <= 1.0001 &&
    Math.abs(box.x2) <= 1.0001 &&
    Math.abs(box.y2) <= 1.0001;
  if (!normalized) return box;
  return {
    x1: box.x1 * imageWidth,
    y1: box.y1 * imageHeight,
    x2: box.x2 * imageWidth,
    y2: box.y2 * imageHeight,
  };
}

function toDetection(item: Json, imageWidth: number | null, imageHeight: number | null): Detection | null {
  const raw = readBox(item);
  if (raw === null) return null;
  const box = denormalize(raw, imageWidth, imageHeight);
  const width = box.x2 - box.x1;
  const height = box.y2 - box.y1;
  if (!(width > 0) || !(height > 0)) return null;

  const classId = pickNumber(item, ["class_id", "classId", "cls", "category_id"]) ?? 0;
  const label =
    pickString(item, ["class_name", "className", "label", "name", "cls_name"]) ?? `类别 ${classId}`;
  let confidence = pickNumber(item, ["confidence", "score", "conf", "probability"]) ?? 0;
  if (confidence > 1 && confidence <= 100) confidence /= 100;

  return { classId, label, confidence, x: box.x1, y: box.y1, width, height };
}

function detectionsOf(raw: Json): unknown[] {
  if (Array.isArray(raw.models)) {
    for (const model of raw.models) {
      if (!isObject(model)) continue;
      if (model.model_id !== undefined && model.model_id !== "chicken") continue;
      const result = model.result;
      if (isObject(result) && Array.isArray(result.detections)) return result.detections;
    }
  }
  const chicken = raw.chicken_result;
  if (isObject(chicken) && Array.isArray(chicken.detections)) return chicken.detections;
  if (Array.isArray(raw.detections)) return raw.detections;
  return [];
}

/** 手部结果数组：兼容 models[hand] / hand_result.hands / 顶层 hands */
function handsOf(raw: Json): unknown[] {
  if (Array.isArray(raw.models)) {
    for (const model of raw.models) {
      if (!isObject(model) || model.model_id !== "hand") continue;
      const result = model.result;
      if (isObject(result) && Array.isArray(result.hands)) return result.hands;
    }
  }
  const hand = raw.hand_result;
  if (isObject(hand) && Array.isArray(hand.hands)) return hand.hands;
  if (Array.isArray(raw.hands)) return raw.hands;
  return [];
}

function pointOf(value: unknown): HandPoint | null {
  if (Array.isArray(value)) {
    const x = asNumber(value[0]);
    const y = asNumber(value[1]);
    return x === null || y === null ? null : { x, y };
  }
  if (isObject(value)) {
    const x = pickNumber(value, ["x", "cx"]);
    const y = pickNumber(value, ["y", "cy"]);
    return x === null || y === null ? null : { x, y };
  }
  return null;
}

function toHand(
  item: Json,
  imageWidth: number | null,
  imageHeight: number | null,
): HandSkeleton | null {
  const raw = item.keypoints ?? item.landmarks ?? item.points ?? item.pts;
  if (!Array.isArray(raw)) return null;
  const parsed: HandPoint[] = [];
  for (const point of raw) {
    const p = pointOf(point);
    if (p !== null) parsed.push(p);
  }
  if (parsed.length < 5) return null;

  // 归一化坐标（0～1，允许略微越界）换算到像素
  const normalized =
    imageWidth !== null &&
    imageHeight !== null &&
    parsed.every((p) => Math.abs(p.x) <= 2 && Math.abs(p.y) <= 2);
  const points = normalized
    ? parsed.map((p) => ({ x: p.x * imageWidth, y: p.y * imageHeight }))
    : parsed;

  // handedness 可能是字符串，也可能是 { label, score } 对象
  const handMeta = isObject(item.handedness) ? item.handedness : null;
  let score = pickNumber(item, ["score", "confidence", "confidence_score"]);
  if (score === null && handMeta !== null) score = pickNumber(handMeta, ["score", "confidence"]);
  if (score !== null && score > 1 && score <= 100) score /= 100;
  const handedness =
    (handMeta === null ? null : pickString(handMeta, ["label", "name", "handedness"])) ??
    pickString(item, ["handedness", "hand", "label", "type", "class_name"]);

  // 手部外接框（b-box 用 bbox_xyxy 这种四个数的数组表示）
  const rawBox = item.bbox_xyxy ?? item.bbox;
  let bbox: HandSkeleton["bbox"] = null;
  const fromArray = boxFromArray(rawBox);
  if (fromArray !== null) {
    bbox =
      normalized && imageWidth !== null && imageHeight !== null
        ? {
            x1: fromArray.x1 * imageWidth,
            y1: fromArray.y1 * imageHeight,
            x2: fromArray.x2 * imageWidth,
            y2: fromArray.y2 * imageHeight,
          }
        : fromArray;
  }

  return { points, bbox, score, handedness };
}

/** 解析一条 frame 消息；summary / 控制消息 / 非法消息返回 null */
export function parseAlgoFrame(input: unknown): AlgoFrame | null {
  // 管理服务 hub 的推送外层：{ topic, data, sent_at }
  const raw =
    isObject(input) && typeof input.topic === "string" && isObject(input.data) ? input.data : input;
  if (!isObject(raw)) return null;
  if (raw.type === "summary" || raw.type === "summary_ack") return null;

  const image = isObject(raw.image) ? raw.image : null;
  const imageWidth = image === null ? null : asNumber(image.width);
  const imageHeight = image === null ? null : asNumber(image.height);

  const chicken = isObject(raw.chicken_result) ? raw.chicken_result : null;
  const detections = detectionsOf(raw);
  const rawHands = handsOf(raw);
  const frameId = asNumber(raw.frame_id) ?? (chicken === null ? null : asNumber(chicken.source_frame_id));

  // 只接受真正的帧消息：至少要有帧号、检测数组、chicken_result 或手部结果
  if (frameId === null && detections.length === 0 && chicken === null && rawHands.length === 0) {
    return null;
  }

  const boxes: Detection[] = [];
  for (const item of detections) {
    if (!isObject(item)) continue;
    const detection = toDetection(item, imageWidth, imageHeight);
    if (detection !== null) boxes.push(detection);
  }

  const hands: HandSkeleton[] = [];
  for (const item of rawHands) {
    if (!isObject(item)) continue;
    const hand = toHand(item, imageWidth, imageHeight);
    if (hand !== null) hands.push(hand);
  }

  return { frameId, imageWidth, imageHeight, boxes, hands, receivedAt: Date.now() };
}
