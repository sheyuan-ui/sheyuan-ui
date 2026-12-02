/**
 * T11 播放器 Hook：把一个 <video> 元素接到 WhepPlayer 上，并维护可供界面展示的状态。
 * 断流或协商失败后自动重连，连续失败 3 次后停止，改由用户手动点「重连」。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import {
  EMPTY_STATS,
  WhepPlayer,
  iceServersFromEnv,
  type PlayerFailure,
  type PlayerPhase,
  type PlayerStats,
} from "./whep";

const MAX_AUTO_RETRIES = 3;

export interface WhepPlayerState {
  phase: PlayerPhase;
  stats: PlayerStats;
  failure: PlayerFailure | null;
  retry: () => void;
}

export function useWhepPlayer(
  deviceId: string | null,
  enabled: boolean,
  videoRef: RefObject<HTMLVideoElement | null>,
): WhepPlayerState {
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

    const player = new WhepPlayer({
      deviceId,
      video,
      iceServers: iceServersFromEnv(),
      callbacks: {
        onPhase: (next) => {
          if (!mounted.current) return;
          if (next === "live") retries.current = 0;
          setPhase(next);
        },
        onStats: (next) => {
          if (mounted.current) setStats(next);
        },
        onFailure: (next) => {
          if (mounted.current) setFailure(next);
        },
      },
    });
    void player.start();
    return () => {
      void player.stop();
    };
  }, [deviceId, enabled, attempt, videoRef]);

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

  return { phase, stats, failure, retry };
}
