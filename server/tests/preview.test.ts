/**
 * T10 测试：验证 WS 信令通道、offer/answer 协商、鉴权与预览会话生命周期。
 * 用假网关替代 MediaMTX/Go2RTC，只测管理服务的编排逻辑。
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { WebSocket, type RawData } from "ws";
import { hashPassword } from "../src/auth/password.ts";
import { migrate, openDatabase } from "../src/db/index.ts";
import type { Db } from "../src/db/open.ts";
import {
  UnavailableGateway,
  type ClosePreviewInput,
  type ForwardCandidateInput,
  type GatewayAnswer,
  type MediaGateway,
} from "../src/preview/gateway.ts";
import { createRepositories, type Repositories } from "../src/repos/index.ts";
import { createHelmetServer, type HelmetServer } from "../src/server/index.ts";

/**
 * T10 验收：WS 信令通道、offer/answer、鉴权、预览协商接口。
 * 用假网关替代 MediaMTX/Go2RTC，只验证管理服务的协商编排与信令转发。
 */

const JWT_SECRET = "unit-test-secret-0123456789abcdef";
const PASSWORD = "Passw0rd!";
const migrationsDir = join(import.meta.dirname, "../src/db/migrations");

const OFFER_SDP = [
  "v=0",
  "o=- 0 0 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=mid:0",
  "a=sendonly",
].join("\r\n");

const ANSWER_SDP = [
  "v=0",
  "o=- 0 0 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=mid:0",
  "a=recvonly",
].join("\r\n");

class FakeGateway implements MediaGateway {
  readonly kind = "fake";
  readonly forwarded: ForwardCandidateInput[] = [];
  readonly closed: ClosePreviewInput[] = [];

  async createAnswer(): Promise<GatewayAnswer> {
    return { answer_sdp: ANSWER_SDP, ice_servers: [] };
  }

  async sendCandidate(input: ForwardCandidateInput): Promise<void> {
    this.forwarded.push(input);
  }

  async close(input: ClosePreviewInput): Promise<void> {
    this.closed.push(input);
  }
}

interface Harness {
  db: Db;
  repos: Repositories;
  app: HelmetServer;
  baseUrl: string;
  signalUrl: string;
  viewerToken: string;
  operatorToken: string;
}

async function startHarness(gateway: MediaGateway): Promise<Harness> {
  const db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  const repos = createRepositories(db);

  for (const [username, role] of [
    ["viewer-a", "viewer"],
    ["op-a", "operator"],
  ] as const) {
    repos.users.create({
      username,
      display_name: `${username}-name`,
      password_hash: hashPassword(PASSWORD),
      role,
    });
  }

  const app = createHelmetServer({
    db,
    uploadDir: join(import.meta.dirname, "../data/test-uploads"),
    requireAuth: true,
    jwtSecret: JWT_SECRET,
    heartbeatIntervalMs: 60_000,
    offlineTimeoutMs: 300,
    mediaGateway: gateway,
    previewTtlMs: 60_000,
    logger: () => {},
  });
  const address = await app.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const login = async (username: string): Promise<string> => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    const body = (await res.json()) as { data: { access_token: string } };
    return body.data.access_token;
  };

  return {
    db,
    repos,
    app,
    baseUrl,
    signalUrl: `ws://127.0.0.1:${address.port}/ws/signal`,
    viewerToken: await login("viewer-a"),
    operatorToken: await login("op-a"),
  };
}

async function callJson(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
) {
  const res = await fetch(`${baseUrl}${path}`, init);
  const body = (await res.json()) as Record<string, unknown>;
  return {
    status: res.status,
    body,
    data: body.data as Record<string, unknown> | undefined,
    details: body.details as Record<string, string> | undefined,
  };
}

