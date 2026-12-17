import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { WebSocket, type RawData } from "ws";
import { mockJob, mockSession } from "../src/contracts/mock.ts";
import type { Session } from "../src/contracts/types.ts";
import { migrate, openDatabase } from "../src/db/index.ts";
import type { Db } from "../src/db/open.ts";
import { createRepositories, type Repositories } from "../src/repos/index.ts";
import { createHelmetServer, type HelmetServer } from "../src/server/index.ts";
import { DeviceClient, type Message } from "./helpers/device-client.ts";

const migrationsDir = join(import.meta.dirname, "../src/db/migrations");

interface TestServer {
  db: Db;
  app: HelmetServer;
  baseUrl: string;
  wsBase: string;
}

async function startServer(
  options: {
    frameRateLimit?: number;
    maxMessageBytes?: number;
    logger?: (message: string) => void;
  } = {},
): Promise<TestServer> {
  const db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  const app = createHelmetServer({
    db,
    uploadDir: join(import.meta.dirname, "../data/test-uploads"),
    requireAuth: false,
    offlineTimeoutMs: 300,
    heartbeatIntervalMs: 60_000,
    commandSweepIntervalMs: 60_000,
    frameRateLimit: options.frameRateLimit,
    maxMessageBytes: options.maxMessageBytes,
    logger: options.logger ?? (() => {}),
  });
  const address = await app.listen(0, "127.0.0.1");
  return {
    db,
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
  };
}

function codeOf(deviceId: string): string {
  return `CODE-${deviceId.toUpperCase()}`;
}

function seedCode(ctx: TestServer, deviceId: string): void {
  createRepositories(ctx.db).devices.registerDeviceCode(codeOf(deviceId));
}

