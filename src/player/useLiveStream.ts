/**
 * T11 播放 Hook：按环境选择传输方式并维护统一状态。
 *
 * - 桌面浏览器：WHEP（WebRTC），保留低延迟与端到端实测
 * - Android / WebView：MSE（go2rtc），绕开 netlink 对 ICE 的限制
 * - VITE_STREAM_TRANSPORT 可强制指定 whep 或 mse
 *
 * 断流或失败后自动重连，连续失败 3 次停止，改由用户手动点「重连」。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { resolveEnvUrl } from "../utils/envUrl";
import { MsePlayer } from "./mse";
import {
  EMPTY_STATS,
  WhepPlayer,
  iceServersFromEnv,
  type PlayerFailure,
  type PlayerPhase,
  type PlayerStats,
} from "./whep";

const MAX_AUTO_RETRIES = 3;

export type StreamTransport = "whep" | "mse";

interface LivePlayer {
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export function resolveStreamTransport(): StreamTransport {
  const configured = (import.meta.env.VITE_STREAM_TRANSPORT ?? "").trim().toLowerCase();
  if (configured === "whep" || configured === "mse") return configured;

  // 本地一体化形态：服务端就跑在 Android 平板上，WebRTC 因 netlink 限制必然失败，
  // 因此只要配了 MSE 地址就优先 MSE，桌面浏览器也一样。
  if ((import.meta.env.VITE_MSE_URL ?? "").trim().length > 0) return "mse";

  // Android 上 WebRTC 的 ICE 常被 netlink 限制，默认改走 MSE
  return /Android/i.test(navigator.userAgent) ? "mse" : "whep";
}

export function mseUrlFor(deviceId: string): string | null {
  const template = resolveEnvUrl((import.meta.env.VITE_MSE_URL ?? "").trim());
  if (template.length === 0) return null;
  return template.replace("{deviceId}", encodeURIComponent(deviceId));
}

export interface LiveStreamState {
  phase: PlayerPhase;
  stats: PlayerStats;
  failure: PlayerFailure | null;
  transport: StreamTransport;
  retry: () => void;
}

export function useLiveStream(
  deviceId: string | null,
  enabled: boolean,
  videoRef: RefObject<HTMLVideoElement | null>,
): LiveStreamState {
  const transport = resolveStreamTransport();
  const [phase, setPhase] = useState<PlayerPhase>("idle");
  const [stats, setStats] = useState<PlayerStats>(EMPTY_STATS);
  const [failure, setFailure] = useState<PlayerFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retries = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled || deviceId === null) {
      setPhase("idle");
      setStats(EMPTY_STATS);
      setFailure(null);
      return;
    }
    const video = videoRef.current;
    if (video === null) return;

    setFailure(null);
    const callbacks = {
      onPhase: (next: PlayerPhase) => {
        if (!mounted.current) return;
        if (next === "live") retries.current = 0;
        setPhase(next);
      },
      onStats: (next: PlayerStats) => {
        if (mounted.current) setStats(next);
      },
      onFailure: (next: PlayerFailure) => {
        if (mounted.current) setFailure(next);
      },
    };

    let player: LivePlayer;
    if (transport === "mse") {
      const url = mseUrlFor(deviceId);
      if (url === null) {
        setPhase("failed");
        setFailure({
          message: "未配置 MSE 地址（VITE_MSE_URL）",
          code: null,
          reason: "mse_unconfigured",
        });
        return;
      }
      player = new MsePlayer({ url, video, callbacks });
    } else {
      player = new WhepPlayer({
        deviceId,
        video,
        iceServers: iceServersFromEnv(),
        callbacks,
      });
    }

    void player.start();
    return () => {
      void player.stop();
    };
  }, [deviceId, enabled, attempt, videoRef, transport]);

  // 断流与失败自动恢复：留出遮罩可读时间后再重建会话
  useEffect(() => {
    if (phase !== "failed" && phase !== "stalled") return;
    if (retries.current >= MAX_AUTO_RETRIES) return;
    const delay = phase === "failed" ? 5_000 : 6_000;
    const timer = setTimeout(() => {
      retries.current += 1;
      setAttempt((value) => value + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [phase]);

  const retry = useCallback(() => {
    retries.current = 0;
    setAttempt((value) => value + 1);
  }, []);

  return { phase, stats, failure, transport, retry };
}
