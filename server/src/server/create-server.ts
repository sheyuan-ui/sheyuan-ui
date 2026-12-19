import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { AuthUser } from "../auth/roles.ts";
import { AuthService } from "../auth/service.ts";
import { AlgorithmReceiver } from "../algorithm/receiver.ts";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/time.ts";
import { gatewayFromEnv, type MediaGateway } from "../preview/gateway.ts";
import { createRepositories } from "../repos/index.ts";
import { handleAlgorithmResult, jobEndMessageFor, verifyAlgorithmDevice } from "./algorithm-ingest.ts";
import { DEMO_HTML } from "./demo.ts";
import { createDeviceGateway } from "./device-gateway.ts";
import { DEVICE_SIM_HTML } from "./device-sim.ts";
import { registerAllRoutes } from "./handlers/index.ts";
import { readHeader } from "./headers.ts";
import { Hub } from "./hub.ts";
import { HttpError, toErrorPayload } from "./http-errors.ts";
import { recordAccessDenied } from "./middleware/audit.ts";
import { enforcePolicy, isDeviceRoute, requiredPolicy } from "./middleware/roles.ts";
import { Router, type DeviceCodeContext, type RequestContext, type RouteResult } from "./router.ts";
import { SignalChannel } from "./signal.ts";
import type { SessionEndedListener } from "./session-derive.ts";
import { createCommandSweeper, createOfflineSweeper, type CommandSweeper, type OfflineSweeper } from "./sweeper.ts";

/** 算法结果接收端（8765）的监听参数；鉴权与评分处理由服务端固定注入 */
export interface AlgorithmReceiverServerOptions {
  port?: number;
  host?: string;
  /** 单条消息上限，默认 256 KiB */
  maxPayloadBytes?: number;
  /** 统计日志间隔，默认 5 秒 */
  statsIntervalMs?: number;
  /** 卡顿看门狗超时，0 关闭，默认 12 秒 */
  stallTimeoutMs?: number;
}

export interface HelmetServerOptions {
  db: Db;
  /** 分块落盘目录；不存在时在首个分块写入时创建 */
  uploadDir: string;
  /** 设置后 /api 与 /ws 都需要携带令牌 */
  token?: string;
  /** 默认 *，前端跨域直接调用 */
  corsOrigin?: string;
  logger?: (message: string) => void;
  /** 开启后 /api 按三角色强制鉴权；默认关闭，保留本地演示与既有集成测试的免登录路径 */
  requireAuth?: boolean;
  /** JWT 签名密钥；未提供时读 HELMET_HUB_JWT_SECRET，仍为空则每次启动随机生成 */
  jwtSecret?: string;
  /** 访问令牌有效期，默认 900 秒 */
  accessTokenTtlSeconds?: number;
  /** 刷新令牌有效期，默认 30 天 */
  refreshTokenTtlSeconds?: number;
  /** 建议心跳间隔，默认 1 秒，随注册/心跳响应下发给设备 */
  heartbeatIntervalMs?: number;
  /** 超过该时长未心跳判离线，默认 15 秒 */
  offlineTimeoutMs?: number;
  /** 设备离线多久后结束进行中会话，默认 0（掉线即收口） */
  sessionOfflineGraceMs?: number;
  /** 指令超时判定轮询间隔，默认 1 秒 */
  commandSweepIntervalMs?: number;
  /** 单设备每秒帧结果硬上限，默认 40；超出静默丢弃 */
  frameRateLimit?: number;
  /** 设备长连接单条消息字节上限，默认 1 MiB；超出以 1009 断开 */
  maxMessageBytes?: number;
  /** 预览协商网关；未提供时按 HELMET_HUB_MEDIA_GATEWAY_URL 选择实现 */
  mediaGateway?: MediaGateway;
  /** 预览会话有效期，默认 120 秒 */
  previewTtlMs?: number;
  /** 算法结果接收端（8765）配置；不提供时不启动 */
  algorithm?: AlgorithmReceiverServerOptions;
}

