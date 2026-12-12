import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { mockJob } from "../src/contracts/mock.ts";
import { migrate, openDatabase } from "../src/db/index.ts";
import type { Db } from "../src/db/open.ts";
import { createRepositories } from "../src/repos/index.ts";
import { createHelmetServer, type HelmetServer } from "../src/server/index.ts";
import { reconcileDerivedState } from "../src/server/session-derive.ts";
import { DeviceClient } from "./helpers/device-client.ts";

const migrationsDir = join(import.meta.dirname, "../src/db/migrations");

interface TestServer {
  db: Db;
  app: HelmetServer;
  baseUrl: string;
  wsBase: string;
  uploadDir: string;
}

async function startServer(): Promise<TestServer> {
  const db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  const uploadDir = await mkdtemp(join(tmpdir(), "helmet-hub-derive-"));
  const app = createHelmetServer({
    db,
    uploadDir,
    requireAuth: false,
    logger: () => {},
    offlineTimeoutMs: 50,
    sessionOfflineGraceMs: 50,
    heartbeatIntervalMs: 60_000,
    commandSweepIntervalMs: 60_000,
  });
  const address = await app.listen(0, "127.0.0.1");
  return {
    db,
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
    uploadDir,
  };
}

async function stopServer(ctx: TestServer): Promise<void> {
  await ctx.app.close();
  ctx.db.close();
  await rm(ctx.uploadDir, { recursive: true, force: true });
}

async function call(baseUrl: string, path: string) {
  const res = await fetch(`${baseUrl}${path}`);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data: body.data as Record<string, unknown> | undefined };
}

async function post(baseUrl: string, path: string, payload: unknown, headers: Record<string, string>) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data: body.data as Record<string, unknown> | undefined };
}

function codeOf(deviceId: string): string {
  return `CODE-${deviceId.toUpperCase()}`;
}

const seeded = new Set<string>();

function seedCode(ctx: TestServer, deviceId: string): void {
  const key = `${ctx.baseUrl}:${deviceId}`;
  if (seeded.has(key)) return;
  createRepositories(ctx.db).devices.registerDeviceCode(codeOf(deviceId));
  seeded.add(key);
}

async function registerDevice(ctx: TestServer, deviceId: string): Promise<void> {
  seedCode(ctx, deviceId);
  const res = await post(
    ctx.baseUrl,
    "/api/devices/register",
    { device_id: deviceId, model: "sim", firmware_version: "0.1.0" },
    { "content-type": "application/json", "x-device-code": codeOf(deviceId) },
  );
  assert.equal(res.status, 201);
}

async function connect(ctx: TestServer, deviceId: string): Promise<DeviceClient> {
  return DeviceClient.connect(ctx.wsBase, {
    deviceId,
    deviceCode: codeOf(deviceId),
  });
}

async function createJob(baseUrl: string, jobId: string): Promise<void> {
  const res = await post(
    baseUrl,
    "/api/jobs",
    {
      ...structuredClone(mockJob),
      job_id: jobId,
      attachment_ids: [],
      status: "dispatched",
    },
    { "content-type": "application/json", "idempotency-key": randomUUID() },
  );
  assert.equal(res.status, 201);
}

async function issue(
  baseUrl: string,
  deviceId: string,
  action: string,
  jobId: string | null,
  ttlMs = 60_000,
): Promise<string> {
  const res = await post(
    baseUrl,
    "/api/commands",
    {
      device_id: deviceId,
      action,
      expected_state_version: 1,
      job_id: jobId,
      ttl_ms: ttlMs,
    },
    { "content-type": "application/json", "idempotency-key": randomUUID() },
  );
  assert.equal(res.status, 201);
  return (res.data as { command_id: string }).command_id;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error("等待条件超时");
}

