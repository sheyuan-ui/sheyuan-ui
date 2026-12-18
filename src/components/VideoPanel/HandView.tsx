/**
 * 手部图：复用主画面的解码帧，只画左目半边，并叠加算法端结果
 * （鸡只检测框 + 手部骨架）。左右两格画面保持原始图像，不叠加任何检测。
 */
import { useEffect, useRef, useState } from "react";
import { styled } from "@mui/material/styles";
import { HUD } from "../../theme/theme";
import { sharedVideo } from "../../player/sharedVideo";
import { useAlgorithmFrames } from "../../algo/useAlgorithmFrames";
import { paintDetections, paintHands } from "../../detect/overlay";
import { algoWsUrl } from "../../config/runtime";

/**
 * 算法结果超过这个时间就认为不新鲜，不再叠加。
 * 板端每次启动都有几秒预热空窗，放宽到 3 秒避免边界抖动时框闪没。
 */
const FRESH_MS = 3000;

const Root = styled("div")({
  position: "relative",
  display: "flex",
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  overflow: "hidden",
  backgroundColor: "#04090f",
});

const Canvas = styled("canvas")({
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  display: "block",
  backgroundColor: "#04090f",
});

/** 左下角算法状态：与原来的 ALGO 标签一致 */
const AlgoTag = styled("span")({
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

const Placeholder = styled("span")({
  position: "absolute",
  left: "50%",
  top: "50%",
  transform: "translate(-50%, -50%)",
  fontSize: 11,
  letterSpacing: 0.6,
  color: HUD.textDim,
  pointerEvents: "none",
});

/** 把源视频的一块区域等比缩放（contain）居中绘制到画布 */
export function paintCrop(
  canvas: HTMLCanvasElement,
  src: HTMLVideoElement,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
) {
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
  const scale = Math.min(cw / sw, ch / sh);
  const dw = sw * scale;
  const dh = sh * scale;
  ctx.drawImage(src, sx, sy, sw, sh, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
}

export default function HandView() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [live, setLive] = useState(false);
  /** 已连接但还没收到任何结果时的等待时长，用于提示"算法启动中" */
  const [waitedMs, setWaitedMs] = useState(0);
  const ALGO_ON = (import.meta.env.VITE_ALGO_OVERLAY ?? "true") !== "false";
  const algo = useAlgorithmFrames(algoWsUrl(), ALGO_ON);
  const latestRef = useRef(algo.latestRef);
  latestRef.current = algo.latestRef;

  // 板端启动后要几秒预热才出结果，这段时间标出已等待多久，避免看成故障
  useEffect(() => {
    if (algo.status !== "live" || algo.ageMs !== null) {
      setWaitedMs(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setWaitedMs(Date.now() - started);
    }, 500);
    return () => window.clearInterval(timer);
  }, [algo.status, algo.ageMs]);

  // 主画面是否已经有帧：每 500ms 检查一次，避免逐帧触发重渲染
  useEffect(() => {
    const timer = window.setInterval(() => {
      const src = sharedVideo.element;
      setLive(src !== null && src.videoWidth > 0);
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let raf = 0;
    let lastTime = -1;
    const loop = () => {
      const canvas = canvasRef.current;
      const src = sharedVideo.element;
      if (canvas !== null && src !== null && src.videoWidth > 0) {
        const t = src.currentTime;
        if (t !== lastTime) {
          lastTime = t;
          const half = src.videoWidth / 2;
          // 手部图显示左目（拼接流第二半），板端算法也在这半上推理，保证框与骨架对齐
          paintCrop(canvas, src, half, 0, half, src.videoHeight);

          const frame = latestRef.current.current;
          const fresh = frame !== null && Date.now() - frame.receivedAt <= FRESH_MS;
          if (ALGO_ON && fresh && frame !== null) {
            const sw = frame.imageWidth ?? half;
            const sh = frame.imageHeight ?? src.videoHeight;
            if (frame.boxes.length > 0) paintDetections(canvas, frame.boxes, sw, sh);
            if (frame.hands.length > 0) paintHands(canvas, frame.hands, sw, sh);
          }
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [ALGO_ON]);

  return (
    <Root>
      <Canvas ref={canvasRef} />
      {!ALGO_ON ? null : (
        <AlgoTag>
          {algo.status === "off"
            ? "ALGO · 未配置"
            : algo.status === "error"
              ? "ALGO · 已断开"
              : algo.status === "connecting"
                ? "ALGO · 连接中…"
                : algo.ageMs === null
                  ? `ALGO · 算法启动中${waitedMs >= 1000 ? `（${Math.round(waitedMs / 1000)}s）` : "…"}`
                  : algo.ageMs > FRESH_MS
                    ? `ALGO · 结果中断（${Math.round(algo.ageMs / 1000)}s）`
                    : algo.targets > 0
                      ? `ALGO · ${algo.targets} 目标`
                      : "ALGO · 无目标"}
        </AlgoTag>
      )}
      {live ? null : <Placeholder>等待主画面…</Placeholder>}
    </Root>
  );
}
