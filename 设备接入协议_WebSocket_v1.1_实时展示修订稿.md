# 设备接入协议（WebSocket）v1.1

> 对接对象：设备端
> 版本：基于 v1.1（2026-12-06）的实时展示修订草案；待对接方确认后确定正式版本。
> 状态：服务端已实现握手、心跳、指令、回执、掉线收口、总分落库，以及帧结果的基本校验和实时转发；网页视频叠加尚未实现。帧结果本期不入库，见第 7、11 节。
> 关联：《T16-设备下发信号定义》心跳（S2）、指令（S4）、算法结果（S6）；T02 数据契约
> 适用范围：网页发起、带 `job_id` 的作业
> 安全：设备码等同密码，只在可信局域网内传输，不得写入日志或界面

## 1. 通道说明

设备与现场管理服务之间只保留**一条 WebSocket 长连接**，双向收发：

- 上行：心跳、指令回执、帧级算法结果、作业总分
- 下行：指令推送、错误通知、`kick`、`summary_ack`

网页与服务端之间仍是 HTTP + WebSocket，不受影响。设备注册与配对仍走 HTTP（第 9 节），本文只定义长连接上的消息。

同一台设备只允许一条连接：新连接建立后，服务端向旧连接发 `kick`（`reason = "replaced"`）并关闭。

## 2. 连接

```
ws://<管理服务 IP>:8080/device
```

与网页共用 8080，不新增端口。

| 项 | 约定 |
| --- | --- |
| 发起方 | 设备主动连接；服务端不拨号 |
| 单条消息 | 一个 WebSocket 文本帧，UTF-8 JSON |
| 字段命名 | `snake_case` |
| 时间 | UTC ISO 8601，带毫秒 |
| 单条上限 | 1 MiB，超出丢弃该条并回 `PAYLOAD_TOO_LARGE`，连接保留；超 8 MiB 才断开（1009） |
| 明文 | 仅限可信局域网；跨不可信网络须改 `wss://` |
| 注册 | 首次上线先走 HTTP 注册（自动配对），再建长连接 |

## 3. 握手与鉴权

连接建立后 **5 秒内**发送 `hello`，否则服务端关闭连接。

```json
{
  "type": "hello",
  "device_id": "SY-HELMET-0001",
  "device_code": "SYH-XXXX",
  "model": "SY-Helmet Edge",
  "firmware_version": "v1.4.2"
}
```

成功：

```json
{
  "type": "hello_ok",
  "server_time": "2026-12-04T02:10:00.123Z",
  "heartbeat_interval_ms": 1000,
  "offline_timeout_ms": 15000,
  "state_version": 42,
  "task_state_version": 7
}
```

- `state_version` 是设备全量状态版本（电量、网络等任一变化都会 +1），用于服务端丢弃陈旧心跳。
- `task_state_version` 只在 `task_state` 变化时 +1，指令下发以它作为前置条件。
- 两个版本都以服务端当前值为准：设备若有本地持久化，可直接沿用自身的值；若重启后丢失状态，用这两个值对齐，避免下一条心跳被判为旧版本而忽略。

失败：

```json
{ "type": "hello_err", "code": "UNAUTHORIZED", "message": "设备码未登记或已吊销" }
```

- 发完 `hello_err` 后服务端关闭连接（1008）。
- `hello` 不会创建设备；未注册的设备先走 HTTP 注册（第 9 节）。
- 设备码只出现在报文里，不放进 URL。

## 4. 消息总览

| 方向 | `type` | 用途 |
| --- | --- | --- |
| 设备 → 服务端 | `hello` | 鉴权与版本上报 |
| | `heartbeat` | 每秒状态上报 |
| | `command_result` | 指令执行结果 |
| | `frame` | 帧级算法结果 |
| | `summary` | 作业最终总分 |
| 服务端 → 设备 | `hello_ok` / `hello_err` | 握手结果 |
| | `command` | 指令推送 |
| | `error` | 错误通知 |
| | `kick` | 被新连接替换 |
| | `summary_ack` | 总分受理结果 |

### 4.1 一条作业的完整时序

