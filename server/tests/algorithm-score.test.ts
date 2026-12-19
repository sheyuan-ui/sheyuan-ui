import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { WebSocket, type RawData } from "ws";
import { mockJob, mockSession } from "../src/contracts/mock.ts";
import { migrate, openDatabase } from "../src/db/index.ts";
import type { Db } from "../src/db/open.ts";
import { createRepositories } from "../src/repos/index.ts";
import { createHelmetServer, type HelmetServer } from "../src/server/index.ts";
import { DeviceClient, type Message } from "./helpers/device-client.ts";

const migrationsDir = join(import.meta.dirname, "../src/db/migrations");

interface TestServer {
  db: Db;
  app: HelmetServer;
  baseUrl: string;
  wsBase: string;
  algoBase: string;
}

async function startServer(): Promise<TestServer> {
  const db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  const app = createHelmetServer({
    db,
    uploadDir: join(import.meta.dirname, "../data/test-uploads"),
    requireAuth: false,
    offlineTimeoutMs: 300,
    heartbeatIntervalMs: 60_000,
    commandSweepIntervalMs: 60_000,
    logger: () => {},
    algorithm: { port: 0, host: "127.0.0.1", statsIntervalMs: 60_000, stallTimeoutMs: 0 },
  });
  const address = await app.listen(0, "127.0.0.1");
  const algoAddress = app.algorithm?.getAddress();
  assert.ok(algoAddress !== null && algoAddress !== undefined, "算法结果接收端应已启动");
  return {
    db,
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
    algoBase: `ws://127.0.0.1:${algoAddress.port}`,
  };
}

function codeOf(deviceId: string): string {
  return `CODE-${deviceId.toUpperCase()}`;
}

async function register(ctx: TestServer, deviceId: string): Promise<void> {
  createRepositories(ctx.db).devices.registerDeviceCode(codeOf(deviceId));
  const res = await fetch(`${ctx.baseUrl}/api/devices/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-device-code": codeOf(deviceId) },
    body: JSON.stringify({
      device_id: deviceId,
      model: "SY-Helmet Edge",
      firmware_version: "v1.4.2",
    }),
  });
  assert.equal(res.status, 201);
}

async function createJob(ctx: TestServer, jobId: string): Promise<void> {
  const body = { ...structuredClone(mockJob), job_id: jobId, attachment_ids: [] };
  const res = await fetch(`${ctx.baseUrl}/api/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 201);
}