export interface HelmetServer {
  server: Server;
  hub: Hub;
  /** 双向信令通道（/ws/signal）：trickle ICE 与关闭通知 */
  signal: SignalChannel;
  /** 心跳超时判定任务：listen 时启动，close 时停止；run() 可手动触发一次 */
  sweeper: OfflineSweeper;
  /** 指令超时判定任务：listen 时启动，close 时停止；run() 可手动触发一次 */
  commandSweeper: CommandSweeper;
  /** 算法结果接收端（8765）；未配置 algorithm 时为 null */
  algorithm: AlgorithmReceiver | null;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  // 附件原文等二进制响应：headers 里必须带 content-type
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    res.writeHead(status, headers);
    res.end(body);
    return;
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (provided === undefined) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = readHeader(req.headers, "authorization");
  if (header === undefined) return false;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? tokenMatches(match[1], token) : false;
}

/** 共享令牌代表部署方本身，按 admin 记录审计，不代表任何自然人账号 */
const SYSTEM_ACTOR: AuthUser = {
  user_id: "system",
  username: "system",
  display_name: "共享令牌",
  role: "admin",
};

function resolveSecret(options: HelmetServerOptions): string {
  const configured = options.jwtSecret ?? process.env.HELMET_HUB_JWT_SECRET;
  if (configured !== undefined && configured.length > 0) {
    if (configured.length < 32) throw new Error("JWT 密钥至少 32 个字符");
    return configured;
  }
  if (options.requireAuth === true) {
    options.logger?.("未配置 HELMET_HUB_JWT_SECRET，本次使用随机密钥；重启后已签发的令牌全部失效");
  }
  return randomBytes(32).toString("hex");
}

