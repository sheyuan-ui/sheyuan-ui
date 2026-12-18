import { useEffect, useRef, useState } from "react";
import { parseAlgoFrame, type AlgoFrame } from "./frames";

export type AlgoStatus = "off" | "connecting" | "live" | "error";

/**
 * 订阅算法结果 WS。
 *
 * - URL 自带 ?topics=algorithm.result，Hub 初始订阅就包含这个 topic，不需要 subscribe_frames
 * - 结果放在 ref 里，供绘制循环直接读取，避免 30 FPS 触发 React 重渲染
 * - 目标数每 500ms 更新一次，仅用于状态标签
 * - 断线每 2 秒自动重连
 */
export function useAlgorithmFrames(url: string, enabled: boolean) {
  const latestRef = useRef<AlgoFrame | null>(null);
  const [status, setStatus] = useState<AlgoStatus>(enabled ? "connecting" : "off");
  const [targets, setTargets] = useState(0);
  const [ageMs, setAgeMs] = useState<number | null>(null);

  // 每秒刷新一次"距上一帧"的时长，供状态标签判断是否还在出结果
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => {
      const frame = latestRef.current;
      setAgeMs(frame === null ? null : Date.now() - frame.receivedAt);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || url.trim() === "") {
      setStatus("off");
      return;
    }

    let socket: WebSocket | null = null;
    let retryTimer = 0;
    let closed = false;
    let lastUiUpdate = 0;

    const connect = () => {
      if (closed) return;
      setStatus("connecting");
      socket = new WebSocket(url);
      socket.onopen = () => {
        if (closed) return;
        setStatus("live");
      };
      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let raw: unknown;
        try {
          raw = JSON.parse(event.data) as unknown;
        } catch {
          return;
        }
        const frame = parseAlgoFrame(raw);
        if (frame === null) return;
        latestRef.current = frame;
        const now = Date.now();
        if (now - lastUiUpdate >= 500) {
          lastUiUpdate = now;
          setTargets(frame.boxes.length);
        }
      };
      socket.onclose = () => {
        if (closed) return;
        socket = null;
        setStatus("error");
        retryTimer = window.setTimeout(connect, 2000);
      };
    };

    connect();

    return () => {
      closed = true;
      window.clearTimeout(retryTimer);
      socket?.close();
      latestRef.current = null;
    };
  }, [url, enabled]);

  return { latestRef, status, targets, ageMs };
}