```mermaid
sequenceDiagram
    autonumber
    participant D as 设备
    participant S as 服务端
    participant W as 网页

    Note over D,S: 首次上线走 HTTP 注册并自动配对，之后只用长连接
    D->>S: POST /api/devices/register（设备码）
    S-->>D: 201 注册成功，返回心跳与离线策略

    D->>S: 连接 ws://服务端:8080/device
    D->>S: hello（device_id、device_code、型号、固件）
    S-->>D: hello_ok（心跳间隔、离线超时、state_version、task_state_version）

    Note over W,S: 以下网页订阅和叠加为目标流程，网页接入待实现及联调
    W->>S: 连接 /ws，订阅所选设备的 algorithm.frame
    S-->>W: 订阅确认

    loop 每心跳周期
        D->>S: heartbeat（电量、网络、task_state、两个 version）
    end

    W->>S: 下发作业（HTTP）
    S-->>D: command start_job（job 快照、expected_task_state_version）
    D-->>S: command_result completed
    S->>S: 建会话 active，作业进入执行中

    loop 录制期间
        D->>S: heartbeat
        D->>S: frame（帧级结果，服务端不确认）
        S->>S: 校验设备、作业及进行中的会话
        S-->>W: algorithm.frame（实时转发给已订阅网页）
        Note over S,W: 帧结果不入库；网页短暂缓存并与 HLS 画面匹配、叠加（待联调）
    end

    W->>S: 结束作业（HTTP）
    S-->>D: command end_job
    D-->>S: command_result completed
    S->>S: 会话 ended，作业 completed

    Note over D: 发送前持久化评分，等待确认
    D->>S: summary（job_id、total_score、idempotency_key）
    S->>S: 评分写入会话评估记录
    S-->>D: summary_ack（session_id、score_version）
    Note over D: 收到 ack 后删除本地评分记录
```

`frame` 基本校验和实时转发已实现；网页视频叠加尚未实现（见第 11 节）。

### 4.2 评分未确认时的断线补传

```mermaid
sequenceDiagram
    autonumber
    participant D as 设备
    participant S as 服务端

    D->>S: summary（idempotency_key = K）
    S--xD: summary_ack 未送达
    Note over D: 未收到 ack，评分记录继续保留
    Note over S: 连接断开，进行中的会话按失败收口 aborted，作业 completed

    D->>S: 重连 /device，先发 hello
    S-->>D: hello_ok
    D->>S: heartbeat（按真实状态，通常 idle）
    D->>S: summary（同一个 idempotency_key = K）
    S-->>D: summary_ack（回放首次结果，不重复计分）
    Note over D: 收到 ack 后删除本地评分记录
```

`ended` 与 `aborted` 会话都受理总分；终止性错误（`no_session` / `NOT_FOUND` / `INVALID_ARGUMENT` / 同键不同体 `CONFLICT`）停止自动重试，详见第 8 节。

## 5. 心跳

每 `heartbeat_interval_ms`（默认 1000）发送一次：

```json
{
  "type": "heartbeat",
  "battery_pct": null,
  "wifi": { "connected": true, "ssid": "SY-FIELD-A", "rssi_dbm": -52 },
  "hub_reachable": true,
  "cloud_reachable": false,
  "task_state": "recording",
  "faults": [],
  "storage_free_bytes": 31204147200,
  "storage_total_bytes": 68719476736,
  "board_mem_available_mb": 5120,
  "board_cpu_load_pct": 38.5,
  "board_platform": "LubanCat5",
  "power_last_session_closed": true,
  "storage_mounted": true,
  "storage_readonly": false,
  "lamp_send_ok": true,
  "lamp_last_code": "GREEN_SLOW",
  "lamp_effect": "green_slow",
  "lamp_seq": 128,
  "lamp_lit": true,
  "lamp_color": "green",
  "screen_heartbeat_ok": true,
  "screen_last_ack_age_ms": 210,
  "screen_hb_missed": 0,
  "state_version": 42,
  "task_state_version": 7,
  "last_seen": "2026-12-04T02:10:00.123Z"
}
```

