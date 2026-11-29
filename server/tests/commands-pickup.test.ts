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

const migrationsDir = join(import.meta.dirname, "../src/db/migrations");
const DEVICE_TOKEN = "dev-secret";

let db: Db;
let app: HelmetServer;
let baseUrl: string;
let uploadDir: string;

before(async () => {
  db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  uploadDir = await mkdtemp(join(tmpdir(), "helmet-hub-pickup-"));
  app = createHelmetServer({
    db,
    uploadDir,
    logger: () => {},
    deviceToken: DEVICE_TOKEN,
    commandSweepIntervalMs: 60_000,
  });
  const address = await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await app.close();
  db.close();
  await rm(uploadDir, { recursive: true, force: true });
});

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { "content-type": "application/json", ...extra };
}

function deviceHeaders(token = DEVICE_TOKEN): Record<string, string> {
  return headers({ "x-device-token": token });
}

async function registerDevice(deviceId: string): Promise<void> {
  const res = await fetch(`${baseUrl}/api/devices/register`, {
    method: "POST",
    headers: deviceHeaders(),
    body: JSON.stringify({ device_id: deviceId, model: "sim", firmware_version: "0.1.0" }),
  });
  assert.equal(res.status, 201);
}

async function heartbeat(deviceId: string, stateVersion: number, taskState = "idle"): Promise<void> {
  const res = await fetch(`${baseUrl}/api/devices/${deviceId}/heartbeat`, {
    method: "POST",
    headers: deviceHeaders(),
    body: JSON.stringify({
      battery_pct: 90,
      wifi: { connected: true, ssid: "test", rssi_dbm: -40 },
      hub_reachable: true,
      cloud_reachable: false,
      task_state: taskState,
      storage_free_bytes: 1024,
      state_version: stateVersion,
    }),
  });
  assert.equal(res.status, 200);
}

interface PickupBody {
  server_time: string;
  commands: Array<{
    command_id: string;
    device_id: string;
    job_id: string | null;
    result: { state: string };
    job: {
      job_id: string;
      farm_name: string;
      house_name: string;
      batch_id: string;
      scenario: string;
      owner_name: string;
      dispatched_at: string;
    } | null;
  }>;
}

async function pickup(deviceId: string, query = "", token = DEVICE_TOKEN) {
  const res = await fetch(`${baseUrl}/api/devices/${deviceId}/commands${query}`, {
    headers: deviceHeaders(token),
  });
  const body = (await res.json()) as { data?: PickupBody; code?: string; message?: string };
  return { status: res.status, body };
}

async function createJob(jobId: string): Promise<void> {
  const payload = { ...structuredClone(mockJob), job_id: jobId, attachment_ids: [] };
  const res = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: headers({ "idempotency-key": randomUUID() }),
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as { message?: string };
  assert.equal(res.status, 201, body.message);
}

async function issueCommand(
  deviceId: string,
  stateVersion: number,
  options: { action?: string; jobId?: string | null; ttlMs?: number } = {},
) {
  const res = await fetch(`${baseUrl}/api/commands`, {
    method: "POST",
    headers: headers({ "idempotency-key": randomUUID() }),
    body: JSON.stringify({
      device_id: deviceId,
      action: options.action ?? "start_job",
      expected_state_version: stateVersion,
      job_id: options.jobId === undefined ? null : options.jobId,
      ttl_ms: options.ttlMs ?? 60_000,
    }),
  });
  const body = (await res.json()) as { data?: { command_id: string }; code?: string };
  return { status: res.status, body };
}

