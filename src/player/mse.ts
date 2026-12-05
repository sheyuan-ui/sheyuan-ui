/**
 * T11 的 MSE 通道（go2rtc）：Android 上 WebRTC 受 netlink 限制不可用时改走这条。
 *
 * 协议（go2rtc /api/ws?src=xxx）：
 * 1. WebSocket 建立后发送 {type:"mse", value:"<浏览器支持的编码列表>"}
 * 2. 服务端回 {type:"mse", value:"video/mp4; codecs=..."}，据此建 SourceBuffer
 * 3. 之后收到的二进制帧就是 fMP4 分片，直接 appendBuffer
 *
 * 延迟取「缓冲深度」（buffered.end - currentTime），是实测值；标签里注明是缓冲延迟。
 */
import type { PlayerCallbacks, PlayerPhase, PlayerStats } from "./whep";

const CODEC_CANDIDATES = [
  "avc1.640029",
  "avc1.64002A",
  "avc1.4D401F",
  "avc1.42E01E",
  "mp4a.40.2",
  "mp4a.40.5",
  "opus",
];

interface FrameMeta {
  captureTime?: number;
  receiveTime?: number;
}

interface FrameVideoMethods {
  requestVideoFrameCallback?: (
    callback: (now: number, meta: FrameMeta) => void,
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

interface TextMessage {
  type?: string;
  value?: string;
}

export interface MsePlayerOptions {
  /** 形如 ws://127.0.0.1:1984/api/ws?src=edge-01 */
  url: string;
  video: HTMLVideoElement;
  callbacks: PlayerCallbacks;
  /** 超过该时长没有新分片即判定断流，默认 3 秒 */
  stallTimeoutMs?: number;
}

export class MsePlayer {
  private readonly url: string;
  private readonly video: HTMLVideoElement;
  private readonly callbacks: PlayerCallbacks;
  private readonly stallTimeoutMs: number;

  private ws: WebSocket | null = null;
  private mediaSource: MediaSource | null = null;
  private objectUrl: string | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private readonly queue: Uint8Array<ArrayBuffer>[] = [];

  private stopped = false;
  private phase: PlayerPhase = "idle";

  private watchdog: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private frameHandle = 0;

  private lastDataAt = 0;
  private lastFrameWall: number | null = null;
  private latencyMs: number | null = null;
  private fps: number | null = null;
  private kbps: number | null = null;
  private bytesInWindow = 0;
  private framesInWindow = 0;
  private windowStart = 0;

  constructor(options: MsePlayerOptions) {
    this.url = options.url;
    this.video = options.video;
    this.callbacks = options.callbacks;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 3_000;
  }

  async start(): Promise<void> {
    console.log("[MSE] start() url=", this.url);
    if (this.stopped) { console.log("[MSE] already stopped"); return; }
    if (typeof MediaSource === "undefined") {
      this.fail(new Error("当前浏览器不支持 MediaSource（MSE）"));
      return;
    }
    this.emitPhase("connecting");
    const mediaSource = new MediaSource();
    this.mediaSource = mediaSource;
    this.objectUrl = URL.createObjectURL(mediaSource);
    this.video.src = this.objectUrl;
    mediaSource.addEventListener("sourceopen", () => {
      console.log("[MSE] sourceopen → connect()");
      this.connect();
    }, { once: true });
    mediaSource.addEventListener("sourceended", () => console.log("[MSE] sourceended"));
    mediaSource.addEventListener("sourceclose", () => console.log("[MSE] sourceclose"));
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    this.cancelFrames();

    if (this.ws !== null) {
      try {
        this.ws.close();
      } catch {
        /* 已关闭时忽略 */
      }
      this.ws = null;
    }
    if (this.sourceBuffer !== null) {
      try {
        this.sourceBuffer.abort();
      } catch {
        /* 已分离时忽略 */
      }
      this.sourceBuffer = null;
    }
    if (this.mediaSource !== null && this.mediaSource.readyState === "open") {
      try {
        this.mediaSource.endOfStream();
      } catch {
        /* 没有可用 SourceBuffer 时忽略 */
      }
    }
    this.mediaSource = null;
    this.video.removeAttribute("src");
    if (this.objectUrl !== null) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.emitPhase("idle");
  }

  private connect(): void {
    if (this.stopped) return;
    console.log("[MSE] connect() ws.url=", this.url);
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      console.error("[MSE] WebSocket 构造失败:", error);
      this.fail(error);
      return;
    }
    socket.binaryType = "arraybuffer";
    this.ws = socket;

    socket.addEventListener("open", () => {
      const codecs = supportedCodecs();
      console.log("[MSE] ws.open → send mse handshake codecs=", codecs);
      socket.send(JSON.stringify({ type: "mse", value: codecs }));
    });
    socket.addEventListener("message", (event) => this.handleMessage(event));
    socket.addEventListener("close", (ev) => {
      console.log(`[MSE] ws.close code=${ev.code} reason=${ev.reason}`);
      if (this.stopped) return;
      this.stall("MSE 连接已断开");
    });
    socket.addEventListener("error", (ev) => {
      console.error("[MSE] ws.error", ev);
    });
  }

  private handleMessage(event: MessageEvent): void {
    if (this.stopped) return;
    this.lastDataAt = Date.now();

    if (typeof event.data === "string") {
      console.log("[MSE] TEXT msg:", event.data.substring(0, 200));
      let message: TextMessage;
      try {
        message = JSON.parse(event.data) as TextMessage;
      } catch {
        return;
      }
      if (message.type === "mse" && typeof message.value === "string") {
        this.initSourceBuffer(message.value);
      } else if (message.type === "error") {
        console.error("[MSE] server error:", message.value);
        this.fail(new Error(message.value ?? "MSE 协商失败"));
      }
      return;
    }
    if (event.data instanceof ArrayBuffer) {
      console.log(`[MSE] BIN chunk=${event.data.byteLength}B`);
      this.enqueue(new Uint8Array(event.data));
    }
  }

  private initSourceBuffer(mime: string): void {
    const mediaSource = this.mediaSource;
    if (mediaSource === null || this.sourceBuffer !== null) return;
    if (mediaSource.readyState !== "open") return;
    try {
      const buffer = mediaSource.addSourceBuffer(mime);
      buffer.mode = "segments";
      buffer.addEventListener("updateend", () => this.flush());
      this.sourceBuffer = buffer;
      this.startMetrics();
    } catch (error) {
      this.fail(error);
    }
  }

  private enqueue(chunk: Uint8Array<ArrayBuffer>): void {
    this.bytesInWindow += chunk.byteLength;
    this.queue.push(chunk);
    this.flush();
  }

  private flush(): void {
    const buffer = this.sourceBuffer;
    if (buffer === null || buffer.updating || this.queue.length === 0) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    try {
      buffer.appendBuffer(next);
    } catch {
      // 配额不足时把分片放回队首，并清掉旧缓冲后重试
      this.queue.unshift(next);
      const buffered = this.video.buffered;
      if (buffered.length > 0) {
        try {
          buffer.remove(0, buffered.start(0) + 1);
        } catch {
          /* 忽略清理失败，等下一轮 updateend */
        }
      }
    }
  }

  private startMetrics(): void {
    void this.video.play().catch(() => undefined);
    this.windowStart = performance.now();
    this.statsTimer = setInterval(() => this.collect(), 1_000);
    this.watchdog = setInterval(() => {
      if (this.phase !== "live" || this.lastDataAt === 0) return;
      if (Date.now() - this.lastDataAt > this.stallTimeoutMs) {
        this.stall("画面已停止更新");
      }
    }, 500);
    this.watchFrames();
  }

  private watchFrames(): void {
    const video = this.video as HTMLVideoElement & FrameVideoMethods;
    if (typeof video.requestVideoFrameCallback !== "function") return;
    const step = (): void => {
      if (this.stopped) return;
      this.lastFrameWall = Date.now();
      this.framesInWindow += 1;
      if (this.phase !== "live") this.emitPhase("live");
      this.frameHandle = video.requestVideoFrameCallback?.(step) ?? 0;
    };
    this.frameHandle = video.requestVideoFrameCallback?.(step) ?? 0;
  }

  private collect(): void {
    if (this.stopped) return;
    const now = performance.now();
    const seconds = (now - this.windowStart) / 1_000;
    if (seconds > 0) {
      this.kbps = Math.max(0, Math.round(((this.bytesInWindow * 8) / seconds) / 1_000));
      this.fps = Math.round(this.framesInWindow / seconds);
    }
    this.bytesInWindow = 0;
    this.framesInWindow = 0;
    this.windowStart = now;

    const buffered = this.video.buffered;
    if (buffered.length > 0) {
      const edge = buffered.end(buffered.length - 1);
      const delay = (edge - this.video.currentTime) * 1_000;
      if (Number.isFinite(delay)) this.latencyMs = Math.max(0, Math.round(delay));
    }
    const stats: PlayerStats = {
      latencyMs: this.latencyMs,
      fps: this.fps,
      kbps: this.kbps,
      width: this.video.videoWidth > 0 ? this.video.videoWidth : null,
      height: this.video.videoHeight > 0 ? this.video.videoHeight : null,
      packetsLost: null,
      lastFrameAt: this.lastFrameWall,
    };
    this.callbacks.onStats(stats);
  }

  private stall(reason: string): void {
    if (this.stopped || this.phase === "stalled" || this.phase === "failed") return;
    this.callbacks.onFailure({ message: reason, code: null, reason: "stream_stalled" });
    this.emitPhase("stalled");
  }

  private fail(error: unknown): void {
    if (this.stopped) return;
    this.clearTimers();
    this.cancelFrames();
    if (this.ws !== null) {
      try {
        this.ws.close();
      } catch {
        /* 忽略 */
      }
      this.ws = null;
    }
    const message = error instanceof Error ? error.message : "MSE 播放失败";
    this.callbacks.onFailure({ message, code: null, reason: "mse_failed" });
    this.emitPhase("failed");
  }

  private emitPhase(phase: PlayerPhase): void {
    this.phase = phase;
    this.callbacks.onPhase(phase);
  }

  private clearTimers(): void {
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.watchdog !== null) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  private cancelFrames(): void {
    if (this.frameHandle !== 0) {
      (this.video as HTMLVideoElement & FrameVideoMethods).cancelVideoFrameCallback?.(
        this.frameHandle,
      );
      this.frameHandle = 0;
    }
  }
}

function supportedCodecs(): string {
  if (typeof MediaSource === "undefined") return "";
  return CODEC_CANDIDATES.filter((codec) =>
    MediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`),
  ).join(",");
}