async function issue(
  ctx: TestServer,
  deviceId: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${ctx.baseUrl}/api/commands`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ device_id: deviceId, expected_state_version: 1, ...body }),
  });
  const payload = (await res.json()) as { data?: Record<string, unknown> };
  assert.equal(res.status, 201, JSON.stringify(payload));
  assert.ok(payload.data);
  return payload.data;
}

async function waitUntil(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等待条件超时");
}

async function seedSession(
  ctx: TestServer,
  deviceId: string,
  end: "ended" | "aborted" | null,
): Promise<{ jobId: string; sessionId: string }> {
  const jobId = randomUUID();
  await createJob(ctx, jobId);
  const repos = createRepositories(ctx.db);
  const session = repos.sessions.create({
    ...structuredClone(mockSession),
    session_id: randomUUID(),
    job_id: jobId,
    device_id: deviceId,
    started_at: new Date().toISOString(),
  });
  if (end !== null) repos.sessions.end(session.session_id, end);
  return { jobId, sessionId: session.session_id };
}

function algoUrl(ctx: TestServer, deviceId?: string, deviceCode?: string): string {
  if (deviceId === undefined) return ctx.algoBase;
  const query = new URLSearchParams({ device_id: deviceId, device_code: deviceCode ?? codeOf(deviceId) });
  return `${ctx.algoBase}/?${query.toString()}`;
}

type AlgoMessage = Record<string, unknown>;

/** 算法端测试客户端：收集服务端下发的消息，可按条件等待或断言没有消息 */
class AlgoClient {
  readonly socket: WebSocket;
  readonly inbox: AlgoMessage[] = [];
  closedWith: { code: number; reason: string } | null = null;
  private readonly waiters: Array<{
    predicate: (message: AlgoMessage) => boolean;
    resolve: (message: AlgoMessage) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (raw: RawData) => {
      let message: AlgoMessage;
      try {
        message = JSON.parse(raw.toString()) as AlgoMessage;
      } catch {
        return;
      }
      for (let i = 0; i < this.waiters.length; i += 1) {
        const waiter = this.waiters[i];
        if (waiter === undefined || !waiter.predicate(message)) continue;
        this.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
      this.inbox.push(message);
    });
    socket.on("close", (code, reason) => {
      this.closedWith = { code, reason: reason.toString() };
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`算法连接已关闭：${code}`));
      }
    });
  }

  static connect(url: string): Promise<AlgoClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once("open", () => resolve(new AlgoClient(socket)));
      socket.once("error", reject);
    });
  }

  send(message: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.send(JSON.stringify(message), (error) => (error ? reject(error) : resolve()));
    });
  }

  waitFor(predicate: (message: AlgoMessage) => boolean, timeoutMs = 3_000): Promise<AlgoMessage> {
    const index = this.inbox.findIndex(predicate);
    if (index >= 0) {
      const [message] = this.inbox.splice(index, 1);
      return Promise.resolve(message as AlgoMessage);
    }
    return new Promise<AlgoMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const at = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new Error("等待算法连接消息超时"));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async expectNone(predicate: (message: AlgoMessage) => boolean, windowMs = 200): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, windowMs));
    const hit = this.inbox.find(predicate);
    if (hit !== undefined) throw new Error(`不应收到消息：${JSON.stringify(hit)}`);
  }

  waitClosed(timeoutMs = 2_000): Promise<{ code: number; reason: string }> {
    if (this.closedWith !== null) return Promise.resolve(this.closedWith);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等待算法连接关闭超时")), timeoutMs);
      this.socket.once("close", () => {
        clearTimeout(timer);
        resolve(this.closedWith as { code: number; reason: string });
      });
    });
  }

  close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.socket.once("close", () => resolve());
      this.socket.close();
    });
  }
}

function openBrowser(ctx: TestServer, topics: string): Promise<{ socket: WebSocket; ready: Message }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${ctx.wsBase}/ws?topics=${topics}`);
    socket.once("message", (raw: RawData) => {
      resolve({ socket, ready: JSON.parse(raw.toString()) as Message });
    });
    socket.once("error", reject);
  });
}

function waitForBroker(
  socket: WebSocket,
  predicate: (message: Message) => boolean,
  timeoutMs = 3_000,
): Promise<Message> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error("等待浏览器推送超时"));
    }, timeoutMs);
    function onMessage(raw: RawData): void {
      const message = JSON.parse(raw.toString()) as Message;
      if (!predicate(message)) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(message);
    }
    socket.on("message", onMessage);
  });
}

function evaluationCount(ctx: TestServer): number {
  return Number(
    (ctx.db.prepare("SELECT COUNT(*) AS n FROM evaluation_report").get() as unknown as { n: number }).n,
  );
}

