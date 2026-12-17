#!/usr/bin/env bash
# 平板本地一体化 · 一键启动（Termux / Android 15）
#
# 用法：
#   bash start.sh                                                # ffmpeg SBS 测试源（左右并排双目）
#   HELMET_RTSP=rtsp://IP:554/sbs bash start.sh                  # 真实头盔（单条 SBS 流，自动转 H.264）
#   DEVICE_ID=edge-02 bash start.sh                              # 自定义设备号
#   HELMET_HUB_HOME=/data/data/com.termux/files/home/helmet-hub bash start.sh
#
# 约定：DEVICE_ID 必须与前端 device_id 一致，否则播放地址拼不上。
# 说明：不用 pkill/pgrep（Termux 无 procps，且 pkill 会误杀 sshd），只按 exe / cmdline 精确匹配。
set -u

ROOT="${HELMET_HUB_HOME:-$HOME/helmet-hub}"
# 可选本地配置：$ROOT/helmet.env，可写 HELMET_RTSP / DEVICE_ID / SKIP_SOURCE 等
if [ -f "$ROOT/helmet.env" ]; then . "$ROOT/helmet.env"; fi
DEVICE_ID="${DEVICE_ID:-edge-01}"
WEB_PORT="${WEB_PORT:-5173}"
API_PORT="${PORT:-8080}"
LOG="$ROOT/logs"
FFMPEG="$(command -v ffmpeg || true)"

mkdir -p "$LOG" "$ROOT/data" "$ROOT/web-dist/hls"

kill_by_exe() {
  local name="$1" pid
  [ -n "$name" ] || return 0
  for d in /proc/[0-9]*; do
    pid="${d#/proc/}"
    [ "$pid" = "$$" ] && continue
    [ -r "$d/exe" ] || continue
    if [ "$(readlink "$d/exe" 2>/dev/null)" = "$name" ]; then
      kill "$pid" 2>/dev/null
    fi
  done
}

kill_by_cmd() {
  local pat="$1" pid
  for d in /proc/[0-9]*; do
    pid="${d#/proc/}"
    [ "$pid" = "$$" ] && continue
    [ -r "$d/cmdline" ] || continue
    if tr '\0' ' ' < "$d/cmdline" 2>/dev/null | grep -q -- "$pat"; then
      kill "$pid" 2>/dev/null
    fi
  done
}

echo "── 停止旧进程 ──"
kill_by_exe "$ROOT/mediamtx/mediamtx"
kill_by_exe "$ROOT/go2rtc/go2rtc"
kill_by_exe "$FFMPEG"
kill_by_cmd "src/cli/serve.ts"
kill_by_cmd "http.server $WEB_PORT"
sleep 1

echo "── 启动 MediaMTX (RTSP :8554 / HLS :8888) ──"
( cd "$ROOT/mediamtx" && setsid -f ./mediamtx mediamtx.yml > "$LOG/mediamtx.log" 2>&1 < /dev/null )

echo "── 启动 go2rtc (API :1984 / RTSP :8555) ──"
( cd "$ROOT/go2rtc" && setsid -f ./go2rtc -config go2rtc.yaml > "$LOG/go2rtc.log" 2>&1 < /dev/null )

echo "── 数据库迁移（先备份）──"
if [ -f "$ROOT/data/helmet-hub.db" ]; then
  cp -f "$ROOT/data/helmet-hub.db" "$ROOT/data/helmet-hub.db.bak-$(date +%Y%m%d-%H%M%S)" 2>/dev/null
fi
( . "$ROOT/bin/env.sh"; cd "$ROOT/server" && node src/cli/migrate.ts ) >> "$LOG/migrate.log" 2>&1 \
  && echo "   迁移完成" || echo "   ❌ 迁移失败，见 logs/migrate.log"

echo "── 启动管理服务 (:$API_PORT) ──"
( . "$ROOT/bin/env.sh"; cd "$ROOT/server" && setsid -f node src/cli/serve.ts > "$LOG/server.log" 2>&1 < /dev/null )