async function register(ctx: TestServer, deviceId: string): Promise<void> {
  seedCode(ctx, deviceId);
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
    body: JSON.stringify({
      device_id: deviceId,
      expected_state_version: 1,
      ...body,
    }),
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

async function seedSummarySession(
  ctx: TestServer,
  deviceId: string,
  options: { end?: "ended" | "aborted" } = {},
): Promise<{ jobId: string; session: Session; repos: Repositories }> {
  await register(ctx, deviceId);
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
  if (options.end !== undefined) repos.sessions.end(session.session_id, options.end);
  return { jobId, session, repos };
}

async function sendSummary(
  client: DeviceClient,
  jobId: string,
  totalScore: number,
  idempotencyKey: string,
): Promise<Message> {
  client.send({
    type: "summary",
    job_id: jobId,
    total_score: totalScore,
    idempotency_key: idempotencyKey,
  });
  return client.waitFor((message) => message.type === "summary_ack" || message.type === "error");
}

/** 首条消息是订阅确认；在 open 前就挂监听，避免漏掉 */
function openBrowser(
  ctx: TestServer,
  topics: string,
): Promise<{ socket: WebSocket; ready: Message }> {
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

describe("设备 WebSocket 接入", () => {
  let ctx: TestServer;

  before(async () => {
    ctx = await startServer();
  });

  after(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  test("未登记设备码：hello_err UNAUTHORIZED", async () => {
    const message = await DeviceClient.helloError(ctx.wsBase, {
      deviceId: "ws-unknown",
      deviceCode: "SY-NOT-IN-LIBRARY",
    });
    assert.equal(message.code, "UNAUTHORIZED");
  });

  test("帧结果仅转发给订阅设备的浏览器，拒绝无会话和非法帧", async () => {
    const deviceId = "ws-frame";
    const { jobId, session, repos } = await seedSummarySession(ctx, deviceId);
    const browser = await openBrowser(ctx, "device.status");
    const client = await DeviceClient.connect(ctx.wsBase, { deviceId, deviceCode: codeOf(deviceId) });
    try {
      const subscribed = waitForBroker(browser.socket, (m) => m.type === "subscribed_frames");
      browser.socket.send(JSON.stringify({ type: "subscribe_frames", device_id: deviceId }));
      await subscribed;
      const frame = { type: "frame", job_id: jobId, frame_id: 1, frame_time_ms: 120,
        models: [{ model_id: "chicken", result: { detections: [] } }] };
      const forwarded = waitForBroker(browser.socket, (m) => m.topic === "algorithm.frame");
      client.send(frame);
      const message = await forwarded;
      assert.deepEqual(message.data, { ...frame, device_id: deviceId, session_id: session.session_id });
      assert.equal(repos.sessions.get(session.session_id)?.status, "active");
      client.send({ ...frame, frame_id: -1 });
      assert.equal((await client.waitFor((m) => m.type === "error")).code, "INVALID_ARGUMENT");
      repos.sessions.end(session.session_id, "ended");
      client.send(frame);
      const error = await client.waitFor((m) => m.type === "error");
      assert.equal(error.code, "CONFLICT");
    } finally {
      browser.socket.terminate();
      await client.close();
    }
  });

  test("帧率上限可配置：超额帧静默丢弃，不回 error，并记录首帧日志", async () => {
    const logs: string[] = [];
    const limited = await startServer({ frameRateLimit: 2, logger: (message) => logs.push(message) });
    try {
      const deviceId = "ws-frame-limit";
      const { jobId } = await seedSummarySession(limited, deviceId);
      const browser = await openBrowser(limited, "device.status");
      const client = await DeviceClient.connect(limited.wsBase, {
        deviceId,
        deviceCode: codeOf(deviceId),
      });
      try {
        const subscribed = waitForBroker(browser.socket, (m) => m.type === "subscribed_frames");
        browser.socket.send(JSON.stringify({ type: "subscribe_frames", device_id: deviceId }));
        await subscribed;
        const frames: Message[] = [];
        browser.socket.on("message", (raw) => {
          const message = JSON.parse(raw.toString()) as Message;
          if (message.topic === "algorithm.frame") frames.push(message);
        });
        for (let frameId = 1; frameId <= 5; frameId += 1) {
          client.send({
            type: "frame",
            job_id: jobId,
            frame_id: frameId,
            frame_time_ms: frameId * 40,
            models: [{ model_id: "yolo11n", result: { status: "ok", detections: [] } }],
          });
        }
        await waitUntil(() => frames.length >= 2);
        await client.expectNone((message) => message.type === "error");
        assert.equal(frames.length, 2);
        assert.ok(logs.some((line) => line.includes("首帧已转发") && line.includes(jobId)));
      } finally {
        browser.socket.terminate();
        await client.close();
      }
    } finally {
      await limited.app.close();
      limited.db.close();
    }
  });

  test("单条帧超过 256 KiB 仍可转发（默认上限放宽到 1 MiB）", async () => {
    const deviceId = "ws-frame-large";
    const { jobId, session } = await seedSummarySession(ctx, deviceId);
    const browser = await openBrowser(ctx, "device.status");
    const client = await DeviceClient.connect(ctx.wsBase, { deviceId, deviceCode: codeOf(deviceId) });
    try {
      const subscribed = waitForBroker(browser.socket, (m) => m.type === "subscribed_frames");
      browser.socket.send(JSON.stringify({ type: "subscribe_frames", device_id: deviceId }));
      await subscribed;
      const frame = {
        type: "frame",
        job_id: jobId,
        frame_id: 1,
        frame_time_ms: 40,
        models: [{ model_id: "yolo11n", result: { status: "ok", message: "x".repeat(300 * 1024) } }],
      };
      const forwarded = waitForBroker(browser.socket, (m) => m.topic === "algorithm.frame");
      client.send(frame);
      const message = await forwarded;
      assert.equal((message.data as { session_id?: unknown }).session_id, session.session_id);
    } finally {
      browser.socket.terminate();
      await client.close();
    }
  });

  test("单条消息超限：只丢该条并回 PAYLOAD_TOO_LARGE，连接保留可继续发帧", async () => {
    const small = await startServer({ maxMessageBytes: 2 * 1024 });
    try {
      const deviceId = "ws-frame-oversize";
      const { jobId } = await seedSummarySession(small, deviceId);
      const browser = await openBrowser(small, "device.status");
      const client = await DeviceClient.connect(small.wsBase, {
        deviceId,
        deviceCode: codeOf(deviceId),
      });
      try {
        const subscribed = waitForBroker(browser.socket, (m) => m.type === "subscribed_frames");
        browser.socket.send(JSON.stringify({ type: "subscribe_frames", device_id: deviceId }));
        await subscribed;
        client.send({
          type: "frame",
          job_id: jobId,
          frame_id: 1,
          models: [{ model_id: "yolo11n", result: { message: "x".repeat(8 * 1024) } }],
        });
        const error = await client.waitFor((m) => m.type === "error");
        assert.equal(error.code, "PAYLOAD_TOO_LARGE");

        const forwarded = waitForBroker(browser.socket, (m) => m.topic === "algorithm.frame");
        client.send({
          type: "frame",
          job_id: jobId,
          frame_id: 2,
          models: [{ model_id: "yolo11n", result: { status: "ok" } }],
        });
        const message = await forwarded;
        assert.equal((message.data as { frame_id?: unknown }).frame_id, 2);
      } finally {
        browser.socket.terminate();
        await client.close();
      }
    } finally {
      await small.app.close();
      small.db.close();
    }
  });

  test("hello_ok 下发心跳参数与当前版本，心跳写入设备状态", async () => {
    await register(ctx, "ws-heartbeat");
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-heartbeat",
      deviceCode: codeOf("ws-heartbeat"),
    });
    try {
      assert.equal(client.helloOk.heartbeat_interval_ms, 60_000);
      assert.equal(client.helloOk.offline_timeout_ms, 300);
      assert.equal(client.helloOk.state_version, 0);
      assert.equal(client.helloOk.task_state_version, 0);

      client.heartbeat({
        battery_pct: 87,
        task_state: "recording",
        state_version: 1,
        task_state_version: 1,
        wifi: { connected: true, ssid: "ws-field", rssi_dbm: -50 },
      });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus("ws-heartbeat")?.state_version === 1);
      const status = repos.devices.getStatus("ws-heartbeat");
      assert.equal(status?.task_state, "recording");
      assert.equal(status?.task_state_version, 1);
      assert.equal(status?.battery_pct, 87);
    } finally {
      await client.close();
    }
  });

  test("指令推送带任务快照，回执完成、重复回执幂等、冲突报错，并推送 command.result", async () => {
    await register(ctx, "ws-command");
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-command",
      deviceCode: codeOf("ws-command"),
    });
    client.heartbeat({ state_version: 1, task_state_version: 1 });

    const jobId = randomUUID();
    await createJob(ctx, jobId);
    const command = await issue(ctx, "ws-command", {
      action: "start_job",
      job_id: jobId,
      expected_task_state_version: 1,
      ttl_ms: 60_000,
    });
    const commandId = command.command_id as string;

    const pushed = await client.nextCommand();
    assert.equal(pushed.command_id, commandId);
    assert.equal(pushed.action, "start_job");
    assert.equal(pushed.job_id, jobId);
    assert.equal(pushed.expected_task_state_version, 1);
    const job = pushed.job as Message;
    assert.equal(job.job_id, jobId);
    assert.equal(job.farm_name, mockJob.location.farm_name);
    assert.equal(job.owner_name, mockJob.owner_name);

    const { socket: browser, ready } = await openBrowser(ctx, "command.result");
    try {
      assert.deepEqual(ready.topics, ["command.result"]);
      const pushedResult = waitForBroker(
        browser,
        (message) => (message.data as Message | undefined)?.command_id === commandId,
      );

      client.result(commandId, "completed", { finished_at: "2026-11-27T10:00:00Z" });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.commands.get(commandId)?.result.state === "completed");
      const stored = repos.commands.get(commandId);
      assert.equal(stored?.result.finished_at, "2026-11-27T10:00:00.000Z");
      assert.equal(repos.sessions.countActiveByJob(jobId), 1);

      const pushedData = (await pushedResult).data as Message;
      assert.equal(pushedData.command_id, commandId);
      assert.equal((pushedData.result as Message).state, "completed");

      // 重复回执：幂等，不报错、不改状态
      client.result(commandId, "completed", { finished_at: "2026-11-27T10:00:00Z" });
      await client.expectNone((message) => message.type === "error", 200);
      assert.equal(repos.commands.get(commandId)?.result.state, "completed");

      // 终态冲突：设备收到 CONFLICT
      client.result(commandId, "failed", { message: "设备侧执行失败" });
      const conflict = await client.waitFor((message) => message.type === "error");
      assert.equal(conflict.code, "CONFLICT");
      assert.equal((conflict.details as Message | undefined)?.current_state, "completed");

      const audits = repos.audit
        .listByTarget("command", commandId)
        .filter((entry) => entry.action === "command.result");
      assert.equal(audits.length, 1);
    } finally {
      browser.close();
      await client.close();
    }
  });

  test("回执状态非法：设备收到 INVALID_ARGUMENT", async () => {
    await register(ctx, "ws-bad-result");
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-bad-result",
      deviceCode: codeOf("ws-bad-result"),
    });
    try {
      client.heartbeat({ state_version: 1, task_state_version: 1 });
      const command = await issue(ctx, "ws-bad-result", { action: "snapshot" });
      const commandId = command.command_id as string;
      await client.nextCommand();

      client.result(commandId, "accepted");
      const accepted = await client.waitFor((message) => message.type === "error");
      assert.equal(accepted.code, "INVALID_ARGUMENT");

      client.result(commandId, "timeout");
      const timeout = await client.waitFor((message) => message.type === "error");
      assert.equal(timeout.code, "INVALID_ARGUMENT");

      client.result("cmd-missing", "completed");
      const missing = await client.waitFor((message) => message.type === "error");
      assert.equal(missing.code, "NOT_FOUND");
    } finally {
      await client.close();
    }
  });

  test("设备码回执别的设备的指令：FORBIDDEN", async () => {
    await register(ctx, "ws-owner");
    await register(ctx, "ws-intruder");
    const owner = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-owner",
      deviceCode: codeOf("ws-owner"),
    });
    const intruder = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-intruder",
      deviceCode: codeOf("ws-intruder"),
    });
    try {
      owner.heartbeat({ state_version: 1, task_state_version: 1 });
      const command = await issue(ctx, "ws-owner", { action: "snapshot" });
      const commandId = command.command_id as string;
      await owner.nextCommand();

      intruder.result(commandId, "completed");
      const denied = await intruder.waitFor((message) => message.type === "error");
      assert.equal(denied.code, "FORBIDDEN");
    } finally {
      await owner.close();
      await intruder.close();
    }
  });

  test("指令超时后回执：CONFLICT", async () => {
    await register(ctx, "ws-late");
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-late",
      deviceCode: codeOf("ws-late"),
    });
    try {
      client.heartbeat({ state_version: 1, task_state_version: 1 });
      const now = Date.now();
      createRepositories(ctx.db).commands.create({
        command_id: "cmd-ws-late",
        device_id: "ws-late",
        session_id: null,
        job_id: null,
        expected_state_version: 1,
        expected_task_state_version: null,
        action: "reboot",
        issued_at: new Date(now - 3_000).toISOString(),
        expires_at: new Date(now - 1_000).toISOString(),
        result: { state: "accepted", code: null, message: null, finished_at: null },
      });
      ctx.app.commandSweeper.run();

      client.result("cmd-ws-late", "completed");
      const conflict = await client.waitFor((message) => message.type === "error");
      assert.equal(conflict.code, "CONFLICT");
      assert.equal((conflict.details as Message | undefined)?.current_state, "timeout");
    } finally {
      await client.close();
    }
  });

  test("同设备新连接顶替旧连接：旧连接收到 kick", async () => {
    await register(ctx, "ws-replace");
    const first = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-replace",
      deviceCode: codeOf("ws-replace"),
    });
    const kicked = first.waitFor((message) => message.type === "kick");
    const second = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-replace",
      deviceCode: codeOf("ws-replace"),
    });
    const message = await kicked;
    assert.equal(message.reason, "replaced");
    await first.close();
    await second.close();
  });

  test("吊销设备码：在线连接收到 kick 并断开", async () => {
    await register(ctx, "ws-revoke");
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId: "ws-revoke",
      deviceCode: codeOf("ws-revoke"),
    });
    const kicked = client.waitFor((message) => message.type === "kick");
    const res = await fetch(`${ctx.baseUrl}/api/device-codes/${codeOf("ws-revoke")}`, {
      method: "DELETE",
      headers: { "idempotency-key": randomUUID() },
    });
    assert.equal(res.status, 200);
    const message = await kicked;
    assert.equal(message.reason, "revoked");
    await client.close();
  });

  test("掉线即收口：连上后异常断开，进行中的会话按失败结束、任务完成", async () => {
    const deviceId = "ws-abort";
    await register(ctx, deviceId);
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId,
      deviceCode: codeOf(deviceId),
    });
    client.heartbeat({ state_version: 1, task_state_version: 1 });

    const jobId = randomUUID();
    await createJob(ctx, jobId);
    const command = await issue(ctx, deviceId, {
      action: "start_job",
      job_id: jobId,
      ttl_ms: 60_000,
    });
    const commandId = command.command_id as string;
    await client.nextCommand();
    client.result(commandId, "completed");

    const repos = createRepositories(ctx.db);
    await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 1);

    // 不送关闭帧，模拟网络掉线
    client.terminate();

    await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 0);
    const sessions = repos.sessions.list({ device_id: deviceId });
    const session = sessions.items[0];
    assert.equal(session?.status, "aborted");
    assert.equal(repos.jobs.get(jobId)?.status, "completed");
    const row = ctx.db
      .prepare("SELECT end_origin FROM session WHERE session_id = ?")
      .get(session?.session_id) as unknown as { end_origin: string };
    assert.equal(row.end_origin, "offline");
  });

  test("掉线收口后快速重连：待机心跳不重开会话", async () => {
    const deviceId = "ws-reconnect";
    await register(ctx, deviceId);
    const first = await DeviceClient.connect(ctx.wsBase, {
      deviceId,
      deviceCode: codeOf(deviceId),
    });
    first.heartbeat({ state_version: 1, task_state_version: 1 });

    const jobId = randomUUID();
    await createJob(ctx, jobId);
    const command = await issue(ctx, deviceId, {
      action: "start_job",
      job_id: jobId,
      ttl_ms: 60_000,
    });
    await first.nextCommand();
    first.result(command.command_id as string, "completed");

    const repos = createRepositories(ctx.db);
    await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 1);
    await first.close();
    await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 0);

    const again = await DeviceClient.connect(ctx.wsBase, {
      deviceId,
      deviceCode: codeOf(deviceId),
    });
    try {
      again.heartbeat({ state_version: 2, task_state_version: 2, task_state: "idle" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(repos.sessions.countActiveByJob(jobId), 0);
      assert.equal(repos.sessions.list({ device_id: deviceId }).items.length, 1);
    } finally {
      await again.close();
    }
  });

  test("summary 写入 aborted 会话评分并回 summary_ack", async () => {
    const deviceId = "ws-summary";
    const { jobId, session, repos } = await seedSummarySession(ctx, deviceId, {
      end: "aborted",
    });
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId,
      deviceCode: codeOf(deviceId),
    });
    try {
      const idempotencyKey = randomUUID();
      const ack = await sendSummary(client, jobId, 86.5, idempotencyKey);
      assert.equal(ack.type, "summary_ack");
      assert.equal(ack.job_id, jobId);
      assert.equal(ack.idempotency_key, idempotencyKey);
      assert.equal(ack.session_id, session.session_id);
      assert.equal(ack.total_score, 86.5);
      assert.equal(ack.score_version, 2);
      assert.equal(typeof ack.received_at, "string");

      const report = repos.evaluations.get(session.session_id);
      assert.equal(report?.total_score, 86.5);
      assert.equal(report?.score_status, "scored");
      assert.deepEqual(report?.operations, []);

      const stored = repos.sessions.get(session.session_id);
      assert.equal(stored?.score.value, 86.5);
      assert.equal(stored?.score.status, "final");
      assert.equal(stored?.score.score_version, 2);

      const audits = repos.audit
        .list(20)
        .filter((entry) => entry.action === "evaluation.summary");
      assert.equal(audits.length, 1);
      assert.equal(audits[0]?.target_id, session.session_id);
    } finally {
      await client.close();
    }
  });

  test("summary 同键同体重放、同键不同体冲突、新键重算", async () => {
    const deviceId = "ws-summary-idem";
    const { jobId, session, repos } = await seedSummarySession(ctx, deviceId, {
      end: "ended",
    });
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId,
      deviceCode: codeOf(deviceId),
    });
    try {
      const idempotencyKey = randomUUID();
      const first = await sendSummary(client, jobId, 86.5, idempotencyKey);
      const replay = await sendSummary(client, jobId, 86.5, idempotencyKey);
      assert.deepEqual(replay, first);
      assert.equal(repos.evaluations.latestVersion(session.session_id), 2);

      const conflict = await sendSummary(client, jobId, 80, idempotencyKey);
      assert.equal(conflict.type, "error");
      assert.equal(conflict.code, "CONFLICT");

      const recalculated = await sendSummary(client, jobId, 87, randomUUID());
      assert.equal(recalculated.type, "summary_ack");
      assert.equal(recalculated.score_version, 3);
      assert.equal(repos.evaluations.latestVersion(session.session_id), 3);
      assert.equal(repos.sessions.get(session.session_id)?.score.value, 87);
    } finally {
      await client.close();
    }
  });

  test("summary 无会话、作业不存在、分数非法分别报错", async () => {
    const deviceId = "ws-summary-errors";
    await register(ctx, deviceId);
    const jobId = randomUUID();
    await createJob(ctx, jobId);
    const client = await DeviceClient.connect(ctx.wsBase, {
      deviceId,
      deviceCode: codeOf(deviceId),
    });
    try {
      const noSession = await sendSummary(client, jobId, 90, randomUUID());
      assert.equal(noSession.type, "error");
      assert.equal(noSession.code, "CONFLICT");
      assert.deepEqual(noSession.details, { reason: "no_session" });

      const missingJob = await sendSummary(client, randomUUID(), 90, randomUUID());
      assert.equal(missingJob.type, "error");
      assert.equal(missingJob.code, "NOT_FOUND");

      const badScore = await sendSummary(client, jobId, 101, randomUUID());
      assert.equal(badScore.type, "error");
      assert.equal(badScore.code, "INVALID_ARGUMENT");
    } finally {
      await client.close();
    }
  });

  test("summary 重连后用同键重发仍返回首次回执", async () => {
    const deviceId = "ws-summary-reconnect";
    const { jobId, session, repos } = await seedSummarySession(ctx, deviceId, {
      end: "aborted",
    });
    const idempotencyKey = randomUUID();

    const first = await DeviceClient.connect(ctx.wsBase, {
      deviceId,
      deviceCode: codeOf(deviceId),
    });
    const original = await sendSummary(first, jobId, 75.5, idempotencyKey);
    await first.close();

    const again = await DeviceClient.connect(ctx.wsBase, {
      deviceId,
      deviceCode: codeOf(deviceId),
    });
    try {
      const replay = await sendSummary(again, jobId, 75.5, idempotencyKey);
      assert.deepEqual(replay, original);
      assert.equal(repos.evaluations.latestVersion(session.session_id), 2);
      assert.equal(repos.sessions.get(session.session_id)?.score.score_version, 2);
    } finally {
      await again.close();
    }
  });
});