describe("算法评分闭环（8765）", () => {
  let ctx: TestServer;

  before(async () => {
    ctx = await startServer();
  });

  after(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  test("匿名连接：帧结果照常转发到 algorithm.result，提交评分被拒 UNAUTHORIZED", async () => {
    await register(ctx, "algo-anon");
    const { socket: browser } = await openBrowser(ctx, "algorithm.result");
    const algo = await AlgoClient.connect(algoUrl(ctx));
    try {
      const forwarded = waitForBroker(browser, (message) => message.topic === "algorithm.result");
      const frame = {
        frame_id: 7,
        chicken_result: { source_frame_id: 7, status: "ok", detections: [] },
        hand_result: { source_frame_id: 6, status: "not_processed", hands: [] },
      };
      await algo.send(frame);
      const message = await forwarded;
      assert.deepEqual(message.data, frame);

      await algo.send({
        type: "summary",
        job_id: "job-anon",
        total_score: 80,
        idempotency_key: "key-anon",
      });
      const error = await algo.waitFor((m) => m.type === "error");
      assert.equal(error.code, "UNAUTHORIZED");
      assert.equal(error.job_id, "job-anon");
      assert.equal(error.idempotency_key, "key-anon");
      assert.equal(ctx.app.algorithm?.hasDevice("algo-anon"), false);
      assert.equal(evaluationCount(ctx), 0);
    } finally {
      await algo.close();
      browser.terminate();
    }
  });

  test("URL 查询鉴权提交评分：落库并回 summary_ack，/device 收到 announce_score 仅首次", async () => {
    const deviceId = "algo-q";
    await register(ctx, deviceId);
    const { jobId, sessionId } = await seedSession(ctx, deviceId, "ended");
    const device = await DeviceClient.connect(ctx.wsBase, { deviceId, deviceCode: codeOf(deviceId) });
    const algo = await AlgoClient.connect(algoUrl(ctx, deviceId));
    try {
      const key = randomUUID();
      await algo.send({ type: "summary", job_id: jobId, total_score: 86.5, idempotency_key: key });
      const ack = await algo.waitFor((m) => m.type === "summary_ack");
      assert.equal(ack.job_id, jobId);
      assert.equal(ack.idempotency_key, key);
      assert.equal(ack.session_id, sessionId);
      assert.equal(ack.total_score, 86.5);
      assert.equal(typeof ack.received_at, "string");

      const repos = createRepositories(ctx.db);
      assert.equal(repos.sessions.get(sessionId)?.score.status, "final");
      assert.equal(repos.sessions.get(sessionId)?.score.value, 86.5);
      assert.equal(repos.sessions.get(sessionId)?.score.score_version, ack.score_version);

      const pushed = await device.nextCommand();
      assert.equal(pushed.action, "announce_score");
      assert.equal(pushed.job_id, jobId);
      assert.equal(pushed.session_id, sessionId);
      assert.equal(pushed.total_score, 86.5);
      assert.equal(pushed.expected_task_state_version, null);
      const commandId = pushed.command_id as string;
      assert.equal(repos.commands.getTotalScore(commandId), 86.5);
      assert.equal(repos.commands.get(commandId)?.result.state, "accepted");
      device.result(commandId, "completed");
      await waitUntil(() => repos.commands.get(commandId)?.result.state === "completed");

      // 同键同体重放：回放首次 ack，不再下发播报
      await algo.send({ type: "summary", job_id: jobId, total_score: 86.5, idempotency_key: key });
      const replay = await algo.waitFor((m) => m.type === "summary_ack");
      assert.deepEqual(replay, ack);
      await device.expectNone((m) => m.type === "command" && m.action === "announce_score");

      // 同键不同体：CONFLICT，带幂等键与冲突原因
      await algo.send({ type: "summary", job_id: jobId, total_score: 70, idempotency_key: key });
      const conflict = await algo.waitFor((m) => m.type === "error");
      assert.equal(conflict.code, "CONFLICT");
      assert.equal((conflict.details as Message | undefined)?.reason, "idempotency_conflict");
      assert.equal(conflict.job_id, jobId);
      assert.equal(conflict.idempotency_key, key);

      // 换新幂等键视为重算：新版本并再次播报
      await algo.send({ type: "summary", job_id: jobId, total_score: 91.5, idempotency_key: randomUUID() });
      const second = await algo.waitFor((m) => m.type === "summary_ack");
      assert.equal(second.score_version, (ack.score_version as number) + 1);
      assert.equal(second.total_score, 91.5);
      const pushedAgain = await device.nextCommand();
      assert.equal(pushedAgain.action, "announce_score");
      assert.equal(pushedAgain.total_score, 91.5);
      assert.notEqual(pushedAgain.command_id, commandId);
      device.result(pushedAgain.command_id as string, "completed");
    } finally {
      await algo.close();
      await device.close();
    }
  });

  test("end_job 完成回执结束会话时下发 job_end(end_job)；被拒绝不下发", async () => {
    const deviceId = "algo-end";
    await register(ctx, deviceId);
    const device = await DeviceClient.connect(ctx.wsBase, { deviceId, deviceCode: codeOf(deviceId) });
    device.heartbeat({ state_version: 1, task_state_version: 1 });
    const repos = createRepositories(ctx.db);
    await waitUntil(() => repos.devices.getStatus(deviceId)?.state_version === 1);
    const algo = await AlgoClient.connect(algoUrl(ctx, deviceId));
    try {
      const jobId = randomUUID();
      await createJob(ctx, jobId);
      const start = await issue(ctx, deviceId, {
        action: "start_job",
        job_id: jobId,
        expected_task_state_version: 1,
        ttl_ms: 60_000,
      });
      const startPush = await device.nextCommand();
      assert.equal(startPush.command_id, start.command_id);
      device.result(start.command_id as string, "completed");
      await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 1);
      const active = repos.sessions.findActiveByDevice(deviceId);
      assert.ok(active !== null);

      const rejectedEnd = await issue(ctx, deviceId, {
        action: "end_job",
        job_id: jobId,
        session_id: active.session_id,
        expected_task_state_version: 1,
        ttl_ms: 60_000,
      });
      const rejectedPush = await device.nextCommand();
      assert.equal(rejectedPush.command_id, rejectedEnd.command_id);
      device.result(rejectedEnd.command_id as string, "rejected", { code: "BUSY", message: "正在写盘" });
      await waitUntil(() => repos.commands.get(rejectedEnd.command_id as string)?.result.state === "rejected");
      await algo.expectNone((m) => m.type === "job_end");
      assert.equal(repos.sessions.get(active.session_id)?.status, "active");

      const end = await issue(ctx, deviceId, {
        action: "end_job",
        job_id: jobId,
        session_id: active.session_id,
        expected_task_state_version: 1,
        ttl_ms: 60_000,
      });
      const endPush = await device.nextCommand();
      assert.equal(endPush.command_id, end.command_id);
      device.result(end.command_id as string, "completed");

      const jobEnd = await algo.waitFor((m) => m.type === "job_end");
      assert.equal(jobEnd.job_id, jobId);
      assert.equal(jobEnd.reason, "end_job");
      assert.equal(typeof jobEnd.ended_at, "string");
      assert.ok(!Number.isNaN(Date.parse(jobEnd.ended_at as string)));
      const stored = repos.sessions.get(active.session_id);
      assert.equal(stored?.status, "ended");
      assert.equal(stored?.ended_at, jobEnd.ended_at);
      assert.equal(repos.jobs.get(jobId)?.status, "completed");
    } finally {
      await algo.close();
      await device.close();
    }
  });

  test("设备掉线收口会话时下发 job_end(offline)", async () => {
    const deviceId = "algo-offline";
    await register(ctx, deviceId);
    const device = await DeviceClient.connect(ctx.wsBase, { deviceId, deviceCode: codeOf(deviceId) });
    device.heartbeat({ state_version: 1, task_state_version: 1 });
    const repos = createRepositories(ctx.db);
    await waitUntil(() => repos.devices.getStatus(deviceId)?.state_version === 1);
    const algo = await AlgoClient.connect(algoUrl(ctx, deviceId));
    try {
      const jobId = randomUUID();
      await createJob(ctx, jobId);
      const start = await issue(ctx, deviceId, {
        action: "start_job",
        job_id: jobId,
        expected_task_state_version: 1,
        ttl_ms: 60_000,
      });
      await device.nextCommand();
      device.result(start.command_id as string, "completed");
      await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 1);

      device.terminate();
      const jobEnd = await algo.waitFor((m) => m.type === "job_end");
      assert.equal(jobEnd.job_id, jobId);
      assert.equal(jobEnd.reason, "offline");
      assert.equal(typeof jobEnd.ended_at, "string");
      await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 0);
      const stored = repos.sessions.findLatestByJobAndDevice(jobId, deviceId);
      assert.equal(stored?.status, "aborted");
    } finally {
      await algo.close();
    }
  });

  test("心跳回到 idle 收口会话时下发 job_end(end_job)", async () => {
    const deviceId = "algo-hb";
    await register(ctx, deviceId);
    const device = await DeviceClient.connect(ctx.wsBase, { deviceId, deviceCode: codeOf(deviceId) });
    device.heartbeat({ state_version: 1, task_state_version: 1 });
    const repos = createRepositories(ctx.db);
    await waitUntil(() => repos.devices.getStatus(deviceId)?.state_version === 1);
    const algo = await AlgoClient.connect(algoUrl(ctx, deviceId));
    try {
      const jobId = randomUUID();
      await createJob(ctx, jobId);
      const start = await issue(ctx, deviceId, {
        action: "start_job",
        job_id: jobId,
        expected_task_state_version: 1,
        ttl_ms: 60_000,
      });
      await device.nextCommand();
      device.result(start.command_id as string, "completed");
      await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 1);

      device.heartbeat({ state_version: 2, task_state_version: 2, task_state: "idle" });
      const jobEnd = await algo.waitFor((m) => m.type === "job_end");
      assert.equal(jobEnd.job_id, jobId);
      assert.equal(jobEnd.reason, "end_job");
      await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 0);
      const stored = repos.sessions.findLatestByJobAndDevice(jobId, deviceId);
      assert.equal(stored?.status, "ended");
    } finally {
      await algo.close();
      await device.close();
    }
  });

  test("算法连接鉴权：URL/hello 错误回 hello_err 并 1008 关闭，hello 通过后可提交评分", async () => {
    const deviceId = "algo-hello";
    await register(ctx, deviceId);
    await register(ctx, "algo-hello-other");

    const missing = await AlgoClient.connect(`${ctx.algoBase}/?device_id=${deviceId}`);
    assert.equal((await missing.waitFor((m) => m.type === "hello_err")).code, "INVALID_ARGUMENT");
    assert.equal((await missing.waitClosed()).code, 1008);

    const wrong = await AlgoClient.connect(
      `${ctx.algoBase}/?device_id=${deviceId}&device_code=SY-WRONG-CODE`,
    );
    assert.equal((await wrong.waitFor((m) => m.type === "hello_err")).code, "UNAUTHORIZED");
    assert.equal((await wrong.waitClosed()).code, 1008);

    const other = await AlgoClient.connect(
      `${ctx.algoBase}/?device_id=${deviceId}&device_code=${codeOf("algo-hello-other")}`,
    );
    assert.equal((await other.waitFor((m) => m.type === "hello_err")).code, "FORBIDDEN");
    assert.equal((await other.waitClosed()).code, 1008);

    createRepositories(ctx.db).devices.registerDeviceCode("CODE-ALGO-UNBOUND");
    const unbound = await AlgoClient.connect(
      `${ctx.algoBase}/?device_id=${deviceId}&device_code=CODE-ALGO-UNBOUND`,
    );
    assert.equal((await unbound.waitFor((m) => m.type === "hello_err")).code, "UNAUTHORIZED");
    await unbound.waitClosed();

    const anon = await AlgoClient.connect(ctx.algoBase);
    await anon.send({ type: "hello", device_id: deviceId, device_code: "SY-NOT-IN-LIBRARY" });
    assert.equal((await anon.waitFor((m) => m.type === "hello_err")).code, "UNAUTHORIZED");
    assert.equal((await anon.waitClosed()).code, 1008);

    const { jobId } = await seedSession(ctx, deviceId, "ended");
    const hello = await AlgoClient.connect(ctx.algoBase);
    try {
      await hello.send({ type: "hello", device_id: deviceId, device_code: codeOf(deviceId) });
      const ok = await hello.waitFor((m) => m.type === "hello_ok");
      assert.equal(ok.device_id, deviceId);
      assert.equal(typeof ok.server_time, "string");
      assert.equal(ctx.app.algorithm?.hasDevice(deviceId), true);

      await hello.send({ type: "summary", job_id: jobId, total_score: 77, idempotency_key: randomUUID() });
      const ack = await hello.waitFor((m) => m.type === "summary_ack");
      assert.equal(ack.total_score, 77);
      assert.equal(ack.job_id, jobId);
    } finally {
      await hello.close();
    }
  });

  test("算法提交 summary：无会话、作业不存在、分数非法分别回 error", async () => {
    const deviceId = "algo-errors";
    await register(ctx, deviceId);
    const { jobId: jobWithSession } = await seedSession(ctx, deviceId, "ended");
    const jobNoSession = randomUUID();
    await createJob(ctx, jobNoSession);
    const algo = await AlgoClient.connect(algoUrl(ctx, deviceId));
    try {
      const noSessionKey = randomUUID();
      await algo.send({
        type: "summary",
        job_id: jobNoSession,
        total_score: 90,
        idempotency_key: noSessionKey,
      });
      const noSession = await algo.waitFor((m) => m.type === "error");
      assert.equal(noSession.code, "CONFLICT");
      assert.deepEqual(noSession.details, { reason: "no_session" });
      assert.equal(noSession.idempotency_key, noSessionKey);

      const missingKey = randomUUID();
      await algo.send({
        type: "summary",
        job_id: randomUUID(),
        total_score: 90,
        idempotency_key: missingKey,
      });
      const missing = await algo.waitFor((m) => m.type === "error");
      assert.equal(missing.code, "NOT_FOUND");
      assert.equal(missing.idempotency_key, missingKey);

      await algo.send({
        type: "summary",
        job_id: jobWithSession,
        total_score: 101,
        idempotency_key: randomUUID(),
      });
      const badScore = await algo.waitFor((m) => m.type === "error");
      assert.equal(badScore.code, "INVALID_ARGUMENT");
    } finally {
      await algo.close();
    }
  });

  test("/device 提交 summary 首次落库同样下发 announce_score，重放不重复", async () => {
    const deviceId = "algo-devsum";
    await register(ctx, deviceId);
    const { jobId } = await seedSession(ctx, deviceId, "ended");
    const device = await DeviceClient.connect(ctx.wsBase, { deviceId, deviceCode: codeOf(deviceId) });
    try {
      const key = randomUUID();
      device.send({ type: "summary", job_id: jobId, total_score: 66.5, idempotency_key: key });
      const ack = await device.waitFor((m) => m.type === "summary_ack" || m.type === "error");
      assert.equal(ack.type, "summary_ack");
      assert.equal(ack.total_score, 66.5);

      const pushed = await device.nextCommand();
      assert.equal(pushed.action, "announce_score");
      assert.equal(pushed.total_score, 66.5);
      assert.equal(pushed.job_id, jobId);
      device.result(pushed.command_id as string, "completed");

      device.send({ type: "summary", job_id: jobId, total_score: 66.5, idempotency_key: key });
      const replay = await device.waitFor((m) => m.type === "summary_ack");
      assert.deepEqual(replay, ack);
      await device.expectNone((m) => m.type === "command" && m.action === "announce_score");
    } finally {
      await device.close();
    }
  });
});

