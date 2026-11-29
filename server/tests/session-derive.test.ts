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

const migrationsDir = join(import.meta.dirname, "../src/db/migrations");

interface TestServer {
  db: Db;
  app: HelmetServer;
  baseUrl: string;
  uploadDir: string;
}

async function startServer(): Promise<TestServer> {
  const db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  const uploadDir = await mkdtemp(join(tmpdir(), "helmet-hub-derive-"));
  const app = createHelmetServer({
    db,
    uploadDir,
    logger: () => {},
    offlineTimeoutMs: 50,
    sessionOfflineGraceMs: 50,
    heartbeatIntervalMs: 60_000,
    commandSweepIntervalMs: 60_000,
  });
  const address = await app.listen(0, "127.0.0.1");
  return { db, app, baseUrl: `http://127.0.0.1:${address.port}`, uploadDir };
}

async function stopServer(ctx: TestServer): Promise<void> {
  await ctx.app.close();
  ctx.db.close();
  await rm(ctx.uploadDir, { recursive: true, force: true });
}

function jsonHeaders(): Record<string, string> {
  return { "content-type": "application/json" };
}

async function call(baseUrl: string, path: string) {
  const res = await fetch(`${baseUrl}${path}`);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data: body.data as Record<string, unknown> | undefined };
}

async function post(baseUrl: string, path: string, payload: unknown, headers = jsonHeaders()) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data: body.data as Record<string, unknown> | undefined };
}

async function registerDevice(baseUrl: string, deviceId: string): Promise<void> {
  const res = await post(baseUrl, "/api/devices/register", {
    device_id: deviceId,
    model: "sim",
    firmware_version: "0.1.0",
  });
  assert.equal(res.status, 201);
}

async function heartbeat(
  baseUrl: string,
  deviceId: string,
  stateVersion: number,
  taskState: string,
): Promise<void> {
  const res = await post(baseUrl, `/api/devices/${deviceId}/heartbeat`, {
    battery_pct: 90,
    wifi: { connected: true, ssid: "test", rssi_dbm: -40 },
    hub_reachable: true,
    cloud_reachable: false,
    task_state: taskState,
    storage_free_bytes: 1024,
    state_version: stateVersion,
  });
  assert.equal(res.status, 200);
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
    { ...jsonHeaders(), "idempotency-key": randomUUID() },
  );
  assert.equal(res.status, 201);
}

async function issue(
  baseUrl: string,
  deviceId: string,
  expectedVersion: number,
  action: string,
  jobId: string | null,
): Promise<string> {
  const res = await post(
    baseUrl,
    "/api/commands",
    {
      device_id: deviceId,
      action,
      expected_state_version: expectedVersion,
      job_id: jobId,
      ttl_ms: 60_000,
    },
    { ...jsonHeaders(), "idempotency-key": randomUUID() },
  );
  assert.equal(res.status, 201);
  return (res.data as { command_id: string }).command_id;
}

