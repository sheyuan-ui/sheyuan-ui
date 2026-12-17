import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";

/**
 * 算法端融合结果。
 * 字段结构由算法端定义，这里只声明已知字段，其余透传。
 */
export interface AlgorithmResult {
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
  logger?: (message: string) => void;
  /** 下游处理：接收完整 JSON，异常不影响后续消息 */
  onResult?: (result: AlgorithmResult) => void;
}

const DEFAULT_PORT = 8765;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_MAX_PAYLOAD = 256 * 1024;
const DEFAULT_STATS_INTERVAL = 5000;

function toText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  return Buffer.from(data).toString("utf8");
}

/**
 * 算法结果接收端（消费端角色，WebSocket Server）。
 *
 * 算法端作为 Client 连接后，按 25～30 FPS 推送单条融合结果；
 * 这里只做接收、解析、统计与下游转发，不做补传、不做 ACK。
 */
export class AlgorithmReceiver {
  private readonly options: Required<
    Pick<AlgorithmReceiverOptions, "port" | "host" | "maxPayloadBytes" | "statsIntervalMs">
  > &
    Pick<AlgorithmReceiverOptions, "path">;
  private readonly logger: (message: string) => void;
  private readonly onResult: ((result: AlgorithmResult) => void) | undefined;

  private wss: WebSocketServer | null = null;
  private timer: NodeJS.Timeout | null = null;
  private latestResult: AlgorithmResult | null = null;

  private connections = 0;
  private totalMessages = 0;
  private totalBytes = 0;
  private parseErrors = 0;
  private handlerErrors = 0;
  private lastFrameId: number | null = null;
  private lastMessageAt: string | null = null;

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

    return this.address();
  }

  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const wss = this.wss;
    if (wss === null) return;
    this.wss = null;
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve, reject) => {
      wss.close((error) => (error ? reject(error) : resolve()));
    });
  }

  getStats(): AlgorithmReceiverStats {
    const elapsed = Math.max(1, Date.now() - this.windowStart);
    return {
      connections: this.connections,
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

  private address(): AddressInfo {
    const address = this.wss?.address();
    if (address === null || address === undefined || typeof address === "string") {
      throw new Error("无法获取算法结果接收端监听地址");
    }
    return address;
  }

  private handleConnection(socket: WebSocket, request: IncomingMessage): void {
    this.connections += 1;
    const remote = `${request.socket.remoteAddress ?? "?"}:${request.socket.remotePort ?? 0}`;
    this.logger(`[算法结果] 客户端已连接 ${remote}（当前 ${this.connections} 个）`);

    socket.on("message", (data, isBinary) => this.handleMessage(data, isBinary));
    socket.on("close", () => {
      this.connections = Math.max(0, this.connections - 1);
      this.logger(`[算法结果] 客户端断开 ${remote}（当前 ${this.connections} 个）`);
    });
    socket.on("error", (error) => {
      this.logger(`[算法结果] 连接异常 ${remote}：${error.message}`);
    });
  }

  private handleMessage(data: RawData, isBinary: boolean): void {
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
    this.totalMessages += 1;
    this.windowCount += 1;
    this.lastMessageAt = new Date().toISOString();
    if (typeof result.frame_id === "number") this.lastFrameId = result.frame_id;
    this.latestResult = result;

    if (this.onResult === undefined) return;
    try {
      this.onResult(result);
    } catch (error) {
      this.handlerErrors += 1;
      const message = error instanceof Error ? error.message : String(error);
      this.logger(`[算法结果] 下游处理异常（累计 ${this.handlerErrors}）：${message}`);
    }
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
      `[算法结果] 连接=${this.connections} 累计=${this.totalMessages} 速率=${rate.toFixed(1)}fps ` +
        `帧号=${this.lastFrameId ?? "-"} 解析错误=${this.parseErrors} 下游错误=${this.handlerErrors}`,
    );
    this.windowCount = 0;
    this.windowStart = now;
  }
}
