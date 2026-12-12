# 平板本地一体化部署方案（OPPO Pad Air5 · 完整版）

> 对应方案：看板 ②「平板本地一体化」——管理服务、媒体网关、播放器、模型全部装进平板，零外部盒子。
> 设备：OPPO Pad Air5（天玑 7300-Ultra / 8–12GB / 128–256GB / Android 15）
> 代码基线：T10（信令与预览协商）已完成，`37ff84b`
> 更新日期：2026-12-02（依据试部署实测修正播放通道）
> 试部署结论：Android 15 上 WebRTC 不可用（netlink 权限限制），已改为 **MSE 主用、HLS 回退、WebRTC 可选（仅网关外置时）**，详见《平板本地一体化_试部署报告_20261202.md》

***

## 0. 结论与边界

**能做到**

- 平板内跑完：WebView 客户端 + Node 管理服务 + SQLite 本地库 + MediaMTX 收流转封装 + go2rtc 转 MSE。
- 视频预览：浏览器走 go2rtc MSE，实测延迟约 0.3–1 秒；断流时回退 JPEG 快照（HLS 回退待补）。
- 局域网内零外部盒子，断外网可用。
- 低分辨率实时检测：320 输入 15–25 FPS；416 输入 10–15 FPS。

**做不到**

- WebRTC 直连：Android 15 禁止普通应用读取 netlink 路由，ICE 无法收集候选（试部署已验证，多种配置均无效）。
- 4 路并发 + 高分辨率逐帧识别（640 输入仅 6–10 FPS）。
- 无人值守级别的稳定性：ColorOS 后台管控是长期风险，需要额外保活与探活。

**必须承认的代价**（与看板一致）

| 维度   | 结论                 |
| ---- | ------------------ |
| 成本   | 最低（一台平板承担全部角色）     |
| 离线能力 | 是                  |
| 性能   | 中（低分辨率实时可以，高分辨率不行） |
| 扩展性  | 差（各算各的，无法横向扩容）     |
| 外部依赖 | 0                  |
| 部署难度 | 高                  |
| 维护成本 | 高（单点、发热、后台被杀）      |

***

## 1. 硬件与系统基线

| 项目  | 参数                                                  |
| --- | --------------------------------------------------- |
| 处理器 | MediaTek 天玑 7300-Ultra（4×Cortex-A78 2.5GHz + 4×A55） |
| GPU | Mali-G615 MC2                                       |
| 内存  | 8GB / 12GB LPDDR5X                                  |
| 存储  | 128GB / 256GB UFS 3.1                               |
| 屏幕  | 12.1 英寸 2800×1980，120Hz                             |
| 电池  | 10050mAh，33W                                        |
| 系统  | Android 15（ColorOS 15）                              |

### 1.1 部署前核对真机

```bash
getprop ro.product.model          # 应为 OPPO Pad Air5
getprop ro.build.version.release  # 应为 15
nproc                             # 期望 8
free -h                           # 确认可用内存
df -h /data                       # 确认可用存储
```

### 1.2 系统侧设置（顺序不能省）

1. 连接现场 Wi-Fi，路由器做 DHCP 绑定固定 IP（示例 `192.168.1.20`）。
2. 设置 → 显示 → 息屏时间设为「永不」（或最长）。
3. 设置 → 电池 → 开启「智能充电保护 / 充电上限 80%」，长期插电用。
4. 设置 → 应用 → Termux → 允许自启动、电池「无限制」、锁定后台（最近任务下拉加锁）。
5. 关闭系统「自动清理后台」「省电模式」对 Termux 的干扰。

***

## 2. 架构与数据流

```text
┌────────────────── OPPO Pad Air5 (Android 15) ──────────────────┐
│                                                                │
│  WebView 壳（Capacitor，前端静态资源打包在 App 内）              │
│    │ ① HTTP 业务接口  http://127.0.0.1:8080                    │
│    │ ② 推送 WS        ws://127.0.0.1:8080/ws                   │
│    │ ③ 信令 WS        ws://127.0.0.1:8080/ws/signal   （外置网关时才用）│
│    │ ④ MSE 播放       ws://127.0.0.1:1984/api/ws?src=<device> │
│    │ ⑤ HLS 回退       http://127.0.0.1:8888/<device>/index.m3u8│
│    ▼                                                           │
│  Node 管理服务（Termux）                                        │
│    │ SQLite（node:sqlite，库文件在 Termux 私有目录）             │
│    │ 代理协商：POST /api/devices/:id/preview/offer（外置网关用） │
│    ▼                                                           │
│  go2rtc（Termux）：RTSP 拉流 → MSE（WebSocket + fMP4）          │
│    │                                                           │
│  MediaMTX（Termux）：RTSP 收流 → HLS 切片（回退通道）            │
│    │ RTSP                                                      │
└────┼───────────────────────────────────────────────────────────┘
     │ 局域网
  智能头盔（H.264 / RTSP）
```

关键原则：

