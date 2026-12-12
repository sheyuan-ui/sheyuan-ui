import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { WebSocket, type RawData } from "ws";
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
}

async function startServer(
  options: { requireAuth?: boolean } = {},
): Promise<TestServer> {
  const db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  const app = createHelmetServer({
    db,
    uploadDir: join(import.meta.dirname, "../data/test-uploads"),
    requireAuth: options.requireAuth ?? false,
    offlineTimeoutMs: 300,
    // 定时器不自动触发，测试手动调用 sweeper.run()，避免用例之间互相干扰
    heartbeatIntervalMs: 60_000,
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

const seeded = new Set<string>();

function seedCode(ctx: TestServer, deviceId: string): void {
  const key = `${ctx.baseUrl}:${deviceId}`;
  if (seeded.has(key)) return;
  createRepositories(ctx.db).devices.registerDeviceCode(codeOf(deviceId));
  seeded.add(key);
}

function postJson(
  baseUrl: string,
  path: string,
  payload: unknown,
  headers: Record<string, string> = {},
) {
  return call(baseUrl, path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
}

async function call(baseUrl: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`${baseUrl}${path}`, init);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body, data: body.data as Record<string, unknown> | undefined };
}

async function registerDevice(ctx: TestServer, deviceId: string, alias?: string) {
  seedCode(ctx, deviceId);
  return postJson(
    ctx.baseUrl,
    "/api/devices/register",
    {
      device_id: deviceId,
      ...(alias === undefined ? {} : { alias }),
      model: "SY-Helmet Edge",
      firmware_version: "v1.4.2",
    },
    { "x-device-code": codeOf(deviceId) },
  );
}

async function connect(ctx: TestServer, deviceId: string): Promise<DeviceClient> {
  return DeviceClient.connect(ctx.wsBase, {
    deviceId,
    deviceCode: codeOf(deviceId),
    model: "SY-Helmet Edge",
    firmwareVersion: "v1.4.2",
  });
}

function openBrowser(ctx: TestServer): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${ctx.wsBase}/ws?topics=device.status`);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

function waitForPresence(
  socket: WebSocket,
  deviceId: string,
  online: boolean,
): Promise<Message> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error(`等待 ${deviceId} 在场状态消息超时`));
    }, 3_000);
    function onMessage(raw: RawData): void {
      const message = JSON.parse(raw.toString()) as Message;
      if (message.topic !== "device.status") return;
      const data = message.data as Message;
      if (data.device_id !== deviceId || data.online !== online) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(data);
    }
    socket.on("message", onMessage);
  });
}

function sleep(ms: number): Promise<void> {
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

describe("T05 设备注册与心跳", () => {
  let ctx: TestServer;

  before(async () => {
    ctx = await startServer();
  });

  after(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  test("带码注册新设备：201，自动绑定设备码并配对", async () => {
    const res = await registerDevice(ctx, "edge-01");
    assert.equal(res.status, 201);
    assert.equal(res.data?.device_id, "edge-01");
    assert.equal(res.data?.pair_status, "paired");
    assert.equal(res.data?.model, "SY-Helmet Edge");
    assert.equal(res.data?.heartbeat_interval_ms, 60_000);
    assert.equal(res.data?.offline_timeout_ms, 300);

    const bound = createRepositories(ctx.db)
      .devices.listDeviceCodes()
      .find((item) => item.code === codeOf("edge-01"));
    assert.equal(bound?.device_id, "edge-01");
    assert.notEqual(bound?.paired_at, null);
  });

  test("设备码未登记：注册 401", async () => {
    const res = await postJson(ctx.baseUrl, "/api/devices/register", {
      device_id: "edge-unregistered-01",
      model: "SY-Helmet Edge",
      firmware_version: "v1.4.2",
    }, { "x-device-code": "SY-NOT-IN-LIBRARY" });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "UNAUTHORIZED");
  });

  test("缺少设备码：注册 401", async () => {
    const res = await postJson(ctx.baseUrl, "/api/devices/register", {
      device_id: "edge-nocode-01",
      model: "SY-Helmet Edge",
      firmware_version: "v1.4.2",
    });
    assert.equal(res.status, 401);
  });

  test("设备码已绑定其他设备：注册 403", async () => {
    seedCode(ctx, "edge-other-01");
    const res = await postJson(ctx.baseUrl, "/api/devices/register", {
      device_id: "edge-other-01",
      model: "SY-Helmet Edge",
      firmware_version: "v1.4.2",
    }, { "x-device-code": codeOf("edge-01") });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "FORBIDDEN");
  });

  test("重复注册：200，保留原别名与配对状态", async () => {
    await registerDevice(ctx, "edge-02", "东栋头盔");
    const again = await registerDevice(ctx, "edge-02");
    assert.equal(again.status, 200);
    assert.equal(again.data?.alias, "东栋头盔");
    assert.equal(again.data?.pair_status, "paired");
  });

  test("心跳写入设备状态与任务版本", async () => {
    await registerDevice(ctx, "edge-03");
    const client = await connect(ctx, "edge-03");
    try {
      client.heartbeat({
        state_version: 3,
        task_state_version: 2,
        battery_pct: 86,
        task_state: "recording",
      });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus("edge-03")?.state_version === 3);

      const status = await call(ctx.baseUrl, "/api/devices/edge-03/status");
      assert.equal(status.status, 200);
      assert.equal(status.data?.battery_pct, 86);
      assert.equal(status.data?.task_state, "recording");
      assert.equal(status.data?.task_state_version, 2);
      assert.equal(status.data?.storage_free_bytes, 1024);
    } finally {
      await client.close();
    }
  });

  test("心跳写入故障明细：去重并保留未知码", async () => {
    await registerDevice(ctx, "edge-fault-01");
    const client = await connect(ctx, "edge-fault-01");
    try {
      client.heartbeat({
        state_version: 1,
        task_state_version: 1,
        task_state: "error",
        faults: ["camera_lost", "storage_fail", "camera_lost", "vendor_fault"],
      });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus("edge-fault-01")?.state_version === 1);

      const status = await call(ctx.baseUrl, "/api/devices/edge-fault-01/status");
      assert.deepEqual(status.data?.faults, ["camera_lost", "storage_fail", "vendor_fault"]);
    } finally {
      await client.close();
    }
  });

  test("陈旧 state_version：不覆盖较新状态", async () => {
    await registerDevice(ctx, "edge-05");
    const client = await connect(ctx, "edge-05");
    try {
      client.heartbeat({ state_version: 5, battery_pct: 90 });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus("edge-05")?.state_version === 5);

      client.heartbeat({ state_version: 4, battery_pct: 20 });
      await sleep(150);

      const status = await call(ctx.baseUrl, "/api/devices/edge-05/status");
      assert.equal(status.data?.battery_pct, 90);
      assert.equal(status.data?.state_version, 5);
    } finally {
      await client.close();
    }
  });

  test("心跳使用别的设备的设备码：FORBIDDEN", async () => {
    const denied = await DeviceClient.helloError(ctx.wsBase, {
      deviceId: "edge-02",
      deviceCode: codeOf("edge-01"),
    });
    assert.equal(denied.code, "FORBIDDEN");
  });

  test("心跳省略型号与固件版本：沿用注册档案", async () => {
    await registerDevice(ctx, "edge-04");
    const client = await connect(ctx, "edge-04");
    try {
      client.send({
        type: "heartbeat",
        battery_pct: 80,
        wifi: { connected: true, ssid: "SY-FIELD-A", rssi_dbm: -52 },
        hub_reachable: true,
        cloud_reachable: false,
        task_state: "idle",
        storage_free_bytes: 1024,
        state_version: 1,
      });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus("edge-04") !== null);

      const status = await call(ctx.baseUrl, "/api/devices/edge-04/status");
      assert.equal(status.data?.model, "SY-Helmet Edge");
      assert.equal(status.data?.firmware_version, "v1.4.2");
      assert.deepEqual(status.data?.faults, null);
    } finally {
      await client.close();
    }
  });

  test("task_state 非法：设备收到 INVALID_ARGUMENT", async () => {
    const client = await connect(ctx, "edge-04");
    try {
      client.heartbeat({ state_version: 2, task_state: "running" });
      const error = await client.waitFor((message) => message.type === "error");
      assert.equal(error.code, "INVALID_ARGUMENT");
    } finally {
      await client.close();
    }
  });

  test("电量越界：设备收到 INVALID_ARGUMENT", async () => {
    const client = await connect(ctx, "edge-04");
    try {
      client.heartbeat({ state_version: 3, battery_pct: 120 });
      const error = await client.waitFor((message) => message.type === "error");
      assert.equal(error.code, "INVALID_ARGUMENT");
    } finally {
      await client.close();
    }
  });

  test("超时判定：转离线并推送 device.status，心跳恢复后再推在线", async () => {
    const browser = await openBrowser(ctx);
    try {
      seedCode(ctx, "edge-live");
      const online = waitForPresence(browser, "edge-live", true);
      await registerDevice(ctx, "edge-live");
      const client = await connect(ctx, "edge-live");
      try {
        await online;

        await sleep(350);
        const offline = waitForPresence(browser, "edge-live", false);
        const events = ctx.app.sweeper.run();
        assert.ok(events.some((event) => event.device_id === "edge-live"));
        const offlineData = await offline;
        assert.equal(typeof offlineData.offline_since, "string");

        const back = waitForPresence(browser, "edge-live", true);
        client.heartbeat({ state_version: 2 });
        await back;
      } finally {
        await client.close();
      }
    } finally {
      browser.close();
    }
  });

  test("未超时的设备不会被判定离线", async () => {
    await registerDevice(ctx, "edge-fresh");
    const client = await connect(ctx, "edge-fresh");
    try {
      client.heartbeat({ state_version: 1 });
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.devices.getStatus("edge-fresh") !== null);
      const events = ctx.app.sweeper.run();
      assert.ok(!events.some((event) => event.device_id === "edge-fresh"));
    } finally {
      await client.close();
    }
  });
});

describe("设备码鉴权", () => {
  let ctx: TestServer;

  before(async () => {
    ctx = await startServer({ requireAuth: true });
  });

  after(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  const register = {
    device_id: "edge-code",
    model: "SY-Helmet Edge",
    firmware_version: "v1.4.2",
  };

  test("缺少设备码：401", async () => {
    const res = await postJson(ctx.baseUrl, "/api/devices/register", register);
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "UNAUTHORIZED");
  });

  test("设备码不在库中：401", async () => {
    const res = await postJson(ctx.baseUrl, "/api/devices/register", register, {
      "x-device-code": "SY-UNKNOWN-CODE",
    });
    assert.equal(res.status, 401);
  });

  test("设备码正确：201 且注册即配对，无需用户登录", async () => {
    seedCode(ctx, "edge-code");
    const res = await postJson(ctx.baseUrl, "/api/devices/register", register, {
      "x-device-code": codeOf("edge-code"),
    });
    assert.equal(res.status, 201);
    assert.equal(res.data?.pair_status, "paired");
  });

  test("长连接同样校验设备码", async () => {
    // 缺少设备码字段：hello 参数不合法
    const denied = await DeviceClient.helloError(ctx.wsBase, {
      deviceId: "edge-code",
      deviceCode: "",
    });
    assert.equal(denied.code, "INVALID_ARGUMENT");

    const client = await connect(ctx, "edge-code");
    try {
      assert.equal(typeof client.helloOk.server_time, "string");
    } finally {
      await client.close();
    }
  });

  test("指令回执同样校验设备码", async () => {
    const now = Date.now();
    createRepositories(ctx.db).commands.create({
      command_id: "cmd-code-001",
      device_id: "edge-code",
      session_id: null,
      job_id: null,
      expected_state_version: 0,
      expected_task_state_version: null,
      action: "snapshot",
      issued_at: new Date(now).toISOString(),
      expires_at: new Date(now + 60_000).toISOString(),
      result: { state: "accepted", code: null, message: null, finished_at: null },
    });

    const denied = await DeviceClient.helloError(ctx.wsBase, {
      deviceId: "edge-code",
      deviceCode: "SY-UNKNOWN-CODE",
    });
    assert.equal(denied.code, "UNAUTHORIZED");

    const client = await connect(ctx, "edge-code");
    try {
      client.result("cmd-code-001", "completed");
      const repos = createRepositories(ctx.db);
      await waitUntil(() => repos.commands.get("cmd-code-001")?.result.state === "completed");
      assert.equal(repos.commands.get("cmd-code-001")?.result.state, "completed");
    } finally {
      await client.close();
    }
  });

  test("设备码不能回执别的设备的指令：FORBIDDEN", async () => {
    const other = await registerDevice(ctx, "edge-code-other");
    assert.equal(other.status, 201);
    const now = Date.now();
    createRepositories(ctx.db).commands.create({
      command_id: "cmd-code-002",
      device_id: "edge-code-other",
      session_id: null,
      job_id: null,
      expected_state_version: 0,
      expected_task_state_version: null,
      action: "snapshot",
      issued_at: new Date(now).toISOString(),
      expires_at: new Date(now + 60_000).toISOString(),
      result: { state: "accepted", code: null, message: null, finished_at: null },
    });

    const client = await connect(ctx, "edge-code");
    try {
      client.result("cmd-code-002", "completed");
      const error = await client.waitFor((message) => message.type === "error");
      assert.equal(error.code, "FORBIDDEN");
    } finally {
      await client.close();
    }
  });

  test("人账号接口仍按角色矩阵拦截：无令牌 GET 设备列表 401", async () => {
    const res = await call(ctx.baseUrl, "/api/devices");
    assert.equal(res.status, 401);
  });
});
