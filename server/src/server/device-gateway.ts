import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { WS_TOPICS } from "../contracts/api.ts";
import type { DeviceStatus } from "../contracts/types.ts";
import { nowIso } from "../db/time.ts";
import { deriveDeviceState } from "../device/state.ts";
import type { Repositories } from "../repos/index.ts";
import { jobSnapshotForCommand } from "./command-payload.ts";
import { onCommandAvailable } from "./command-waiters.ts";
import {
  DEVICE_OUTCOMES,
  ingestCommandResult,
  ingestHeartbeat,
  parseHeartbeatStatus,
} from "./device-ingest.ts";
import { HttpError, toErrorPayload } from "./http-errors.ts";
import type { Hub } from "./hub.ts";
import { abortSessionsOnDisconnect, deviceHasActiveTask } from "./session-derive.ts";
import { ingestSummary } from "./summary-ingest.ts";
import { asObject, enumOf, int, isoStr, nullableStr, str } from "./validate.ts";

/** 握手超时：连上后 5 秒内必须发 hello */
const HELLO_TIMEOUT_MS = 5_000;
/** 单条消息上限，超出由 ws 以 1009 断开 */
const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_PENDING_COMMANDS = 50;
const CLOSE_NORMAL = 1000;
const CLOSE_POLICY = 1008;

interface Session {
  deviceId: string;
  socket: WebSocket;
  /** 已推送且未回执的指令，重连后清空，连接内不重复推 */
  sent: Set<string>;
  /** 新连接顶替旧连接时置位：旧连接关闭不代表掉线，不收口会话 */
  skipAbort: boolean;
  unsubscribeCommands: () => void;
  unregisterChannel: () => void;
  frameTimes: number[];
}

export interface DeviceGatewayOptions {
  repos: Repositories;
  hub: Hub;
  heartbeatIntervalMs: number;
  offlineTimeoutMs: number;
  logger?: (message: string) => void;
}

export interface DeviceGateway {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): void;
  /** 当前持有一条设备长连接的数量，供排查与测试 */
  readonly connectionCount: number;
}

function rawToText(raw: RawData): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function parseMessage(raw: RawData): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(rawToText(raw)) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * 设备 WebSocket 接入层（/device）。
 *
 * - 首条消息必须是 hello，设备码在报文里，不放 URL；
 * - 同一设备只保留一条连接，新连接顶替旧连接并给旧连接发 kick；
 * - 心跳与指令回执共用 device-ingest，指令由 command-waiters 唤醒后推送；
 * - 断开不立即改在场状态，仍以 offline_timeout_ms 内是否收到心跳为离线判据；
 *   但连接断开即按掉线处理，立即收口进行中的会话（T16 无宽限）。
 */
