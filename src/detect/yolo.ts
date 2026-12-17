/**
 * T12 检测叠加：YOLOv8 前端推理引擎
 *
 * 使用 onnxruntime-web（WebGPU 优先，WASM 兜底）加载 YOLOv8n 模型，
 * 对视频帧做 letterbox 预处理后推理，输出经 NMS 过滤的检测框。
 *
 * 设计目标：每 3 帧推理一次（约 3 FPS），满足现场计数需求，不抢占解码渲染。
 */
import { InferenceSession, Tensor, env } from "onnxruntime-web";

/** 单个检测结果，坐标为输入源图像坐标系 */
export interface Detection {
  classId: number;
  label: string;
  confidence: number;
  /** 左上角 x（源图像像素） */
  x: number;
  /** 左上角 y（源图像像素） */
  y: number;
  /** 宽（源图像像素） */
  width: number;
  /** 高（源图像像素） */
  height: number;
}

export interface YoloConfig {
  /** 模型 URL，如 /models/yolov8n.onnx */
  modelUrl: string;
  /** 模型输入边长，默认 320（FP16 模型导出固定 320） */
  inputSize?: number;
  /** 置信度阈值，默认 0.4 */
  confThreshold?: number;
  /** NMS IoU 阈值，默认 0.45 */
  iouThreshold?: number;
  /** 类别名表，默认 COCO 80 类 */
  classes?: string[];
  /** 执行后端，默认 ['webgpu', 'wasm'] */
  executionProviders?: string[];
}

const DEFAULT_CLASSES: string[] = [
  "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
  "traffic light", "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat",
  "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "backpack",
  "umbrella", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball",
  "kite", "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket",
  "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
  "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair",
  "couch", "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse",
  "remote", "keyboard", "cell phone", "microwave", "oven", "toaster", "sink", "refrigerator",
  "book", "clock", "vase", "scissors", "teddy bear", "hair drier", "toothbrush",
];

interface RequiredConfig {
  modelUrl: string;
  inputSize: number;
  confThreshold: number;
  iouThreshold: number;
  classes: string[];
  executionProviders: string[];
}

/**
 * YOLOv8 检测器。
 *
 * 用法：
 * ```ts
 * const det = new YoloDetector({ modelUrl: "/models/yolov8n.onnx" });
 * await det.load();
 * const boxes = await det.detect(video, video.videoWidth / 2, video.videoHeight);
 * ```
 */
export class YoloDetector {
  private session: InferenceSession | null = null;
  private readonly cfg: RequiredConfig;
  private preCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private preCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

  constructor(config: YoloConfig) {
    this.cfg = {
      modelUrl: config.modelUrl,
      inputSize: config.inputSize ?? 320,
      confThreshold: config.confThreshold ?? 0.4,
      iouThreshold: config.iouThreshold ?? 0.45,
      classes: config.classes ?? DEFAULT_CLASSES,
      executionProviders: config.executionProviders ?? ["webgpu", "wasm"],
    };
  }

  /** 是否已加载模型会话 */
  get loaded(): boolean {
    return this.session !== null;
  }

  /** 加载模型并建立推理会话 */
  async load(): Promise<void> {
    if (this.session !== null) return;

    // 让 onnxruntime-web 从 CDN/本地加载 wasm；如不配置会自动用包内默认路径
    // env.wasm.wasmPaths 可在外部覆盖；此处保持默认即可
    try {
      env.wasm.numThreads = 1;
    } catch {
      /* 某些环境不支持设置 */
    }

    const session = await InferenceSession.create(this.cfg.modelUrl, {
      executionProviders: this.cfg.executionProviders,
      graphOptimizationLevel: "all",
      enableCpuMemArena: true,
    });
    this.session = session;
  }