describe("会话与任务状态派生", () => {
  let ctx: TestServer;

  before(async () => {
    ctx = await startServer();
  });

  after(async () => {
    await stopServer(ctx);
  });

  test("start_job 回执建会话，end_job 回执结束会话并完成任务", async () => {
    const deviceId = "derive-main";
    const jobId = "job-derive-main";
    await registerDevice(ctx, deviceId);
    const client = await connect(ctx, deviceId);
    try {
      client.heartbeat({ state_version: 1, task_state: "idle" });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus(deviceId) !== null);
      await createJob(ctx.baseUrl, jobId);

      const startId = await issue(ctx.baseUrl, deviceId, "start_job", jobId);
      const startCommand = await client.nextCommand();
      assert.equal(startCommand.command_id, startId);
      client.result(startId, "completed");
      await waitUntil(() => repos.jobs.get(jobId)?.status === "running");

      const sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
      const items = (sessions.data as { items: Record<string, unknown>[] }).items;
      assert.equal(items.length, 1);
      const sessionId = items[0]?.session_id as string;
      assert.equal(items[0]?.status, "active");
      assert.equal(items[0]?.ended_at, null);
      const score = items[0]?.score as Record<string, unknown>;
      assert.equal(score.status, "unavailable");
      assert.equal(score.value, null);

      const row = ctx.db
        .prepare("SELECT start_origin, start_command_id FROM session WHERE session_id = ?")
        .get(sessionId) as unknown as { start_origin: string; start_command_id: string };
      assert.equal(row.start_origin, "command");
      assert.equal(row.start_command_id, startId);

      const endId = await issue(ctx.baseUrl, deviceId, "end_job", jobId);
      const endCommand = await client.nextCommand();
      assert.equal(endCommand.command_id, endId);
      client.result(endId, "completed");
      await waitUntil(() => repos.jobs.get(jobId)?.status === "completed");

      // 任务结束后设备即使仍自报录制，也按在线展示
      const idleDevice = await call(ctx.baseUrl, `/api/devices/${deviceId}`);
      assert.equal(
        (idleDevice.data?.runtime as Record<string, unknown>).state,
        "online",
      );

      const ended = await call(ctx.baseUrl, `/api/sessions/${sessionId}`);
      assert.equal(ended.data?.status, "ended");
      assert.equal(typeof ended.data?.ended_at, "string");
      const endRow = ctx.db
        .prepare("SELECT end_origin, end_command_id FROM session WHERE session_id = ?")
        .get(sessionId) as unknown as { end_origin: string; end_command_id: string };
      assert.equal(endRow.end_origin, "command");
      assert.equal(endRow.end_command_id, endId);
    } finally {
      await client.close();
    }
  });

  test("回执丢失时由心跳补建会话，心跳回到 idle 后收尾", async () => {
    const deviceId = "derive-heartbeat";
    const jobId = "job-derive-heartbeat";
    await registerDevice(ctx, deviceId);
    const client = await connect(ctx, deviceId);
    try {
      client.heartbeat({ state_version: 1, task_state: "idle" });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus(deviceId) !== null);
      await createJob(ctx.baseUrl, jobId);
      // 指令只下发、不回执：模拟设备已开始但回执丢失
      await issue(ctx.baseUrl, deviceId, "start_job", jobId);

      client.heartbeat({ state_version: 2, task_state_version: 2, task_state: "recording" });
      await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 1);

      const activeRuntime = await call(ctx.baseUrl, `/api/devices/${deviceId}`);
      assert.equal(
        (activeRuntime.data?.runtime as Record<string, unknown>).state,
        "running",
      );

      let sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
      let items = (sessions.data as { items: Record<string, unknown>[] }).items;
      assert.equal(items.length, 1);
      assert.equal(items[0]?.status, "active");
      const sessionId = items[0]?.session_id as string;
      const startRow = ctx.db
        .prepare("SELECT start_origin FROM session WHERE session_id = ?")
        .get(sessionId) as unknown as { start_origin: string };
      assert.equal(startRow.start_origin, "heartbeat");

      client.heartbeat({ state_version: 3, task_state_version: 3, task_state: "idle" });
      await waitUntil(() => repos.jobs.get(jobId)?.status === "completed");

      sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
      items = (sessions.data as { items: Record<string, unknown>[] }).items;
      assert.equal(items[0]?.status, "ended");
      const endRow = ctx.db
        .prepare("SELECT end_origin FROM session WHERE session_id = ?")
        .get(sessionId) as unknown as { end_origin: string };
      assert.equal(endRow.end_origin, "heartbeat");
    } finally {
      await client.close();
    }
  });

  test("设备离线超过宽限：会话按最后心跳结束，任务完成", async () => {
    const deviceId = "derive-offline";
    const jobId = "job-derive-offline";
    await registerDevice(ctx, deviceId);
    const client = await connect(ctx, deviceId);
    try {
      client.heartbeat({ state_version: 1, task_state: "idle" });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus(deviceId) !== null);
      await createJob(ctx.baseUrl, jobId);
      const startId = await issue(ctx.baseUrl, deviceId, "start_job", jobId);
      await client.nextCommand();
      client.result(startId, "completed");
      await waitUntil(() => repos.sessions.countActiveByJob(jobId) === 1);

      await sleep(120);
      ctx.app.sweeper.run();

      const sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
      const items = (sessions.data as { items: Record<string, unknown>[] }).items;
      assert.equal(items.length, 1);
      assert.equal(items[0]?.status, "aborted");
      assert.equal(typeof items[0]?.ended_at, "string");
      const endRow = ctx.db
        .prepare("SELECT end_origin FROM session WHERE session_id = ?")
        .get(items[0]?.session_id as string) as unknown as { end_origin: string };
      assert.equal(endRow.end_origin, "offline");

      const done = await call(ctx.baseUrl, `/api/jobs/${jobId}`);
      assert.equal(done.data?.status, "completed");
    } finally {
      await client.close();
    }
  });

  test("开始指令被拒绝：任务不留在 dispatched", async () => {
    const deviceId = "derive-reject";
    const jobId = "job-derive-reject";
    await registerDevice(ctx, deviceId);
    const client = await connect(ctx, deviceId);
    try {
      client.heartbeat({ state_version: 1, task_state: "idle" });
      await waitUntil(() => createRepositories(ctx.db).devices.getStatus(deviceId) !== null);
      await createJob(ctx.baseUrl, jobId);
      const startId = await issue(ctx.baseUrl, deviceId, "start_job", jobId);
      await client.nextCommand();
      client.result(startId, "rejected");

      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.jobs.get(jobId)?.status === "completed");

      const sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
      assert.equal((sessions.data as { items: unknown[] }).items.length, 0);
    } finally {
      await client.close();
    }
  });

  test("开始指令超时：任务同样收尾", async () => {
    const deviceId = "derive-timeout";
    const jobId = "job-derive-timeout";
    await registerDevice(ctx, deviceId);
    const client = await connect(ctx, deviceId);
    try {
      client.heartbeat({ state_version: 1, task_state: "idle" });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus(deviceId) !== null);
      await createJob(ctx.baseUrl, jobId);
      await issue(ctx.baseUrl, deviceId, "start_job", jobId, 1_000);

      await sleep(1_100);
      ctx.app.commandSweeper.run();

      await waitUntil(() => repos.jobs.get(jobId)?.status === "completed");
    } finally {
      await client.close();
    }
  });
});