- **媒体流不进管理服务**，管理服务只做鉴权、协商编排、审计与落库。
- **本地一体化形态下，播放器直连 go2rtc 固定地址**（按 `device_id` 拼流名），不经过 WebRTC 协商；协商接口保留给网关外置场景。
- 浏览器页面与 API 同机，跨域已默认放行（服务端 `corsOrigin` 默认 `*`）。
- 所有数据留在平板，出问题只需备份一个目录。

***

## 3. 能力与容量预算

### 3.1 模型

| 输入尺寸    | 预期帧率（Vulkan/WebGPU） | 用途        |
| ------- | ------------------- | --------- |
| 320×320 | 15–25 FPS           | 实时「有无/计数」 |
| 416×416 | 10–15 FPS           | 精度略高，仍可实时 |
| 640×640 | 6–10 FPS            | 仅抽帧，不做实时  |

### 3.2 并发预览

| 路数    | 分辨率     | 结论              |
| ----- | ------- | --------------- |
| 1–2 路 | 1080p30 | 稳               |
| 4 路   | 720p    | 可用，CPU/GPU 占用明显 |
| 4 路   | 1080p30 | 不推荐             |

### 3.3 内存与存储

- 常驻内存：Node ≈150MB、MediaMTX ≈60MB、go2rtc ≈40MB、WebView ≈600MB、模型 ≈300MB。
- 录像：1080p / 4Mbps ≈ **1.8GB/小时**；128GB 可用约 110GB → **约 60 小时**；256GB → 约 130 小时。
- 建议策略：循环覆盖 + 只保留事件前后各 30 秒。

### 3.4 续航

- 屏幕常亮 + 2 路预览 + 抽帧识别：约 **4–5 小时**。
- 现场必须常插电，电池只做断电兜底。

***

## 4. 准备工作清单

| 项  | 内容                                                       | 确认 |
| -- | -------------------------------------------------------- | -- |
| 平板 | 固定 IP、系统设置完成                                             | ☐  |
| 头盔 | RTSP 地址、账号口令、编码为 H.264                                   | ☐  |
| 网络 | 平板与头盔同网段，能互 ping                                         | ☐  |
| 账号 | 管理端首个 admin 账号                                           | ☐  |
| 密钥 | `HELMET_HUB_JWT_SECRET`、`HELMET_HUB_DEVICE_TOKEN` 两个长随机串 | ☐  |
| 工具 | Termux（F-Droid 版）、USB 数据线（备用 adb）                        | ☐  |

生成随机密钥（平板上执行）：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

***

## 5. 平板内目录规划

```text
~/helmet-hub/
├── server/                 # 管理服务（代码）
├── data/
│   ├── helmet-hub.db       # SQLite（含 WAL 文件）
│   └── uploads/            # 上传与截图
├── mediamtx/
│   ├── mediamtx            # arm64 二进制
│   └── mediamtx.yml
├── go2rtc/
│   ├── go2rtc              # arm64 单文件二进制
│   └── go2rtc.yaml
├── logs/
│   ├── server.log
│   ├── mediamtx.log
│   └── go2rtc.log
└── bin/
    ├── env.sh
    └── start.sh
```

全部放在 Termux 私有目录（`$HOME`），不要写 `/sdcard`：Android 15 分区存储会限制，且卸载 App 会丢数据。

***

## 6. 阶段一：Termux 环境

### 6.1 安装

必须用 **F-Droid** 或 **GitHub Releases** 版 Termux（Play 商店版已废弃）。

### 6.2 初始化

```bash
pkg update -y && pkg upgrade -y
pkg install -y nodejs git unzip wget
termux-setup-storage
node -v
```

### 6.3 Node 版本要求

- 本项目用 Node 原生执行 `.ts`，且数据库用内置模块 **`node:sqlite`**。
- 推荐 **Node ≥ 24**（`pkg install nodejs` 当前版即可），无需额外编译工具。
- 若只有 Node 22，启动时必须加两个标志：

```bash
node --experimental-strip-types --experimental-sqlite src/cli/serve.ts
```

验证两个能力：

```bash
node -e "console.log(typeof require('node:sqlite').DatabaseSync)"
node -e "console.log(process.features.typescript ?? 'flag-needed')"
```

> **不需要** `python` / `clang` / `make`：项目没有原生依赖，`npm install` 只装 `ws`。

***

## 7. 阶段二：部署管理服务

### 7.1 本地打包

在开发机上（仓库根目录）：

```bash
tar -czf helmet-hub.tgz server --exclude=server/node_modules --exclude=server/data
```

> 只打包 `server/`，前端静态资源走 Capacitor 打进 App，不随服务发布。

### 7.2 传到平板并解压

```bash
mkdir -p ~/helmet-hub && cd ~/helmet-hub
tar -xzf /sdcard/Download/helmet-hub.tgz
cd server
npm install --omit=dev
```

### 7.3 初始化数据库与账号

```bash
export HELMET_HUB_DB=$HOME/helmet-hub/data/helmet-hub.db

# 迁移 + 种子数据（可选）
npm run db

# 建管理员账号（不传 --password 会生成随机口令并只打印一次）
npm run user -- create admin admin --name 管理员

# 建现场操作员（viewer 即可看预览）
npm run user -- create field viewer --name 现场巡检
```

