/**
 * T11 实时画面 · 平板本地一体化部署 v2
 *
 * 传输优先级：HLS > MSE > WHEP
 * - HLS：go2rtc `/api/stream.m3u8?src=`，标准 TS 分片 + CORS，Android Chrome 原生支持，零依赖
 *   （不直接用 MediaMTX HLS：它用 Secure cookie 维持会话，纯 HTTP 下浏览器会丢弃 cookie）
 * - MSE：go2rtc /api/ws?src=，WebSocket + fMP4，手写协议栈（备用）
 * - WHEP：WebRTC，Android 15 上因 netlink 权限问题必然失败（弃用）
 *
 * HLS 模式下完全绕过 useLiveStream，直接原生 <video>，
 * autoplay + muted + playsInline 是 Android 浏览器视频自动播放三件套。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { styled } from "@mui/material/styles";
import Hls from "hls.js";
import { HUD } from "../../theme/theme";
import { useLiveStream } from "../../player/useLiveStream";
import { snapshotUrlFor } from "../../player/whep";

interface LiveFeedProps {
  deviceId: string;
  eye: "left" | "right";
  alt: string;
  /** 无法建立实时流时展示的演示画面 */
  demoSrc: string;
  demoFilter?: string;
  onPictureDoubleClick?: () => void;
}

const Root = styled("div")({
  position: "relative",
  display: "flex",
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  overflow: "hidden",
  backgroundColor: "#04090f",
});

const Media = styled("video")({
  width: "100%",
  height: "100%",
  objectFit: "contain",
  display: "block",
  backgroundColor: "#04090f",
});

const Still = styled("img")({
  width: "100%",
  height: "100%",
  objectFit: "contain",
  display: "block",
  backgroundColor: "#04090f",
});

const Mask = styled("div")({
  position: "absolute",
  inset: 0,
  zIndex: 5,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: 8,
  padding: "0 16px",
  backgroundColor: "rgba(3, 7, 15, 0.74)",
  textAlign: "center",
});

const Title = styled("span")({
  fontSize: 13,
  letterSpacing: 2,
  color: HUD.text,
});

const Hint = styled("span")({
  fontSize: 11,
  letterSpacing: 0.3,
  lineHeight: 1.6,
  color: HUD.textDim,
});

const ModeTag = styled("span")({
  position: "absolute",
  right: 12,
  bottom: 10,
  zIndex: 6,
  padding: "1px 6px",
  borderRadius: 4,
  border: `1px solid ${HUD.lineSoft}`,
  backgroundColor: "rgba(4, 9, 15, 0.6)",
  fontSize: 10,
  letterSpacing: 0.6,
  color: HUD.gold,
  pointerEvents: "none",
});

export default function LiveFeed({
  deviceId,
  eye,
  alt,
  demoSrc,
  demoFilter,
  onPictureDoubleClick,
}: LiveFeedProps) {
  const hlsUrl = useMemo(() => {
    const tpl = (import.meta.env.VITE_HLS_URL ?? "").trim();
    if (!tpl) return null;
    return tpl.replace("{deviceId}", encodeURIComponent(deviceId));
  }, [deviceId]);

  // ═══════════════════════════════════════════════════════
  // 路径 A：HLS 直出（零依赖，Android Chrome 原生支持）
  // ═══════════════════════════════════════════════════════
  if (hlsUrl !== null) {
    return (
      <HlsVideo
        hlsUrl={hlsUrl}
        eye={eye}
        alt={alt}
        onDoubleClick={onPictureDoubleClick}
      />
    );
  }

  // ═══════════════════════════════════════════════════════
  // 路径 B：MSE / WHEP（保留备用，外部网关场景）
  // ═══════════════════════════════════════════════════════
  return <MseOrWhepFeed {...{ deviceId, eye, alt, demoSrc, demoFilter, onPictureDoubleClick }} />;
}