function offer(
  baseUrl: string,
  deviceId: string,
  token: string | undefined,
  payload: Record<string, unknown> = { sdp: OFFER_SDP, type: "offer" },
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return callJson(baseUrl, `/api/devices/${deviceId}/preview/offer`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

interface SignalClient {
  socket: WebSocket;
  next(): Promise<Record<string, unknown>>;
  opened: Promise<void>;
  closed: Promise<number>;
}

/** 带消息队列的连接器：ready 可能在 open 之前到达，先缓存再取。 */
function openSignal(url: string): SignalClient {
  const socket = new WebSocket(url);
  const queue: Record<string, unknown>[] = [];
  const waiters: ((value: Record<string, unknown>) => void)[] = [];

  socket.on("message", (raw: RawData) => {
    const message = JSON.parse(raw.toString()) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  // 未等待 open 的用例（鉴权失败）也要消费 stray error，避免进程因未处理事件退出
  socket.on("error", () => {});

  const next = (): Promise<Record<string, unknown>> => {
    const queued = queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等待信令消息超时")), 3_000);
      waiters.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  };

  return {
    socket,
    next,
    opened: new Promise<void>((resolve) => socket.once("open", () => resolve())),
    closed: new Promise<number>((resolve) => socket.once("close", (code) => resolve(code))),
  };
}

/** 让 device 处于在线：注册档案 + 写在场状态 */
function bringOnline(repos: Repositories, deviceId: string): void {
  repos.devices.register(deviceId, { model: "SY-Helmet Edge", firmwareVersion: "v1.4.2" });
  repos.presence.markSeen(deviceId);
}

describe("T10 预览协商接口", () => {
  let ctx: Harness;
  let gateway: FakeGateway;

  before(async () => {
    gateway = new FakeGateway();
    ctx = await startHarness(gateway);
  });

  after(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  test("未认证：POST offer 返回 401", async () => {
    const res = await offer(ctx.baseUrl, "edge-any", undefined);
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "UNAUTHORIZED");
  });

  test("设备不存在：404", async () => {
    const res = await offer(ctx.baseUrl, "edge-missing", ctx.viewerToken);
    assert.equal(res.status, 404);
    assert.equal(res.body.code, "NOT_FOUND");
  });

  test("设备离线：502，原因为 device_offline", async () => {
    ctx.repos.devices.register("edge-offline", {
      model: "SY-Helmet Edge",
      firmwareVersion: "v1.4.2",
    });
    const res = await offer(ctx.baseUrl, "edge-offline", ctx.viewerToken);
    assert.equal(res.status, 502);
    assert.equal(res.body.code, "DEVICE_UNREACHABLE");
    assert.equal(res.details?.reason, "device_offline");
  });

  test("非法 SDP：400", async () => {
    bringOnline(ctx.repos, "edge-online");
    const res = await offer(ctx.baseUrl, "edge-online", ctx.viewerToken, { sdp: "not-sdp" });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "INVALID_ARGUMENT");
    assert.equal(res.details?.sdp, "invalid");
  });

  test("viewer 也可发起协商：201 返回 answer 与信令地址", async () => {
    const res = await offer(ctx.baseUrl, "edge-online", ctx.viewerToken);
    assert.equal(res.status, 201);
    assert.equal(res.data?.answer_type, "answer");
    assert.equal(res.data?.answer_sdp, ANSWER_SDP);
    assert.match(String(res.data?.answer_sdp), /^m=video/m);
    assert.match(String(res.data?.signal_url), /\/ws\/signal$/);
    assert.equal(typeof res.data?.expires_at, "string");
    assert.equal(typeof res.data?.preview_id, "string");

    const audits = ctx.repos.audit.list(500).filter((entry) => entry.action === "preview.offer");
    assert.ok(audits.length > 0, "协商成功应写 preview.offer 审计");
  });

  test("GET 预览会话：200，状态为 active", async () => {
    const created = await offer(ctx.baseUrl, "edge-online", ctx.viewerToken);
    const previewId = String(created.data?.preview_id);
    const res = await callJson(ctx.baseUrl, `/api/previews/${previewId}`, {
      headers: { authorization: `Bearer ${ctx.viewerToken}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data?.state, "active");
    assert.equal(res.data?.device_id, "edge-online");
  });

  test("DELETE 关闭：200，重复关闭幂等", async () => {
    const created = await offer(ctx.baseUrl, "edge-online", ctx.viewerToken);
    const previewId = String(created.data?.preview_id);

    const first = await callJson(ctx.baseUrl, `/api/previews/${previewId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${ctx.viewerToken}` },
    });
    assert.equal(first.status, 200);
    assert.equal(first.data?.state, "closed");
    assert.equal(typeof first.data?.closed_at, "string");

    const again = await callJson(ctx.baseUrl, `/api/previews/${previewId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${ctx.viewerToken}` },
    });
    assert.equal(again.status, 200);
    assert.equal(again.data?.state, "closed");
    assert.ok(
      gateway.closed.some((item) => item.preview_id === previewId),
      "关闭时应通知网关",
    );
  });
});

describe("T10 WS 信令通道", () => {
  let ctx: Harness;
  let gateway: FakeGateway;

  before(async () => {
    gateway = new FakeGateway();
    ctx = await startHarness(gateway);
    bringOnline(ctx.repos, "edge-ws");
  });

  after(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  test("无令牌连接：1008 关闭", async () => {
    const client = openSignal(ctx.signalUrl);
    const code = await client.closed;
    assert.equal(code, 1008);
  });

  test("subscribe → ice → close 全链路应答", async () => {
    const created = await offer(ctx.baseUrl, "edge-ws", ctx.operatorToken);
    assert.equal(created.status, 201);
    const previewId = String(created.data?.preview_id);

    const client = openSignal(`${ctx.signalUrl}?token=${ctx.operatorToken}`);
    await client.opened;

    const ready = await client.next();
    assert.equal(ready.type, "ready");

    client.socket.send(JSON.stringify({ type: "subscribe", preview_id: previewId }));
    const subscribed = await client.next();
    assert.equal(subscribed.type, "subscribed");
    assert.equal(subscribed.device_id, "edge-ws");
    assert.equal(subscribed.state, "active");

    client.socket.send(
      JSON.stringify({
        type: "ice",
        preview_id: previewId,
        candidate: { candidate: "candidate:1 1 UDP 1 127.0.0.1 5000 typ host", sdpMid: "0" },
      }),
    );
    const ack = await client.next();
    assert.equal(ack.type, "ice.ack");
    assert.equal(ack.forwarded, true);
    assert.ok(gateway.forwarded.some((item) => item.preview_id === previewId));

    client.socket.send(JSON.stringify({ type: "close", preview_id: previewId }));
    const closed = await client.next();
    assert.equal(closed.type, "closed");
    assert.equal(closed.state, "closed");

    client.socket.close();
  });

  test("未知 preview：返回 NOT_FOUND 错误帧", async () => {
    const client = openSignal(`${ctx.signalUrl}?token=${ctx.viewerToken}`);
    await client.opened;
    assert.equal((await client.next()).type, "ready");

    client.socket.send(JSON.stringify({ type: "subscribe", preview_id: "pv-unknown" }));
    const error = await client.next();
    assert.equal(error.type, "error");
    assert.equal(error.code, "NOT_FOUND");
    client.socket.close();
  });
});

describe("T10 未配置媒体网关", () => {
  let ctx: Harness;

  before(async () => {
    ctx = await startHarness(new UnavailableGateway());
    bringOnline(ctx.repos, "edge-nogw");
  });

  after(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  test("协商返回 502 media_gateway_unconfigured，并落库 failed", async () => {
    const res = await offer(ctx.baseUrl, "edge-nogw", ctx.viewerToken);
    assert.equal(res.status, 502);
    assert.equal(res.body.code, "DEVICE_UNREACHABLE");
    assert.equal(res.details?.reason, "media_gateway_unconfigured");
    assert.equal(res.details?.state, "failed");

    const previewId = String(res.details?.preview_id);
    const view = await callJson(ctx.baseUrl, `/api/previews/${previewId}`, {
      headers: { authorization: `Bearer ${ctx.viewerToken}` },
    });
    assert.equal(view.status, 200);
    assert.equal(view.data?.state, "failed");
    assert.equal(view.data?.failure, "media_gateway_unconfigured");
  });
});
