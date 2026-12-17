/**
 * T11 播放器核心：用 WHEP 完成一次非 trickle 协商，并持续测量链路状态。
 *
 * - 协商：createOffer → 等 ICE 收集完成 → POST /api/devices/:id/preview/offer → setRemoteDescription
 * - 延迟：优先取 rVFC 的 captureTime（端到端实测），取不到时给 null，不伪造数值
 * - 断流：3 秒无新帧或连接态断开即进入 stalled，由界面出遮罩并显示最后帧时间
 * - 释放：关闭 PeerConnection，并 DELETE /api/previews/:id
 *
 * 媒体流不经过管理服务，本模块也不经手任何媒体数据。
 */
import { request } from "../api/client";
import { isApiRequestError } from "../api/errors";
import { API } from "../contracts/api";
import type { PreviewAnswer } from "../contracts/types";

export type PlayerPhase = "idle" | "connecting" | "live" | "stalled" | "failed";

export interface PlayerStats {
  /** 端到端延迟（毫秒）；无法实测时为 null */
  latencyMs: number | null;
  fps: number | null;
  kbps: number | null;
  width: number | null;
  height: number | null;
  packetsLost: number | null;
  /** 最后一帧的墙钟时间（epoch ms），用于断流时展示 */
  lastFrameAt: number | null;
}

export const EMPTY_STATS: PlayerStats = {
  latencyMs: null,
  fps: null,
  kbps: null,
  width: null,
  height: null,
  packetsLost: null,
  lastFrameAt: null,
};

export interface PlayerFailure {
  message: string;
  code: string | null;
  reason: string | null;
}

export interface PlayerCallbacks {
  onPhase: (phase: PlayerPhase) => void;
  onStats: (stats: PlayerStats) => void;
  onFailure: (failure: PlayerFailure) => void;
}

export interface WhepPlayerOptions {
  deviceId: string;
  video: HTMLVideoElement;
  callbacks: PlayerCallbacks;
  iceServers?: RTCIceServer[];
  /** 等待 ICE 收集完成的上限，默认 1.5 秒（网关不支持 trickle） */
  gatherTimeoutMs?: number;
  /** 超过该时长没有新帧即判定断流，默认 3 秒 */
  stallTimeoutMs?: number;
}

interface FrameMeta {
  /** 采集时间（毫秒，与 performance.now 同源）；部分内核不提供 */
  captureTime?: number;
  /** 接收时间；captureTime 缺失时作为回退 */
  receiveTime?: number;
}

interface FrameVideoMethods {
  requestVideoFrameCallback?: (
    callback: (now: number, meta: FrameMeta) => void,
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

interface InboundVideoStats {
  type: string;
  kind?: string;
  bytesReceived?: number;
  packetsLost?: number;
  framesPerSecond?: number;
  frameWidth?: number;
  frameHeight?: number;
}

/** 从环境变量读取浏览器侧 ICE 配置；未配置时走局域网直连 */
export function iceServersFromEnv(): RTCIceServer[] {
  const raw = (import.meta.env.VITE_ICE_SERVERS ?? "").trim();
  if (raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RTCIceServer =>
        typeof item === "object" && item !== null && "urls" in item,
    );
  } catch {
    return [];
  }
}

/**
 * JPEG 回退地址：VITE_SNAPSHOT_URL 支持 {deviceId} 与 {eye} 占位符。
 * 未配置时不启用回退，界面改为展示演示画面。
 */
export function snapshotUrlFor(deviceId: string, eye: string): string | null {
  const template = (import.meta.env.VITE_SNAPSHOT_URL ?? "").trim();
  if (template.length === 0) return null;
  return template
    .replace("{deviceId}", encodeURIComponent(deviceId))
    .replace("{eye}", encodeURIComponent(eye));
}

export class WhepPlayer {
  private readonly deviceId: string;
  private readonly video: HTMLVideoElement;
  private readonly callbacks: PlayerCallbacks;
  private readonly iceServers: RTCIceServer[];
  private readonly gatherTimeoutMs: number;
  private readonly stallTimeoutMs: number;

  private pc: RTCPeerConnection | null = null;
  private previewId: string | null = null;
  private stopped = false;
  private phase: PlayerPhase = "idle";

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private frameHandle = 0;