- 电量不可读时传 `null`，**不得传 0**。
- `storage_total_bytes` 是 `storage_free_bytes` 所属分区的总容量，可选；旧设备省略时服务端保存为 `null`。两者都有时用 `free / total` 计算使用率；`free > total` 返回 `INVALID_ARGUMENT`。
- 设备侧必要信号（`board_*` / `power_last_session_closed` / `storage_mounted` / `storage_readonly` / `lamp_*` / `screen_*`）全部可选，字段含义与取值范围见 T16 §3.2；旧设备不发不影响心跳。
- **无值统一用 `-10000`**（对齐《设备接口必要定义》）：可选字段省略、发 `null`、发 `-10000` 等价，服务端一律存 `null`，不拒绝心跳、也不把 `-10000` 当业务值。必填字段（`state_version` / `storage_free_bytes` / `task_state` / `wifi.connected` / `cloud_reachable`）不接受 `-10000`，发了回 `INVALID_ARGUMENT`。
- `state_version` 任一状态变化 +1；服务端收到比已存值小的版本直接忽略，不回错误。
- `task_state_version` 只在 `task_state` 变化时 +1；其余字段变化不动它。未上报时服务端按 `state_version` 兜底。
- `faults` 是当前故障快照，字符串数组：缺省或 `null` = 未知（老设备），`[]` = 明确无故障；可多值、去重、顺序无关。V1 枚举：
  - 阻断：`camera_lost` / `storage_fail` / `over_temp`；
  - 非阻断：`wifi_lost` / `battery_low`；
  - 预留：`storage_low` / `self_test_failed` / `headset_disconnected`，扩充需服务端白名单同步。
- 故障变化时 `state_version + 1`，不动 `task_state_version`。**故障不等于任务终止**：阻断故障可以先出现、任务继续录；是否终止由设备通过 `task_state = "error"` 表达（阈值见 T16 §3.2.1）。
- 服务端按原样保存并随设备状态返回；未知码不拒绝心跳，页面标“未识别故障”。`error` 但未带 `faults` 时，页面只能显示“设备上报异常”。
- `hub_reachable` **已废弃**：设备能维持长连接即说明可达，服务端一律按 `true` 处理，设备可不发；不会再因此判故障。`cloud_reachable` 仍按原样上报。
- `last_seen` 是设备时钟，原样留存；离线判定只看服务端收到心跳的时间，不看这个字段。
- 服务端不回心跳确认。
- **15 秒**（`offline_timeout_ms`）没收到心跳即判离线，与现行规则一致；连接是否断开不单独作为判据。
- 重连后 `state_version` / `task_state_version` 不归零；以 `hello_ok` 下发的值为准继续递增。
- **重连后的第一帧心跳**：按设备当下的真实状态上报（掉线停录后通常为 `idle`），版本号沿用 `hello_ok` 对齐后的值 +1；不要回放掉线前的 `recording` 快照。

## 6. 指令下行

```json
{
  "type": "command",
  "command_id": "…",
  "action": "start_job",
  "expected_state_version": 42,
  "expected_task_state_version": 7,
  "session_id": null,
  "job_id": "9c31a7d4-…",
  "issued_at": "2026-12-04T02:10:00.000Z",
  "expires_at": "2026-12-04T02:10:10.000Z",
  "job": {
    "job_id": "9c31a7d4-…",
    "farm_name": "东栋",
    "house_name": "3 号舍",
    "batch_id": "B-20261204",
    "scenario": "layer",
    "owner_name": "张三",
    "dispatched_at": "2026-12-04T02:10:00.000Z"
  }
}
```

- `action`：`start_job` / `pause_job` / `resume_job` / `end_job` / `snapshot` / `sync_time` / `reboot`。
- `job` 可为 `null`（与作业无关的指令）。
- 有效期默认 10 秒，以 `expires_at` 为准。
- 设备按 `command_id` 去重，已执行过的同一指令再次到达直接忽略。
- 已过 `expires_at` → 回 `rejected`，`code = "COMMAND_EXPIRED"`。
- `expected_task_state_version` 与设备当前任务版本不一致 → 回 `rejected`，`code = "CONFLICT"`。设备只用它做前置校验。
- `expected_state_version` 仅作诊断记录，**不参与校验**：电量、网络变化也会抬高它，设备不必据此拒绝指令。
- `expected_task_state_version` 为 `null` 时不校验任务版本（兼容只下发、不带版本的调用）。

