/**
 * T12 检测叠加：React Hook 封装
 *
 * - 懒加载 YOLOv8n 模型（WebGPU 优先）
 * - 防止并发推理（同一时刻只跑一次）
 * - 暴露当前检测结果与推理中状态，供画布叠加使用
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { YoloDetector, type Detection } from "./yolo";

export interface UseDetectionOptions {
  /** 模型 URL，默认 /models/yolov8n.onnx */
  modelUrl?: string;
  /** 是否启用检测，默认 true */
  enabled?: boolean;
  /** 输入边长，默认 320 */
  inputSize?: number;
  /** 置信度阈值，默认 0.4 */
  confThreshold?: number;
}

export interface UseDetectionResult {
  /** 最近一次推理的检测结果（源图像坐标系） */
  detections: Detection[];
  /** 模型是否已加载 */
  ready: boolean;
  /** 是否正在推理 */
  running: boolean;
  /** 加载/推理错误 */
  error: Error | null;
  /** 对一帧图像执行检测（不会并发，若上一次未完成则直接返回旧结果） */
  detect: (source: CanvasImageSource, width: number, height: number, sx?: number, sy?: number) => void;
}

export function useDetection(options: UseDetectionOptions = {}): UseDetectionResult {
  const {
    modelUrl = "/models/yolov8n.onnx",
    enabled = true,
    inputSize = 320,
    confThreshold = 0.4,
  } = options;

  const detectorRef = useRef<YoloDetector | null>(null);
  const runningRef = useRef(false);
  const [ready, setReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [detections, setDetections] = useState<Detection[]>([]);

  // 初始化检测器并加载模型
  useEffect(() => {
    if (!enabled) {
      detectorRef.current?.dispose();
      detectorRef.current = null;
      setReady(false);
      return;
    }
    const detector = new YoloDetector({ modelUrl, inputSize, confThreshold });
    detectorRef.current = detector;
    let cancelled = false;
    detector
      .load()
      .then(() => {
        if (!cancelled) setReady(true);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e : new Error(String(e)));
      });
    return () => {
      cancelled = true;
      detector.dispose();
      detectorRef.current = null;
    };
  }, [enabled, modelUrl, inputSize, confThreshold]);

  const detect = useCallback(
    (source: CanvasImageSource, width: number, height: number, sx = 0, sy = 0) => {
      const detector = detectorRef.current;
      if (detector === null || !detector.loaded || runningRef.current) return;
      runningRef.current = true;
      setRunning(true);
      detector
        .detect(source, width, height, sx, sy)
        .then((next) => {
          setDetections(next);
        })
        .catch((e) => {
          setError(e instanceof Error ? e : new Error(String(e)));
        })
        .finally(() => {
          runningRef.current = false;
          setRunning(false);
        });
    },
    [],
  );

  return { detections, ready, running, error, detect };
}
