import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { Script, createContext } from "node:vm";
import { WebSocket } from "ws";
import { mockJob } from "../src/contracts/mock.ts";
import { migrate, openDatabase } from "../src/db/index.ts";
import { createRepositories } from "../src/repos/index.ts";
import { createHelmetServer } from "../src/server/index.ts";
import { DEVICE_SIM_HTML } from "../src/server/device-sim.ts";
import { DEMO_HTML } from "../src/server/demo.ts";

function pageScript(html: string): string {
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match);
  return match[1]!;
}

// 提供页面实际使用的最小 DOM，运行原始页面脚本并连接真实服务端；不复制业务逻辑。
class Element {
  value = "";
  textContent = "";
  className = "";
  innerHTML = "";
  checked = false;
  disabled = false;
  firstChild: Element | null = null;
  children: Element[] = [];
  onclick: (() => void) | null = null;
  appendChild(child: Element) { this.children.push(child); }
  insertBefore(child: Element) { this.children.unshift(child); this.firstChild = child; }
  querySelector(selector: string): Element | null {
    for (const child of this.children) {
      if (child.className.split(" ").includes(selector.slice(1))) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

function phone(base: string, storage: Map<string, string>) {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  get("device").value = "phone-sim-test";
  get("code").value = "PHONE-TEST";
  get("auto").checked = true;
  get("score").value = "86.5";
  const intervals: NodeJS.Timeout[] = [];
  const timeouts: NodeJS.Timeout[] = [];
  const context = createContext({
    document: { getElementById: get, createElement: () => new Element() },
    location: { origin: base }, WebSocket, performance,
    localStorage: { getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); } },
    fetch: (url: string, options: RequestInit) => fetch(url, options),
    setInterval: (fn: () => void, ms: number) => { const id = setInterval(fn, ms); intervals.push(id); return id; },
    setTimeout: (fn: () => void, ms: number) => { const id = setTimeout(fn, ms); timeouts.push(id); return id; },
    clearInterval, clearTimeout,
  });
  new Script(pageScript(DEVICE_SIM_HTML)).runInContext(context);
  return { get, close() {
    get("stop").onclick!();
    for (const timer of intervals) clearInterval(timer);
    for (const timer of timeouts) clearTimeout(timer);
  } };
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("等待手机模拟器超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("手机页面脚本与服务端：任务、帧、故障、评分丢失确认后刷新补传", async () => {
  new Script(pageScript(DEMO_HTML));
  const db = openDatabase({ file: ":memory:" });
  migrate(db, join(import.meta.dirname, "../src/db/migrations"));
  const repos = createRepositories(db);
  repos.devices.registerDeviceCode("PHONE-TEST");
  repos.jobs.create({ ...structuredClone(mockJob), job_id: "phone-job", status: "created", attachment_ids: [] });
  const app = createHelmetServer({ db, uploadDir: "unused", requireAuth: false });
  const address = await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  const storage = new Map<string, string>();
  let page = phone(base, storage);
  let observer: WebSocket | null = null;
  try {
    page.get("start").onclick!();
    await until(() => repos.devices.getStatus("phone-sim-test") !== null);
    const status = repos.devices.getStatus("phone-sim-test")!;
    const response = await fetch(base + "/api/commands", { method: "POST", headers: {
      "content-type": "application/json", "idempotency-key": randomUUID(),
    }, body: JSON.stringify({ device_id: "phone-sim-test", action: "start_job", job_id: "phone-job",
      expected_state_version: status.state_version, expected_task_state_version: status.task_state_version }) });
    assert.equal(response.status, 201);
    await until(() => repos.devices.getStatus("phone-sim-test")?.task_state === "recording");
    observer = new WebSocket(base.replace("http", "ws") + "/ws?topics=device.status");
    const messages: Record<string, unknown>[] = [];
    observer.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    await until(() => messages.some((m) => m.type === "ready"));
    observer.send(JSON.stringify({ type: "subscribe_frames", device_id: "phone-sim-test" }));
    await until(() => messages.some((m) => m.type === "subscribed_frames"));
    page.get("sendFrame").onclick!();
    await until(() => messages.some((m) => m.topic === "algorithm.frame"));
    page.get("faults").value = "camera_lost";
    page.get("applyFaults").onclick!();
    await until(() => repos.devices.getStatus("phone-sim-test")?.faults?.includes("camera_lost") === true);
    page.get("stopRecording").onclick!();
    await until(() => repos.devices.getStatus("phone-sim-test")?.task_state === "idle");
    const session = repos.sessions.findLatestByJobAndDevice("phone-job", "phone-sim-test")!;
    assert.equal(session.status, "ended");
    page.get("dropAck").checked = true;
    page.get("queueScore").onclick!();
    await until(() => repos.sessions.get(session.session_id)?.score.value === 86.5);
    await until(() => page.get("conn").textContent === "未连接");
    const key = "helmet.sim.scores:" + base + ":phone-sim-test";
    assert.equal(JSON.parse(storage.get(key)!).length, 1);
    const scoreVersion = repos.sessions.get(session.session_id)!.score.score_version;
    page.close();
    page = phone(base, storage); // 模拟刷新页面：内存全丢失，只保留同源本地存储。
    page.get("start").onclick!();
    await until(() => storage.get(key) === "[]");
    assert.equal(repos.sessions.get(session.session_id)!.score.score_version, scoreVersion);
  } finally {
    page.close();
    observer?.terminate();
    await app.close();
    db.close();
  }
});