回执：

```json
{
  "type": "command_result",
  "command_id": "…",
  "state": "completed",
  "code": null,
  "message": null,
  "finished_at": "2026-12-04T02:10:03.000Z"
}
```

- `state` 只能是 `completed` / `rejected` / `failed`；`accepted` 由服务端下发时写入，设备不报。
- 同一指令重复回相同结果视为幂等；回不同终态会收到 `error`（`CONFLICT`）。
- 断线期间未回执的指令由服务端保留至 `expires_at`；重连后重推未过期且未回执的指令，过期的不再推。
- 断线时若该设备有进行中的作业：**立即停录**，服务端把会话按失败收口（`aborted`），任务随之完成。没有宽限期，也不补传掉线期间的录制数据。被新连接顶替或服务端主动关闭（如吊销设备码、停机）不算掉线，不收口。

## 7. 帧级算法结果

```json
{
  "type": "frame",
  "job_id": "9c31a7d4-…",
  "frame_id": 15234,
  "frame_time_ms": 873421,
  "models": [
    { "model_id": "chicken", "result": {} },
    { "model_id": "hand", "result": {} }
  ]
}
```

- `frame_id` 取鸡只检测的源帧编号；手部结果保留自己的源帧编号，不与外层 `frame_id` 强行统一，两个模型的源帧编号可以不同。
- `frame_time_ms` 是相对本次录制首帧的毫秒偏移，不是 Unix 时间戳：首帧为 0，后续使用当前帧 PTS 减去首帧 PTS；算法结果场景用 `capture_timestamp_ms` 减去录制首帧的 `capture_timestamp_ms`。同一会话内单调不减，暂停恢复不归零，编码器分段时保持连续；掉线、重启、重新下发任务后新会话从 0 重计。设备应提供该字段，服务端当前容忍缺失；缺失时无法进行时间匹配。
- `frame_time_ms` 与 HLS 播放时间的对应关系及网页叠加效果待联调确认，不使用固定延迟代替时间映射。
- 服务端逐条接收，不回确认；只在出错时发 `error`：
  - 字段不合法 → `code = "INVALID_ARGUMENT"`，`details` 给出字段名；
  - 超过 40 帧/秒/设备 → 服务端直接丢弃该帧，不逐条通知；设备不重试、不补传。
- 全量上报，不降采样；吞吐目标 25～30 FPS（板端实测约 29.5 FPS）。
- 本期服务端将帧结果实时转发给网页，不写入数据库、不提供历史查询；网页可为画面同步短暂缓存，过期后丢弃。以后需要保存或回看时另行设计，启用前未保存的数据无法找回。
- 本期不保证跨时间的重复帧内容冲突检测；网页可按帧号和时间处理接收到的结果。
- 仅接收该设备在对应作业下进行中会话的帧；会话结束后到达的帧返回 `CONFLICT`（`reason = "no_active_session"`），不改变任务/会话状态。

### 7.1 检测结果内容

以下检测字段和示例依据《算法侧接口对接反馈与数据结构建议》整理，算法侧已提供其含义和结构，不需重新定义；本节不改变原有外层报文。模型标识与画面来源已与算法侧对齐：

- 模型标识固定为 `chicken`（鸡只检测）与 `hand`（手部识别）。
- 画面来源可用 `image.source` 标明；当前只处理左目，该字段可省略，缺省即左目。
- 外层 `frame_id` 取鸡只检测的源帧编号；手部结果保留自己的源帧编号。