### 7.4 启动参数固化

新建 `~/helmet-hub/bin/env.sh`：

```bash
#!/data/data/com.termux/files/usr/bin/sh
export HELMET_HUB_AUTH=on
export HELMET_HUB_JWT_SECRET='<32字节随机串>'
export HELMET_HUB_DEVICE_TOKEN='<设备令牌>'
export HELMET_HUB_DB=$HOME/helmet-hub/data/helmet-hub.db
export HELMET_HUB_UPLOAD_DIR=$HOME/helmet-hub/data/uploads
# 仅「网关外置 + WebRTC」形态需要；本地 go2rtc 形态可留空
# export HELMET_HUB_MEDIA_GATEWAY_URL=http://127.0.0.1:8889
# export HELMET_HUB_MEDIA_GATEWAY_TIMEOUT_MS=5000
export HELMET_HUB_PREVIEW_TTL_MS=120000
export HELMET_HUB_HEARTBEAT_INTERVAL_MS=60000
export HELMET_HUB_OFFLINE_TIMEOUT_MS=180000
export PORT=8080
export HOST=127.0.0.1
```

> `HOST=127.0.0.1` 只对本机开放，更安全；若需要同网段其他设备访问，改 `0.0.0.0` 并确保仅内网可达。

### 7.5 启动与自检

```bash
cd ~/helmet-hub/server
. ~/helmet-hub/bin/env.sh
node src/cli/serve.ts
```

期望日志：

```text
管理服务已启动：http://127.0.0.1:8080
WebSocket：ws://127.0.0.1:8080/ws
信令：ws://127.0.0.1:8080/ws/signal
数据库：...
上传目录：...
```

自检：

```bash
curl -s -o /dev/null -w "root=%{http_code}\n" http://127.0.0.1:8080/
curl -s -o /dev/null -w "api=%{http_code}\n" http://127.0.0.1:8080/api/devices
```

预期：`root=200`；`api=200` 或 `401`（未带令牌属正常）。

***

## 8. 阶段三：MediaMTX 本地网关

### 8.1 下载与解压

```bash
mkdir -p ~/helmet-hub/mediamtx && cd ~/helmet-hub/mediamtx
wget https://github.com/bluenviron/mediamtx/releases/latest/download/mediamtx_vX.Y.Z_linux_arm64.tar.gz
tar -xzf mediamtx_*_linux_arm64.tar.gz
chmod +x mediamtx
```

> 版本号按 Releases 页面实际文件替换。MediaMTX 是 Go 静态二进制，Android 15 上通常可直接执行。

### 8.2 配置 `mediamtx.yml`

```yaml
logLevel: info
logDestinations: [stdout]

rtsp: yes
rtspAddress: :8554

hls: yes
hlsAddress: :8888
hlsVariant: lowLatency    # 回退通道，尽量压低 HLS 延迟

paths:
  edge-01:                               # 名称必须与 device_id 完全一致
    source: rtsp://admin:xxx@192.168.1.50:554/stream1
    sourceOnDemand: yes
    sourceOnDemandCloseAfter: 30s
    rtspTransport: automatic
```

- 一台头盔一个 path，`path` 名字即 `device_id`。
- `sourceOnDemand: yes`：有人看才去拉流，省 CPU。
- 若设备是主/子码流，优先子码流（720p）做预览，降低负载。
- **不要启用 `webrtc`**：Android 15 上 Go 无法读取 netlink 路由，WebRTC 必然报
  `error getting local interfaces: netlinkrib: permission denied`（试部署已验证，改配置无法规避）。
  实时播放改由 8.5 的 go2rtc 承担，MediaMTX 只负责收流与 HLS 回退。

### 8.3 启动与验证

```bash
cd ~/helmet-hub/mediamtx
./mediamtx >>~/helmet-hub/logs/mediamtx.log 2>&1 &
```

验证：

```bash
ss -ltn | grep -E ':8554|:8888'     # 未装 procps 时改用 /proc 扫描（见 15.1）
tail -f ~/helmet-hub/logs/mediamtx.log
```

应看到 `[RTSP] listener opened on :8554` 与 `[HLS] listener opened on :8888`，**不应有 WebRTC 监听**。

### 8.4 与管理服务的路径对齐（仅网关外置时需要）

本地一体化形态下，播放器直连 go2rtc，**不需要** WHEP 协商，本节可跳过。只有采用「网关外置 + WebRTC」时才需要处理以下差异。

当前代码 [server/src/preview/gateway.ts](../../server/src/preview/gateway.ts) 请求的是：

```text
POST  {HELMET_HUB_MEDIA_GATEWAY_URL}/{device_id}
```

而 MediaMTX 的 WHEP 地址是：

```text
POST  /{path}/whep
```

两种处理方式，任选其一：

1. **加路径后缀配置（推荐，约 3 行代码）**

   新增环境变量 `HELMET_HUB_MEDIA_GATEWAY_PATH_SUFFIX=/whep`，请求地址变为
   `{baseUrl}/{device_id}{suffix}`。
