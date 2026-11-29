/**
 * T10 双向信令通道 /ws/signal：负责 trickle ICE 候选地址与关闭通知。
 * 与 /ws 推送通道共用同一个 HTTP server，采用 noServer 模式由 create-server 统一分发。
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { AuthService } from "../auth/service.ts";
import type { AuthUser } from "../auth/roles.ts";
import type { MediaGateway } from "../preview/gateway.ts";
import type { Repositories } from "../repos/index.ts";

export const SIGNAL_PATH = "/ws/signal";

interface SignalClient {
  user: AuthUser | null;
  subscriptions: Set<string>;
}

export interface SignalChannelOptions {
  authService: AuthService;
  repos: Repositories;
  gateway: MediaGateway;
  /** 开启后连接必须携带 ?token=<访问令牌> */
  requireAuth?: boolean;
  /** 默认 /ws/signal */
  path?: string;
  logger?: (message: string) => void;
}

/**
 * 双向信令通道（trickle ICE / 关闭通知）。
 * 媒体流不经过这里：offer 与 answer 走 HTTP，候选地址与关闭走本通道。
 * 与推送通道共用 HTTP server，同样用 noServer 模式，由 create-server 按路径分发。
 *
 * 客户端 → 服务端：{ type: "subscribe" | "ice" | "close", preview_id, candidate? }
 * 服务端 → 客户端：{ type: "ready" | "subscribed" | "ice.ack" | "closed" | "error" }
 */
export class SignalChannel {
  readonly path: string;
  private readonly wss: WebSocketServer;
  private readonly clients = new WeakMap<WebSocket, SignalClient>();
  private readonly options: SignalChannelOptions;

  constructor(options: SignalChannelOptions) {
    this.options = options;
    this.path = options.path ?? SIGNAL_PATH;
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (socket, request) => {
      this.handleConnection(socket, request.url ?? this.path);
    });
  }

  /** 路径匹配后由统一升级分发器调用 */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.wss.emit("connection", ws, request);
    });
  }

  close(): void {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }

  private handleConnection(socket: WebSocket, requestUrl: string): void {
    const url = new URL(requestUrl, "http://localhost");
    const token = url.searchParams.get("token");
    const user =
      token === null || token.length === 0
        ? null
        : this.options.authService.authenticate(`Bearer ${token}`);

    if (this.options.requireAuth === true && user === null) {
      socket.close(1008, "unauthorized");
      return;
    }

    const client: SignalClient = { user, subscriptions: new Set<string>() };
    this.clients.set(socket, client);
    socket.send(JSON.stringify({ type: "ready", path: this.path }));
    socket.on("message", (raw) => this.handleMessage(socket, client, raw.toString()));
    socket.on("error", () => socket.terminate());
  }

  private handleMessage(socket: WebSocket, client: SignalClient, raw: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      message = parsed as Record<string, unknown>;
    } catch {
      this.reply(socket, { type: "error", message: "消息必须为 JSON 对象" });
      return;
    }

    const type = message.type;
    const previewId = message.preview_id;
    if (typeof type !== "string" || typeof previewId !== "string" || previewId.length === 0) {
      this.reply(socket, { type: "error", message: "需要 type 与 preview_id" });
      return;
    }

    const preview = this.options.repos.previews.get(previewId);
    if (!preview) {
      this.reply(socket, { type: "error", code: "NOT_FOUND", message: `预览会话不存在：${previewId}` });
      return;
    }

    switch (type) {
      case "subscribe": {
        client.subscriptions.add(previewId);
        this.reply(socket, {
          type: "subscribed",
          preview_id: previewId,
          device_id: preview.device_id,
          state: preview.state,
        });
        return;
      }
      case "ice": {
        if (!client.subscriptions.has(previewId)) {
          this.reply(socket, { type: "error", message: "请先 subscribe 再发送候选" });
          return;
        }
        const candidate = message.candidate;
        if (typeof candidate !== "object" || candidate === null) {
          this.reply(socket, { type: "error", message: "candidate 必须为对象" });
          return;
        }
        void this.forwardCandidate(socket, previewId, preview.device_id, candidate);
        return;
      }
      case "close": {
        const closed = this.options.repos.previews.close(previewId);
        client.subscriptions.delete(previewId);
        void this.options.gateway.close?.({ device_id: closed.device_id, preview_id: previewId }).catch(
          (error: unknown) => this.options.logger?.(`关闭网关预览失败：${String(error)}`),
        );
        this.reply(socket, { type: "closed", preview_id: previewId, state: closed.state });
        return;
      }
      default:
        this.reply(socket, { type: "error", message: "type 必须为 subscribe/ice/close" });
    }
  }

  private async forwardCandidate(
    socket: WebSocket,
    previewId: string,
    deviceId: string,
    candidate: unknown,
  ): Promise<void> {
    const gateway = this.options.gateway;
    if (gateway.sendCandidate === undefined) {
      this.reply(socket, {
        type: "ice.ack",
        preview_id: previewId,
        forwarded: false,
        reason: "media_gateway_unconfigured",
      });
      return;
    }
    try {
      // 以对象方法调用，保留实现里的 this
      await gateway.sendCandidate({ device_id: deviceId, preview_id: previewId, candidate });
      this.reply(socket, { type: "ice.ack", preview_id: previewId, forwarded: true });
    } catch (error) {
      this.reply(socket, {
        type: "ice.ack",
        preview_id: previewId,
        forwarded: false,
        reason: error instanceof Error ? error.message : "forward_failed",
      });
    }
  }

  private reply(socket: WebSocket, payload: Record<string, unknown>): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  }
}