  /**
   * 对单帧图像做目标检测。
   *
   * @param source 图像源（video/canvas/image）
   * @param sourceWidth 源图像宽（若提供 sx/sy 则为裁剪区域宽）
   * @param sourceHeight 源图像高
   * @param sx 源图像裁剪起点 x（默认 0，用于 SBS 取左半时传视频宽度的一半）
   * @param sy 源图像裁剪起点 y（默认 0）
   * @returns 检测框列表（坐标已映射回裁剪区域坐标系）
   */
  async detect(
    source: CanvasImageSource,
    sourceWidth: number,
    sourceHeight: number,
    sx = 0,
    sy = 0,
  ): Promise<Detection[]> {
    const session = this.session;
    if (session === null) return [];
    if (sourceWidth <= 0 || sourceHeight <= 0) return [];

    const size = this.cfg.inputSize;
    // 1. letterbox：等比缩放后居中，填充黑边
    const scale = Math.min(size / sourceWidth, size / sourceHeight);
    const drawW = Math.round(sourceWidth * scale);
    const drawH = Math.round(sourceHeight * scale);
    const padX = Math.round((size - drawW) / 2);
    const padY = Math.round((size - drawH) / 2);

    this.ensurePreCanvas(size);
    const ctx = this.preCtx;
    if (ctx === null) return [];

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(source, sx, sy, sourceWidth, sourceHeight, padX, padY, drawW, drawH);

    // 2. 构造输入张量：从画布取 ImageData，NCHW, float32, /255
    const imageData = ctx.getImageData(0, 0, size, size);
    const tensor = await Tensor.fromImage(imageData, {
      resizedWidth: size,
      resizedHeight: size,
      dataType: "float32",
      tensorFormat: "RGB",
      tensorLayout: "NCHW",
      norm: { mean: 255, bias: 0 },
    });

    // 3. 推理
    const inputName = session.inputNames[0];
    const outputs = await session.run({ [inputName]: tensor });
    const outputName = session.outputNames[0];
    const output = outputs[outputName];
    if (output === undefined) return [];

    // 4. 后处理：YOLOv8 输出 shape [1, 4+numClasses, numAnchors]
    const raw = output.data as Float32Array;
    const dims = output.dims;
    const numClasses = this.cfg.classes.length;
    // dims: [1, 4+numClasses, anchors]
    const anchors = dims[2] ?? 0;

    const detections: Detection[] = [];
    for (let a = 0; a < anchors; a++) {
      // 找最大类别分数
      let bestScore = -1;
      let bestClass = -1;
      for (let c = 0; c < numClasses; c++) {
        const score = raw[(4 + c) * anchors + a];
        if (score > bestScore) {
          bestScore = score;
          bestClass = c;
        }
      }
      if (bestScore < this.cfg.confThreshold) continue;

      const cx = raw[0 * anchors + a];
      const cy = raw[1 * anchors + a];
      const w = raw[2 * anchors + a];
      const h = raw[3 * anchors + a];

      // 从 letterbox 坐标反变换到源图像坐标
      const x1 = (cx - w / 2 - padX) / scale;
      const y1 = (cy - h / 2 - padY) / scale;
      const x2 = (cx + w / 2 - padX) / scale;
      const y2 = (cy + h / 2 - padY) / scale;

      // 裁剪到源图像边界
      const bx = Math.max(0, x1);
      const by = Math.max(0, y1);
      const bw = Math.min(sourceWidth, x2) - bx;
      const bh = Math.min(sourceHeight, y2) - by;
      if (bw <= 0 || bh <= 0) continue;

      detections.push({
        classId: bestClass,
        label: this.cfg.classes[bestClass] ?? String(bestClass),
        confidence: bestScore,
        x: bx,
        y: by,
        width: bw,
        height: bh,
      });
    }

    // 5. NMS
    return this.nms(detections);
  }

  /** 非极大值抑制：按类别分组，IoU 超过阈值则抑制低分框 */
  private nms(detections: Detection[]): Detection[] {
    if (detections.length <= 1) return detections;
    const byClass = new Map<number, Detection[]>();
    for (const d of detections) {
      const arr = byClass.get(d.classId) ?? [];
      arr.push(d);
      byClass.set(d.classId, arr);
    }

    const kept: Detection[] = [];
    for (const arr of byClass.values()) {
      arr.sort((a, b) => b.confidence - a.confidence);
      const alive: Detection[] = [];
      for (const d of arr) {
        let suppressed = false;
        for (const k of alive) {
          if (this.iou(d, k) > this.cfg.iouThreshold) {
            suppressed = true;
            break;
          }
        }
        if (!suppressed) alive.push(d);
      }
      kept.push(...alive);
    }
    return kept;
  }

  private iou(a: Detection, b: Detection): number {
    const ax2 = a.x + a.width;
    const ay2 = a.y + a.height;
    const bx2 = b.x + b.width;
    const by2 = b.y + b.height;
    const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(ay2, by2) - Math.max(a.y, b.y));
    const inter = ix * iy;
    const union = a.width * a.height + b.width * b.height - inter;
    return union <= 0 ? 0 : inter / union;
  }

  private ensurePreCanvas(size: number): OffscreenCanvas | HTMLCanvasElement {
    if (this.preCanvas !== null) {
      if (this.preCanvas.width !== size) this.preCanvas.width = size;
      if (this.preCanvas.height !== size) this.preCanvas.height = size;
      return this.preCanvas;
    }
    const canvas: OffscreenCanvas | HTMLCanvasElement =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(size, size)
        : Object.assign(document.createElement("canvas"), { width: size, height: size });
    this.preCanvas = canvas;
    this.preCtx = canvas.getContext("2d") as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    return canvas;
  }

  /** 释放会话 */
  dispose(): void {
    if (this.session !== null) {
      void this.session.release();
      this.session = null;
    }
    this.preCanvas = null;
    this.preCtx = null;
  }
}
