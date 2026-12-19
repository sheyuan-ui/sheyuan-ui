import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";

/**
 * 算法端融合结果。
 * 字段结构由算法端定义，这里只声明已知字段，其余透传。
 */
export interface AlgorithmResult {
  type?: string;
  job_id?: string | null;
  frame_id?: number;
  capture_timestamp_ms?: number;
  result_timestamp_ms?: number;
  image?: {
    width?: number;
    height?: number;
    mirrored?: boolean;
  };
  match_delta_ms?: number;
  chicken_result?: unknown;
  hand_result?: unknown;
  [key: string]: unknown;
}

/** 设备码鉴权结果；失败时带错误码与中文原因 */
export interface AlgorithmDeviceAuth {
  ok: boolean;
  code?: string;
  message?: string;
}

export type AlgorithmVerifyDevice = (deviceId: string, deviceCode: string) => AlgorithmDeviceAuth;

/** 每条算法消息附带的连接上下文，供下游区分来源与回执 */
export interface AlgorithmConnectionContext {
  remote: string;
  /** 已通过设备码鉴权的设备号；匿名连接为 null（仍可转发帧，不能提交评分） */
  deviceId: string | null;
  /** 向该连接回发一条 JSON 消息；连接已关闭返回 false */
  reply: (message: unknown) => boolean;
}

export interface AlgorithmReceiverStats {
  /** 当前连接数 */
  connections: number;
  /** 累计接收并解析成功的消息数 */
  total_messages: number;
  /** 累计接收字节数（UTF-8） */
  total_bytes: number;
  /** JSON 非法或非对象的消息数 */
  parse_errors: number;
  /** 下游回调抛错的次数 */
  handler_errors: number;
  /** 最近一条消息的 frame_id */
  last_frame_id: number | null;
  /** 最近一条消息的接收时间（ISO 8601） */
  last_message_at: string | null;
  /** 最近一个统计窗口内的接收速率 */
  messages_per_second: number;
}

export interface AlgorithmReceiverOptions {
  /** 监听端口，默认 8765 */
  port?: number;
  /** 监听地址，默认 0.0.0.0 */
  host?: string;
  /** 限定路径；不设置时接受任意路径，算法端可直连 ws://ip:8765 */
  path?: string;
  /** 单条消息上限，默认 256 KiB */
  maxPayloadBytes?: number;
  /** 统计日志间隔，默认 5 秒 */
  statsIntervalMs?: number;
  /**
   * 卡顿判定：连接存在但连续这么多毫秒收不到任何消息就断开它，让算法端重连。
   * 平板被系统冻结/接收窗口塞满时 TCP 不会报错，只会一直卡住，
   * 必须由应用层主动拆连接才能恢复。0 表示关闭。默认 12 秒。
   */
  stallTimeoutMs?: number;
  logger?: (message: string) => void;
  /** 设备码校验；提供后连接可用 URL 查询参数或 hello 消息鉴权 */
  verifyDevice?: AlgorithmVerifyDevice;
  /** 下游处理：接收完整 JSON 与连接上下文，异常不影响后续消息 */
  onResult?: (result: AlgorithmResult, context: AlgorithmConnectionContext) => void;
}

const DEFAULT_PORT = 8765;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_MAX_PAYLOAD = 256 * 1024;
const DEFAULT_STATS_INTERVAL = 5000;
const DEFAULT_STALL_TIMEOUT = 12_000;
const CLOSE_POLICY = 1008;

interface Connection {
  socket: WebSocket;
  remote: string;
  deviceId: string | null;
}

function toText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function queryParams(request: IncomingMessage): URLSearchParams {
  try {
    return new URL(request.url ?? "/", "http://localhost").searchParams;
  } catch {
    return new URLSearchParams();
  }
}

/**
 * 算法结果接收端（消费端角色，WebSocket Server）。
 *
 * 算法端作为 Client 连接后，按 25～30 FPS 推送单条融合结果；
 * 这里负责接收、解析、统计与下游转发，不补传、不对帧做 ACK。
 * 评分（type=summary）在同一连接上提交，回执与错误由下游通过 context.reply 回发；
 * 作业结束时由 sendToDevice 在同一连接上下发 job_end。
 */
