# 数据接口定义_JSON v1.0

> 适用系统：抓鸡作业智能头盔 · Pad（Web）端 ↔ 现场管理服务
> 依据：T02 数据契约（`src/contracts/types.ts` / `api.ts` / `errors.ts` / `schema.ts`）
> 维护：黄庆宣　　版本：v1.0　　日期：2026-11-26
> 设备侧协议（RTSP、命令应答、串口）见方明《设备接口定义》，本文档不重复定义。
> 设备长连接（心跳、指令推送、回执）见《设备接入协议_WebSocket_v1.1.md》；本文只保留设备 HTTP 注册。

---

## 1. 适用范围与边界

| 项 | 说明 |
| --- | --- |
| 本文档定义 | Pad 浏览器与现场管理服务之间的 HTTP 与 WebSocket 接口 |
| 不包含 | 设备内部协议、RTSP 拉流参数、云端存储对接细节 |
| 字段权威来源 | `src/contracts/types.ts`；文档与代码冲突时以代码为准 |
| 设备侧接口 | 设备注册由本服务提供（HTTP）；心跳、指令与回执走 `/device` 长连接，见第 8 节与《设备接入协议_WebSocket_v1.1.md》 |

---

## 2. 通用约定

### 2.1 基地址

```
http://<现场机器 IP>:8080
ws://<现场机器 IP>:8080/ws
```

局域网内部署，iPad 与控制端须处于同一网段；默认端口 8080，可用环境变量 `PORT` 覆盖。

### 2.2 命名与格式

| 项 | 约定 |
| --- | --- |
| 字段命名 | 全 `snake_case`，前后端一致，不转驼峰 |
| 时间 | UTC ISO 8601，带毫秒，如 `2026-11-26T09:27:14.298Z` |
| 时长 | 毫秒整数，字段名以 `_ms` 结尾 |
| 未知值 | 一律 `null`，**禁止用 0 顶替**（电量 0 是有效值） |
| 标识 | 字符串；`device_id` 建议等于设备 SN（待方明确认） |

### 2.3 请求头

| 头 | 必填 | 用途 |
| --- | --- | --- |
| `Authorization: Bearer <access_token>` | 人账号接口必填 | 身份认证 |
| `X-Device-Code: <code>` | 设备接口必填 | 设备认证：一台一个，管理员登记；未登记 401，绑定别的设备 403，不与人账号混用 |
| `Idempotency-Key` | 写接口建议填 | 幂等，重试不产生重复任务或指令 |
| `X-Request-Id` | 可选 | 链路追踪；不传则服务端生成并回显 |

### 2.4 响应外壳

成功：

```json
{ "data": { }, "request_id": "9c0f2d1e-..." }
```

失败：

```json
{
  "code": "CONFLICT",
  "message": "设备状态已变化，请刷新后重试",
  "request_id": "9c0f2d1e-...",
  "details": { "expected_task_state_version": "6", "current_task_state_version": "7" }
}
```

- 前端按 `code` 分支，**不比对中文文案**
- `details` 可选，仅用于字段级错误或冲突详情

### 2.5 错误码表

| code | HTTP | 含义 |
| --- | --- | --- |
| INVALID_ARGUMENT | 400 | 参数不合法 |
| UNAUTHORIZED | 401 | 未登录或令牌过期 |
| FORBIDDEN | 403 | 角色不足 |
| NOT_FOUND | 404 | 资源不存在 |
| CONFLICT | 409 | 状态已变化 / 幂等冲突 |
| DEVICE_REJECTED | 409 | 设备拒绝执行 |
| COMMAND_EXPIRED | 410 | 指令过期 |
| PAYLOAD_TOO_LARGE | 413 | 分块超限 |
| UNSUPPORTED_MEDIA_TYPE | 415 | 不支持的文件类型 |
| UPLOAD_HASH_MISMATCH | 422 | 文件校验失败 |
| RATE_LIMITED | 429 | 请求过于频繁 |
| INTERNAL | 500 | 服务内部错误 |
| DEVICE_UNREACHABLE | 502 | 设备当前不可达 |

### 2.6 分页