2. **反向代理改写**

   在平板上起一个轻量反向代理，把 `/{id}` 重写为 `/{id}/whep`。多一个组件，不推荐。

未对齐的表现：协商返回 404 或 `negotiation_rejected`，接口错误码为 `DEVICE_UNREACHABLE`。

### 8.5 部署 go2rtc（MSE 播放，本地形态必装）

go2rtc 从 MediaMTX 拉 RTSP，再用 **MSE over WebSocket** 把 fMP4 推给浏览器。MSE 不走 ICE、不枚举网卡，是 Android 上唯一可用的低延迟方案。

```bash
mkdir -p ~/helmet-hub/go2rtc && cd ~/helmet-hub/go2rtc
wget -O go2rtc https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_arm64
chmod +x go2rtc
```

`go2rtc.yaml`：

```yaml
api:
  listen: ":1984"

rtsp:
  listen: ":8555"     # go2rtc 自带 RTSP 服务，必须避开 MediaMTX 的 8554

webrtc:
  listen: ":8556"     # 默认即可，本地形态不使用

streams:
  # 一台头盔一条；名称必须与 device_id 一致
  edge-01: rtsp://127.0.0.1:8554/edge-01
```

启动与验证：

```bash
cd ~/helmet-hub/go2rtc
nohup ./go2rtc -config go2rtc.yaml >> ~/helmet-hub/logs/go2rtc.log 2>&1 &
curl -s "http://127.0.0.1:1984/api/streams"     # 应返回 streams 列表
```

浏览器验证：`http://127.0.0.1:1984/stream.html?src=edge-01`，协议选 **MSE**。

> 常见坑：go2rtc 自带 RTSP 服务默认监听 `:8554`，与 MediaMTX 冲突时报
> `bind: address already in use`。必须显式改为 `:8555` 或关闭。

***

## 9. 阶段四：前端与 WebView 壳

### 9.1 构建前端

开发机仓库根目录：

```bash
npm install
npm run build       # 产物在 dist/
```

### 9.2 Capacitor 壳

```bash
npm install @capacitor/core @capacitor/cli @capacitor/android
npx cap init 抓鸡头盔 com.sheyuan.helmet --web-dir=dist
npx cap add android
npx cap sync android
```

`capacitor.config.ts`：

```ts
import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.sheyuan.helmet",
  appName: "抓鸡头盔",
  webDir: "dist",
  server: {
    androidScheme: "http",   // 页面源为 http://localhost，才允许访问 http://127.0.0.1
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
```

### 9.3 Android 侧配置

`AndroidManifest.xml`：

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.WAKE_LOCK" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />

<application
    android:usesCleartextTraffic="true"
    ... >
```

`MainActivity.java` 增加常亮：

```java
getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
```

横屏：`android:screenOrientation="sensorLandscape"`。

### 9.4 打包与安装

```bash
cd android && ./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

### 9.5 壳的两种模式

| 模式    | 做法                                   | 取舍                   |
| ----- | ------------------------------------ | -------------------- |
| A（推荐） | 前端静态资源打进 App，API 指向 `127.0.0.1:8080` | 无需服务端托管静态文件；已支持跨域    |
| B     | WebView 直接加载 `http://127.0.0.1:8080` | 需服务端新增静态托管，当前**未实现** |

选 A：管理服务只提供 API 与 WS，页面在 App 内。

***

## 10. 阶段五：视频链路联调

### 10.1 推荐链路：MSE（本地一体化形态）

浏览器直接向 go2rtc 取流，不经过管理服务、不需要 SDP 协商：

