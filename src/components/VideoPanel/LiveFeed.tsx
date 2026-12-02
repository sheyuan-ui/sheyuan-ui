/**
 * T11 实时画面：桌面走 WHEP（WebRTC），Android 走 MSE（go2rtc），失败时按 VITE_SNAPSHOT_URL 走 JPEG 回退。
 * 断流立即出遮罩并显示最后帧时间；恢复收到新帧后自动撤掉遮罩。
 * 从未连接成功且没有 JPEG 回退时，展示演示画面并明确标注，不冒充实时。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { styled } from "@mui/material/styles";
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

const Retry = styled("button")({
  marginTop: 4,
  padding: "3px 12px",
  borderRadius: 4,
  border: `1px solid ${HUD.lineSoft}`,
  backgroundColor: "transparent",
  color: HUD.cyan,
  fontSize: 11,
  letterSpacing: 0.8,
  cursor: "pointer",
  "&:hover": { borderColor: HUD.cyan },
});

const Stats = styled("div")({
  position: "absolute",
  left: 12,
  bottom: 10,
  zIndex: 6,
  padding: "2px 8px",
  borderRadius: 4,
  border: `1px solid ${HUD.lineSoft}`,
  backgroundColor: "rgba(4, 9, 15, 0.6)",
  fontFamily: '"Roboto Mono", "Consolas", monospace',
  fontSize: 10.5,
  fontVariantNumeric: "tabular-nums",
  letterSpacing: 0.4,
  color: HUD.textDim,
  pointerEvents: "none",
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
  const videoRef = useRef<HTMLVideoElement>(null);
  const { phase, stats, failure, retry, transport } = useLiveStream(deviceId, true, videoRef);
  const snapshotUrl = useMemo(() => snapshotUrlFor(deviceId, eye), [deviceId, eye]);
  const [jpegTick, setJpegTick] = useState(0);
  const [jpegBroken, setJpegBroken] = useState(false);

  const jpegActive = snapshotUrl !== null && phase === "failed" && !jpegBroken;

  useEffect(() => {
    setJpegBroken(false);
  }, [snapshotUrl, deviceId]);

  // JPEG 回退按 1 fps 拉取，足够看清现场，又不占用带宽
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
          <Retry type="button" onClick={retry}>
            立即重连
          </Retry>
        </Mask>
      ) : null}

      {phase === "failed" ? (
        <Mask>
          <Title>{jpegActive ? "已切换 JPEG 回退" : "无法建立实时预览"}</Title>
          <Hint>{failure?.message ?? "协商失败"}</Hint>
          {failure?.reason !== null && failure?.reason !== undefined ? (
            <Hint>{failure.reason}</Hint>
          ) : null}
          {jpegActive ? null : (
            <Retry type="button" onClick={retry}>
              重试
            </Retry>
          )}
        </Mask>
      ) : null}

      {phase === "live" ? (
        <Stats>
          {transport === "mse" ? "MSE" : "WebRTC"} · {formatStats(stats)}
        </Stats>
      ) : null}
      {jpegSrc !== null ? <ModeTag>JPEG 回退 · 1fps</ModeTag> : null}
      {showDemo ? <ModeTag>演示画面 · 未接入实时流</ModeTag> : null}
    </Root>
  );
}

function formatStats(stats: {
  latencyMs: number | null;
  fps: number | null;
  kbps: number | null;
  width: number | null;
  height: number | null;
}): string {
  const latency = stats.latencyMs === null ? "—" : `${Math.round(stats.latencyMs)}ms`;
  const fps = stats.fps === null ? "—" : `${Math.round(stats.fps)}fps`;
  const kbps = stats.kbps === null ? "—" : `${(stats.kbps / 1_000).toFixed(1)}Mbps`;
  const size =
    stats.width !== null && stats.height !== null ? `${stats.width}×${stats.height}` : null;
  return [`延迟 ${latency}`, fps, kbps, size].filter((item) => item !== null).join(" · ");
}

function formatClock(timestamp: number | null): string {
  if (timestamp === null) return "—";
  return new Date(timestamp).toLocaleTimeString("zh-CN", { hour12: false });
}