export class AlgorithmReceiver {
  private readonly options: Required<
    Pick<AlgorithmReceiverOptions, "port" | "host" | "maxPayloadBytes" | "statsIntervalMs" | "stallTimeoutMs">
  > &
    Pick<AlgorithmReceiverOptions, "path" | "verifyDevice">;
  private readonly logger: (message: string) => void;
  private readonly onResult: ((result: AlgorithmResult, context: AlgorithmConnectionContext) => void) | undefined;

  private wss: WebSocketServer | null = null;
  private timer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private latestResult: AlgorithmResult | null = null;

  private readonly conns = new Map<WebSocket, Connection>();
  /** 已鉴权连接按设备号分组，后加入的在末尾 */
  private readonly deviceConns = new Map<string, Connection[]>();
  private totalMessages = 0;
  private totalBytes = 0;
  private parseErrors = 0;
  private handlerErrors = 0;
  private lastFrameId: number | null = null;
  private lastMessageAt: string | null = null;
  /** 最近一条消息的本地时间戳，供卡顿看门狗判断 */
  private lastMessageAtMs = Date.now();
  /** 上次因卡顿主动断开的时间，避免反复刷日志 */
  private lastStallKickMs = 0;

  /** 统计窗口：用于计算接收速率 */
  private windowCount = 0;
  private windowStart = Date.now();

  constructor(options: AlgorithmReceiverOptions = {}) {
    this.options = {
      port: options.port ?? DEFAULT_PORT,
      host: options.host ?? DEFAULT_HOST,
      path: options.path,
      maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD,
      statsIntervalMs: options.statsIntervalMs ?? DEFAULT_STATS_INTERVAL,
      stallTimeoutMs: options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT,
      verifyDevice: options.verifyDevice,
    };
    this.logger = options.logger ?? ((message) => console.error(message));
    this.onResult = options.onResult;
  }