- 鸡只检测：本帧处理状态（`ok` / `not_processed` / `error`）、状态说明及检测列表；每个目标包括 `detection_id`、可为 null 的 `track_id`、`class_id`、`class_name`、`confidence`、`bbox_xyxy`。
- 手部识别：本帧处理状态及状态说明、手部列表；每只手包括 `hand_id`、左右手分类及置信度、`bbox_xyxy`、按 MediaPipe 编号顺序排列的 21 个 `landmarks`（`index`、`x`、`y`、`z`）。
- 两个结果各自带 `source_frame_id` 与 `source_capture_timestamp_ms`，标明该结果取自哪一帧；手部源帧可能比外层 `frame_id` 早 1～3 帧，网页按手部自己的源帧时间对齐，不按外层帧时间。
- 手部状态除 `ok` / `not_processed` / `error` 外还有 `unmatched`：未匹配到有效手部结果，此时 `source_frame_id`、`source_capture_timestamp_ms` 与顶层 `match_delta_ms` 均为 null，`message` 给出原因，设备端原样转发、不补值。
- 画面信息：原始 `width`、`height`、是否水平镜像 `mirrored` 及可选的来源 `source`（缺省即左目）；图像横纵坐标和检测框使用 0～1 的归一化坐标，`z` 为相对深度，不代表物理距离。
- 模型正常处理但没有目标时，状态仍为 `ok`，对应列表为空；未处理和出错分别使用 `not_processed`、`error`。
- 网页默认展示鸡只检测框和手部骨架；类别和置信度保留在数据中，默认不显示。

**WebSocket 承载示例（基于算法侧已有示例）**

检测字段沿用算法侧已有示例；模型标识与 `image` 位置已对齐。算法侧原示例只展示了一个关键点；此处为展示完整结构，21 个关键点的坐标使用占位值，不代表实际手部形状。时间字段采用本修订稿第 7 节定义。

```json
{
  "type": "frame",
  "job_id": "job-example",
  "frame_id": 15234,
  "frame_time_ms": 873421,
  "image": {
    "width": 1280,
    "height": 720,
    "mirrored": false,
    "source": "left"
  },
  "models": [
    {
      "model_id": "chicken",
      "result": {
        "status": "ok",
        "message": null,
        "detections": [
          {
            "detection_id": 0,
            "track_id": null,
            "class_id": 0,
            "class_name": "chicken",
            "confidence": 0.95,
            "bbox_xyxy": [
              0.1875,
              0.1667,
              0.4688,
              0.5417
            ]
          }
        ]
      }
    },
    {
      "model_id": "hand",
      "result": {
        "status": "ok",
        "message": null,
        "hands": [
          {
            "hand_id": 0,
            "handedness": {
              "label": "Right",
              "score": 0.98
            },
            "bbox_xyxy": [
              0.35,
              0.2,
              0.62,
              0.7
            ],
            "landmarks": [
              {
                "index": 0,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 1,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 2,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 3,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 4,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 5,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 6,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 7,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 8,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 9,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 10,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 11,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 12,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 13,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 14,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 15,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 16,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 17,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 18,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 19,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              },
              {
                "index": 20,
                "x": 0.4,
                "y": 0.3,
                "z": 0.0
              }
            ]
          }
        ]
      }
    }
  ]
}
```

## 8. 作业最终评分

```json
{
  "type": "summary",
  "job_id": "9c31a7d4-…",
  "total_score": 86.5,
  "idempotency_key": "…uuid…"
}
```

成功：

```json
{
  "type": "summary_ack",
  "job_id": "9c31a7d4-…",
  "idempotency_key": "…uuid…",
  "session_id": "…",
  "total_score": 86.5,
  "score_version": 3,
  "received_at": "2026-12-04T02:20:00.000Z"
}
```

- `total_score` 0–100，必填。算法端无法计算评分时不发 `summary`，不用 0 分代替；该作业即无评分记录。
- `idempotency_key` 每次提交一个新的 uuid：同键同体重放首次结果；同键不同体回 `error`（`CONFLICT`）；换新键视为重算，`score_version` 再 +1。
- 服务端写入该设备在该作业下最新一条会话的评分，不改变任务/会话状态。会话已 `ended` 或 `aborted` 也受理——作业结束时断线被收口后，评分仍能补录。
- 该设备在该作业下没有会话 → `error`，`code = "CONFLICT"`，`reason = "no_session"`。

**断线保留与重发（与 `frame` 不同）**