列表接口统一支持 `page`（从 1 起）与 `page_size`（1–200，默认 50），返回：

```json
{ "items": [], "page": 1, "page_size": 50, "total": 0 }
```

---

## 3. 认证与权限

### 3.1 接口

| 方法 | 路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/login` | 公开 | `username`、`password` | `access_token`、`token_type`、`expires_in`、`refresh_token`、`refresh_expires_in`、`user` |
| POST | `/api/auth/refresh` | 公开 | `refresh_token` | 同登录（新令牌对） |
| POST | `/api/auth/logout` | operator | `refresh_token` | `{ revoked: boolean }` |
| GET | `/api/auth/me` | viewer | — | `user_id`、`username`、`display_name`、`role` |
| GET | `/api/audit?limit=` | admin | — | 审计记录数组 |

`expires_in` 为秒（默认 900）；刷新令牌默认 30 天，每次刷新轮换，旧令牌再次使用视为泄露并吊销该账号全部令牌。

### 3.2 角色矩阵

| 角色 | 等级 | 能力 |
| --- | --- | --- |
| viewer | 1 | 所有 GET 查询 |
| operator | 2 | viewer 全部 + 写操作（建任务、下发指令、复核、上传、人工修复配对） |
| admin | 3 | operator 全部 + 审计查询 + 设备码库 |

- GET 需 viewer；POST/PUT/PATCH/DELETE 需 operator；`/api/audit` 与 `/api/device-codes*` 仅 admin
- 高等级自动满足低等级
- 未带令牌 401；等级不足 403，`details` 带 `required_role`、`current_role`
- 本地演示可设 `HELMET_HUB_AUTH=off` 关闭强制鉴权（正式环境必须开启）

### 3.3 设备认证

设备接口只校验设备码，不进入人账号角色矩阵：注册走 HTTP（`X-Device-Code` 头），心跳、指令推送与回执走 `/device` 长连接（`hello.device_code` 报文）。设备码一台一个，由管理员在 `/api/device-codes` 登记；未登记 401 / `hello_err`，绑定别的设备 403 / `FORBIDDEN`。设备首次带码注册即自动绑定并配对；移除设备码即吊销，旧连接被踢、设备后续请求 401。设备码等同密码，只应通过 HTTPS/`wss://` 或可信内网传输。

---

## 4. 核心对象

字段以 `src/contracts/types.ts` 为准，此处仅列接口传输所需字段。