export function createHelmetServer(options: HelmetServerOptions): HelmetServer {
  const repos = createRepositories(options.db);
  const authService = new AuthService(repos, {
    secret: resolveSecret(options),
    accessTtlSeconds: options.accessTokenTtlSeconds,
    refreshTtlSeconds: options.refreshTokenTtlSeconds,
  });
  const router = new Router();
  registerAllRoutes(router);
  const corsOrigin = options.corsOrigin ?? "*";

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  // 前端静态目录：HELMET_HUB_WEB_DIST 显式指定，否则默认 ../web-dist
  // （相对于启动目录，通常是 helmet-hub/server/）
  const webDist =
    process.env.HELMET_HUB_WEB_DIST?.trim() || resolve("../web-dist");
  const webDistExists = existsSync(webDist);
  if (webDistExists) {
    options.logger?.(`[static] 前端目录 ${webDist} 就绪`);
  }
  const hub = new Hub({
    token: options.token,
    // JWT 放在订阅消息中，不放 URL；每次转发重新校验，过期后停止推送。
    authorizeFrames: (token) => options.requireAuth !== true ||
      (token !== null && authService.authenticate(`Bearer ${token}`) !== null),
  });
  const mediaGateway = options.mediaGateway ?? gatewayFromEnv();
  const signal = new SignalChannel({
    authService,
    repos,
    gateway: mediaGateway,
    requireAuth: options.requireAuth,
    logger: options.logger,
  });
  const previewTtlMs = options.previewTtlMs ?? 120_000;
  // 算法接收端先建：会话收口时要通过它下发 job_end
  const algorithm =
    options.algorithm === undefined
      ? null
      : new AlgorithmReceiver({
          ...options.algorithm,
          logger: options.logger,
          verifyDevice: (deviceId, deviceCode) => verifyAlgorithmDevice(repos, deviceId, deviceCode),
          onResult: (result, context) =>
            handleAlgorithmResult(hub, repos, result, context, options.logger),
        });
  const onSessionEnded: SessionEndedListener = (event) => {
    if (algorithm === null) return;
    const message = jobEndMessageFor(event);
    const sent = algorithm.sendToDevice(event.deviceId, message);
    options.logger?.(
      sent
        ? `已向算法下发 job_end device=${event.deviceId} job_id=${event.jobId} reason=${message.reason}`
        : `算法连接未就绪，job_end 未送达 device=${event.deviceId} job_id=${event.jobId} reason=${message.reason}`,
    );
  };
  const sweeper = createOfflineSweeper(repos, hub, {
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    offlineTimeoutMs: options.offlineTimeoutMs,
    sessionOfflineGraceMs: options.sessionOfflineGraceMs,
    logger: options.logger,
    onSessionEnded,
  });
  const commandSweeper = createCommandSweeper(repos, hub, {
    intervalMs: options.commandSweepIntervalMs,
    logger: options.logger,
  });
  const deviceGateway = createDeviceGateway({
    repos,
    hub,
    heartbeatIntervalMs: sweeper.heartbeatIntervalMs,
    offlineTimeoutMs: sweeper.offlineTimeoutMs,
    frameRateLimit: options.frameRateLimit,
    maxMessageBytes: options.maxMessageBytes,
    logger: options.logger,
    onSessionEnded,
  });

  // 浏览器 /ws、预览信令 /ws/signal 与设备 /device 共用 8080，按路径分流 upgrade
  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === hub.path) {
      hub.handleUpgrade(req, socket, head);
      return;
    }
    if (pathname === signal.path) {
      signal.handleUpgrade(req, socket, head);
      return;
    }
    if (pathname === "/device") {
      deviceGateway.handleUpgrade(req, socket, head);
      return;
    }
    socket.destroy();
  });

  /** 设备不是自然人账号：用设备码鉴权（每台一个，管理员登记），不进入角色矩阵 */
  function authorizeDevice(req: IncomingMessage): DeviceCodeContext {
    const raw = readHeader(req.headers, "x-device-code");
    const code = raw === undefined ? "" : raw.trim().toUpperCase();
    if (code.length === 0) throw new HttpError("UNAUTHORIZED", "缺少设备码");
    const record = repos.devices.findDeviceCode(code);
    if (record === null) throw new HttpError("UNAUTHORIZED", "设备码未登记");
    return { code: record.code, deviceId: record.device_id };
  }

  /** 尝试从 web-dist serve 静态文件。返回 true 表示已响应，false 表示跳过 */
  function tryServeStatic(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): boolean {
    // 只处理 GET/HEAD，且跳过 API/WS/设备路径
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    if (pathname.startsWith("/api") || pathname.startsWith("/ws") || pathname === "/device") {
      return false;
    }

    const safe = pathname === "/" ? "/index.html" : pathname;
    const target = join(webDist, safe);
    // 防路径穿越：必须在 webDist 内部
    const rel = relative(webDist, target);
    if (rel.startsWith("..") || rel.startsWith(sep)) return false;

    try {
      const st = statSync(target);
      if (st.isDirectory()) {
        res.writeHead(302, { location: `${pathname.replace(/\/$/, "")}/index.html` });
        res.end();
        return true;
      }
      res.writeHead(200, {
        "content-type": mimeOf(target),
        "content-length": st.size.toString(),
        "cache-control": target.includes("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      });
      if (req.method !== "HEAD") {
        createReadStream(target).pipe(res);
      } else {
        res.end();
      }
      return true;
    } catch {
      // 文件不存在 → SPA fallback：返回 index.html
      const indexPath = join(webDist, "index.html");
      try {
        const st = statSync(indexPath);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": st.size.toString(),
          "cache-control": "no-cache",
        });
        if (req.method !== "HEAD") createReadStream(indexPath).pipe(res);
        else res.end();
        return true;
      } catch {
        return false;
      }
    }
  }

  function mimeOf(path: string): string {
    const ext = path.split(".").pop()?.toLowerCase() ?? "";
    return {
      html: "text/html; charset=utf-8",
      js: "application/javascript; charset=utf-8",
      css: "text/css; charset=utf-8",
      json: "application/json",
      svg: "image/svg+xml",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      woff2: "font/woff2",
      woff: "font/woff",
      gltf: "model/gltf+json",
    }[ext] ?? "application/octet-stream";
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = readHeader(req.headers, "x-request-id") ?? randomUUID();
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    res.setHeader("access-control-allow-origin", corsOrigin);
    res.setHeader("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader(
      "access-control-allow-headers",
      "Content-Type, Authorization, Idempotency-Key, X-Request-Id, X-Actor-Id, X-Device-Code",
    );
    res.setHeader("access-control-expose-headers", "X-Request-Id");
    res.setHeader("access-control-max-age", "600");
    res.setHeader("vary", "Origin");
    res.setHeader("x-request-id", requestId);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    let actor: AuthUser | null = null;

    try {
      // 静态文件服务：web-dist 目录存在时，优先 serve 前端（SPA 同源）
      if (webDistExists) {
        const served = tryServeStatic(req, res, url.pathname);
        if (served) return;
      }

      if (url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(DEMO_HTML);
        return;
      }

      if (url.pathname === "/device" || url.pathname === "/device/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(DEVICE_SIM_HTML);
        return;
      }

      if (url.pathname === "/healthz") {
        sendJson(res, 200, { data: { status: "ok", now: nowIso() }, request_id: requestId });
        return;
      }

      // 先解析身份，再按角色矩阵放行：JWT 优先，共享令牌等价于部署方 admin
      const policy = requiredPolicy(req.method ?? "GET", url.pathname);
      const deviceRoute = policy === "device";

      actor = authService.authenticate(readHeader(req.headers, "authorization"));
      if (actor === null && options.token !== undefined && authorized(req, options.token)) {
        actor = SYSTEM_ACTOR;
      }

      // 旧共享令牌开启时仍要求携带令牌；设备侧接口改用设备码，不要求人账号
      if (!deviceRoute && options.token !== undefined && actor === null) {
        req.resume();
        throw new HttpError("UNAUTHORIZED");
      }

      const match = router.match(req.method ?? "GET", url.pathname);
      if (!match) {
        req.resume();
        throw new HttpError("NOT_FOUND", `接口不存在：${req.method ?? "GET"} ${url.pathname}`);
      }

      let device: DeviceCodeContext | undefined;
      if (deviceRoute) {
        device = authorizeDevice(req);
      } else if (options.requireAuth === true) {
        enforcePolicy(policy, actor);
      }

      const ctx: RequestContext = {
        req,
        res,
        url,
        params: match.params,
        requestId,
        repos,
        hub,
        uploadDir: options.uploadDir,
        auth: actor,
        authService,
        device,
        devicePolicy: {
          heartbeatIntervalMs: sweeper.heartbeatIntervalMs,
          offlineTimeoutMs: sweeper.offlineTimeoutMs,
        },
        mediaGateway,
        previewTtlMs,
      };
      const result: RouteResult = await match.handler(ctx);
      // 附件原文直接回二进制，其余统一 { data, request_id } 包装
      const isBinary =
        Buffer.isBuffer(result.data) || result.data instanceof Uint8Array;
      sendJson(
        res,
        result.status,
        isBinary ? result.data : { data: result.data, request_id: requestId },
        result.headers,
      );
    } catch (error) {
      const payload = toErrorPayload(error);
      if (
        options.requireAuth === true &&
        (payload.code === "UNAUTHORIZED" || payload.code === "FORBIDDEN")
      ) {
        recordAccessDenied(
          repos,
          {
            request_id: requestId,
            method: req.method ?? "GET",
            path: url.pathname,
            actor,
            code: payload.code,
          },
          options.logger,
        );
      }
      if (payload.status >= 500) {
        const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
        options.logger?.(`[${requestId}] ${detail}`);
      }
      const body: Record<string, unknown> = {
        code: payload.code,
        message: payload.message,
        request_id: requestId,
      };
      if (payload.details !== undefined) body.details = payload.details;
      sendJson(res, payload.status, body);
    }
  }

  return {
    server,
    hub,
    signal,
    sweeper,
    commandSweeper,
    algorithm,
    listen(port = 8080, host = "0.0.0.0") {
      return new Promise<AddressInfo>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          const startBackground = () => {
            sweeper.start();
            commandSweeper.start();
            // 启动即校正一次：重启前遗留的离线会话与开放性任务不必等下一个周期
            try {
              sweeper.run();
            } catch (error) {
              options.logger?.(
                `启动校正失败：${error instanceof Error ? error.message : String(error)}`,
              );
            }
            resolve(server.address() as AddressInfo);
          };
          if (algorithm === null) {
            startBackground();
            return;
          }
          algorithm.start().then(startBackground, (error: Error) => {
            server.close(() => reject(error));
          });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    },
    async close() {
      sweeper.stop();
      commandSweeper.stop();
      if (algorithm !== null) await algorithm.stop();
      deviceGateway.close();
      hub.close();
      signal.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      });
    },
  };
}