async function ack(
  baseUrl: string,
  commandId: string,
  deviceId: string,
  state = "completed",
): Promise<void> {
  const res = await post(baseUrl, `/api/commands/${commandId}/result`, {
    device_id: deviceId,
    state,
  });
  assert.equal(res.status, 200);
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    await registerDevice(ctx.baseUrl, deviceId);
    await heartbeat(ctx.baseUrl, deviceId, 1, "idle");
    await createJob(ctx.baseUrl, jobId);

    const startId = await issue(ctx.baseUrl, deviceId, 1, "start_job", jobId);
    await ack(ctx.baseUrl, startId, deviceId);

    const running = await call(ctx.baseUrl, `/api/jobs/${jobId}`);
    assert.equal(running.data?.status, "running");

    const sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
    const items = (sessions.data as { items: Record<string, unknown>[] }).items;
    assert.equal(items.length, 1);
    const sessionId = items[0]?.session_id as string;
    assert.equal(items[0]?.status, "active");
    assert.equal(items[0]?.ended_at, null);
    assert.equal(items[0]?.clock_quality, "unsynced");
    const score = items[0]?.score as Record<string, unknown>;
    assert.equal(score.status, "unavailable");
    assert.equal(score.value, null);

    const row = ctx.db
      .prepare("SELECT start_origin, start_command_id FROM session WHERE session_id = ?")
      .get(sessionId) as unknown as { start_origin: string; start_command_id: string };
    assert.equal(row.start_origin, "command");
    assert.equal(row.start_command_id, startId);

    const endId = await issue(ctx.baseUrl, deviceId, 1, "end_job", jobId);
    await ack(ctx.baseUrl, endId, deviceId);

    const done = await call(ctx.baseUrl, `/api/jobs/${jobId}`);
    assert.equal(done.data?.status, "completed");

    const ended = await call(ctx.baseUrl, `/api/sessions/${sessionId}`);
    assert.equal(ended.data?.status, "ended");
    assert.equal(typeof ended.data?.ended_at, "string");
    const endRow = ctx.db
      .prepare("SELECT end_origin, end_command_id FROM session WHERE session_id = ?")
      .get(sessionId) as unknown as { end_origin: string; end_command_id: string };
    assert.equal(endRow.end_origin, "command");
    assert.equal(endRow.end_command_id, endId);
  });

  test("回执丢失时由心跳补建会话，心跳回到 idle 后收尾", async () => {
    const deviceId = "derive-heartbeat";
    const jobId = "job-derive-heartbeat";
    await registerDevice(ctx.baseUrl, deviceId);
    await heartbeat(ctx.baseUrl, deviceId, 1, "idle");
    await createJob(ctx.baseUrl, jobId);
    // 指令只下发、不回执：模拟设备已开始但回执丢失
    await issue(ctx.baseUrl, deviceId, 1, "start_job", jobId);

    await heartbeat(ctx.baseUrl, deviceId, 2, "recording");

    let sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
    let items = (sessions.data as { items: Record<string, unknown>[] }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.status, "active");
    const sessionId = items[0]?.session_id as string;
    const startRow = ctx.db
      .prepare("SELECT start_origin FROM session WHERE session_id = ?")
      .get(sessionId) as unknown as { start_origin: string };
    assert.equal(startRow.start_origin, "heartbeat");

    const running = await call(ctx.baseUrl, `/api/jobs/${jobId}`);
    assert.equal(running.data?.status, "running");

    await heartbeat(ctx.baseUrl, deviceId, 3, "idle");

    sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
    items = (sessions.data as { items: Record<string, unknown>[] }).items;
    assert.equal(items[0]?.status, "ended");
    const endRow = ctx.db
      .prepare("SELECT end_origin FROM session WHERE session_id = ?")
      .get(sessionId) as unknown as { end_origin: string };
    assert.equal(endRow.end_origin, "heartbeat");

    const done = await call(ctx.baseUrl, `/api/jobs/${jobId}`);
    assert.equal(done.data?.status, "completed");
  });

  test("设备离线超过宽限：会话按最后心跳结束，任务完成", async () => {
    const deviceId = "derive-offline";
    const jobId = "job-derive-offline";
    await registerDevice(ctx.baseUrl, deviceId);
    await heartbeat(ctx.baseUrl, deviceId, 1, "idle");
    await createJob(ctx.baseUrl, jobId);
    const startId = await issue(ctx.baseUrl, deviceId, 1, "start_job", jobId);
    await ack(ctx.baseUrl, startId, deviceId);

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
  });

  test("开始指令被拒绝：任务不留在 dispatched", async () => {
    const deviceId = "derive-reject";
    const jobId = "job-derive-reject";
    await registerDevice(ctx.baseUrl, deviceId);
    await heartbeat(ctx.baseUrl, deviceId, 1, "idle");
    await createJob(ctx.baseUrl, jobId);
    const startId = await issue(ctx.baseUrl, deviceId, 1, "start_job", jobId);
    await ack(ctx.baseUrl, startId, deviceId, "rejected");

    const job = await call(ctx.baseUrl, `/api/jobs/${jobId}`);
    assert.equal(job.data?.status, "completed");

    const sessions = await call(ctx.baseUrl, `/api/sessions?device_id=${deviceId}`);
    assert.equal((sessions.data as { items: unknown[] }).items.length, 0);
  });

  test("开始指令超时：任务同样收尾", async () => {
    const deviceId = "derive-timeout";
    const jobId = "job-derive-timeout";
    await registerDevice(ctx.baseUrl, deviceId);
    await heartbeat(ctx.baseUrl, deviceId, 1, "idle");
    await createJob(ctx.baseUrl, jobId);
    const res = await post(
      ctx.baseUrl,
      "/api/commands",
      {
        device_id: deviceId,
        action: "start_job",
        expected_state_version: 1,
        job_id: jobId,
        ttl_ms: 1_000,
      },
      { ...jsonHeaders(), "idempotency-key": randomUUID() },
    );
    assert.equal(res.status, 201);

    await sleep(1_100);
    ctx.app.commandSweeper.run();

    const job = await call(ctx.baseUrl, `/api/jobs/${jobId}`);
    assert.equal(job.data?.status, "completed");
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