```text
1. 头盔 RTSP 进入 MediaMTX 的 {device_id} path
2. 前端打开 WebSocket：ws://127.0.0.1:1984/api/ws?src={device_id}
3. go2rtc 推送 fMP4 分片，前端用 MediaSource 追加播放
4. 断流判定：3 秒无新分片 → 出遮罩并显示最后帧时间
5. 回退：MSE 失败时切 JPEG 快照轮询（`http://127.0.0.1:1984/api/frame.jpeg?src={device_id}`，1 fps）
```

- 延迟：MSE 约 0.3–1 秒（试部署实测画面连续，精确值待秒表实测）。
- 编码要求：**H.264**。若头盔输出 H.265，需在 go2rtc 用 ffmpeg 转码，见 8.5。
- 本链路不需要 `HELMET_HUB_MEDIA_GATEWAY_URL`，也不需要 `/ws/signal`。

> 以下 10.2–10.5 为**备选方案**，仅在「网关外置 + WebRTC」形态下适用。

### 10.2 备选：WebRTC/WHEP 完整时序

```text
1. 前端 new RTCPeerConnection({ iceServers })
2. addTransceiver('video', { direction: 'recvonly' })
3. createOffer → setLocalDescription
4. 等待 iceGatheringState === 'complete'（最多 1.5s）
5. POST /api/devices/:id/preview/offer  body: { sdp, type:'offer' }
6. 服务端：设备在线检查 → 建 preview_session → 转网关 → 拿 answer → 置 active
7. 前端 setRemoteDescription(answer)
8. ICE 连通 + DTLS 握手完成 → ontrack → 首帧
9. 关闭：DELETE /api/previews/:id，或 WS 发 close
```

### 10.3 备选链路必须注意：不能依赖 trickle

当前 `HttpWhepGateway` 没有实现候选转发，因此前端必须“先收集完再发 offer”。若直接发半成品 offer，常见结果是长时间 `connecting` 后失败。

```ts
await pc.setLocalDescription(offer);
await new Promise<void>((resolve) => {
  if (pc.iceGatheringState === "complete") return resolve();
  const timer = setTimeout(resolve, 1500);   // 兜底
  pc.onicegatheringstatechange = () => {
    if (pc.iceGatheringState === "complete") {
      clearTimeout(timer);
      resolve();
    }
  };
});
// 此时 pc.localDescription.sdp 才完整
```

### 10.4 成败判定（备选链路）

- 成功：`pc.connectionState === "connected"`，且收到首个视频帧。
- 失败要区分：

| 错误码 / reason                 | 含义                     | 处理                                 |
| ---------------------------- | ---------------------- | ---------------------------------- |
| `device_offline`             | 设备心跳超时                 | 检查头盔网络与心跳                          |
| `media_gateway_unconfigured` | 未配 `MEDIA_GATEWAY_URL` | 检查 `env.sh`                        |
| `media_gateway_unreachable`  | MediaMTX 没起或端口不通       | `ss -ltn`、看 mediaMTX 日志            |
| `stream_absent`（404）         | 网关里没有该 path 的流         | 检查 `mediamtx.yml` 的 path 名与 RTSP 源 |
| `negotiation_rejected`       | 路径或 SDP 不匹配            | 优先确认 `/whep` 后缀                    |
| WS `1008`                    | 信令未带有效 token           | 检查登录态与 token 传递                    |

### 10.5 断流表现要求

断流时必须出遮罩并提示，不能停在最后一帧冒充正常画面。判定依据：MSE 链路 3 秒无新分片（`SourceBuffer` 无追加）或 WebSocket 关闭；WebRTC 链路看 `pc.onconnectionstatechange` 变为 `disconnected` / `failed`，或 3 秒无新帧。

***

## 11. 阶段六：模型（本地推理）

### 11.1 推荐方案 M1：前端 WebGPU 推理

- 在 WebView 内用 `onnxruntime-web` + WebGPU，模型 YOLOv8n（320，FP16）。
- 优点：不折腾 Termux 编译链；复用 App 生命周期；GPU 加速直接可用。
- 做法：视频帧从 `<video>` 取到 `OffscreenCanvas`，每 N 帧推理一次（抽帧），结果叠加到画布。
- 参数建议：每 3 帧推理一次（10 FPS 输入 → 约 3 次/秒足够做计数）。

### 11.2 回退方案 M2：Termux 内推理

- 需要交叉编译或在 Termux 内构建 TFLite / NCNN，工作量大、可维护性差。
- 仅在 M1 帧率不达标时启用；优先降分辨率而不是换方案。

### 11.3 边界

- 不做 4 路并发识别。
- 不做高分辨率逐帧跟踪。
- 识别结果通过业务接口回写，前端按事件展示，不做视频内实时框选营销效果。

***

## 12. 阶段七：保活与开机自启

### 12.1 启动脚本

`~/helmet-hub/bin/start.sh`：

```bash
#!/data/data/com.termux/files/usr/bin/sh
set -u
termux-wake-lock

cd "$HOME/helmet-hub/mediamtx" || exit 1
nohup ./mediamtx >>"$HOME/helmet-hub/logs/mediamtx.log" 2>&1 &

cd "$HOME/helmet-hub/go2rtc" || exit 1
nohup ./go2rtc -config go2rtc.yaml >>"$HOME/helmet-hub/logs/go2rtc.log" 2>&1 &

. "$HOME/helmet-hub/bin/env.sh"
cd "$HOME/helmet-hub/server" || exit 1
nohup node src/cli/serve.ts >>"$HOME/helmet-hub/logs/server.log" 2>&1 &
```

```bash
chmod +x ~/helmet-hub/bin/start.sh
```

### 12.2 开机自启

```bash
pkg install -y termux-boot
mkdir -p ~/.termux/boot
cp ~/helmet-hub/bin/start.sh ~/.termux/boot/10-helmet.sh
chmod +x ~/.termux/boot/10-helmet.sh
```

> 必须同时允许 Termux 自启动，否则 `Termux:Boot` 也拉不起来。

### 12.3 探活（可选但建议）

在 `start.sh` 外再挂一个轻量看护脚本，每 60 秒检查 8080、1984、8888 端口，异常则重启对应进程。写入 `~/.termux/boot/20-watchdog.sh`。

### 12.4 日志轮转

```bash
# 简易轮转：每天启动时切割
mv server.log server.log.1 2>/dev/null
```

或用 `pkg install cronie` 定时清理，只保留 7 天。

***

## 13. 安全基线

| 项      | 要求                                         |
| ------ | ------------------------------------------ |
| 默认口令   | 出厂 admin 口令必须改；禁止使用 `admin/admin` 上线       |
| JWT 密钥 | 32 字节随机串，写入 `env.sh`，权限 `chmod 600`        |
| 设备令牌   | 独立随机串，只下发给头盔固件                             |
| 监听地址   | 默认 `127.0.0.1`；需要其他设备访问才改 `0.0.0.0`，并限制内网  |
| 传输     | 局域网 http/ws；若跨网段，需前置 HTTPS/WSS（自签或正式证书）    |
| 账号     | 现场人员用 `viewer`，管理员单独保存                     |
| 审计     | `preview.offer` / `preview.close` 已落库，定期导出 |
| 物理     | 平板设锁屏 PIN，禁止安装来源不明应用                       |

***

## 14. 备份、升级与回滚

### 14.1 备份

需要备份的只有 `~/helmet-hub/data/`：

```bash
tar -czf /sdcard/Download/helmet-backup-$(date +%Y%m%d).tgz \
  -C ~/helmet-hub data bin/start.sh bin/env.sh