- 设备发送 `summary` 前先把 `{job_id, total_score, idempotency_key}` 写入本地持久化存储；收到对应 `summary_ack` 后才删除。掉电、重启都不丢。
- 未收到 `summary_ack` 期间断线：重连并完成 `hello` 后，用**同一个 `idempotency_key`** 重发；服务端同键重放首次 `summary_ack`。
- 一直保留到 `summary_ack` 或终止性错误（`NOT_FOUND`、`no_session`、`INVALID_ARGUMENT`、同键不同体 `CONFLICT`）。终止性错误后停止自动重试，但本地记录保留，交人工处理；不要自动换新键重算。
- `INTERNAL` 或连接失败可继续重试；帧与此无关，仍按第 7 节处理，不缓存、不补传。

## 9. 与 HTTP 接口的关系

| 用途 | 通道 |
| --- | --- |
| 注册、配对 | HTTP `POST /api/devices/register`（注册即配对） |
| 心跳、取指令、指令回执、帧、评分 | 本文长连接 |
| 网页查询、人工操作 | HTTP（不变） |

设备侧 HTTP 心跳、取指令、指令回执接口**已删除**，设备与自动化测试都只走本文长连接；HTTP 仅保留注册与网页使用的查询/操作接口。

## 10. 错误与断开

| 场景 | `code` | 处理 |
| --- | --- | --- |
| 消息字段不合法 | `INVALID_ARGUMENT` | 修正后重发，连接保留 |
| 设备码未登记或已吊销 | `UNAUTHORIZED` | 收到 `hello_err` 后断开 |
| 设备码绑定其他设备 | `FORBIDDEN` | 收到 `hello_err` 后断开 |
| 指令终态冲突 | `CONFLICT` | 不再重试 |
| 帧对应的会话不在进行中或不存在 | `CONFLICT`（`reason = "no_active_session"`） | 不重试该帧 |
| 总分对应作业下无该设备会话 | `CONFLICT`（`reason = "no_session"`） | 不重试 |
| 作业不存在 | `NOT_FOUND` | 不重试 |
| 单条超 1 MiB | `PAYLOAD_TOO_LARGE` | 丢弃该条，连接保留；单条超 8 MiB 才断开（1009） |
| 服务内部错误 | `INTERNAL` | 可重试一次 |

- 服务端主动断开用 1008；被新连接替换时先发 `kick` 再以 1000 关闭。
- 设备重连：指数退避 1 → 2 → 4 → 8 → 16 → 30 秒封顶，加 ±20% 随机抖动；连上后先发 `hello`。
- **不补传**：断线期间产生的 `frame` 直接丢弃，恢复后从当前时刻继续；`summary` 例外，按第 8 节在 `summary_ack` 前保留并在重连后重发。
- **summary 重试**：`INTERNAL` 或连接失败继续重试；`no_session` / `NOT_FOUND` / `INVALID_ARGUMENT` / 同键不同体 `CONFLICT` 属终止性错误，停止自动重试并保留本地记录（见第 8 节）。
- **掉线即收口**：连接异常关闭时，服务端立即停掉该设备进行中的会话（`aborted`）、结束任务；恢复后重新下发新任务才开始新会话，不续作旧任务。

## 11. 服务端实现状态

| 项 | 状态 |
| --- | --- |
| `/device` 握手与鉴权（`hello` / `hello_ok` / `hello_err`、5 秒超时、单连接替换） | 已实现 |
| 心跳（字段校验、写入在场与状态、故障明细 `faults`、设备侧必要信号与 `-10000` 无值哨兵、离线判定、`state_version` / `task_state_version`） | 已实现 |
| 指令推送（连接建立时重推未过期未回执指令、`command` 含 job 快照与 `expected_task_state_version`） | 已实现 |
| 指令回执 `command_result`（幂等、终态冲突、落库与审计） | 已实现 |
| 掉线即收口（会话 `aborted`、任务完成，无宽限、不补传） | 已实现 |
| `kick`（新连接替换、设备码吊销） | 已实现 |
| 帧级结果接收与实时转发 | 基本校验、按设备订阅转发及 40 帧/秒限流已实现；本期不入库，结束后到达的帧返回 `CONFLICT`；结果字段已与算法侧对齐，同步方式待确认 |
| 网页视频叠加与时间同步 | 未实现，待联调 |
| 作业总分写入评估记录（`summary` → `summary_ack`，`ended` / `aborted` 会话受理、同键重发） | 已实现 |
| HTTP 设备侧心跳、取指令、指令回执 | **已删除** |

