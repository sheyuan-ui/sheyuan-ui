/**
 * 运行时配置：部署后只需改 web-dist/helmet-config.json 就能切换板子地址，
 * 不必重新构建前端（板子 IP 会随热点/网段变化）。
 *
 * helmet-config.json 示例：
 *   { "boardHost": "192.168.43.206" }
 * 也支持直接给完整地址：
 *   { "whepUrl": "http://192.168.43.206:8889/helmet/whep" }
 */
export interface HelmetRuntimeConfig {
  /** 板子地址（只写 IP 或主机名），用于拼 WHEP 端点 */
  boardHost?: string;
  /** MediaMTX 路径名，默认 helmet */
  whepPath?: string;
  /** 完整 WHEP 地址，优先级最高 */
  whepUrl?: string;
  /** 算法结果 WebSocket 地址 */
  algoWsUrl?: string;
}

/** 板端 MediaMTX 的 WebRTC(HTTP) 端口 */
const WHEP_PORT = 8889;
const DEFAULT_WHEP_PATH = "helmet";

let config: HelmetRuntimeConfig = {};

const readStr = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

/** 页面启动前调用一次；没有配置文件或解析失败就静默退回构建时变量 */
export async function loadRuntimeConfig(): Promise<void> {
  try {
    // 加超时：静态服务抖动时不能让首屏一直空着
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 1200);
    const res = await fetch("/helmet-config.json", {
      cache: "no-store",
      signal: ctrl.signal,
    });
    window.clearTimeout(timer);
    if (!res.ok) return;
    const raw = (await res.json()) as Record<string, unknown>;
    config = {
      boardHost: readStr(raw.boardHost),
      whepPath: readStr(raw.whepPath),
      whepUrl: readStr(raw.whepUrl),
      algoWsUrl: readStr(raw.algoWsUrl),
    };
  } catch {
    config = {};
  }
}

export const runtimeConfig = (): HelmetRuntimeConfig => config;

/** WHEP 端点模板：运行时 whepUrl > boardHost 拼装 > 构建变量 VITE_WHEP_URL */
export function whepUrlTemplate(): string {
  if (config.whepUrl !== undefined) return config.whepUrl;
  if (config.boardHost !== undefined) {
    return `http://${config.boardHost}:${WHEP_PORT}/${config.whepPath ?? DEFAULT_WHEP_PATH}/whep`;
  }
  return (import.meta.env.VITE_WHEP_URL ?? "").trim();
}

/** 算法结果 WS 地址：运行时 algoWsUrl > 构建变量 > 平板本地管理服务
 *
 * 默认订阅 algorithm.result（板子推来的原始融合结果），Hub 初始订阅就包含，
 * 不需要 subscribe_frames。
 */
export function algoWsUrl(): string {
  const direct = config.algoWsUrl;
  if (direct !== undefined) {
    return direct;
  }
  const vite = (import.meta.env.VITE_ALGO_WS_URL ?? "").trim();
  if (vite) return vite;
  // 平板管理服务统一跑 8081，直接订阅 algorithm.result
  return "ws://127.0.0.1:8081/ws?topics=algorithm.result";
}