### 4.1 DeviceStatus（设备自报快照）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| device_id | string | 设备标识 |
| model | string | 型号；心跳/注册/`hello` 里缺省、空串或 `-10000` 均按未提供处理，沿用注册档案，都没登记时为 `unknown` |
| firmware_version | string | 固件版本；取值口径同 `model` |
| battery_pct | number \| null | 0–100，不可读为 `null` |
| wifi | object | `connected`、`ssid`、`rssi_dbm`（可 null） |
| hub_reachable | boolean | 已废弃：长连接可维持即视为可达，服务端一律存 `true`，不再参与故障判定 |
| cloud_reachable | boolean | 设备自报能否访问云端 |
| task_state | enum | idle / starting / recording / paused / stopping / error |
| faults | string[] \| null | 当前故障快照；`[]` 无故障，`null` 未上报/未知；未知码原样保留；阻断/非阻断见 T16 §3.2.1 |
| storage_free_bytes | number | 剩余存储（字节） |
| storage_total_bytes | number \| null | 剩余空间所属分区的总容量（字节）；旧设备未上报为 `null` |
| board_mem_available_mb | number \| null | 计算板可用内存（MB），≥ 0 |
| board_cpu_load_pct | number \| null | 计算板 CPU 负载（%），0–100 |
| board_platform | string \| null | 计算板平台标识 |
| power_last_session_closed | boolean \| null | 上次会话是否正常关闭 |
| storage_mounted | boolean \| null | 存储分区是否已挂载 |
| storage_readonly | boolean \| null | 存储分区是否只读 |
| lamp_send_ok | boolean \| null | 状态灯驱动发送是否成功 |
| lamp_last_code | string \| null | 最近一次下发的灯效码 |
| lamp_effect | string \| null | 当前灯效 |
| lamp_seq | number \| null | 状态灯下发序号，≥ 0 |
| lamp_lit | boolean \| null | 亮/灭；记录的是已下发目标，不是物理点亮确认 |
| lamp_color | string \| null | 灯色 |
| screen_heartbeat_ok | boolean \| null | 小屏最近一次心跳应答是否正常 |
| screen_last_ack_age_ms | number \| null | 距上次应答的毫秒数，≥ 0 |
| screen_hb_missed | number \| null | 连续未应答次数，≥ 0 |
| camera_node_map | string \| null | 相机设备节点与左右目归属 |
| camera_opened_left | boolean \| null | 左目打开结果 |
| camera_opened_right | boolean \| null | 右目打开结果 |
| camera_frame_ts_mono_ns | string \| null | 最近一帧的单调时钟时间戳（ns）；超出 JS 安全整数，按字符串原样保存 |
| camera_ts_source | string \| null | 帧时间戳来源 |
| power_normal_off | boolean \| null | K1 长按 3 s 正常关机状态位 |
| power_force_off | boolean \| null | K1 按住 8 s 强制断电状态位（硬件直断，通常取不到） |
| audio_path_ok | boolean \| null | 播报通路是否可用 |
| audio_last_play_ok | boolean \| null | 最近一条播报是否成功 |
| audio_last_play_code | string \| null | 最近一条播报结果码 |
| audio_hp_plugged | boolean \| null | 耳机是否插入 |
| network_provision_state | string \| null | 配网状态 |
| last_seen | ISO | 设备上报时刻 |
| state_version | number | 任意状态变化的版本，用于心跳去重 |
| task_state_version | number | 仅 `task_state` 变化时 +1，指令冲突校验依据 |

设备侧必要信号全部可空：旧设备不传，或设备按《设备接口必要定义》传 `-10000` 哨兵时，服务端一律存 `null`，不拒绝心跳、也不把 `-10000` 当业务值。字段含义与阻塞项见 T16 §3.2 / §3.2.2。

### 4.2 DeviceRuntimeView（四态派生，不入库）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| state | enum | running / online / offline / fault |
| reason | enum | task_active / idle / heartbeat_timeout / never_seen / device_error / hub_unreachable（保留枚举，WS 模式下不再产生） |
| online | boolean | 服务端是否收到有效心跳 |
| last_seen | ISO \| null | 最后一次心跳时刻（服务端时钟） |
| offline_since | ISO \| null | 本次离线起点 |
| offline_ms | number \| null | 已离线时长 |

派生优先级：**离线 > 故障 > 运行中 > 在线**；离线时设备最后快照不作为故障依据。

### 4.3 DeviceSummary（列表/详情返回）

```json
{
  "device_id": "edge-01",
  "alias": "东栋头盔",
  "pair_status": "paired",
  "status": { },
  "runtime": { "state": "running", "reason": "task_active" }
}
```

`status` 为 4.1 快照，可为 `null`（刚注册未上报）；`runtime` 为 4.2。

### 4.4 Job / Session / Event / Command / Upload

字段见契约文件，摘要：

| 对象 | 关键字段 |
| --- | --- |
| Job | job_id、farm_id、house_id、scenario、batch_id、owner_name、location、attachment_ids、status、remark、created_at |
| Session | session_id、job_id、device_id、operator_id、started_at、ended_at、status、clock_quality、clock_offset_ms、score |
| Event | event_id、session_id、time{device_monotonic_ms, utc}、action、confidence、rule_id、evaluability、clip{start_ms,end_ms}、review |
| Command | command_id、device_id、session_id、job_id、expected_task_state_version、expected_state_version、action、issued_at、expires_at、result{state,code,message,finished_at} |
| Upload | file_id、owner_id、job_id、session_id、kind、size_bytes、sha256、progress、status、cloud_receipt、attempts、last_error |
| EvaluationReport | task_id、scene、total_score、score_status、operations[]、score_version、received_at |

### 4.5 评估报告（EvaluationReport / EvaluationReportInput）