test("0015 迁移：重建指令表保留旧指令与会话起止指令引用，支持 announce_score", () => {
  const dir = mkdtempSync(join(tmpdir(), "helmet-hub-0015-"));
  try {
    for (const name of readdirSync(migrationsDir)) {
      if (name < "0015") copyFileSync(join(migrationsDir, name), join(dir, name));
    }
    const db = openDatabase({ file: ":memory:" });
    try {
      migrate(db, dir);
      db.exec(`
        INSERT INTO device (device_id, created_at, updated_at)
        VALUES ('d1', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z');
        INSERT INTO job (job_id, farm_id, house_id, scenario, batch_id, owner_name,
          location_farm_id, location_farm_name, location_house_id, location_house_name,
          status, created_at, updated_at)
        VALUES ('j1', 'f1', 'h1', 'broiler', 'b1', '张三', 'f1', '场区', 'h1', '鸡舍',
          'running', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z');
        INSERT INTO command (command_id, device_id, session_id, job_id, expected_state_version,
          expected_task_state_version, action, issued_at, expires_at, result_state, created_at, issued_by)
        VALUES
          ('c-start', 'd1', NULL, 'j1', 1, NULL, 'start_job', '2026-12-19T00:00:01.000Z',
           '2026-12-19T00:00:11.000Z', 'completed', '2026-12-19T00:00:01.000Z', NULL),
          ('c-end', 'd1', NULL, 'j1', 1, NULL, 'end_job', '2026-12-19T00:10:00.000Z',
           '2026-12-19T00:10:10.000Z', 'completed', '2026-12-19T00:10:00.000Z', NULL);
        INSERT INTO session (session_id, job_id, device_id, operator_id, started_at, ended_at, status,
          clock_quality, score_status, valid_event_count, coverage, rule_version, model_version,
          score_version, created_at, updated_at, start_origin, end_origin, start_command_id, end_command_id)
        VALUES ('s1', 'j1', 'd1', 'op1', '2026-12-19T00:00:02.000Z', '2026-12-19T00:10:01.000Z', 'ended',
          'synced', 'final', 0, 0, 'r1', 'm1', 1, '2026-12-19T00:00:02.000Z', '2026-12-19T00:10:01.000Z',
          'command', 'command', 'c-start', 'c-end');
      `);

      copyFileSync(join(migrationsDir, "0015_announce_score.sql"), join(dir, "0015_announce_score.sql"));
      const applied = migrate(db, dir);
      assert.deepEqual(applied.applied, ["0015_announce_score.sql"]);

      const session = db
        .prepare("SELECT start_command_id, end_command_id FROM session WHERE session_id = 's1'")
        .get() as unknown as { start_command_id: string | null; end_command_id: string | null };
      assert.equal(session.start_command_id, "c-start");
      assert.equal(session.end_command_id, "c-end");
      const count = Number(
        (db.prepare("SELECT COUNT(*) AS n FROM command").get() as unknown as { n: number }).n,
      );
      assert.equal(count, 2);
      const old = db
        .prepare("SELECT total_score FROM command WHERE command_id = 'c-start'")
        .get() as unknown as { total_score: number | null };
      assert.equal(old.total_score, null);

      const insert = `INSERT INTO command (command_id, device_id, session_id, job_id,
        expected_state_version, action, issued_at, expires_at, result_state, created_at, total_score)
        VALUES (?, 'd1', 's1', 'j1', 1, 'announce_score', '2026-12-19T00:20:00.000Z',
        '2026-12-19T00:21:00.000Z', 'accepted', '2026-12-19T00:20:00.000Z', ?)`;
      db.prepare(insert).run("c-announce", 86.5);
      const announce = db
        .prepare("SELECT action, total_score FROM command WHERE command_id = 'c-announce'")
        .get() as unknown as { action: string; total_score: number | null };
      assert.equal(announce.action, "announce_score");
      assert.equal(announce.total_score, 86.5);
      // announce_score 缺分数、分数越界、未知动作都被约束拦住
      assert.throws(() => db.prepare(insert).run("c-announce-null", null), /CHECK/);
      assert.throws(
        () => db.prepare("UPDATE command SET total_score = 150 WHERE command_id = 'c-announce'").run(),
        /CHECK/,
      );
      assert.throws(
        () => db.prepare("UPDATE command SET action = 'unknown_action' WHERE command_id = 'c-announce'").run(),
        /CHECK/,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