function MseOrWhepFeed({
  deviceId,
  eye,
  alt,
  demoSrc,
  demoFilter,
  onPictureDoubleClick,
}: LiveFeedProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const { phase, stats, failure, transport } = useLiveStream(deviceId, true, videoRef);
  const snapshotUrl = useMemo(() => snapshotUrlFor(deviceId, eye), [deviceId, eye]);
  const [jpegTick, setJpegTick] = useState(0);
  const [jpegBroken, setJpegBroken] = useState(false);

  const jpegActive = snapshotUrl !== null && phase === "failed" && !jpegBroken;

  useEffect(() => {
    setJpegBroken(false);
  }, [snapshotUrl, deviceId]);

  useEffect(() => {
    if (!jpegActive) return;
    const timer = setInterval(() => setJpegTick((value) => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [jpegActive]);

  const jpegSrc =
    jpegActive && snapshotUrl !== null
      ? `${snapshotUrl}${snapshotUrl.includes("?") ? "&" : "?"}t=${jpegTick}`
      : null;

  const connecting = phase === "idle" || phase === "connecting";
  const showDemo = phase === "failed" && !jpegActive;

  return (
    <Root onDoubleClick={onPictureDoubleClick}>
      <Media ref={videoRef} muted playsInline autoPlay aria-label={alt} />
      {jpegSrc !== null ? (
        <Still
          src={jpegSrc}
          alt={alt}
          draggable={false}
          style={{ position: "absolute", inset: 0, zIndex: 2 }}
          onError={() => setJpegBroken(true)}
        />
      ) : null}
      {showDemo ? (
        <Still
          src={encodeURI(demoSrc)}
          alt={`${alt}（演示画面）`}
          draggable={false}
          style={{ position: "absolute", inset: 0, zIndex: 2, filter: demoFilter }}
        />
      ) : null}

      {connecting ? (
        <Mask>
          <Title>正在建立预览</Title>
          <Hint>{deviceId} · 等待协商与首帧</Hint>
        </Mask>
      ) : null}

      {phase === "stalled" ? (
        <Mask>
          <Title>信号中断</Title>
          <Hint>最后帧 {formatClock(stats.lastFrameAt)}</Hint>
          <Hint>正在尝试自动重连</Hint>
        </Mask>
      ) : null}

      {phase === "failed" ? (
        <Mask>
          <Title>{jpegActive ? "已切换 JPEG 回退" : "无法建立实时预览"}</Title>
          <Hint>{failure?.message ?? "协商失败"}</Hint>
        </Mask>
      ) : null}

      {jpegSrc !== null ? <ModeTag>JPEG 回退 · 1fps</ModeTag> : null}
      {showDemo ? <ModeTag>演示画面 · 未接入实时流</ModeTag> : null}
      {phase === "live" ? (
        <ModeTag>{transport === "mse" ? "MSE" : "WebRTC"} · 实时</ModeTag>
      ) : null}
    </Root>
  );
}

const MAX_HLS_RETRY = 5;

function HlsVideo({
  hlsUrl,
  eye,
  alt,
  onDoubleClick,
}: {
  hlsUrl: string;
  eye: "left" | "right";
  alt: string;
  onDoubleClick?: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<"native" | "hlsjs" | "none">("native");
  const [stage, setStage] = useState<"init" | "manifest" | "playing" | "error">("init");

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let cancelled = false;
    setStage("init");
    const sep = hlsUrl.includes("?") ? "&" : "?";
    const url =
      hlsUrl + sep + "eye=" + eye + (attempt > 0 ? "&_r=" + attempt : "");

    const fail = (message: string) => {
      if (cancelled) return;
      setStage("error");
      setError(message);
      if (attempt < MAX_HLS_RETRY) {
        window.setTimeout(() => {
          if (!cancelled) setAttempt((value) => value + 1);
        }, 1500);
      }
    };

    const startPlayback = () => {
      video.play().catch((err) => console.warn(`[HLS:${eye}] play() rejected:`, err));
    };

    const onPlaying = () => {
      if (cancelled) return;
      setStage("playing");
      setError(null);
    };
    video.addEventListener("playing", onPlaying);

    let hls: Hls | null = null;
    let removeNativeError: (() => void) | null = null;

    // 优先 hls.js（MSE 软解）：部分厂商浏览器声称支持原生 HLS（canPlayType 返回 maybe），
    // 实际播放必报 code=4，因此只要 MSE 可用就走 hls.js；原生仅作兜底。
    const nativeSupport = video.canPlayType("application/vnd.apple.mpegurl");

    if (Hls.isSupported()) {
      setMode("hlsjs");
      hls = new Hls({
        lowLatencyMode: true,
        backBufferLength: 30,
        maxBufferLength: 10,
        liveSyncDurationCount: 3,
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!cancelled) setStage("manifest");
        startPlayback();
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        console.error(`[HLS.js:${eye}] fatal ${data.type}/${data.details} url=${url}`);
        fail(`hls.js ${data.details}`);
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else if (nativeSupport) {
      setMode("native");
      const onErr = () => {
        const code = video.error?.code ?? -1;
        const msg = video.error?.message ?? "unknown";
        console.error(`[HLS-native:${eye}] error code=${code} msg=${msg} url=${url}`);
        fail(`原生 code=${code} ${msg}`);
      };
      video.addEventListener("error", onErr);
      removeNativeError = () => video.removeEventListener("error", onErr);

      video.preload = "auto";
      video.src = url;
      video.load();
      startPlayback();
    } else {
      setMode("none");
      fail("浏览器不支持 HLS（无 MSE 且无原生能力）");
    }

    return () => {
      cancelled = true;
      video.removeEventListener("playing", onPlaying);
      removeNativeError?.();
      if (hls !== null) hls.destroy();
      if (nativeSupport) {
        video.removeAttribute("src");
        video.load();
      }
    };
  }, [hlsUrl, eye, attempt]);

  const givingUp = error !== null && attempt >= MAX_HLS_RETRY;
  const modeLabel =
    mode === "native" ? "HLS · 原生" : mode === "hlsjs" ? "HLS · hls.js" : "HLS · 不支持";
  const stageTitle =
    stage === "error"
      ? givingUp
        ? "HLS 加载失败"
        : "HLS 出错，正在重试"
      : stage === "manifest"
        ? "已解析清单，等待首帧"
        : stage === "playing"
          ? ""
          : "正在加载 HLS";

  return (
    <Root onDoubleClick={onDoubleClick}>
      <Media ref={videoRef} muted playsInline autoPlay controls={false} aria-label={alt} />
      {stage !== "playing" ? (
        <Mask>
          <Title style={{ fontSize: 18 }}>{stageTitle}</Title>
          <Hint style={{ fontSize: 13 }}>
            {modeLabel} · 第 {attempt + 1} 次尝试
          </Hint>
          {error !== null ? <Hint style={{ fontSize: 13 }}>{error}</Hint> : null}
        </Mask>
      ) : null}
      <ModeTag>{modeLabel}</ModeTag>
    </Root>
  );
}

function formatClock(timestamp: number | null): string {
  if (timestamp === null) return "—";
  return new Date(timestamp).toLocaleTimeString("zh-CN", { hour12: false });
}