```

建议每天一次，保留最近 7 份。

### 14.2 升级

```bash
# 1. 备份
# 2. 停进程（Termux 默认无 pkill，扫描 /proc）
for d in /proc/[0-9]*; do
  cmd=$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null)
  case "$cmd" in
    *'serve.ts'*|*mediamtx*|*go2rtc*) kill "${d#/proc/}" 2>/dev/null ;;
  esac
done
# 3. 覆盖代码（保留 data 与 env.sh）
tar -xzf /sdcard/Download/helmet-hub.tgz -C ~/helmet-hub
cd ~/helmet-hub/server && npm install --omit=dev
# 4. 启动
. ~/helmet-hub/bin/env.sh && node src/cli/serve.ts
```

迁移是增量且带校验和的，`npm run migrate` 会自动补新表，不会回改历史文件。

### 14.3 回滚

- 代码：解压上一版 `helmet-hub.tgz`。
- 数据：仅当迁移破坏了结构才回滚，回滚前**先停服务**并保留当前库副本。

***

## 15. 运维手册

### 15.1 日常检查（每天）

```bash
# 服务探活（Termux 默认无 ss/ps，直接用 HTTP 判断）
curl -s -o /dev/null -w 'hub=%{http_code}\n'  http://127.0.0.1:8080/
curl -s -o /dev/null -w 'mse=%{http_code}\n'  http://127.0.0.1:1984/api/streams
curl -s -o /dev/null -w 'hls=%{http_code}\n'  http://127.0.0.1:8888/
# 进程（扫 /proc）
for d in /proc/[0-9]*; do tr '\0' ' ' < "$d/cmdline" 2>/dev/null; echo; done | grep -E 'serve\.ts|mediamtx|go2rtc'
# 日志尾部
tail -n 50 ~/helmet-hub/logs/server.log ~/helmet-hub/logs/go2rtc.log
# 磁盘
df -h /data
```

> 需 `ps`/`ss` 时可先 `pkg install -y procps iproute2`；不装也能用上面的方式完成检查。

### 15.2 常见故障速查

| 现象                                        | 可能原因                 | 处理                                     |
| ----------------------------------------- | -------------------- | -------------------------------------- |
| 服务启动即退出                                   | Node 版本过低 / 环境变量缺失   | `node -v`、`cat env.sh`                 |
| `Error: Cannot find module 'node:sqlite'` | Node < 22.5 或未加 flag | 升级 Node 24                             |
| `CANNOT LINK EXECUTABLE "node"`           | Termux 包版本不匹配        | `pkg update && pkg upgrade`            |
| 端口被占用                                     | 上次进程未退               | 扫 `/proc` 结束旧进程后重启                     |
| 登录 401                                    | JWT 密钥变更、token 过期    | 重新登录；确认 `JWT_SECRET` 未改                |
| WebRTC `netlinkrib: permission denied`    | Android 禁止读取网卡路由     | 本地形态改用 MSE（go2rtc），见 8.5              |
| go2rtc `bind: address already in use`     | 自带 RTSP 占了 8554      | `go2rtc.yaml` 里改 `rtsp.listen: ":8555"` |
| MSE 黑屏 / 无画面                             | 头盔输出 H.265 或非 H.264  | go2rtc 用 `ffmpeg:...#video=h264` 转码     |
| 预览 502 `device_offline`                   | 头盔超时未心跳              | 查头盔网络、`HELMET_HUB_OFFLINE_TIMEOUT_MS`  |
| 预览 502 `stream_absent`                    | 网关无此 path            | 核对 `device_id` 与 `mediamtx.yml` 的 path |
| 预览 502 `negotiation_rejected`             | 缺 `/whep` 后缀（仅外置网关） | 加路径后缀配置                                |
| WS 1008                                   | token 无效             | 检查前端是否带 `?token=`                      |
| mediamtx `cannot execute binary`          | bionic 不兼容           | 换 Go2RTC 或改为外部网关                       |
| 画面卡住不动                                    | 未处理断流                | MSE 3 秒无新分片即出遮罩并重连                     |
| 后台几小时后被杀                                  | ColorOS 省电限制         | 自启动 + 无限制 + 锁定后台 + 探活脚本                |
| 识别帧率骤降                                    | 发热降频                 | 抽帧、降分辨率、限线程、避免暴晒                       |

