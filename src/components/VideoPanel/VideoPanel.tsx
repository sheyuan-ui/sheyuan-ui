import { useEffect, useRef, useState } from "react";
import { styled } from "@mui/material/styles";
import Hls from "hls.js";
import { USE_MOCK } from "../../api/client";
import { HUD } from "../../theme/theme";
import ShotPanel from "../Hud/ShotPanel";
import { useDetection } from "../../detect/useDetection";
import { paintDetections } from "../../detect/overlay";
import type { Detection } from "../../detect/yolo";

export type CameraEye = "left" | "right";

/** 左右目画面容器：两格直接拼接，外部分割线由 MainArea 统一给 */
const Eyes = styled("div")({
  position: "relative",
  display: "flex",
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  backgroundColor: "#04090f",
});

/** 当前展示的设备；顶栏切换设备后同步变化 */
const DeviceBadge = styled("div")({
  position: "absolute",
  top: 10,
  right: 12,
  zIndex: 6,
  padding: "1px 8px",
  borderRadius: 4,
  border: `1px solid ${HUD.lineSoft}`,
  backgroundColor: "rgba(4, 9, 15, 0.55)",
  fontFamily: '"Roboto Mono", "Consolas", monospace',
  fontSize: 10.5,
  letterSpacing: 0.5,
  fontVariantNumeric: "tabular-nums",
  color: HUD.text,
  pointerEvents: "none",
});

/** 演示画面按设备区分：01 为原始拍屏，02 使用镜像画面，其余用色彩区分 */
const FEEDS: Record<string, { src: string; filter?: string }> = {
  "01": { src: "/modules/main.png" },
  "02": { src: "/modules/main-02.png", filter: "brightness(0.97) saturate(0.94)" },
  "03": { src: "/modules/main.png", filter: "brightness(0.92) saturate(0.86)" },
  "04": { src: "/modules/main.png", filter: "contrast(1.08) brightness(0.9)" },
};

const feedFor = (deviceId: string | null) =>
  (deviceId ? FEEDS[deviceId.split("-").pop() ?? ""] : undefined) ?? FEEDS["01"];

/** 画面左上角的眼睛标识 */
const EyeLabel = styled("div")({
  position: "absolute",
  top: 10,
  left: 12,
  zIndex: 6,
  display: "flex",
  alignItems: "center",
  gap: 6,
  padding: "1px 8px",
  borderRadius: 4,
  fontSize: 10.5,
  letterSpacing: 0.8,
  color: HUD.textDim,
  backgroundColor: "rgba(4, 9, 15, 0.55)",
  border: `1px solid ${HUD.lineSoft}`,
  "&::before": {
    content: '""',
    width: 5,
    height: 5,
    borderRadius: "50%",
    backgroundColor: HUD.cyan,
    boxShadow: "0 0 4px rgba(63, 178, 255, 0.5)",
  },
});

type EyeState = "dual" | "expanded" | "collapsed";

/** 单路画面格：靠 flex-grow 过渡实现双目 ⇄ 单画面的平滑缩放 */
const EyeCell = styled("div")<{ $state: EyeState }>(({ $state }) => ({
  position: "relative",
  display: "flex",
  flex: $state === "collapsed" ? "0 1 0px" : "1 1 0px",
  minWidth: 0,
  minHeight: 0,
  overflow: "hidden",
  opacity: $state === "collapsed" ? 0 : 1,
  pointerEvents: $state === "collapsed" ? "none" : "auto",
  transition:
    "flex-grow 320ms cubic-bezier(0.25, 0.8, 0.3, 1), opacity 180ms ease",
}));

/** 隐藏的原始解码视频：只负责拉一次流、解码一次 */
const HiddenVideo = styled("video")({
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  opacity: 0,
  pointerEvents: "none",
  zIndex: 0,
});

/** 左右目各自的绘制画布：从同一帧裁各自半边 */
const SbsCanvas = styled("canvas")({
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  display: "block",
  backgroundColor: "#04090f",
});

const ModeTag = styled("span")({
  position: "absolute",
  right: 12,
  bottom: 10,
  zIndex: 7,
  padding: "1px 6px",
  borderRadius: 4,
  border: `1px solid ${HUD.lineSoft}`,
  backgroundColor: "rgba(4, 9, 15, 0.6)",
  fontSize: 10,
  letterSpacing: 0.6,
  color: HUD.gold,
  pointerEvents: "none",
});

