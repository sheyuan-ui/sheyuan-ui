import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { migrate, openDatabase } from "../src/db/index.ts";
import type { Db } from "../src/db/open.ts";
import { createRepositories } from "../src/repos/index.ts";
import { createHelmetServer, type HelmetServer } from "../src/server/index.ts";
import { DeviceClient } from "./helpers/device-client.ts";

const migrationsDir = join(import.meta.dirname, "../src/db/migrations");

let db: Db;
let app: HelmetServer;
let baseUrl: string;
let wsBase: string;
let uploadDir: string;

function codeOf(deviceId: string): string {
  return `CODE-${deviceId.toUpperCase()}`;
}

async function registerDevice(deviceId: string): Promise<void> {
  createRepositories(db).devices.registerDeviceCode(codeOf(deviceId));
  const res = await fetch(`${baseUrl}/api/devices/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-device-code": codeOf(deviceId) },
    body: JSON.stringify({ device_id: deviceId, model: "sim", firmware_version: "0.1.0" }),
  });
  assert.equal(res.status, 201);
}

async function connect(deviceId: string): Promise<DeviceClient> {
  const client = await DeviceClient.connect(wsBase, {
    deviceId,
    deviceCode: codeOf(deviceId),
  });
  client.heartbeat({ state_version: 1, task_state_version: 1 });
  return client;
}

async function issue(
  deviceId: string,
  options: {
    action?: string;
    jobId?: string | null;
    ttlMs?: number;
    stateVersion?: number;
    taskVersion?: number | null;
  } = {},
) {
  const res = await fetch(`${baseUrl}/api/commands`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({
      device_id: deviceId,
      action: options.action ?? "start_job",
      expected_state_version: options.stateVersion ?? 1,
      ...(options.taskVersion === undefined
        ? {}
        : { expected_task_state_version: options.taskVersion }),
      job_id: options.jobId === undefined ? null : options.jobId,
      ttl_ms: options.ttlMs ?? 60_000,
    }),
  });
  const body = (await res.json()) as {
    data?: { command_id: string };
    code?: string;
    details?: Record<string, string>;
  };
  return { status: res.status, body };
}

async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等待条件超时");
}

before(async () => {
  db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  uploadDir = await mkdtemp(join(tmpdir(), "helmet-hub-pickup-"));
  app = createHelmetServer({
    db,
    uploadDir,
    requireAuth: false,
    logger: () => {},
    commandSweepIntervalMs: 60_000,
  });
  const address = await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${address.port}`;
  wsBase = `ws://127.0.0.1:${address.port}`;
});

after(async () => {
  await app.close();
  db.close();
  await rm(uploadDir, { recursive: true, force: true });
});

describe("设备取指令（WebSocket 推送）", () => {
  test("电量变化抬高 state_version 但任务版本不变：仍可下发", async () => {
    await registerDevice("pickup-drift");
    const client = await connect("pickup-drift");
    try {
      // 电量变化只抬全量版本：state_version 1 → 2，task_state_version 保持 1
      client.heartbeat({ state_version: 2, task_state_version: 1, battery_pct: 42 });
      const repos = createRepositories(db);
      await waitUntil(() => repos.devices.getStatus("pickup-drift")?.state_version === 2);

      // 前端手里是旧的全量版本 1，但任务版本未变，应当放行
      const allowed = await issue("pickup-drift", {
        action: "snapshot",
        stateVersion: 1,
        taskVersion: 1,
      });
      assert.equal(allowed.status, 201);
      const command = await client.nextCommand();
      assert.equal(command.command_id, allowed.body.data?.command_id);
      assert.equal(command.expected_task_state_version, 1);

      // 任务版本对不上：409
      const stale = await issue("pickup-drift", {
        action: "snapshot",
        stateVersion: 2,
        taskVersion: 0,
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, "CONFLICT");
      assert.equal(stale.body.details?.current_task_state_version, "1");
    } finally {
      await client.close();
    }
  });

  test("已过期的指令不会被推送", async () => {
    await registerDevice("pickup-expired");
    const client = await connect("pickup-expired");
    try {
      const now = Date.now();
      createRepositories(db).commands.create({
        command_id: "cmd-pickup-expired",
        device_id: "pickup-expired",
        session_id: null,
        job_id: null,
        expected_state_version: 1,
        expected_task_state_version: null,
        action: "reboot",
        issued_at: new Date(now - 3_000).toISOString(),
        expires_at: new Date(now - 1_000).toISOString(),
        result: { state: "accepted", code: null, message: null, finished_at: null },
      });
      await client.expectNone((message) => message.type === "command", 200);
    } finally {
      await client.close();
    }
  });

  test("已回执的指令重连后不再推送", async () => {
    await registerDevice("pickup-done");
    const first = await connect("pickup-done");
    const issued = await issue("pickup-done", { action: "snapshot" });
    assert.equal(issued.status, 201);
    const commandId = issued.body.data?.command_id as string;
    const pushed = await first.nextCommand();
    assert.equal(pushed.command_id, commandId);

    first.result(commandId, "completed");
    const repos = createRepositories(db);
    const deadline = Date.now() + 2_000;
    while (repos.commands.get(commandId)?.result.state !== "completed" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(repos.commands.get(commandId)?.result.state, "completed");
    await first.close();

    const again = await connect("pickup-done");
    try {
      await again.expectNone((message) => message.type === "command", 200);
    } finally {
      await again.close();
    }
  });

  test("不带 job_id 的指令快照为 null", async () => {
    await registerDevice("pickup-snap");
    const client = await connect("pickup-snap");
    try {
      const issued = await issue("pickup-snap", { action: "sync_time" });
      assert.equal(issued.status, 201);
      const command = await client.nextCommand();
      assert.equal(command.job_id, null);
      assert.equal(command.job, null);
    } finally {
      await client.close();
    }
  });

  test("下发时引用不存在的任务返回 404", async () => {
    await registerDevice("pickup-missing");
    const client = await connect("pickup-missing");
    try {
      const issued = await issue("pickup-missing", { jobId: "job-missing" });
      assert.equal(issued.status, 404);
    } finally {
      await client.close();
    }
  });
});

describe("手机模拟页", () => {
  test("GET /device 返回模拟器页面", async () => {
    const res = await fetch(`${baseUrl}/device`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const html = await res.text();
    assert.match(html, /设备模拟器/);
    assert.match(html, /new WebSocket\(/);
    assert.match(html, /\/device/);
  });
});