describe("遗留开放性任务校正", () => {
  function seedStaleJob(db: Db, deviceId: string, jobId: string): void {
    const repos = createRepositories(db);
    const old = new Date(Date.now() - 13 * 60 * 60_000).toISOString();
    repos.devices.register(deviceId, { alias: null, model: "sim", firmwareVersion: "0.1.0" });
    repos.jobs.create({
      ...structuredClone(mockJob),
      job_id: jobId,
      attachment_ids: [],
      status: "dispatched",
    });
    repos.presence.markSeen(deviceId, old);
    repos.presence.markOffline(deviceId, old);
    // 旧代码只落了 completed 回执，没有建会话
    repos.commands.create(
      {
        command_id: `cmd-${deviceId}`,
        device_id: deviceId,
        session_id: null,
        job_id: jobId,
        expected_state_version: 1,
        expected_task_state_version: null,
        action: "start_job",
        issued_at: old,
        expires_at: new Date(Date.parse(old) + 60_000).toISOString(),
        result: { state: "completed", code: null, message: null, finished_at: old },
      },
      { issued_by: "user-demo" },
    );
  }

  test("参与设备离线且无会话：任务补终态", () => {
    const db = openDatabase({ file: ":memory:" });
    migrate(db, migrationsDir);
    seedStaleJob(db, "legacy-offline", "job-legacy-offline");

    const result = reconcileDerivedState(createRepositories(db), {});
    assert.equal(result.jobs_completed, 1);
    assert.equal(createRepositories(db).jobs.get("job-legacy-offline")?.status, "completed");
    db.close();
  });

  test("设备仍在线：不误伤开放性任务", () => {
    const db = openDatabase({ file: ":memory:" });
    migrate(db, migrationsDir);
    seedStaleJob(db, "legacy-online", "job-legacy-online");
    createRepositories(db).presence.markSeen("legacy-online");

    const result = reconcileDerivedState(createRepositories(db), {});
    assert.equal(result.jobs_completed, 0);
    assert.equal(createRepositories(db).jobs.get("job-legacy-online")?.status, "dispatched");
    db.close();
  });
});