/** 检测状态标签：左下角显示推理状态与目标数 */
const DetTag = styled("span")({
  position: "absolute",
  left: 12,
  bottom: 10,
  zIndex: 7,
  padding: "1px 6px",
  borderRadius: 4,
  border: `1px solid ${HUD.lineSoft}`,
  backgroundColor: "rgba(4, 9, 15, 0.6)",
  fontSize: 10,
  letterSpacing: 0.6,
  color: HUD.cyan,
  pointerEvents: "none",
});

/** 把源视频的一块区域等比缩放（contain）居中绘制到画布 */
function paintHalf(
  canvas: HTMLCanvasElement | null,
  src: HTMLVideoElement,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
) {
  if (canvas === null) return;
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  if (cw <= 0 || ch <= 0) return;
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const ctx = canvas.getContext("2d");
  if (ctx === null) return;
  ctx.fillStyle = "#04090f";
  ctx.fillRect(0, 0, cw, ch);
  // 等比缩放到完全放进画布（不放大裁切），居中留边
  const scale = Math.min(cw / sw, ch / sh);
  const dw = sw * scale;
  const dh = sh * scale;
  const dx = (cw - dw) / 2;
  const dy = (ch - dh) / 2;
  ctx.drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh);
}

/**
 * 单解码器双目：一个 <video> 只拉一次 SBS 流、只解码一次；
 * 左右目各用 <canvas> 从同一帧裁左/右半边绘制，因此逐帧完全同步。
 */
