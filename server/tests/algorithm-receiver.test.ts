import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { AlgorithmReceiver } from "../src/algorithm/receiver.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("算法结果接收端：接收 30FPS JSON、统计异常并保留最近结果", async (t) => {
  const received: Array<number | undefined> = [];
  const receiver = new AlgorithmReceiver({
    port: 0,
    host: "127.0.0.1",
    logger: () => {},
    statsIntervalMs: 60_000,
    onResult: (result) => {
      received.push(result.frame_id);
    },
  });
  const address = await receiver.start();
  t.after(async () => {
    await receiver.stop();
  });

  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  t.after(() => client.terminate());
  await new Promise<void>((resolve, reject) => {
    client.once("open", () => resolve());
    client.once("error", reject);
  });

  await new Promise<void>((resolve) => {
    client.send(
      JSON.stringify({
        frame_id: 101,
        chicken_result: { source_frame_id: 101, status: "ok", detections: [] },
        hand_result: { source_frame_id: 100, status: "ok", hands: [] },
      }),
      () => resolve(),
    );
  });
  await new Promise<void>((resolve) => {
    client.send(JSON.stringify({ frame_id: 102 }), () => resolve());
  });
  client.send("not-json");

  await waitFor(() => received.length === 2 && receiver.getStats().parse_errors === 1);

  assert.deepEqual(received, [101, 102]);
  const stats = receiver.getStats();
  assert.equal(stats.connections, 1);
  assert.equal(stats.total_messages, 2);
  assert.equal(stats.parse_errors, 1);
  assert.equal(stats.handler_errors, 0);
  assert.equal(stats.last_frame_id, 102);
  assert.ok(stats.total_bytes > 0);
  assert.equal(receiver.getLatest()?.frame_id, 102);
});

test("算法结果接收端：下游抛错不影响继续接收", async (t) => {
  let calls = 0;
  const receiver = new AlgorithmReceiver({
    port: 0,
    host: "127.0.0.1",
    logger: () => {},
    statsIntervalMs: 60_000,
    onResult: () => {
      calls += 1;
      if (calls === 1) throw new Error("下游故障");
    },
  });
  const address = await receiver.start();
  t.after(async () => {
    await receiver.stop();
  });

  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  t.after(() => client.terminate());
  await new Promise<void>((resolve, reject) => {
    client.once("open", () => resolve());
    client.once("error", reject);
  });

  client.send(JSON.stringify({ frame_id: 1 }));
  client.send(JSON.stringify({ frame_id: 2 }));

  await waitFor(() => receiver.getStats().total_messages === 2 && receiver.getStats().handler_errors === 1);
  assert.equal(receiver.getStats().last_frame_id, 2);
});

interface MsgClient {
  socket: WebSocket;
  next: () => Promise<Record<string, unknown>>;
}

async function openMsgClient(url: string): Promise<MsgClient> {
  const socket = new WebSocket(url);
  const inbox: Record<string, unknown>[] = [];
  const waiters = new Map<NodeJS.Timeout, (message: Record<string, unknown>) => void>();
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString()) as Record<string, unknown>;
    for (const [timer, resolve] of waiters) {
      waiters.delete(timer);
      clearTimeout(timer);
      resolve(message);
      return;
    }
    inbox.push(message);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return {
    socket,
    next: () => {
      const queued = inbox.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(timer);
          reject(new Error("等待算法连接消息超时"));
        }, 2_000);
        waiters.set(timer, resolve);
      });
    },
  };
}

test("算法结果接收端：设备码鉴权、hello 不计入消息统计、sendToDevice 发往最新鉴权连接", async (t) => {
  const receiver = new AlgorithmReceiver({
    port: 0,
    host: "127.0.0.1",
    logger: () => {},
    statsIntervalMs: 60_000,
    stallTimeoutMs: 0,
    verifyDevice: (deviceId, deviceCode) =>
      deviceId === "edge-1" && deviceCode === "GOOD"
        ? { ok: true }
        : { ok: false, code: "UNAUTHORIZED", message: "设备码不对" },
    onResult: () => {},
  });
  const address = await receiver.start();
  t.after(async () => {
    await receiver.stop();
  });
  const base = `ws://127.0.0.1:${address.port}`;
  const first = await openMsgClient(`${base}/?device_id=edge-1&device_code=GOOD`);
  t.after(() => first.socket.terminate());
  await waitFor(() => receiver.hasDevice("edge-1"));
  assert.equal(receiver.hasDevice("anon"), false);
  assert.equal(receiver.sendToDevice("edge-unknown", { type: "job_end" }), false);

  // 匿名连接 hello 错码：回 hello_err 并以 1008 关闭
  const bad = await openMsgClient(base);
  t.after(() => bad.socket.terminate());
  bad.socket.send(JSON.stringify({ type: "hello", device_id: "edge-1", device_code: "BAD" }));
  const rejected = await bad.next();
  assert.equal(rejected.type, "hello_err");
  assert.equal(rejected.code, "UNAUTHORIZED");

  // 第二条连接用 hello 通过鉴权，成为该设备最新连接
  const second = await openMsgClient(base);
  t.after(() => second.socket.terminate());
  second.socket.send(JSON.stringify({ type: "hello", device_id: "edge-1", device_code: "GOOD" }));
  const ok = await second.next();
  assert.equal(ok.type, "hello_ok");
  assert.equal(ok.device_id, "edge-1");
  assert.equal(receiver.getStats().total_messages, 0);

  assert.equal(receiver.sendToDevice("edge-1", { type: "job_end", job_id: "j-2" }), true);
  assert.deepEqual(await second.next(), { type: "job_end", job_id: "j-2" });

  // 最新连接关闭后回落到较早的已鉴权连接
  await new Promise<void>((resolve) => {
    second.socket.once("close", () => resolve());
    second.socket.close();
  });
  await waitFor(() => receiver.getStats().connections === 1);
  assert.equal(receiver.sendToDevice("edge-1", { type: "job_end", job_id: "j-3" }), true);
  assert.deepEqual(await first.next(), { type: "job_end", job_id: "j-3" });
});
