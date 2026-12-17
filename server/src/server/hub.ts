import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { WS_TOPICS } from "../contracts/api.ts";

export type WsTopic = (typeof WS_TOPICS)[keyof typeof WS_TOPICS];

// 高频算法数据必须显式订阅，避免旧客户端默认接收整场作业的帧。
const ALL_TOPICS: WsTopic[] = Object.values(WS_TOPICS).filter((topic) => topic !== WS_TOPICS.algorithmFrame);
const TOPIC_SET = new Set<string>(Object.values(WS_TOPICS));
/** 浏览器待发缓冲超过该值就丢帧；单条帧上限 1 MiB，缓冲至少要能容下几帧 */
const FRAME_BUFFER_LIMIT_BYTES = 2 * 1024 * 1024;

function isTopic(value: string): value is WsTopic {
  return TOPIC_SET.has(value);
}

interface ClientState {
  topics: Set<WsTopic>;
  frameDevice: string | null;
  frameToken: string | null;
}

type DeviceCloser = (reason: string) => void;

export interface HubOptions {
  token?: string;
  path?: string;
  authorizeFrames?: (token: string | null) => boolean;
}

/**
 * 管理服务 → 浏览器的推送通道。
 * 连接时可用 ?topics=device.status,upload.progress 指定主题，缺省订阅全部。
 * 消息格式：{ topic, data, sent_at }
 *
 * 浏览器推送、设备长连接与信令通道共用同一个 HTTP server，upgrade 由 create-server 按路径统一分发，
 * 这里用 noServer 模式避免互相抢连接。
 */
export class Hub {
  readonly path: string;
  private readonly wss: WebSocketServer;
  private readonly states = new WeakMap<WebSocket, ClientState>();
  private readonly token: string | undefined;
  private readonly authorizeFrames: (token: string | null) => boolean;
  /** 设备长连接关闭入口，供吊销设备码等管理动作主动踢线 */
  private readonly deviceChannels = new Map<string, DeviceCloser>();

  constructor(options: HubOptions = {}) {
    this.token = options.token;
    this.path = options.path ?? "/ws";
    this.authorizeFrames = options.authorizeFrames ?? (() => true);
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (socket, request) => {
      this.handleConnection(socket, request.url ?? this.path);
    });
  }

  /** 路径匹配后由统一升级分发器调用 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (client) => {
      this.wss.emit("connection", client, req);
    });
  }

  /** 设备接入层登记连接；返回注销函数 */
  registerDeviceChannel(deviceId: string, close: DeviceCloser): () => void {
    this.deviceChannels.set(deviceId, close);
    return () => {
      if (this.deviceChannels.get(deviceId) === close) this.deviceChannels.delete(deviceId);
    };
  }

  /** 主动踢掉设备长连接，返回是否命中在线连接 */
  kickDevice(deviceId: string, reason = "revoked"): boolean {
    const close = this.deviceChannels.get(deviceId);
    if (close === undefined) return false;
    this.deviceChannels.delete(deviceId);
    close(reason);
    return true;
  }

  publish(topic: WsTopic, data: unknown): void {
    const message = JSON.stringify({ topic, data, sent_at: new Date().toISOString() });
    for (const client of this.wss.clients) {
      const state = this.states.get(client);
      if (!state || !state.topics.has(topic)) continue;
      if (client.readyState !== WebSocket.OPEN) continue;
      if (topic === WS_TOPICS.algorithmFrame) {
        const deviceId = (data as { device_id?: unknown }).device_id;
        if (state.frameDevice !== deviceId || !this.authorizeFrames(state.frameToken)) continue;
        // 慢浏览器直接丢帧，不能无限堆积旧画面。
        if (client.bufferedAmount > FRAME_BUFFER_LIMIT_BYTES) continue;
      }
      client.send(message);
    }
  }

  close(): void {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }

  private handleConnection(socket: WebSocket, requestUrl: string): void {
    const url = new URL(requestUrl, "http://localhost");

    if (this.token !== undefined && url.searchParams.get("token") !== this.token) {
      socket.close(1008, "unauthorized");
      return;
    }

    const requested = (url.searchParams.get("topics") ?? "")
      .split(",")
      .map((topic) => topic.trim())
      .filter((topic) => topic.length > 0);

    const invalid = requested.filter((topic) => !isTopic(topic));
    if (invalid.length > 0) {
      socket.close(1008, `unknown topics: ${invalid.join(",")}`);
      return;
    }
    if (requested.includes(WS_TOPICS.algorithmFrame)) {
      socket.close(1008, "use subscribe_frames");
      return;
    }

    const state: ClientState = {
      topics: new Set(requested.length > 0 ? (requested as WsTopic[]) : ALL_TOPICS),
      frameDevice: null,
      frameToken: null,
    };
    this.states.set(socket, state);

    socket.send(JSON.stringify({ type: "ready", topics: [...state.topics] }));
    socket.on("message", (raw) => this.handleMessage(socket, state, raw.toString()));
    socket.on("error", () => socket.terminate());
  }

  private handleMessage(socket: WebSocket, state: ClientState, raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw) as unknown;
    } catch {
      socket.send(JSON.stringify({ type: "error", message: "消息必须为 JSON" }));
      return;
    }

    if (typeof message !== "object" || message === null) {
      socket.send(JSON.stringify({ type: "error", message: "消息必须为对象" }));
      return;
    }

    const { type, topics, device_id: deviceId, token } = message as { type?: unknown; topics?: unknown; device_id?: unknown; token?: unknown };
    if (type === "subscribe_frames") {
      const frameToken = typeof token === "string" ? token : null;
      if (typeof deviceId !== "string" || !deviceId || !this.authorizeFrames(frameToken)) {
        socket.send(JSON.stringify({ type: "error", message: "帧订阅的设备或身份无效" }));
        return;
      }
      state.frameDevice = deviceId;
      state.frameToken = frameToken;
      state.topics.add(WS_TOPICS.algorithmFrame);
      socket.send(JSON.stringify({ type: "subscribed_frames", device_id: deviceId }));
      return;
    }
    if (type !== "subscribe" && type !== "unsubscribe") {
      socket.send(JSON.stringify({ type: "error", message: "type 必须为 subscribe/unsubscribe" }));
      return;
    }
    if (!Array.isArray(topics) || topics.some((topic) => typeof topic !== "string")) {
      socket.send(JSON.stringify({ type: "error", message: "topics 必须为字符串数组" }));
      return;
    }

    const invalid = (topics as string[]).filter((topic) => !isTopic(topic));
    if (invalid.length > 0) {
      socket.send(JSON.stringify({ type: "error", message: `未知主题：${invalid.join(",")}` }));
      return;
    }
    if (type === "subscribe" && topics.includes(WS_TOPICS.algorithmFrame)) {
      socket.send(JSON.stringify({ type: "error", message: "请使用 subscribe_frames 订阅帧" }));
      return;
    }

    for (const topic of topics as WsTopic[]) {
      if (type === "subscribe") state.topics.add(topic);
      else state.topics.delete(topic);
    }
    socket.send(JSON.stringify({ type: "subscribed", topics: [...state.topics] }));
  }
}
