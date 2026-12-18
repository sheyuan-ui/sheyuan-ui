/**
 * T10 媒体网关适配层：把浏览器的 SDP offer 交给媒体网关（MediaMTX / Go2RTC），换回 answer。
 * 只做协商与信令转发，不搬运媒体流；未配置网关时用占位实现明确报错。
 */
import type { IceServerConfig } from "../contracts/types.ts";
import { HttpError } from "../server/http-errors.ts";

/** 网关返回的协商结果 */
export interface GatewayAnswer {
  answer_sdp: string;
  ice_servers: IceServerConfig[];
}

export interface CreateAnswerInput {
  device_id: string;
  preview_id: string;
  offer_sdp: string;
  /** 客户端可连的信令地址，随应答下发 */
  signal_url: string;
}

export interface ForwardCandidateInput {
  device_id: string;
  preview_id: string;
  candidate: unknown;
}

export interface ClosePreviewInput {
  device_id: string;
  preview_id: string;
}

/**
 * 媒体网关：把浏览器的 SDP offer 交给转封装服务（MediaMTX / Go2RTC 等），拿回 answer。
 * 媒体流本身不经过本服务，本接口只负责协商与信令转发。
 */
export interface MediaGateway {
  readonly kind: string;
  createAnswer(input: CreateAnswerInput): Promise<GatewayAnswer>;
  sendCandidate?(input: ForwardCandidateInput): Promise<void>;
  close?(input: ClosePreviewInput): Promise<void>;
}

export interface HttpWhepGatewayOptions {
  /** 转封装服务的 WHEP 基地址，例如 http://127.0.0.1:8889/helmet */
  baseUrl: string;
  /** URL 模板（含 {device} 时优先），例如 http://127.0.0.1:1984/api/webrtc?src={device} */
  templateUrl?: string;
  /** 未用模板时拼在设备号后的后缀，MediaMTX 需要 /whep */
  pathSuffix?: string;
  /** 协商超时，默认 5 秒 */
  timeoutMs?: number;
  /** 下发给浏览器的 ICE 服务器；局域网直连可为空数组 */
  iceServers?: IceServerConfig[];
}

/**
 * 标准 WHEP 客户端：POST offer（application/sdp），返回 answer。
 * 设备在网关上的路径按 device_id 约定；也支持 URL 模板以适配 go2rtc（?src=）。
 */
export class HttpWhepGateway implements MediaGateway {
  readonly kind = "whep";
  private readonly baseUrl: string;
  private readonly templateUrl: string | null;
  private readonly pathSuffix: string;
  private readonly timeoutMs: number;
  private readonly iceServers: IceServerConfig[];

  constructor(options: HttpWhepGatewayOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.templateUrl =
      options.templateUrl?.trim() ||
      (this.baseUrl.includes("{device}") ? this.baseUrl : null);
    this.pathSuffix = options.pathSuffix ?? "";
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.iceServers = options.iceServers ?? [];
  }

  async createAnswer(input: CreateAnswerInput): Promise<GatewayAnswer> {
    const device = encodeURIComponent(input.device_id);
    const url =
      this.templateUrl !== null
        ? this.templateUrl.replace("{device}", device)
        : `${this.baseUrl}/${device}${this.pathSuffix}`;
    // 浏览器生成的 SDP 末行常常没有换行，MediaMTX 解析到结尾会报 “failed to unmarshal SDP: EOF”，
    // 这里统一补齐 CRLF 再转发。
    const offerSdp = input.offer_sdp.endsWith("\n") ? input.offer_sdp : `${input.offer_sdp}\r\n`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/sdp", accept: "application/sdp, application/json" },
        body: offerSdp,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.name : "unknown";
      throw new HttpError("DEVICE_UNREACHABLE", "转封装服务不可达，协商失败", {
        reason: "media_gateway_unreachable",
        cause: reason,
      });
    }

    if (response.status === 404) {
      throw new HttpError("DEVICE_UNREACHABLE", "设备流不存在，可能尚未开流", {
        reason: "stream_absent",
      });
    }
    if (!response.ok) {
      throw new HttpError("DEVICE_UNREACHABLE", `转封装服务拒绝协商：HTTP ${response.status}`, {
        reason: "negotiation_rejected",
      });
    }

    const rawAnswer = await this.readAnswer(response);
    if (!rawAnswer.includes("m=")) {
      throw new HttpError("DEVICE_UNREACHABLE", "转封装服务返回的 answer 不合法", {
        reason: "negotiation_invalid",
      });
    }
    // readAnswer 会 trim 掉结尾换行，而浏览器的 SDP 解析器要求最后一行也有行尾，
    // 否则会报 “a=end-of-candidates Invalid SDP line”。
    const answerSdp = rawAnswer.endsWith("\n") ? rawAnswer : `${rawAnswer}\r\n`;
    return { answer_sdp: answerSdp, ice_servers: this.iceServers };
  }

  private async readAnswer(response: Response): Promise<string> {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const payload = (await response.json()) as Record<string, unknown>;
      const value = payload.sdp ?? payload.answer_sdp ?? payload.answer;
      return typeof value === "string" ? value.trim() : "";
    }
    return (await response.text()).trim();
  }
}

/** 未配置网关时的占位实现：明确告知“通道未接入”，不伪装成设备故障。 */
export class UnavailableGateway implements MediaGateway {
  readonly kind = "unavailable";

  createAnswer(): Promise<GatewayAnswer> {
    return Promise.reject(
      new HttpError("DEVICE_UNREACHABLE", "预览转发通道未配置（HELMET_HUB_MEDIA_GATEWAY_URL）", {
        reason: "media_gateway_unconfigured",
      }),
    );
  }
}

function parseIceServers(raw: string | undefined): IceServerConfig[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is IceServerConfig =>
        typeof item === "object" && item !== null && typeof (item as { urls?: unknown }).urls !== "undefined",
    );
  } catch {
    return [];
  }
}

/** 按环境变量选择网关实现；未配置时返回占位实现，接口照常可调用但会明确报错。 */
export function gatewayFromEnv(env: NodeJS.ProcessEnv = process.env): MediaGateway {
  const baseUrl = env.HELMET_HUB_MEDIA_GATEWAY_URL;
  if (baseUrl === undefined || baseUrl.trim().length === 0) return new UnavailableGateway();
  return new HttpWhepGateway({
    baseUrl: baseUrl.trim(),
    pathSuffix: env.HELMET_HUB_MEDIA_GATEWAY_PATH_SUFFIX ?? "",
    timeoutMs: Number(env.HELMET_HUB_MEDIA_GATEWAY_TIMEOUT_MS ?? 5_000),
    iceServers: parseIceServers(env.HELMET_HUB_ICE_SERVERS),
  });
}