export function createDeviceGateway(options: DeviceGatewayOptions): DeviceGateway {
  const { repos, hub } = options;
  const sessions = new Map<string, Session>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  let shuttingDown = false;

  function send(socket: WebSocket, message: unknown): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  function sendError(socket: WebSocket, error: unknown): void {
    const payload = toErrorPayload(error);
    send(socket, {
      type: "error",
      code: payload.code,
      message: payload.message,
      ...(payload.details === undefined ? {} : { details: payload.details }),
    });
  }

  function helloErr(socket: WebSocket, error: unknown): null {
    const payload = toErrorPayload(error);
    send(socket, {
      type: "hello_err",
      code: payload.code,
      message: payload.message,
      ...(payload.details === undefined ? {} : { details: payload.details }),
    });
    socket.close(CLOSE_POLICY, "hello failed");
    return null;
  }

  function detach(session: Session): void {
    session.unsubscribeCommands();
    session.unregisterChannel();
    if (sessions.get(session.deviceId) === session) sessions.delete(session.deviceId);
  }

  function pushPending(deviceId: string): void {
    const session = sessions.get(deviceId);
    if (session === undefined || session.socket.readyState !== WebSocket.OPEN) return;
    const pending = repos.commands.listPending(deviceId, nowIso(), MAX_PENDING_COMMANDS);
    for (const command of pending) {
      if (session.sent.has(command.command_id)) continue;
      const delivered = send(session.socket, {
        type: "command",
        command_id: command.command_id,
        action: command.action,
        expected_state_version: command.expected_state_version,
        expected_task_state_version: command.expected_task_state_version,
        session_id: command.session_id,
        job_id: command.job_id,
        issued_at: command.issued_at,
        expires_at: command.expires_at,
        job: jobSnapshotForCommand(repos, command),
      });
      if (delivered) session.sent.add(command.command_id);
    }
  }

  function publishOnline(deviceId: string): void {
    const { presence, cameOnline } = repos.presence.markSeen(deviceId);
    if (!cameOnline) return;
    const status: DeviceStatus | null = repos.devices.getStatus(deviceId);
    const runtime = deriveDeviceState({
      status,
      presence,
      taskActive: deviceHasActiveTask(repos, deviceId),
    });
    hub.publish(WS_TOPICS.deviceStatus, {
      device_id: deviceId,
      online: true,
      last_seen: presence.last_seen,
      state: runtime.state,
      state_reason: runtime.reason,
    });
  }

  function handleHello(socket: WebSocket, input: Record<string, unknown>): Session | null {
    if (input.type !== "hello") {
      return helloErr(socket, new HttpError("INVALID_ARGUMENT", "首条消息必须是 hello"));
    }
    let deviceId: string;
    let code: string;
    try {
      deviceId = str(input, "device_id");
      code = str(input, "device_code").trim().toUpperCase();
    } catch (error) {
      return helloErr(socket, error);
    }

    const record = repos.devices.findDeviceCode(code);
    if (record === null) {
      return helloErr(socket, new HttpError("UNAUTHORIZED", "设备码未登记或已吊销"));
    }
    if (record.device_id !== null && record.device_id !== deviceId) {
      return helloErr(socket, new HttpError("FORBIDDEN", "设备码已绑定其他设备"));
    }
    if (repos.devices.getDevice(deviceId) === null) {
      return helloErr(socket, new HttpError("UNAUTHORIZED", "设备未注册，请先 HTTP 注册"));
    }

    // 码未绑定设备时，长连接首次握手续绑；已绑定则跳过
    if (record.device_id === null) {
      const paired = repos.devices.pairByDeviceCode(code, deviceId);
      if (!paired.ok) {
        return helloErr(
          socket,
          new HttpError("FORBIDDEN", "设备码与设备不匹配", { reason: paired.reason }),
        );
      }
    }

    const model = nullableStr(input, "model");
    const firmwareVersion = nullableStr(input, "firmware_version");
    if (model !== null || firmwareVersion !== null) {
      repos.devices.register(deviceId, {
        model,
        firmwareVersion,
      });
    }

    // 新连接顶替旧连接：先发 kick 再以 1000 关闭；旧连接关闭不算掉线
    const existing = sessions.get(deviceId);
    if (existing !== undefined) {
      existing.skipAbort = true;
      send(existing.socket, { type: "kick", reason: "replaced" });
      existing.socket.close(CLOSE_NORMAL, "replaced");
      detach(existing);
    }

    const session: Session = {
      deviceId,
      socket,
      sent: new Set(),
      skipAbort: false,
      unsubscribeCommands: () => {},
      unregisterChannel: () => {},
      frameTimes: [],
    };
    session.unsubscribeCommands = onCommandAvailable(deviceId, () => pushPending(deviceId));
    session.unregisterChannel = hub.registerDeviceChannel(deviceId, (reason) => {
      send(socket, { type: "kick", reason });
      socket.close(CLOSE_NORMAL, reason);
    });
    sessions.set(deviceId, session);
    publishOnline(deviceId);

    send(socket, {
      type: "hello_ok",
      server_time: nowIso(),
      heartbeat_interval_ms: options.heartbeatIntervalMs,
      offline_timeout_ms: options.offlineTimeoutMs,
      // 设备本地无持久化时以此对齐版本，避免重连后的心跳被当成陈旧数据
      state_version: repos.devices.getStatus(deviceId)?.state_version ?? 0,
      task_state_version: repos.devices.getStatus(deviceId)?.task_state_version ?? 0,
    });
    pushPending(deviceId);
    return session;
  }

  function handleHeartbeat(session: Session, input: Record<string, unknown>): void {
    try {
      const device = repos.devices.getDevice(session.deviceId);
      const previous = repos.devices.getStatus(session.deviceId);
      const status = parseHeartbeatStatus(input, session.deviceId, {
        model: device?.model ?? previous?.model ?? "unknown",
        firmware_version: device?.firmware_version ?? previous?.firmware_version ?? "unknown",
      });
      ingestHeartbeat(repos, hub, status);
    } catch (error) {
      sendError(session.socket, error);
    }
  }

  function handleCommandResult(session: Session, input: Record<string, unknown>): void {
    try {
      const commandId = str(input, "command_id");
      const state = enumOf(input, "state", DEVICE_OUTCOMES);
      const code = nullableStr(input, "code");
      const message = nullableStr(input, "message");
      const finishedAt = input.finished_at === undefined ? nowIso() : isoStr(input, "finished_at");

      const command = repos.commands.get(commandId);
      if (command === null) throw new HttpError("NOT_FOUND", `指令不存在：${commandId}`);
      if (command.device_id !== session.deviceId) {
        throw new HttpError("FORBIDDEN", "指令归属其他设备");
      }

      ingestCommandResult(repos, hub, command, {
        state,
        code,
        message,
        finished_at: finishedAt,
      });
      session.sent.delete(commandId);
    } catch (error) {
      sendError(session.socket, error);
    }
  }

  function handleSummary(session: Session, input: Record<string, unknown>): void {
    try {
      const ack = ingestSummary(repos, session.deviceId, input);
      send(session.socket, ack);
    } catch (error) {
      sendError(session.socket, error);
    }
  }

  function handleMessage(session: Session, input: Record<string, unknown>): void {
    if (input.type === "heartbeat") {
      handleHeartbeat(session, input);
      return;
    }
    if (input.type === "command_result") {
      handleCommandResult(session, input);
      return;
    }
    if (input.type === "summary") {
      handleSummary(session, input);
      return;
    }
    if (input.type === "frame") {
      try {
        // 滑动窗口限制单设备吞吐，超额静默丢弃，避免旧帧排队。
        const now = Date.now();
        session.frameTimes = session.frameTimes.filter((time) => time > now - 1000);
        if (session.frameTimes.length >= 30) return;
        session.frameTimes.push(now);
        const jobId = str(input, "job_id");
        int(input, "frame_id", { min: 0 });
        if (input.frame_time_ms !== undefined) int(input, "frame_time_ms", { min: 0 });
        if (!Array.isArray(input.models) || input.models.length === 0) {
          throw new HttpError("INVALID_ARGUMENT", "models 必须是非空数组", { field: "models" });
        }
        const ids = new Set<string>();
        for (const value of input.models) {
          const model = asObject(value, "models[]");
          const id = str(model, "model_id");
          if (ids.has(id)) throw new HttpError("INVALID_ARGUMENT", "model_id 重复", { field: "models" });
          ids.add(id);
          asObject(model.result, "models[].result");
        }
        if (repos.jobs.get(jobId) === null) throw new HttpError("NOT_FOUND", "作业不存在");
        const active = repos.sessions.findActiveByDevice(session.deviceId);
        if (active === null || active.job_id !== jobId) {
          throw new HttpError("CONFLICT", "设备没有该作业的进行中会话", { reason: "no_active_session" });
        }
        // 只转发已鉴权设备的原始模型结果，不写库、不影响会话状态。
        hub.publish(WS_TOPICS.algorithmFrame, { ...input, device_id: session.deviceId, session_id: active.session_id });
      } catch (error) {
        sendError(session.socket, error);
      }
      return;
    }
    sendError(
      session.socket,
      new HttpError("INVALID_ARGUMENT", `未知消息类型：${String(input.type)}`),
    );
  }

  function accept(socket: WebSocket): void {
    let session: Session | null = null;
    let helloTimer: NodeJS.Timeout | null = setTimeout(() => {
      helloTimer = null;
      send(socket, {
        type: "hello_err",
        code: "UNAUTHORIZED",
        message: "5 秒内未发送 hello",
      });
      socket.close(CLOSE_POLICY, "hello timeout");
    }, HELLO_TIMEOUT_MS);
    helloTimer.unref();

    socket.on("message", (raw, isBinary) => {
      if (isBinary) {
        sendError(socket, new HttpError("INVALID_ARGUMENT", "消息必须是 UTF-8 JSON 文本帧"));
        return;
      }
      const message = parseMessage(raw);
      if (message === null) {
        sendError(socket, new HttpError("INVALID_ARGUMENT", "消息必须是 JSON 对象"));
        return;
      }
      if (session === null) {
        const created = handleHello(socket, asObject(message, "message"));
        if (created !== null) {
          session = created;
          if (helloTimer !== null) {
            clearTimeout(helloTimer);
            helloTimer = null;
          }
        }
        return;
      }
      handleMessage(session, message);
    });

    socket.on("close", () => {
      if (helloTimer !== null) {
        clearTimeout(helloTimer);
        helloTimer = null;
      }
      const closed = session;
      session = null;
      if (closed === null) return;
      closed.unsubscribeCommands();
      closed.unregisterChannel();
      if (sessions.get(closed.deviceId) === closed) sessions.delete(closed.deviceId);
      if (!closed.skipAbort && !shuttingDown) {
        // 连接断开即按掉线收口进行中的会话；在场状态仍由心跳超时判定
        const lastSeen = repos.presence.get(closed.deviceId)?.last_seen ?? nowIso();
        abortSessionsOnDisconnect(repos, closed.deviceId, lastSeen);
      }
    });
    socket.on("error", () => socket.terminate());
  }

  return {
    handleUpgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, (client) => accept(client));
    },
    close() {
      shuttingDown = true;
      for (const session of sessions.values()) session.socket.terminate();
      sessions.clear();
      wss.close();
    },
    get connectionCount() {
      return sessions.size;
    },
  };
}
