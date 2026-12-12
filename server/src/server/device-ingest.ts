import { WS_TOPICS } from "../contracts/api.ts";
import type {
  Command,
  CommandOutcome,
  DeviceStatus,
  DeviceTaskState,
  WifiStatus,
} from "../contracts/types.ts";
import { nowIso } from "../db/time.ts";
import { withTransaction } from "../db/transaction.ts";
import { deriveDeviceState } from "../device/state.ts";
import type { Repositories } from "../repos/index.ts";
import type { PresenceRecord } from "../repos/presence.ts";
import { publishCommandResult } from "./command-events.ts";
import { HttpError } from "./http-errors.ts";
import type { Hub } from "./hub.ts";
import { applyCommandResult, applyHeartbeat } from "./session-derive.ts";
import { asObject, bool, enumOf, int, isoStr, nullableStr, str } from "./validate.ts";

/**
 * 设备心跳与指令回执的共用落库逻辑。
 * HTTP 设备接口与 /device 长连接都走这里，保证两条入口行为一致。
 */

export const DEVICE_TASK_STATES: readonly DeviceTaskState[] = [
  "idle",
  "starting",
  "recording",
  "paused",
  "stopping",
  "error",
];

export const DEVICE_OUTCOMES: readonly CommandOutcome[] = ["completed", "rejected", "failed"];

/** 契约里未知为 null，不得用 0 顶替 */
function optionalNumber(input: Record<string, unknown>, field: string): number | null {
  const value = input[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HttpError("INVALID_ARGUMENT", `${field} 必须为数字或 null`);
  }
  return value;
}

function readWifi(input: Record<string, unknown>): WifiStatus {
  const wifi = asObject(input.wifi ?? {}, "wifi");
  return {
    connected: bool(wifi, "connected"),
    ssid: nullableStr(wifi, "ssid"),
    rssi_dbm: optionalNumber(wifi, "rssi_dbm"),
  };
}

/** 故障码保持开放集合：未知码原样保留，避免新故障码导致心跳被拒或数据丢失。 */
function readFaults(input: Record<string, unknown>): string[] | null {
  const value = input.faults;
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new HttpError("INVALID_ARGUMENT", "faults 必须为字符串数组或 null");
  }
  const faults: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      throw new HttpError("INVALID_ARGUMENT", "faults 只能包含非空字符串");
    }
    if (!faults.includes(item)) faults.push(item);
  }
  return faults;
}

export interface HeartbeatFallback {
  model: string;
  firmware_version: string;
}

/** 校验并组装设备心跳；HTTP 注册后的长连接与测试入口共用 */
export function parseHeartbeatStatus(
  input: Record<string, unknown>,
  deviceId: string,
  fallback: HeartbeatFallback,
): DeviceStatus {
  const stateVersion = int(input, "state_version", { min: 0 });
  const status: DeviceStatus = {
    device_id: deviceId,
    model: input.model === undefined ? fallback.model : str(input, "model"),
    firmware_version: input.firmware_version === undefined
      ? fallback.firmware_version
      : str(input, "firmware_version"),
    battery_pct: optionalNumber(input, "battery_pct"),
    wifi: readWifi(input),
    // hub_reachable 已在 v1.1 废弃：能维持长连接即说明可达，一律按 true 处理，不参与故障判定
    hub_reachable: true,
    cloud_reachable: bool(input, "cloud_reachable"),
    task_state: enumOf(input, "task_state", DEVICE_TASK_STATES),
    faults: readFaults(input),
    storage_free_bytes: int(input, "storage_free_bytes", { min: 0 }),
    last_seen: input.last_seen === undefined ? nowIso() : isoStr(input, "last_seen"),
    state_version: stateVersion,
    // 老设备未发任务版本时退回全量版本，行为与改造前一致
    task_state_version: input.task_state_version === undefined
      ? stateVersion
      : int(input, "task_state_version", { min: 0 }),
  };
  if (status.battery_pct !== null && (status.battery_pct < 0 || status.battery_pct > 100)) {
    throw new HttpError("INVALID_ARGUMENT", "battery_pct 必须在 0–100 之间", {
      battery_pct: "0..100",
    });
  }
  return status;
}

export interface HeartbeatIngest {
  accepted: boolean;
  current: DeviceStatus | null;
  presence: PresenceRecord;
  cameOnline: boolean;
}

/**
 * 心跳写入：
 * - state_version 更小的上报不写库，但仍算设备活着（在场状态始终刷新）；
 * - 回执丢失时按设备自报的 running/idle 补建或结束会话；
 * - 离线转在线时推送 device.status。
 */
export function ingestHeartbeat(
  repos: Repositories,
  hub: Hub,
  status: DeviceStatus,
): HeartbeatIngest {
  const deviceId = status.device_id;
  const accepted = repos.devices.upsertStatus(status);
  const { presence, cameOnline } = repos.presence.markSeen(deviceId);
  const current = repos.devices.getStatus(deviceId);

  if (accepted) {
    withTransaction(repos.devices.db, () => {
      applyHeartbeat(repos, {
        deviceId,
        taskState: status.task_state,
        at: nowIso(),
      });
    });
  }
  if (cameOnline) {
    const runtime = deriveDeviceState({ status: current, presence });
    hub.publish(WS_TOPICS.deviceStatus, {
      device_id: deviceId,
      online: true,
      last_seen: presence.last_seen,
      task_state: current?.task_state ?? status.task_state,
      state: runtime.state,
      state_reason: runtime.reason,
    });
  }

  return { accepted, current, presence, cameOnline };
}

export interface CommandResultReport {
  state: CommandOutcome;
  code: string | null;
  message: string | null;
  finished_at: string;
}

/**
 * 指令回执落库：幂等重放直接返回当前值；终态冲突抛 CONFLICT。
 * 回执终态、审计与会话/任务派生同一事务，避免界面看到“指令已完成但任务没动”。
 */
export function ingestCommandResult(
  repos: Repositories,
  hub: Hub,
  command: Command,
  report: CommandResultReport,
): Command {
  if (command.result.state !== "accepted") {
    const replay =
      command.result.state === report.state &&
      command.result.code === report.code &&
      command.result.message === report.message;
    if (replay) return command;
    throw new HttpError("CONFLICT", `指令已是 ${command.result.state}，不能再改为 ${report.state}`, {
      current_state: command.result.state,
      requested_state: report.state,
    });
  }

  const receivedAt = nowIso();
  const updated = withTransaction(repos.devices.db, () => {
    const row = repos.commands.setResult(command.command_id, report);
    // 条件更新落空说明 sweeper 已并发改判 timeout
    if (row.result.state !== report.state) return row;

    repos.audit.append({
      actor_id: null,
      actor_role: null,
      action: "command.result",
      target_type: "command",
      target_id: command.command_id,
      detail: { device_id: command.device_id, state: report.state, code: report.code },
    });
    applyCommandResult(repos, row, receivedAt);
    return row;
  });
  if (updated.result.state !== report.state) {
    throw new HttpError("CONFLICT", `指令已是 ${updated.result.state}，不能再改为 ${report.state}`, {
      current_state: updated.result.state,
      requested_state: report.state,
    });
  }

  publishCommandResult(hub, updated);
  return updated;
}