算法侧每轮作业输出一份评分结果，按 `score_version` 留档。`PUT /api/sessions/:id/evaluation` 的请求体为 `EvaluationReportInput`；`GET` / `PUT` 返回的 `EvaluationReport` 在此基础上由服务端补充 `score_version`、`received_at`。

**EvaluationReportInput / EvaluationReport**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| task_id | string | 本轮作业编号，须与路径中的 `session_id` 一致 |
| scene | enum | 作业场景：`layer`（蛋鸡）/ `broiler`（肉鸡） |
| total_score | number \| null | 本轮总得分 |
| score_status | enum | 总分状态：`scoring_not_defined` / `insufficient_data` / `scored` |
| operations | OperationResult[] | 操作与规定判定明细 |
| score_version | number | 服务端生成：报告版本号，请求体不提交 |
| received_at | ISO | 服务端生成：接收时刻，请求体不提交 |

**OperationResult**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| operation_id | string | 本次操作编号 |
| start_time_seconds | number | 操作开始时间，距本轮开始的秒数 |
| end_time_seconds | number \| null | 操作结束时间，距本轮开始的秒数 |
| score | number \| null | 本次操作得分 |
| rule_results | RuleResult[] | 本次操作涉及的逐条规定判定 |

**RuleResult**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| rule_id | string | 规定编号，如 `L01`、`M01` |
| rule_name | string | 规定名称 |
| result | enum | `compliant` / `noncompliant` / `unknown` / `not_applicable` |
| violation_time_seconds | number \| null | 违规发生时间，距本轮开始的秒数；无违规为 `null` |
| score | number \| null | 本次操作在这条规定上的得分 |
| deducted_points | number \| null | 因这条规定被扣除的分值，不得为负 |
| reason | string | 判定原因 |

一致性校验（详见 [API.md](./API.md) §5）：

1. `task_id` 与路径会话 ID 不一致 → 400
2. `scene` 与任务场景不一致 → 400
3. `score_status=scored` 但 `total_score` 为空（或反之）→ 400
4. 违规时间落在操作区间外、操作时间倒序 → 400

---

## 5. HTTP 接口清单

### 5.1 设备

| 方法 | 路径 | 权限 | 请求 | 响应 / 说明 |
| --- | --- | --- | --- | --- |
| GET | `/api/devices` | viewer | — | DeviceSummary[]（含 runtime） |
| GET | `/api/devices/:id` | viewer | — | DeviceSummary |
| GET | `/api/devices/:id/status` | viewer | — | DeviceStatus 原始快照 |
| GET | `/api/devices/:id/sessions?limit=` | viewer | limit 1–200 | Session[] |
| POST | `/api/devices/register` | X-Device-Code | device_id、model?、firmware_version?、alias? | 201 首次 / 200 重复；按码自动绑定并配对；`model` / `firmware_version` 缺省、空串或 `-10000` 按未提供处理，不覆盖已有档案；返回 server_time、heartbeat_interval_ms、offline_timeout_ms |
| GET | `/api/device-codes` | admin | — | 设备码库（code、device_id、paired_at 等） |
| POST | `/api/device-codes` | admin | code、device_id? | 201 登记（可只登记不绑定） |
| DELETE | `/api/device-codes/:code` | admin | — | 吊销并断开绑定设备；不存在 404 |
| POST | `/api/devices/pair` | operator | device_code、device_id?、ip_address? | 人工修复配对；未登记 404、未绑定 400、码不符 409 |
| POST | `/api/devices/:id/preview/offer` | operator | SDP offer（T10 定义） | 当前返回 502 DEVICE_UNREACHABLE |

### 5.2 任务

