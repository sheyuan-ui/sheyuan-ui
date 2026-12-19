import { WS_TOPICS } from "../contracts/api.ts";
import type { Command } from "../contracts/types.ts";
import type { Repositories } from "../repos/index.ts";
import { publishCommandResult } from "./command-events.ts";
import type { Hub } from "./hub.ts";
import {
  DEFAULT_SESSION_OFFLINE_GRACE_MS,
  reconcileDerivedState,
  settleFailedStart,
  type SessionEndedListener,
} from "./session-derive.ts";

/** 建议设备每 5 秒心跳一次；离线阈值留出 3 个周期，容忍偶发丢包。 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 1_000;
export const DEFAULT_OFFLINE_TIMEOUT_MS = 15_000;

export interface OfflineEvent {
  device_id: string;
  online: false;
  last_seen: string;
  offline_since: string;
  /** 四态派生（T07）：心跳超时判定必然是离线 */
  state: "offline";
  state_reason: "heartbeat_timeout";
}

export interface OfflineSweeperOptions {
  heartbeatIntervalMs?: number;
  offlineTimeoutMs?: number;
  /** 设备离线多久后结束其进行中会话，默认 0（掉线即收口） */
  sessionOfflineGraceMs?: number;
  logger?: (message: string) => void;
  /** 离线宽限收口会话时回调，供通知算法 job_end */
  onSessionEnded?: SessionEndedListener;
}

export interface OfflineSweeper {
  readonly heartbeatIntervalMs: number;
  readonly offlineTimeoutMs: number;
  readonly sessionOfflineGraceMs: number;
  start(): void;
  stop(): void;
  /** 立即执行一次超时判定与会话校正；供定时器、启动与测试共用 */
  run(): OfflineEvent[];
}

/**
 * 心跳超时判定：改在场状态并推送 device.status（带四态离线标记）。
 * 完整四态派生见 device/state.ts（T07）。
 */
export function createOfflineSweeper(
  repos: Repositories,
  hub: Hub,
  options: OfflineSweeperOptions = {},
): OfflineSweeper {
  const offlineTimeoutMs = options.offlineTimeoutMs ?? DEFAULT_OFFLINE_TIMEOUT_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const sessionOfflineGraceMs =
    options.sessionOfflineGraceMs ?? DEFAULT_SESSION_OFFLINE_GRACE_MS;
  if (offlineTimeoutMs <= 0) throw new Error("offlineTimeoutMs 必须大于 0");
  if (heartbeatIntervalMs <= 0) throw new Error("heartbeatIntervalMs 必须大于 0");
  if (!Number.isInteger(sessionOfflineGraceMs) || sessionOfflineGraceMs < 0) {
    throw new Error("sessionOfflineGraceMs 必须为不小于 0 的整数");
  }

  let timer: NodeJS.Timeout | null = null;

  function run(): OfflineEvent[] {
    const cutoff = new Date(Date.now() - offlineTimeoutMs).toISOString();
    const stale = repos.presence.listStale(cutoff);
    const events: OfflineEvent[] = [];

    for (const item of stale) {
      const presence = repos.presence.markOffline(item.device_id);
      const event: OfflineEvent = {
        device_id: presence.device_id,
        online: false,
        last_seen: presence.last_seen,
        offline_since: presence.offline_since ?? presence.updated_at,
        state: "offline",
        state_reason: "heartbeat_timeout",
      };
      hub.publish(WS_TOPICS.deviceStatus, event);
      events.push(event);
      options.logger?.(
        `设备 ${presence.device_id} 超过 ${offlineTimeoutMs}ms 未心跳，标记离线`,
      );
    }

    // 离线宽限结束后收尾会话与任务，避免设备掉线后网页一直显示“运行中”
    reconcileDerivedState(repos, {
      graceMs: sessionOfflineGraceMs,
      logger: options.logger,
      onSessionEnded: options.onSessionEnded,
    });

    return events;
  }

  return {
    heartbeatIntervalMs,
    offlineTimeoutMs,
    sessionOfflineGraceMs,
    start() {
      if (timer !== null) return;
      timer = setInterval(() => {
        try {
          run();
        } catch (error) {
          options.logger?.(
            `心跳超时判定失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }, heartbeatIntervalMs);
      timer.unref();
    },
    stop() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
    run,
  };
}

/** 指令超时轮询间隔默认 1 秒；指令 TTL 最短 1 秒，轮询再慢会让终态延迟明显。 */
export const DEFAULT_COMMAND_SWEEP_INTERVAL_MS = 1_000;

export interface CommandSweeperOptions {
  intervalMs?: number;
  logger?: (message: string) => void;
}

export interface CommandSweeper {
  readonly intervalMs: number;
  start(): void;
  stop(): void;
  /** 立即执行一次超时改判；返回本次改判的指令 */
  run(): Command[];
}

/**
 * 指令超时判定：超过 expires_at 仍为 accepted 的指令改判 timeout，
 * 并向 command.result 订阅者推送。
 */
export function createCommandSweeper(
  repos: Repositories,
  hub: Hub,
  options: CommandSweeperOptions = {},
): CommandSweeper {
  const intervalMs = options.intervalMs ?? DEFAULT_COMMAND_SWEEP_INTERVAL_MS;
  if (intervalMs <= 0) throw new Error("commandSweepIntervalMs 必须大于 0");

  let timer: NodeJS.Timeout | null = null;

  function run(): Command[] {
    const expired = repos.commands.expireOverdueCommands();
    for (const command of expired) {
      publishCommandResult(hub, command);
      // 开始指令超时：没有其他在途/已完成的下发时，任务不再停留在 dispatched
      if (command.action === "start_job" && command.job_id !== null) {
        settleFailedStart(repos, command.job_id);
      }
    }
    if (expired.length > 0) {
      options.logger?.(`${expired.length} 条指令超时，已改判 timeout`);
    }
    return expired;
  }

  return {
    intervalMs,
    start() {
      if (timer !== null) return;
      timer = setInterval(() => {
        try {
          run();
        } catch (error) {
          options.logger?.(
            `指令超时判定失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }, intervalMs);
      timer.unref();
    },
    stop() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
    run,
  };
}