describe("设备取指令", () => {
  test("返回待执行指令与任务快照，重复领取不改状态", async () => {
    await registerDevice("pickup-a");
    await heartbeat("pickup-a", 1);
    await createJob("job-pickup-a");

    const issued = await issueCommand("pickup-a", 1, { jobId: "job-pickup-a" });
    assert.equal(issued.status, 201);

    const first = await pickup("pickup-a", "?wait=0");
    assert.equal(first.status, 200);
    const commands = first.body.data?.commands ?? [];
    assert.equal(commands.length, 1);
    const command = commands[0];
    assert.ok(command);
    assert.equal(command.command_id, issued.body.data?.command_id);
    assert.equal(command.job_id, "job-pickup-a");
    assert.equal(command.result.state, "accepted");
    assert.equal(command.job?.job_id, "job-pickup-a");
    assert.equal(command.job?.farm_name, mockJob.location.farm_name);
    assert.equal(command.job?.house_name, mockJob.location.house_name);
    assert.equal(command.job?.batch_id, mockJob.batch_id);
    assert.equal(command.job?.scenario, mockJob.scenario);
    assert.equal(command.job?.owner_name, mockJob.owner_name);
    assert.equal(typeof first.body.data?.server_time, "string");

    const again = await pickup("pickup-a", "?wait=0");
    assert.equal(again.body.data?.commands.length, 1);
    assert.equal(again.body.data?.commands[0]?.result.state, "accepted");
  });

  test("设备令牌无效返回 401", async () => {
    const denied = await pickup("pickup-a", "?wait=0", "wrong-token");
    assert.equal(denied.status, 401);
  });

  test("未注册设备返回 404", async () => {
    const missing = await pickup("pickup-missing", "?wait=0");
    assert.equal(missing.status, 404);
  });

  test("长轮询在指令落库时立即返回", async () => {
    await registerDevice("pickup-wait");
    await heartbeat("pickup-wait", 1);

    const startedAt = Date.now();
    const waiting = pickup("pickup-wait", "?wait=10");
    await new Promise((resolve) => setTimeout(resolve, 150));

    const issued = await issueCommand("pickup-wait", 1, { jobId: null });
    assert.equal(issued.status, 201);

    const result = await waiting;
    const elapsed = Date.now() - startedAt;
    assert.equal(result.status, 200);
    assert.equal(result.body.data?.commands.length, 1);
    assert.equal(result.body.data?.commands[0]?.command_id, issued.body.data?.command_id);
    assert.ok(elapsed < 3_000, `长轮询应及时返回，实际 ${elapsed}ms`);
  });

  test("回执完成或已过期的指令不再返回", async () => {
    await registerDevice("pickup-done");
    await heartbeat("pickup-done", 1);
    const issued = await issueCommand("pickup-done", 1, { action: "snapshot" });
    assert.equal(issued.status, 201);

    const ack = await fetch(`${baseUrl}/api/commands/${issued.body.data?.command_id}/result`, {
      method: "POST",
      headers: deviceHeaders(),
      body: JSON.stringify({ state: "completed", device_id: "pickup-done" }),
    });
    assert.equal(ack.status, 200);

    const done = await pickup("pickup-done", "?wait=0");
    assert.equal(done.body.data?.commands.length, 0);

    const now = Date.now();
    createRepositories(db).commands.create({
      command_id: "cmd-pickup-expired",
      device_id: "pickup-done",
      session_id: null,
      job_id: null,
      expected_state_version: 1,
      action: "reboot",
      issued_at: new Date(now - 3_000).toISOString(),
      expires_at: new Date(now - 1_000).toISOString(),
      result: { state: "accepted", code: null, message: null, finished_at: null },
    });
    const expired = await pickup("pickup-done", "?wait=0");
    assert.equal(expired.body.data?.commands.length, 0);
  });

  test("不带 job_id 的指令快照为 null", async () => {
    const issued = await issueCommand("pickup-done", 1, { action: "sync_time" });
    assert.equal(issued.status, 201);
    const result = await pickup("pickup-done", "?wait=0");
    const command = result.body.data?.commands[0];
    assert.equal(command?.job_id, null);
    assert.equal(command?.job, null);
  });

  test("下发时引用不存在的任务返回 404", async () => {
    const issued = await issueCommand("pickup-wait", 1, { jobId: "job-missing" });
    assert.equal(issued.status, 404);
  });
});

describe("手机模拟页", () => {
  test("GET /device 返回模拟器页面", async () => {
    const res = await fetch(`${baseUrl}/device`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.match(html, /设备模拟器/);
    assert.match(html, /\/commands\?wait=25/);
  });
});
