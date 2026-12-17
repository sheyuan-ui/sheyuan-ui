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