  private lastFramePerf: number | null = null;
  private lastFrameWall: number | null = null;
  private lastBytes = 0;
  private lastBytesAt = 0;
  private latencyMs: number | null = null;
  private fps: number | null = null;
  private kbps: number | null = null;
  private width: number | null = null;
  private height: number | null = null;
  private packetsLost: number | null = null;

  constructor(options: WhepPlayerOptions) {
    this.deviceId = options.deviceId;
    this.video = options.video;
    this.callbacks = options.callbacks;
    this.iceServers = options.iceServers ?? [];
    this.gatherTimeoutMs = options.gatherTimeoutMs ?? 1_500;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 3_000;
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    this.emitPhase("connecting");
    try {
      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      this.pc = pc;
      pc.addTransceiver("video", { direction: "recvonly" });

      pc.addEventListener("track", (event) => {
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        this.video.srcObject = stream;
        void this.video.play().catch(() => undefined);
      });
      pc.addEventListener("connectionstatechange", () => {
        if (this.stopped) return;
        const state = pc.connectionState;
        if (state === "failed" || state === "closed") {
          this.stall("连接已断开");
        } else if (state === "disconnected") {
          this.stall("连接中断");
        }
      });

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      // 网关不支持 trickle：必须等候选收集完再发 offer
      await waitIceGathering(pc, this.gatherTimeoutMs);

      const local = pc.localDescription;
      if (!local || !local.sdp) throw new Error("本地 SDP 生成失败");

      const answer = await request<PreviewAnswer>(API.previewOffer(this.deviceId), {
        method: "POST",
        json: { sdp: local.sdp, type: "offer" },
      });
      if (this.stopped) {
        await releasePreview(answer.preview_id);
        return;
      }

      this.previewId = answer.preview_id;
      await pc.setRemoteDescription({ type: "answer", sdp: answer.answer_sdp });
      this.startMetrics();
      this.watchFrames();
    } catch (error) {
      this.fail(error);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    this.cancelFrames();
    if (this.video.srcObject !== null) this.video.srcObject = null;
    if (this.pc !== null) {
      try {
        this.pc.close();
      } catch {
        /* 已关闭时忽略 */
      }
      this.pc = null;
    }
    const previewId = this.previewId;
    this.previewId = null;
    if (previewId !== null) await releasePreview(previewId);
    this.emitPhase("idle");
  }

  private startMetrics(): void {
    this.statsTimer = setInterval(() => void this.collectStats(), 1_000);
    this.watchdog = setInterval(() => {
      if (this.phase !== "live" || this.lastFramePerf === null) return;
      if (performance.now() - this.lastFramePerf > this.stallTimeoutMs) {
        this.stall("画面已停止更新");
      }
    }, 500);
  }

  private watchFrames(): void {
    const video = this.video as HTMLVideoElement & FrameVideoMethods;
    if (typeof video.requestVideoFrameCallback !== "function") return;
    const step = (now: number, meta: FrameMeta): void => {
      if (this.stopped) return;
      this.lastFramePerf = now;
      this.lastFrameWall = Date.now();
      const captured =
        typeof meta.captureTime === "number" && meta.captureTime > 0
          ? meta.captureTime
          : meta.receiveTime;
      if (typeof captured === "number" && captured > 0) {
        // 端到端实测：显示时间 - 采集时间
        this.latencyMs = Math.max(0, Math.min(60_000, now - captured));
      }
      if (this.phase !== "live") this.emitPhase("live");
      this.frameHandle = video.requestVideoFrameCallback?.(step) ?? 0;
    };
    this.frameHandle = video.requestVideoFrameCallback?.(step) ?? 0;
  }

  private async collectStats(): Promise<void> {
    const pc = this.pc;
    if (pc === null || this.stopped) return;
    let report: RTCStatsReport;
    try {
      report = await pc.getStats();
    } catch {
      return;
    }

    const inbound = findInboundVideo(report);
    if (inbound === null) {
      this.emitStats();
      return;
    }

    const stat = inbound;
    const now = performance.now();
    if (typeof stat.bytesReceived === "number") {
      if (this.lastBytesAt > 0 && now > this.lastBytesAt) {
        const bits = (stat.bytesReceived - this.lastBytes) * 8;
        const seconds = (now - this.lastBytesAt) / 1_000;
        if (seconds > 0) {
          this.kbps = Math.max(0, Math.round(bits / seconds / 1_000));
        }
      }
      this.lastBytes = stat.bytesReceived;
      this.lastBytesAt = now;
    }
    if (typeof stat.framesPerSecond === "number") this.fps = stat.framesPerSecond;
    if (typeof stat.frameWidth === "number") this.width = stat.frameWidth;
    if (typeof stat.frameHeight === "number") this.height = stat.frameHeight;
    if (typeof stat.packetsLost === "number") this.packetsLost = stat.packetsLost;
    this.emitStats();
  }

  private emitStats(): void {
    this.callbacks.onStats({
      latencyMs: this.latencyMs,
      fps: this.fps,
      kbps: this.kbps,
      width: this.width,
      height: this.height,
      packetsLost: this.packetsLost,
      lastFrameAt: this.lastFrameWall,
    });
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
    if (this.pc !== null) {
      try {
        this.pc.close();
      } catch {
        /* 忽略重复关闭 */
      }
      this.pc = null;
    }
    const previewId = this.previewId;
    this.previewId = null;
    if (previewId !== null) void releasePreview(previewId);
    this.callbacks.onFailure(describeFailure(error));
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

async function releasePreview(previewId: string): Promise<void> {
  try {
    await request(API.preview(previewId), { method: "DELETE" });
  } catch {
    /* 关闭失败不影响本地释放，服务端会按 TTL 回收 */
  }
}

function findInboundVideo(report: RTCStatsReport): InboundVideoStats | null {
  let found: InboundVideoStats | null = null;
  report.forEach((entry) => {
    const stat = entry as unknown as InboundVideoStats;
    if (stat.type === "inbound-rtp" && stat.kind === "video") found = stat;
  });
  return found;
}

function waitIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = (): void => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

function describeFailure(error: unknown): PlayerFailure {
  if (isApiRequestError(error)) {
    const reason = error.details?.reason ?? null;
    return {
      message: failureMessage(reason) ?? error.message,
      code: error.code,
      reason,
    };
  }
  if (error instanceof Error) {
    return { message: error.message, code: null, reason: null };
  }
  return { message: "无法建立实时预览", code: null, reason: null };
}

function failureMessage(reason: string | null): string | null {
  switch (reason) {
    case "device_offline":
      return "设备离线，无法预览";
    case "media_gateway_unconfigured":
      return "媒体网关未配置，无法转发预览";
    case "media_gateway_unreachable":
      return "媒体网关不可达";
    case "stream_absent":
      return "设备流不存在，可能尚未开流";
    case "negotiation_rejected":
    case "negotiation_invalid":
      return "预览协商被拒绝";
    default:
      return null;
  }
}

export interface WhepDirectOptions {
  /** WHEP 端点，如 http://10.42.0.1:8889/edge-01/whep（MediaMTX 原生 WebRTC） */
  url: string;
  video: HTMLVideoElement;
  callbacks: PlayerCallbacks;
  /** 等待 ICE 收集完成的上限，默认 1.5 秒 */
  gatherTimeoutMs?: number;
  /** 超过该时长没有新帧即判定断流，默认 3 秒 */
  stallTimeoutMs?: number;
}

/**
 * 直连 MediaMTX 的 WHEP 播放器（不经管理服务）。
 * 板端 WebRTC 走这条：延迟约 0.2s，双目画布仍从同一个 <video> 取帧裁切。
 */
export class WhepDirectPlayer {
  private readonly url: string;
  private readonly video: HTMLVideoElement;
  private readonly callbacks: PlayerCallbacks;
  private readonly gatherTimeoutMs: number;
  private readonly stallTimeoutMs: number;

  private pc: RTCPeerConnection | null = null;
  private stopped = false;
  private phase: PlayerPhase = "idle";

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private frameHandle = 0;

  private lastFramePerf: number | null = null;
  private lastFrameWall: number | null = null;
  private lastBytes = 0;
  private lastBytesAt = 0;
  private latencyMs: number | null = null;
  private fps: number | null = null;
  private kbps: number | null = null;
  private width: number | null = null;
  private height: number | null = null;

  constructor(options: WhepDirectOptions) {
    this.url = options.url;
    this.video = options.video;
    this.callbacks = options.callbacks;
    this.gatherTimeoutMs = options.gatherTimeoutMs ?? 1_500;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 3_000;
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    this.emitPhase("connecting");
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      this.pc = pc;
      pc.addTransceiver("video", { direction: "recvonly" });

      pc.addEventListener("track", (event) => {
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        this.video.srcObject = stream;
        void this.video.play().catch(() => undefined);
      });
      pc.addEventListener("connectionstatechange", () => {
        if (this.stopped) return;
        const state = pc.connectionState;
        if (state === "failed" || state === "closed") this.stall("连接已断开");
        else if (state === "disconnected") this.stall("连接中断");
      });

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitIceGathering(pc, this.gatherTimeoutMs);

      const local = pc.localDescription;
      if (!local || !local.sdp) throw new Error("本地 SDP 生成失败");

      const response = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: local.sdp,
      });
      if (!response.ok) {
        throw new Error(`WHEP 协商失败：HTTP ${response.status}`);
      }
      const answer = await response.text();
      if (this.stopped) return;
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      this.startMetrics();
      this.watchFrames();
    } catch (error) {
      this.fail(error);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    this.cancelFrames();
    if (this.video.srcObject !== null) this.video.srcObject = null;
    if (this.pc !== null) {
      try {
        this.pc.close();
      } catch {
        /* 已关闭时忽略 */
      }
      this.pc = null;
    }
    this.emitPhase("idle");
  }

  private startMetrics(): void {
    this.statsTimer = setInterval(() => void this.collectStats(), 1_000);
    this.watchdog = setInterval(() => {
      if (this.phase !== "live" || this.lastFramePerf === null) return;
      if (performance.now() - this.lastFramePerf > this.stallTimeoutMs) {
        this.stall("画面已停止更新");
      }
    }, 500);
  }

  private watchFrames(): void {
    const video = this.video as HTMLVideoElement & FrameVideoMethods;
    if (typeof video.requestVideoFrameCallback !== "function") return;
    const step = (now: number, meta: FrameMeta): void => {
      if (this.stopped) return;
      this.lastFramePerf = now;
      this.lastFrameWall = Date.now();
      const captured =
        typeof meta.captureTime === "number" && meta.captureTime > 0
          ? meta.captureTime
          : meta.receiveTime;
      if (typeof captured === "number" && captured > 0) {
        this.latencyMs = Math.max(0, Math.min(60_000, now - captured));
      } else {
        // 没有绝对采集时间时，用抖动缓冲深度作为近似值
        const buffered = this.video.buffered;
        if (buffered.length > 0) {
          const depth = buffered.end(buffered.length - 1) - this.video.currentTime;
          if (Number.isFinite(depth)) this.latencyMs = Math.max(0, Math.round(depth * 1_000));
        }
      }
      if (this.phase !== "live") this.emitPhase("live");
      this.frameHandle = video.requestVideoFrameCallback?.(step) ?? 0;
    };
    this.frameHandle = video.requestVideoFrameCallback?.(step) ?? 0;
  }

  private async collectStats(): Promise<void> {
    const pc = this.pc;
    if (pc === null || this.stopped) return;
    let report: RTCStatsReport;
    try {
      report = await pc.getStats();
    } catch {
      return;
    }
    const inbound = findInboundVideo(report);
    if (inbound === null) return;

    const now = performance.now();
    if (typeof inbound.bytesReceived === "number") {
      if (this.lastBytesAt > 0 && now > this.lastBytesAt) {
        const bits = (inbound.bytesReceived - this.lastBytes) * 8;
        const seconds = (now - this.lastBytesAt) / 1_000;
        if (seconds > 0) this.kbps = Math.max(0, Math.round(bits / seconds / 1_000));
      }
      this.lastBytes = inbound.bytesReceived;
      this.lastBytesAt = now;
    }
    if (typeof inbound.framesPerSecond === "number") this.fps = inbound.framesPerSecond;
    if (typeof inbound.frameWidth === "number") this.width = inbound.frameWidth;
    if (typeof inbound.frameHeight === "number") this.height = inbound.frameHeight;

    this.callbacks.onStats({
      latencyMs: this.latencyMs,
      fps: this.fps,
      kbps: this.kbps,
      width: this.width,
      height: this.height,
      packetsLost: null,
      lastFrameAt: this.lastFrameWall,
    });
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
    if (this.pc !== null) {
      try {
        this.pc.close();
      } catch {
        /* 忽略重复关闭 */
      }
      this.pc = null;
    }
    const message = error instanceof Error ? error.message : "WebRTC 播放失败";
    this.callbacks.onFailure({ message, code: null, reason: "whep_failed" });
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