### 15.3 一键重启

`~/helmet-hub/bin/restart.sh`：

```bash
#!/data/data/com.termux/files/usr/bin/sh
for d in /proc/[0-9]*; do
  cmd=$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null)
  case "$cmd" in
    *'serve.ts'*|*mediamtx*|*go2rtc*) kill "${d#/proc/}" 2>/dev/null ;;
  esac
done
sleep 1
"$HOME/helmet-hub/bin/start.sh"
```

***

## 16. 验收清单（逐条打勾）

| #  | 验收项  | 标准                                              |
| -- | ---- | ----------------------------------------------- |
| 1  | 冷启动  | 断电重启后服务、网关、App 全部自动起来                           |
| 2  | 登录   | 平板内打开 App 能登录，401 提示正确                          |
| 3  | 播放链路 | MSE 播放 3 秒内出首帧；断流 3 秒内出遮罩；JPEG 回退可用（HLS 待补，外置网关场景另验协商返回 201） |
| 4  | 延迟   | MSE 实测 <1 秒（秒表同框法）                             |
| 5  | 双路并发 | 2 路 1080p 同屏，延迟 <1s，温度可控                         |
| 6  | 断流   | 停止推流后 3 秒内出遮罩，恢复后自动重连                           |
| 7  | 识别   | 320 输入稳定 ≥15 FPS，持续 1 小时无明显降频                   |
| 8  | 稳定性  | 连续运行 8 小时不崩、不卡死                                 |
| 9  | 录像   | 循环覆盖正常，容量符合预算                                   |
| 10 | 离线   | 断开外网，局域网功能全部可用                                  |
| 11 | 审计   | 发起/关闭预览均有审计记录                                   |
| 12 | 权限   | viewer 可看不可改，admin 可进审计页                        |

***

## 17. 风险登记

| 风险           | 等级 | 影响      | 缓解                           |
| ------------ | -- | ------- | ---------------------------- |
| ColorOS 杀后台  | 高  | 服务中断    | 自启动 + 无限制 + 锁定 + 探活 + 8 小时压测 |
| 发热降频         | 中  | 识别帧率下降  | 抽帧、降分辨率、限线程、散热               |
| WebRTC 不可用   | 高  | 无法用 P2P 播放 | **已确认**：Android 禁止 netlink，改 MSE 主用；WebRTC 仅网关外置时启用 |
| MSE 播放失败    | 中  | 无实时画面   | 先回退 JPEG 快照（已实现）；HLS 回退待补；检查编码是否为 H.264 |
| MediaMTX 不兼容 | 中  | 无法本地转封装 | 备选 Go2RTC / 外部网关             |
| 单点故障         | 高  | 全停      | 每日备份 + 备机方案                  |
| 存储写满         | 中  | 录像中断    | 循环覆盖 + 容量告警                  |
| 接口路径差异       | 中  | 协商失败    | 仅外置网关需要；本地形态用 go2rtc 固定地址 |
| 非 trickle     | 中  | 首连失败    | 仅 WebRTC 链路；本地形态不涉及       |
| 无 HTTPS      | 低  | 明文传输    | 仅限内网；跨网段加证书                  |

***

## 18. 代码侧待补（按优先级）

| 状态      | 项                                      | 说明                                                 |
| ------- | -------------------------------------- | -------------------------------------------------- |
| 已完成     | 播放器 MSE 主通道                            | `src/player/mse.ts`：WebSocket + MediaSource 播放 fMP4，按 `device_id` 拼 `?src=` |
| 已完成     | 播放器 WHEP 通道（外置网关）                      | `src/player/whep.ts`：非 trickle 协商 + 端到端延迟实测        |
| 已完成     | 断流遮罩与自动重连                              | MSE 3 秒无新分片即遮罩；连续失败 3 次后转手动                        |
| 已完成     | JPEG 回退                                | `VITE_SNAPSHOT_URL` 模板，可直连 go2rtc `/api/frame.jpeg` |
| 已完成     | 网关 URL 模板与路径后缀                         | `{device}` 模板 / `PATH_SUFFIX`，适配 go2rtc 与 MediaMTX  |
| 待补 P0   | HLS 回退通道                               | MSE 与 JPEG 都不可用时切 `:8888/{device_id}/index.m3u8`    |
| 待补 P1   | H.265 兼容处理                             | 检测编码，必要时 go2rtc `ffmpeg:...#video=h264` 转码        |
| 待补 P2   | 部署脚本入库                                 | `start.sh`、`restart.sh`、`mediamtx.yml`/`go2rtc.yaml` 模板 |
| 待补 P2   | 健康检查接口                                 | 便于探活脚本（如 `/healthz`）                               |

***

## 19. 附录 A：接口与环境变量

### 19.1 相关接口