| 方法 | 路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/jobs` | viewer | farm_id、house_id、batch_id、scenario、status、created_from、created_to、page、page_size | `Page<Job>` |
| POST | `/api/jobs` | operator | Job 必填字段（job_id 可省） | 201 Job |
| GET | `/api/jobs/:id` | viewer | — | Job |
| POST | `/api/jobs/:id/attachments` | operator | file_id | Job（含附件） |

### 5.3 会话与事件

| 方法 | 路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/sessions` | viewer | job_id、device_id、status、started_from、started_to、分页 | `Page<Session>` |
| GET | `/api/sessions/:id` | viewer | — | Session |
| GET | `/api/sessions/:id/events` | viewer | — | Event[] |
| GET | `/api/sessions/:id/evaluation?version=` | viewer | — | EvaluationReport（最新或指定版本） |
| PUT | `/api/sessions/:id/evaluation` | operator | EvaluationReportInput | EvaluationReport（版本 +1） |
| POST | `/api/events/:id/review` | operator | conclusion、remark?、reviewed_at? | Event |

复核结论取 `pending / confirmed / rejected / supplemented`；非 pending 时由服务端写入 `reviewer_id` 与 `reviewed_at`。

### 5.4 指令

| 方法 | 路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/commands` | operator | device_id、action、expected_task_state_version、expected_state_version?、session_id?、job_id?、ttl_ms? | 201 Command |
| GET | `/api/commands/:id` | viewer | — | Command |

`action`：start_job / pause_job / resume_job / end_job / snapshot / sync_time / reboot。
`expected_task_state_version` 与设备当前任务状态版本不一致返回 409（`details` 带 `current_task_state_version`）；`expected_state_version` 仅记录诊断，不参与校验。`ttl_ms` 默认 10000（`start_job` 60000）。
`job_id` 可空，引用不存在的任务返回 404。指令经 `/device` 长连接推送，设备按 `command_id` 去重。

### 5.5 上传

| 方法 | 路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/uploads` | operator | file_id?、owner_id、job_id?、session_id?、kind、size_bytes、sha256、chunk_size? | 201 Upload |
| GET | `/api/uploads/:id` | viewer | — | Upload |
| POST | `/api/uploads/:id/chunks?chunk_index=` | operator | 二进制分块体 | Upload（进度更新） |
| POST | `/api/uploads/:id/complete` | operator | — | Upload（status=verified） |

规则：`sha256` 必须 64 位小写十六进制；分块默认 4MB、上限 64MB；缺块返回 409；哈希不符返回 422 并标记失败；`status=archived` 仅在有云端回执后出现。

### 5.6 其他

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 探活，返回 `{ status, now }` |
| GET | `/` | 内置演示页 |

---

## 6. 枚举与状态规则

| 枚举 | 取值 |
| --- | --- |
| DeviceTaskState | idle / starting / recording / paused / stopping / error |
| DeviceRuntimeState | running / online / offline / fault |
| JobStatus | created / dispatched / running / paused / completed / cancelled |
| SessionStatus | active / ended / aborted |
| ClockQuality | synced / unsynced / drift |
| ScoreStatus | provisional / final / unavailable |
| Evaluability | evaluable / low_confidence / not_evaluable |
| ReviewConclusion | pending / confirmed / rejected / supplemented |
| CommandOutcome | accepted / completed / rejected / timeout / failed |
| EvaluationScoreStatus | scoring_not_defined / insufficient_data / scored |
| RuleResultOutcome | compliant / noncompliant / unknown / not_applicable |
| UploadStatus | pending / uploading / failed / verified / archived |

约定：

1. 评分数据不足时 `score.value = null`，界面显示 `--`，不默认 100
2. `clock_quality ≠ synced` 时不得对外声称帧级同步
3. 指令的 `rejected` 与 `timeout` 必须区分，界面提示不同
4. 无 `cloud_receipt` 的文件不得显示“已归档”

---

## 7. WebSocket

与网页共用 8080，按路径分流：网页 `ws://<host>:8080/ws`，设备 `ws://<host>:8080/device`（设备通道的消息格式见《设备接入协议_WebSocket_v1.1.md》，此处不重复）。

### 7.1 连接

```
ws://<host>:8080/ws?topics=device.status,upload.progress
```

消息格式：

```json
{ "topic": "device.status", "data": { } }
```

### 7.2 主题