echo "── 启动前端静态服务 (:$WEB_PORT) ──"
setsid -f python -m http.server "$WEB_PORT" --bind 0.0.0.0 --directory "$ROOT/web-dist" \
  > "$LOG/web.log" 2>&1 < /dev/null

sleep 2

echo "── 启动视频源（$DEVICE_ID · 单相机 SBS 双目）──"
if [ "${SKIP_SOURCE:-0}" = "1" ]; then
  echo "   跳过本地视频源：等待外部设备推流到 rtsp://<本机IP>:8554/$DEVICE_ID"
elif [ -n "${HELMET_RTSP:-}" ]; then
  echo "   真实头盔 SBS：$HELMET_RTSP（转 H.264，短 GOP=13；断流自动重连）"
  SRC_CMD="ffmpeg -nostdin -fflags nobuffer -flags low_delay -probesize 32 -analyzeduration 0 -rtsp_transport tcp -i $HELMET_RTSP -an -c:v libx264 -preset ultrafast -tune zerolatency -pix_fmt yuv420p -g 13 -keyint_min 13 -sc_threshold 0 -b:v 800k -maxrate 800k -bufsize 1600k -f rtsp -rtsp_transport tcp rtsp://127.0.0.1:8554/$DEVICE_ID"
  setsid -f sh -c "until $SRC_CMD; do sleep 3; done" \
    > "$LOG/source.log" 2>&1 < /dev/null
else
  echo "   ffmpeg SBS 测试源（左 testsrc | 右 testsrc2，1280x360@25）"
  # 单相机 SBS：左半屏 testsrc、右半屏 testsrc2，便于验证左右裁切
  setsid -f ffmpeg -nostdin -re \
    -f lavfi -i "testsrc=size=640x360:rate=25" \
    -f lavfi -i "testsrc2=size=640x360:rate=25" \
    -filter_complex "[0:v][1:v]hstack=inputs=2[v]" -map "[v]" -an \
    -c:v libx264 -preset ultrafast -tune zerolatency -pix_fmt yuv420p -b:v 1000k \
    -g 13 -keyint_min 13 -sc_threshold 0 \
    -f rtsp -rtsp_transport tcp "rtsp://127.0.0.1:8554/$DEVICE_ID" \
    > "$LOG/source.log" 2>&1 < /dev/null
fi

sleep 3

echo "── 启动 HLS 切片（一条流，0.52 秒/片，TARGETDURATION=1）──"
if [ "${SKIP_HLS:-0}" = "1" ]; then
  echo "   跳过 HLS 切片（WHEP 直连板端，无需本地切片）"
else
# 若视频源尚未就绪（如等待板子推流），自动重试直到有流
HLS_CMD="ffmpeg -nostdin -rtsp_transport tcp -i rtsp://127.0.0.1:8554/$DEVICE_ID -c copy -f hls -hls_time 0.52 -hls_list_size 4 -hls_flags delete_segments+independent_segments+omit_endlist -hls_segment_filename $ROOT/web-dist/hls/${DEVICE_ID}_%03d.ts $ROOT/web-dist/hls/${DEVICE_ID}.m3u8"
setsid -f sh -c "until $HLS_CMD; do sleep 2; done" \
  > "$LOG/hls.log" 2>&1 < /dev/null
fi

sleep 4

check() {
  local url="$1" label="$2" code
  code="$(curl -s -o /dev/null -w '%{http_code}' -m 3 "$url" 2>/dev/null)"
  [ "$code" = "200" ] && printf '  ✅ %-22s %s\n' "$label" "$code" \
                      || printf '  ❌ %-22s %s\n' "$label" "${code:-无响应}"
}

echo "── 健康检查 ──"
check "http://127.0.0.1:$WEB_PORT/" "前端 :$WEB_PORT"
check "http://127.0.0.1:$WEB_PORT/hls/$DEVICE_ID.m3u8" "HLS 播放列表"
check "http://127.0.0.1:$API_PORT/api/devices" "管理服务 :$API_PORT"
check "http://127.0.0.1:1984/api/streams" "go2rtc :1984"

echo
echo "浏览器打开：http://127.0.0.1:$WEB_PORT"
echo "停止服务：bash $ROOT/deploy/tablet/stop.sh（或本目录 stop.sh）"
