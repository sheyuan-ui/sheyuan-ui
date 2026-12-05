# 平板本地一体化 · 服务端环境变量（start.sh 会 source 本文件）
# 拷贝到 ~/helmet-hub/bin/env.sh
export HELMET_HUB_AUTH=off
export HELMET_HUB_DB=$HOME/helmet-hub/data/helmet-hub.db
export HELMET_HUB_UPLOAD_DIR=$HOME/helmet-hub/data/uploads
# WHEP 网关：Android 15 上 WebRTC 不可用，播放已改 HLS，这里保留仅为兼容旧接口
export HELMET_HUB_MEDIA_GATEWAY_URL=http://127.0.0.1:8889
export HELMET_HUB_PREVIEW_TTL_MS=120000
export PORT=8080
export HOST=0.0.0.0