function SbsLive({
  deviceId,
  expanded,
  onToggle,
}: {
  deviceId: string;
  expanded: CameraEye | null;
  onToggle: (eye: CameraEye) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const leftCanvasRef = useRef<HTMLCanvasElement>(null);
  const rightCanvasRef = useRef<HTMLCanvasElement>(null);
  const [latency, setLatency] = useState<number | null>(null);

  // T12 检测叠加：YOLOv8n 推理，结果叠加到左右目画布
  const det = useDetection({
    modelUrl: import.meta.env.VITE_MODEL_URL || "/models/yolov8n.onnx",
  });
  const detectionsRef = useRef<Detection[]>([]);
  const detectFnRef = useRef(det.detect);
  useEffect(() => {
    detectionsRef.current = det.detections;
  }, [det.detections]);
  useEffect(() => {
    detectFnRef.current = det.detect;
  }, [det.detect]);

  const stateOf = (eye: CameraEye): EyeState =>
    expanded === null ? "dual" : expanded === eye ? "expanded" : "collapsed";

  // 单例播放器：HLS（低延迟），一个 <video> 解码一次，画布裁左右半
  useEffect(() => {
    const video = videoRef.current;
    if (video === null) return;
    const tpl = (import.meta.env.VITE_HLS_URL ?? "").trim();
    if (tpl === "") return;
    const url = tpl.replace("{deviceId}", encodeURIComponent(deviceId));

    setLatency(null);
    let hls: Hls | null = null;
    let timer = 0;

    if (Hls.isSupported()) {
      hls = new Hls({
        lowLatencyMode: true,
        backBufferLength: 3,
        maxBufferLength: 2,
        maxMaxBufferLength: 2,
        // 更贴边：目标 0.5s，超过 1.0s 就纠偏；追帧上限 1.5x
        liveSyncDuration: 0.5,
        liveMaxLatencyDuration: 1.0,
        maxLiveSyncPlaybackRate: 1.5,
      });
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.play().catch(() => {});
      });
      let ema = -1;
      let over = 0;
      timer = window.setInterval(() => {
        const v = hls?.latency;
        if (v === undefined || !Number.isFinite(v) || v < 0) return;
        // 指数平滑，读数更稳定（不改变实际播放，只平滑显示）
        ema = ema < 0 ? v : ema * 0.7 + v * 0.3;
        setLatency(ema);
        // 漂移纠偏：延迟持续 >1.1s 时跳回 hls 推荐的直播位置，避免停在 1.5s
        over = v > 1.1 ? over + 1 : 0;
        if (over >= 2) {
          over = 0;
          const pos = hls?.liveSyncPosition;
          if (
            pos !== undefined &&
            pos !== null &&
            Math.abs(video.currentTime - pos) > 0.3
          ) {
            try {
              video.currentTime = pos;
            } catch {
              /* 忽略无效 seek */
            }
          }
        }
      }, 500);
    } else if (video.canPlayType("application/vnd.apple.mpegurl") !== "") {
      video.src = url;
      video.preload = "auto";
      video.load();
      video.play().catch(() => {});
    }

    return () => {
      if (timer !== 0) window.clearInterval(timer);
      if (hls !== null) hls.destroy();
    };
  }, [deviceId]);

  // 绘制循环：仅在视频帧推进时重绘，两路取同一帧的左右半；
  // 每 ~333ms 对左半屏跑一次检测，结果叠加到左右目画布。
  useEffect(() => {
    let raf = 0;
    let lastTime = -1;
    let lastDet = 0;
    const DET_INTERVAL_MS = 333;
    const loop = () => {
      const src = videoRef.current;
      if (src !== null && src.videoWidth > 0) {
        const t = src.currentTime;
        if (t !== lastTime) {
          lastTime = t;
          const w = src.videoWidth;
          const h = src.videoHeight;
          const half = w / 2;
          paintHalf(leftCanvasRef.current, src, 0, 0, half, h);
          paintHalf(rightCanvasRef.current, src, half, 0, half, h);

          // 检测框叠加（左半屏推理结果同时叠加到左右目，双目视差可忽略）
          const boxes = detectionsRef.current;
          if (boxes.length > 0) {
            paintDetections(leftCanvasRef.current, boxes, half, h);
            paintDetections(rightCanvasRef.current, boxes, half, h);
          }

          // 抽帧推理：时间节流，避免抢占解码/渲染
          const now = performance.now();
          if (now - lastDet >= DET_INTERVAL_MS) {
            lastDet = now;
            detectFnRef.current(src, half, h, 0, 0);
          }
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <>
      <HiddenVideo ref={videoRef} muted playsInline autoPlay />
      <EyeCell $state={stateOf("left")} onDoubleClick={() => onToggle("left")}>
        <SbsCanvas ref={leftCanvasRef} />
        <EyeLabel>左目</EyeLabel>
      </EyeCell>
      <EyeCell $state={stateOf("right")} onDoubleClick={() => onToggle("right")}>
        <SbsCanvas ref={rightCanvasRef} />
        <EyeLabel>右目</EyeLabel>
      </EyeCell>
      {latency !== null ? (
        <ModeTag>HLS · 延迟 {latency.toFixed(1)}s</ModeTag>
      ) : null}
      <DetTag>
        {det.error
          ? "DET · 加载失败"
          : !det.ready
            ? "DET · 加载中…"
            : det.running
              ? "DET · 推理中"
              : `DET · ${det.detections.length} 目标`}
      </DetTag>
    </>
  );
}

interface VideoPanelProps {
  /** 当前展示的设备；由顶栏设备菜单切换 */
  deviceId: string | null;
  expanded: CameraEye | null;
  onToggle: (eye: CameraEye) => void;
}

/**
 * 主视图：左右目两路画面拼成一块。
 * - 实时：单解码器 SBS 方案 —— 一个 <video> 拉一条左右并排流，
 *   左右目各用 <canvas> 从同一帧裁半边绘制，逐帧同步。
 * - 本地演示（默认 mock）仍用演示截图占位。
 * 双击某一路画面 → 该路平滑放大成单画面；再双击 → 回到双目。
 */
export default function VideoPanel({ deviceId, expanded, onToggle }: VideoPanelProps) {
  const stateOf = (eye: CameraEye): EyeState =>
    expanded === null ? "dual" : expanded === eye ? "expanded" : "collapsed";
  const feed = feedFor(deviceId);
  const deviceText = deviceId ?? "未选择设备";
  const demo = USE_MOCK || deviceId === null;

  const renderDemo = (eye: CameraEye, label: string) => (
    <ShotPanel
      src={feed.src}
      imageFilter={feed.filter}
      alt={`${deviceText} ${label}采集画面 · 双手关键点实时追踪`}
      onPictureDoubleClick={() => onToggle(eye)}
      wheelZoom={expanded === eye}
      style={{ flex: 1 }}
    />
  );

  return (
    <Eyes>
      <DeviceBadge>{deviceText}</DeviceBadge>
      {demo ? (
        <>
          <EyeCell $state={stateOf("left")}>
            {renderDemo("left", "左目")}
            <EyeLabel>左目</EyeLabel>
          </EyeCell>
          <EyeCell $state={stateOf("right")}>
            {renderDemo("right", "右目")}
            <EyeLabel>右目</EyeLabel>
          </EyeCell>
        </>
      ) : (
        <SbsLive
          deviceId={deviceId as string}
          expanded={expanded}
          onToggle={onToggle}
        />
      )}
    </Eyes>
  );
}