| 主题 | 状态 | 负载 |
| --- | --- | --- |
| `device.status` | 已实现 | device_id、online、last_seen、state、state_reason、task_state?、offline_since? |
| `upload.progress` | 已实现 | 完整 Upload 对象 |
| `device.events` | 预留（T10/T11） | 待定义 |
| `command.result` | 已实现 | command_id、state、code、message、finished_at |

### 7.3 客户端要求

- 断线指数退避重连（1s → 2s → 4s，上限 30s）
- 重连后先拉一次列表接口补齐增量，不依赖推送补历史
- 只在状态翻转时推送，前端不得依赖“周期性消息”判断在线

---

## 8. 设备侧接口（需方明实现）

HTTP 只剩注册一个接口；心跳、指令推送与回执统一走 `/device` 长连接，消息格式见《设备接入协议_WebSocket_v1.1.md》，本文不重复。

### 8.1 注册

`POST /api/devices/register`，请求头 `X-Device-Code`（管理员预先登记的该设备码）。

```json
{
  "device_id": "SY-HELMET-0001",
  "model": "SY-Helmet Edge",
  "firmware_version": "v1.4.2",
  "alias": null
}
```

首次返回 201，重复返回 200（保留已配对状态与别名）。**注册即配对**：码未绑定时自动绑定到上报的 `device_id` 并返回 `pair_status: "paired"`；码未登记 401，码已绑定别的设备 403。响应含 `heartbeat_interval_ms`（默认 1000）与 `offline_timeout_ms`（默认 15000），设备建连后按此节奏发心跳。

### 8.2 心跳

心跳不再走 HTTP。设备建 `/device` 长连接并在 5 秒内发 `hello`，收到 `hello_ok` 后按 `heartbeat_interval_ms` 发送 `heartbeat`。

```json
{
  "type": "heartbeat",
  "battery_pct": null,
  "wifi": { "connected": true, "ssid": "SY-FIELD-A", "rssi_dbm": -52 },
  "cloud_reachable": false,
  "task_state": "recording",
  "storage_free_bytes": 31204147200,
  "storage_total_bytes": 68719476736,
  "state_version": 42,
  "task_state_version": 7,
  "last_seen": "2026-11-26T09:27:14.298Z"
}
```

- `state_version` 小于服务端已存版本的视为陈旧数据，忽略不报错；`task_state_version` 只在 `task_state` 变化时递增
- 电量不可读时传 `null`，不要传 0
- 设备侧必要信号（`board_*` / `power_last_session_closed` / `storage_mounted` / `storage_readonly` / `lamp_*` / `screen_*`）全部可选；无值可省略、传 `null` 或传 `-10000`，服务端统一存 `null`
- `hub_reachable` 已废弃，可继续发送但值被忽略
- 长连接异常断开或超过 `offline_timeout_ms` 无心跳即判离线；作业中掉线按会话 `aborted` 收口，不补传
- 完整字段、鉴权与错误码见《设备接入协议_WebSocket_v1.1.md》

### 8.3 待方明确认

| 项 | 待确认内容 |
| --- | --- |
| device_id | 是否等于设备 SN |
| utc_est_ns | 时间来源与显示口径 |
| 命令回执 | 设备应答格式（如 `OK\r\n`）与拒绝原因枚举 |
| RTSP | 拉流地址、鉴权、编码参数（T10 用） |

---

## 9. 变更流程

1. **只增不改**：新增字段必须可选或有默认值；删除字段、改类型属破坏性变更
2. **契约先行**：先改 `types.ts`，再写实现，禁止代码先行
3. **五处同步**：`types.ts`、`schema.ts`、`mock.ts`、契约测试、本文档
4. **版本号**：加字段升次版本（v1.0 → v1.1）；破坏性变更升主版本并要求双方书面确认
5. **设备侧差异**：在管理服务接入层转换，不修改契约字段

### 版本记录

| 版本 | 日期 | 变更 | 对应任务 |
| --- | --- | --- | --- |
| v1.0 | 2026-11-26 | 首版：六对象、认证、设备、任务、会话、事件、指令、上传、WS | T02 / T04 / T05 / T07 |
| v1.1（预计） | T10 | 新增视频流对象、预览协商、WS 消息体 | T10 |
