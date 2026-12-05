#!/usr/bin/env bash
# 平板本地一体化 · 停止服务（Termux）
# 只按 exe / cmdline 精确匹配，不会误杀 sshd。
set -u

ROOT="${HELMET_HUB_HOME:-$HOME/helmet-hub}"
WEB_PORT="${WEB_PORT:-5173}"
FFMPEG="$(command -v ffmpeg || true)"

kill_by_exe() {
  local name="$1" pid
  [ -n "$name" ] || return 0
  for d in /proc/[0-9]*; do
    pid="${d#/proc/}"
    [ "$pid" = "$$" ] && continue
    [ -r "$d/exe" ] || continue
    if [ "$(readlink "$d/exe" 2>/dev/null)" = "$name" ]; then
      kill "$pid" 2>/dev/null && echo "  killed $name (pid=$pid)"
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
      kill "$pid" 2>/dev/null && echo "  killed $pat (pid=$pid)"
    fi
  done
}

kill_by_exe "$ROOT/mediamtx/mediamtx"
kill_by_exe "$ROOT/go2rtc/go2rtc"
kill_by_exe "$FFMPEG"
kill_by_cmd "src/cli/serve.ts"
kill_by_cmd "http.server $WEB_PORT"

echo "已停止（sshd 未受影响）"