| 方法     | 路径                               | 用途                     |
| ------ | -------------------------------- | ---------------------- |
| POST   | `/api/devices/register`          | 设备注册（`X-Device-Token`） |
| POST   | `/api/devices/:id/heartbeat`     | 设备心跳                   |
| GET    | `/api/devices/:id/status`        | 设备状态                   |
| POST   | `/api/devices/:id/preview/offer` | 发起预览协商                 |
| GET    | `/api/previews/:id`              | 查询预览会话                 |
| DELETE | `/api/previews/:id`              | 关闭预览                   |
| WS     | `/ws`                            | 单向事件推送（`?topics=`）     |
| WS     | `/ws/signal`                     | 双向信令（`?token=`）        |

> 本地一体化形态只需要业务接口与 `/ws`；`preview/offer`、`/api/previews/:id`、`/ws/signal` 属于 WebRTC 协商链路，仅在网关外置时使用。

### 19.2 环境变量

| 变量                                     | 用途          | 建议值                                   |
| -------------------------------------- | ----------- | ------------------------------------- |
| `HELMET_HUB_DB`                        | SQLite 路径   | `$HOME/helmet-hub/data/helmet-hub.db` |
| `HELMET_HUB_UPLOAD_DIR`                | 上传目录        | `$HOME/helmet-hub/data/uploads`       |
| `HELMET_HUB_AUTH`                      | 鉴权开关        | `on`                                  |
| `HELMET_HUB_JWT_SECRET`                | 登录令牌密钥      | 32 字节随机                               |
| `HELMET_HUB_DEVICE_TOKEN`              | 设备接口令牌      | 32 字节随机                               |
| `HELMET_HUB_MEDIA_GATEWAY_URL`         | 网关基地址       | `http://127.0.0.1:8889`               |
| `HELMET_HUB_MEDIA_GATEWAY_TIMEOUT_MS`  | 协商超时        | `5000`                                |
| `HELMET_HUB_MEDIA_GATEWAY_PATH_SUFFIX` | 路径后缀（已实现）   | `/whep`（MediaMTX）；go2rtc 用 `{device}` 模板则留空 |
| `HELMET_HUB_ICE_SERVERS`               | ICE 配置 JSON | 局域网可为空                                |
| `HELMET_HUB_PREVIEW_TTL_MS`            | 预览会话有效期     | `120000`                              |
| `HELMET_HUB_HEARTBEAT_INTERVAL_MS`     | 心跳间隔        | `60000`                               |
| `HELMET_HUB_OFFLINE_TIMEOUT_MS`        | 离线判定        | `180000`                              |
| `PORT` / `HOST`                        | 监听          | `8080` / `127.0.0.1`                  |

> 本地一体化形态下，`MEDIA_GATEWAY_URL`、`ICE_SERVERS`、`PATH_SUFFIX` 均可留空：播放器直接访问 go2rtc 的 `:1984`，不经过管理服务协商。

### 19.3 前端构建变量（`.env.local`）

| 变量                      | 用途               | 建议值                                                 |
| ----------------------- | ---------------- | --------------------------------------------------- |
| `VITE_USE_MOCK`         | `false` 时连真实服务   | `false`                                             |
| `VITE_API_BASE`         | 管理服务地址           | `http://127.0.0.1:8080`                             |
| `VITE_STREAM_TRANSPORT` | 强制传输方式，留空自动      | `mse`                                               |
| `VITE_MSE_URL`          | go2rtc MSE 地址模板 | `ws://127.0.0.1:1984/api/ws?src={deviceId}`         |
| `VITE_SNAPSHOT_URL`     | JPEG 回退模板        | `http://127.0.0.1:1984/api/frame.jpeg?src={deviceId}` |
| `VITE_ICE_SERVERS`      | 仅 WHEP 链路需要      | 留空                                                  |

> 自动选择规则：配置了 `VITE_MSE_URL` 就优先 MSE（本地一体化形态下服务端在 Android 上，WebRTC 必然失败）；未配置时 Android 走 MSE、桌面走 WHEP。

### 19.4 关键代码位置

| 文件                                          | 作用                |
| ------------------------------------------- | ----------------- |
| `server/src/preview/gateway.ts`             | WHEP 协商与网关选择      |
| `server/src/server/signal.ts`               | `/ws/signal` 双向信令 |
| `server/src/server/handlers/preview.ts`     | 预览三接口             |
| `server/src/repos/previews.ts`              | 预览会话仓储            |
| `server/src/db/migrations/0006_preview.sql` | 预览会话表             |

***

## 20. 与看板的对应

| 看板项       | 本方案落点                               |
| --------- | ----------------------------------- |
| T10 信令与协商 | 已实现；本地形态不使用，仅网关外置时保留（含 `/whep` 后缀与非 trickle 约束） |
| T11 播放器   | 阶段五 10.1（MSE 主通道）+ JPEG 回退 + 阶段四（WebView 壳内渲染）；HLS 回退待补 |
| T12 检测叠加  | 阶段六 M1（WebGPU 推理 + 画布叠加）            |
| M3 能看实时画面 | 验收清单第 3–6 条（MSE 实测延迟 <1 秒）         |
| 现场交付      | 阶段七保活 + 阶段十四备份 + 运维手册               |