  async start(): Promise<AddressInfo> {
    if (this.wss !== null) throw new Error("算法结果接收端已启动");

    const wss = new WebSocketServer({
      port: this.options.port,
      host: this.options.host,
      path: this.options.path,
      maxPayload: this.options.maxPayloadBytes,
      perMessageDeflate: false,
    });
    this.wss = wss;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        wss.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        wss.off("error", onError);
        resolve();
      };
      wss.once("error", onError);
      wss.once("listening", onListening);
    });

    wss.on("connection", (socket, request) => this.handleConnection(socket, request));
    wss.on("error", (error) => this.logger(`[算法结果] 服务异常：${error.message}`));

    this.windowStart = Date.now();
    this.timer = setInterval(() => this.logStats(), this.options.statsIntervalMs);
    this.timer.unref();
    if (this.options.stallTimeoutMs > 0) {
      this.lastMessageAtMs = Date.now();
      this.watchdog = setInterval(() => this.checkStall(), 2000);
      this.watchdog.unref();
    }

    return this.address();
  }

  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.watchdog !== null) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    const wss = this.wss;
    if (wss === null) return;
    this.wss = null;
    for (const client of wss.clients) client.terminate();
    this.conns.clear();
    this.deviceConns.clear();
    await new Promise<void>((resolve, reject) => {
      wss.close((error) => (error ? reject(error) : resolve()));
    });
  }

  getStats(): AlgorithmReceiverStats {
    const elapsed = Math.max(1, Date.now() - this.windowStart);
    return {
      connections: this.conns.size,
      total_messages: this.totalMessages,
      total_bytes: this.totalBytes,
      parse_errors: this.parseErrors,
      handler_errors: this.handlerErrors,
      last_frame_id: this.lastFrameId,
      last_message_at: this.lastMessageAt,
      messages_per_second: Number(((this.windowCount * 1000) / elapsed).toFixed(1)),
    };
  }

  /** 最近一条融合结果，供下游按需拉取 */
  getLatest(): AlgorithmResult | null {
    return this.latestResult;
  }

  /** 监听地址；未启动时为 null（供启动日志打印实际端口，端口 0 时也一样） */
  getAddress(): AddressInfo | null {
    const address = this.wss?.address();
    if (address === null || address === undefined || typeof address === "string") return null;
    return address;
  }

  /** 该设备是否有已鉴权的在线算法连接 */
  hasDevice(deviceId: string): boolean {
    const group = this.deviceConns.get(deviceId);
    return group !== undefined && group.some((conn) => conn.socket.readyState === WebSocket.OPEN);
  }

  /**
   * 向设备最新一条已鉴权的算法连接发送消息（job_end 走这里）。
   * 没有可用连接或发送失败返回 false，由调用方决定是否记日志。
   */
  sendToDevice(deviceId: string, message: unknown): boolean {
    const group = this.deviceConns.get(deviceId);
    if (group === undefined) return false;
    for (let i = group.length - 1; i >= 0; i -= 1) {
      const conn = group[i];
      if (conn === undefined || conn.socket.readyState !== WebSocket.OPEN) continue;
      try {
        conn.socket.send(JSON.stringify(message));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private address(): AddressInfo {
    const address = this.wss?.address();
    if (address === null || address === undefined || typeof address === "string") {
      throw new Error("无法获取算法结果接收端监听地址");
    }
    return address;
  }

  private sendJson(socket: WebSocket, message: unknown): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private rejectConnection(socket: WebSocket, code: string, message: string): void {
    this.sendJson(socket, { type: "hello_err", code, message });
    socket.close(CLOSE_POLICY, "auth failed");
  }

  private authenticate(conn: Connection, deviceId: string, deviceCode: string): AlgorithmDeviceAuth {
    const verify = this.options.verifyDevice;
    if (verify === undefined) {
      return { ok: false, code: "UNAVAILABLE", message: "服务端未配置设备码校验" };
    }
    const result = verify(deviceId, deviceCode);
    if (!result.ok) return result;

    conn.deviceId = deviceId;
    const group = this.deviceConns.get(deviceId) ?? [];
    if (!group.includes(conn)) group.push(conn);
    this.deviceConns.set(deviceId, group);
    this.logger(`[算法结果] 连接已鉴权 device=${deviceId} remote=${conn.remote}`);
    return { ok: true };
  }

  private removeConnection(conn: Connection): void {
    if (!this.conns.delete(conn.socket)) return;
    if (conn.deviceId === null) return;
    const group = this.deviceConns.get(conn.deviceId);
    if (group === undefined) return;
    const rest = group.filter((item) => item !== conn);
    if (rest.length === 0) this.deviceConns.delete(conn.deviceId);
    else this.deviceConns.set(conn.deviceId, rest);
  }

  private handleConnection(socket: WebSocket, request: IncomingMessage): void {
    const remote = `${request.socket.remoteAddress ?? "?"}:${request.socket.remotePort ?? 0}`;
    const conn: Connection = { socket, remote, deviceId: null };
    this.conns.set(socket, conn);
    this.logger(`[算法结果] 客户端已连接 ${remote}（当前 ${this.conns.size} 个）`);

    // URL 查询参数鉴权（?device_id=…&device_code=…）：设备端可在 ws 地址上直接带凭据，
    // 算法进程原样连接即可。两个参数都不带则保持匿名连接，帧照常转发但不算评分提交方。
    const query = queryParams(request);
    const queryDeviceId = query.get("device_id") ?? "";
    const queryDeviceCode = query.get("device_code") ?? "";
    if (queryDeviceId !== "" || queryDeviceCode !== "") {
      this.lastMessageAtMs = Date.now();
      if (queryDeviceId.trim() === "" || queryDeviceCode.trim() === "") {
        this.rejectConnection(socket, "INVALID_ARGUMENT", "URL 鉴权需要同时提供 device_id 与 device_code");
        return;
      }
      const auth = this.authenticate(conn, queryDeviceId.trim(), queryDeviceCode.trim());
      if (!auth.ok) {
        this.rejectConnection(socket, auth.code ?? "UNAUTHORIZED", auth.message ?? "设备码校验失败");
        return;
      }
    }

    socket.on("message", (data, isBinary) => this.handleMessage(conn, data, isBinary));
    socket.on("close", () => {
      this.removeConnection(conn);
      this.logger(`[算法结果] 客户端断开 ${remote}（当前 ${this.conns.size} 个）`);
    });
    socket.on("error", (error) => {
      this.logger(`[算法结果] 连接异常 ${remote}：${error.message}`);
    });
  }

  /** hello 消息鉴权：首条或中途均可发，成功后后续才能提交评分 */
  private handleHello(conn: Connection, input: Record<string, unknown>): void {
    this.lastMessageAtMs = Date.now();
    // hello 只是控制消息，不计入帧统计
    if (conn.deviceId !== null) {
      this.sendJson(conn.socket, { type: "hello_ok", device_id: conn.deviceId, server_time: new Date().toISOString() });
      return;
    }
    const deviceId = typeof input.device_id === "string" ? input.device_id.trim() : "";
    const deviceCode = typeof input.device_code === "string" ? input.device_code.trim() : "";
    if (deviceId === "" || deviceCode === "") {
      this.rejectConnection(conn.socket, "INVALID_ARGUMENT", "hello 需要 device_id 与 device_code");
      return;
    }
    const auth = this.authenticate(conn, deviceId, deviceCode);
    if (!auth.ok) {
      this.rejectConnection(conn.socket, auth.code ?? "UNAUTHORIZED", auth.message ?? "设备码校验失败");
      return;
    }
    this.sendJson(conn.socket, { type: "hello_ok", device_id: deviceId, server_time: new Date().toISOString() });
  }

  private handleMessage(conn: Connection, data: RawData, isBinary: boolean): void {
    const socket = conn.socket;
    if (socket.readyState !== WebSocket.OPEN) return;
    const text = toText(data);
    this.totalBytes += Buffer.byteLength(text, "utf8");

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      this.recordParseError("非法 JSON");
      return;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.recordParseError(isBinary ? "收到二进制消息，需要 JSON 文本" : "消息不是 JSON 对象");
      return;
    }

    const result = parsed as AlgorithmResult;
    if (isBinary) {
      this.sendJson(socket, { type: "error", code: "INVALID_ARGUMENT", message: "消息必须是 UTF-8 JSON 文本帧" });
      return;
    }
    if (result.type === "hello") {
      this.handleHello(conn, result);
      return;
    }

    this.totalMessages += 1;
    this.windowCount += 1;
    this.lastMessageAt = new Date().toISOString();
    this.lastMessageAtMs = Date.now();

    const isSummary = result.type === "summary";
    if (!isSummary) {
      if (typeof result.frame_id === "number") this.lastFrameId = result.frame_id;
      this.latestResult = result;
    }

    if (this.onResult === undefined) {
      if (isSummary) {
        this.sendJson(socket, { type: "error", code: "NOT_READY", message: "服务端尚未接入评分处理" });
      }
      return;
    }
    const context: AlgorithmConnectionContext = {
      remote: conn.remote,
      deviceId: conn.deviceId,
      reply: (message) => this.sendJson(socket, message),
    };
    try {
      this.onResult(result, context);
    } catch (error) {
      this.handlerErrors += 1;
      const message = error instanceof Error ? error.message : String(error);
      this.logger(`[算法结果] 下游处理异常（累计 ${this.handlerErrors}）：${message}`);
    }
  }

  /**
   * 卡顿看门狗：连接还在、却连续收不到消息，说明这条 TCP 已经僵住
   * （对端被冻结或接收窗口塞满时内核不会报错）。
   * 主动断开后算法端会重连，十几秒内就能恢复出帧。
   */
  private checkStall(): void {
    const wss = this.wss;
    if (wss === null || wss.clients.size === 0) return;
    const now = Date.now();
    if (now - this.lastMessageAtMs <= this.options.stallTimeoutMs) return;
    if (now - this.lastStallKickMs <= this.options.stallTimeoutMs) return;
    this.lastStallKickMs = now;
    const clients = wss.clients.size;
    this.logger(
      `[算法结果] 连续 ${Math.round((now - this.lastMessageAtMs) / 1000)} 秒没有结果，` +
        `断开 ${clients} 个僵住连接等待重连`,
    );
    for (const client of wss.clients) client.terminate();
    this.lastMessageAtMs = now;
  }

  private recordParseError(reason: string): void {
    this.parseErrors += 1;
    // 日志限流：前 3 条逐条打印，之后每 100 条一次，避免刷屏
    if (this.parseErrors <= 3 || this.parseErrors % 100 === 0) {
      this.logger(`[算法结果] 解析失败（累计 ${this.parseErrors}）：${reason}`);
    }
  }

  private logStats(): void {
    const now = Date.now();
    const elapsed = Math.max(1, now - this.windowStart);
    const rate = (this.windowCount * 1000) / elapsed;
    this.logger(
      `[算法结果] 连接=${this.conns.size} 累计=${this.totalMessages} 速率=${rate.toFixed(1)}fps ` +
        `帧号=${this.lastFrameId ?? "-"} 解析错误=${this.parseErrors} 下游错误=${this.handlerErrors}`,
    );
    this.windowCount = 0;
    this.windowStart = now;
  }
}
