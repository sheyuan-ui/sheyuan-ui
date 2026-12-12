import { WebSocket, type RawData } from "ws";

/**
 * 设备长连接测试客户端：负责 hello、心跳、收推送、回执与断开。
 * 收到的消息先进队列，waitFor 先扫队列再挂等待，避免用例里漏掉已到达的推送。
 */

export type Message = Record<string, unknown>;

export interface DeviceClientOptions {
  deviceId: string;
  deviceCode: string;
  model?: string;
  firmwareVersion?: string;
}

export interface HeartbeatOverrides {
  state_version: number;
  task_state_version?: number;
  task_state?: string;
  faults?: string[];
  battery_pct?: number | null;
  wifi?: { connected: boolean; ssid: string | null; rssi_dbm: number | null };
  hub_reachable?: boolean;
  cloud_reachable?: boolean;
  storage_free_bytes?: number;
  storage_total_bytes?: number | null;
  board_mem_available_mb?: number | null;
  board_cpu_load_pct?: number | null;
  board_platform?: string | null;
  power_last_session_closed?: boolean | null;
  storage_mounted?: boolean | null;
  storage_readonly?: boolean | null;
  lamp_send_ok?: boolean | null;
  lamp_last_code?: string | null;
  lamp_effect?: string | null;
  lamp_seq?: number | null;
  lamp_lit?: boolean | null;
  lamp_color?: string | null;
  screen_heartbeat_ok?: boolean | null;
  screen_last_ack_age_ms?: number | null;
  screen_hb_missed?: number | null;
  last_seen?: string;
  model?: string;
  firmware_version?: string;
}

interface Waiter {
  predicate: (message: Message) => boolean;
  resolve: (message: Message) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_DEVICE = {
  model: "sim",
  firmware_version: "0.1.0",
};

export class DeviceClient {
  readonly helloOk: Message;
  private readonly socket: WebSocket;
  private readonly inbox: Message[] = [];
  private readonly waiters: Waiter[] = [];
  private closed = false;

  private constructor(socket: WebSocket, helloOk: Message) {
    this.socket = socket;
    this.helloOk = helloOk;
    socket.on("message", (raw: RawData) => this.receive(raw));
    socket.on("close", () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("设备长连接已关闭"));
      }
    });
  }

  static async connect(wsBase: string, options: DeviceClientOptions): Promise<DeviceClient> {
    const socket = new WebSocket(`${wsBase}/device`);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const client = new DeviceClient(socket, {});
    client.send({
      type: "hello",
      device_id: options.deviceId,
      device_code: options.deviceCode,
      model: options.model ?? DEFAULT_DEVICE.model,
      firmware_version: options.firmwareVersion ?? DEFAULT_DEVICE.firmware_version,
    });
    try {
      const reply = await client.waitFor(
        (message) => message.type === "hello_ok" || message.type === "hello_err",
      );
      if (reply.type === "hello_err") {
        throw new Error(`hello 失败：${String(reply.code)} ${String(reply.message)}`);
      }
      (client as { helloOk: Message }).helloOk = reply;
      return client;
    } catch (error) {
      socket.terminate();
      throw error;
    }
  }

  /** 只看握手结果：返回 hello_err 报文，用于鉴权失败断言 */
  static async helloError(wsBase: string, options: DeviceClientOptions): Promise<Message> {
    const socket = new WebSocket(`${wsBase}/device`);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const client = new DeviceClient(socket, {});
    client.send({
      type: "hello",
      device_id: options.deviceId,
      device_code: options.deviceCode,
      model: options.model ?? DEFAULT_DEVICE.model,
      firmware_version: options.firmwareVersion ?? DEFAULT_DEVICE.firmware_version,
    });
    const reply = await client.waitFor(
      (message) => message.type === "hello_ok" || message.type === "hello_err",
    );
    socket.terminate();
    if (reply.type === "hello_ok") throw new Error("握手意外成功");
    return reply;
  }

  send(message: Message): void {
    this.socket.send(JSON.stringify(message));
  }

  heartbeat(overrides: HeartbeatOverrides): void {
    this.send({
      type: "heartbeat",
      battery_pct: 90,
      wifi: { connected: true, ssid: "test", rssi_dbm: -40 },
      hub_reachable: true,
      cloud_reachable: false,
      task_state: "idle",
      faults: [],
      storage_free_bytes: 1024,
      storage_total_bytes: 2048,
      last_seen: new Date().toISOString(),
      ...overrides,
      model: overrides.model ?? DEFAULT_DEVICE.model,
      firmware_version: overrides.firmware_version ?? DEFAULT_DEVICE.firmware_version,
    });
  }

  result(commandId: string, state: string, extra: Message = {}): void {
    this.send({
      type: "command_result",
      command_id: commandId,
      state,
      code: null,
      message: null,
      finished_at: new Date().toISOString(),
      ...extra,
    });
  }

  nextCommand(timeoutMs = 3_000): Promise<Message> {
    return this.waitFor((message) => message.type === "command", timeoutMs);
  }

  waitFor(predicate: (message: Message) => boolean, timeoutMs = 3_000): Promise<Message> {
    const index = this.inbox.findIndex(predicate);
    if (index >= 0) {
      const [message] = this.inbox.splice(index, 1);
      return Promise.resolve(message as Message);
    }
    if (this.closed) return Promise.reject(new Error("设备长连接已关闭"));
    return new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => {
        const at = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new Error("等待设备长连接消息超时"));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  /** 断言短窗口内没有匹配消息 */
  async expectNone(predicate: (message: Message) => boolean, windowMs = 300): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, windowMs));
    const hit = this.inbox.find(predicate);
    if (hit !== undefined) throw new Error(`不应收到消息：${JSON.stringify(hit)}`);
  }

  close(): Promise<void> {
    return this.shutdown(false);
  }

  /** 模拟掉线：不送关闭帧，直接断开 */
  terminate(): void {
    this.socket.terminate();
  }

  private shutdown(terminate: boolean): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.socket.once("close", () => resolve());
      if (terminate) this.socket.terminate();
      else this.socket.close();
    });
  }

  private receive(raw: RawData): void {
    let message: Message;
    try {
      message = JSON.parse(raw.toString()) as Message;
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
  }
}