设备可联调握手、心跳、指令、回执、掉线收口、总分上报及帧结果基本转发；网页视频叠加尚未实现。

## 12. 设备侧实现清单

- 开机自启（systemd），断线按第 10 节退避重连，重连后先 `hello`。
- 心跳固定周期发送：`state_version` 任一变化 +1，`task_state_version` 只在 `task_state` 变化时 +1；`faults` 同步当前故障快照。
- 设备侧必要信号按 T16 §3.2 选报，读不到的可选字段省略、发 `null` 或发 `-10000` 均可；必填字段不发 `-10000`。
- 掉线即停录；`frame` 不缓存、不补传；重连后按真实状态发第一帧心跳（通常 `idle`）。
- 指令按 `command_id` 去重，执行前核对 `expires_at` 与 `expected_task_state_version`；`expected_state_version` 仅记录，不做拒绝依据。
- 帧结果外层 `frame_id` 取鸡只检测的源帧编号；手部结果保留自己的源帧编号。
- 评分在发送前落盘，收到 `summary_ack` 才删除；未确认前断线或重启，重连后用同一 `idempotency_key` 重发。新 `idempotency_key` 只在明确重算时生成。
- 电量读不到报 `null`；`hub_reachable` 可省略。

## 13. 变更

同步设备侧信号（2026-12-13）：

- 心跳补入设备侧必要信号（`storage_total_bytes` / `board_*` / `power_last_session_closed` / `storage_mounted` / `storage_readonly` / `lamp_*` / `screen_*`），全部可选，语义见 T16 §3.2。
- 明确无值统一 `-10000`：可选字段省略 / `null` / `-10000` 等价存 `null`；必填字段发 `-10000` 回 `INVALID_ARGUMENT`。
- 指令有效期统一 10 秒（`start_job` 不再是 60 秒），以 `expires_at` 为准。
- 心跳 `faults` 枚举补「扩充需服务端白名单同步」，并写明故障不等于任务终止。

实时展示修订草案（2026-12-07）：

- 帧结果本期实时转发、不入库；将来是否保存与回看另行设计。
- 沿用算法侧已有的鸡只检测、手部识别及画面信息字段，并提供 WebSocket 承载示例；外层适配方式和模型标识待对齐。
- 本期不保证跨时间的重复帧冲突检测；会话结束后到达的帧返回 `CONFLICT`（`no_active_session`）。
- 明确 `frame_time_ms` 为相对录制首帧的毫秒偏移，补充心跳 `faults` 快照；网页叠加与 HLS 时间映射待联调。
- 本草案涉及原有帧处理语义变化，须与对接方确认兼容性及正式版本。

v1.1（2026-12-06）：

- 新增 `task_state_version`（`hello_ok` / 心跳）；指令新增 `expected_task_state_version`，作为唯一版本前置条件。
- `expected_state_version` 降级为诊断记录，不再导致指令被拒。
- `hub_reachable` 废弃：维持长连接即可达，服务端恒按 `true` 处理。
- 明确掉线即收口（会话 `aborted`、任务完成、无宽限、不补传）与重连后第一帧心跳的取值。
- `summary` 与 `frame` 区分断线语义：`frame` 不补传；`summary` 在收到 `summary_ack` 前本地保留，重连后用同一 `idempotency_key` 重发，`ended` / `aborted` 会话也受理。
- 删除 HTTP 设备侧心跳、取指令、指令回执接口；HTTP 只保留注册与网页查询/操作。

本文只增不改：新增字段必须可选或有默认值；删除字段、改类型属破坏性变更，须双方书面确认并升主版本。心跳、指令、评分语义以 T16 为准，本文只定义传输。
