# HTTP 接口层

**依据**：T02 数据契约（`sheyuan-ui/sheyuan-ui` @ `9ea16e1`，`src/contracts/api.ts`）
**实现**：`src/server/`，Node.js 内置 `node:http` + `ws`，无 Web 框架
**数据**：`src/repos/` 访问层；所有响应体都是契约对象（snake_case）

## 1. 启动

```bash
npm run db      # 首次：迁移 + 演示数据
npm run serve   # 默认 http://0.0.0.0:8080
```

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；现场局域网需要外部设备访问 |
| `HELMET_HUB_DB` | `data/helmet-hub.db` | SQLite 文件；启动时自动迁移 |
| `HELMET_HUB_UPLOAD_DIR` | `data/uploads` | 分块落盘目录，首个分块写入时创建 |
| `HELMET_HUB_COMMAND_SWEEP_INTERVAL_MS` | `1000` | 指令超时判定轮询间隔（毫秒） |
| `HELMET_HUB_TOKEN` | 未设置 | 设置后 `/api` 与 `/ws` 必须携带令牌 |

设置令牌后，HTTP 使用 `Authorization: Bearer <token>`，WebSocket 使用 `?token=<token>`。
`/healthz` 不受令牌保护，供探活使用。

## 2. 响应外壳

成功（HTTP 状态与语义一致）：

```json
{
  "data": { "device_id": "edge-01" },
  "request_id": "9c0f2d1e-..."
}
```

失败：

```json
{
  "code": "CONFLICT",
  "message": "设备任务状态已变化，请刷新后重试",
  "request_id": "9c0f2d1e-...",
  "details": { "expected_task_state_version": "6", "current_task_state_version": "7" }
}
```

- 请求头带 `X-Request-Id` 时原样回显，否则服务端生成 UUID；响应头同样返回。
- 前端按 `code` 分支，不比对中文文案。错误码表与 HTTP 状态取自 `src/contracts/errors.ts`。
- `details` 仅用于字段级或冲突详情，可缺省。

## 3. 接口清单

路径常量来自 `API`；认证与账号管理路径来自 `AUTH_API` / `USERS_API`（见 `src/server/handlers/auth.ts`、`users.ts`），不写入上游只读副本 `src/contracts/api.ts`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/login` | 登录，返回访问令牌 + 刷新令牌；公开 |
| GET | `/api/devices` | 设备总览：`DeviceSummary[]`（配对态 + 别名 + 最新状态） |
| GET | `/api/devices/{id}` | 单台设备总览；不存在 404 |
| GET | `/api/devices/{id}/status` | 最新 `DeviceStatus`；设备存在但未上报 404 |
| GET | `/api/devices/{id}/sessions?limit=` | 该设备会话，按开始时间倒序，`limit` 1–200，默认 50 |
| GET | `/api/device-codes` | 设备码库，仅 `admin`；含 `code` / 绑定 `device_id` / 配对时间 |
| POST | `/api/device-codes` | 登记设备码 `{ code }` 或直接绑定 `{ code, device_id }`，仅 `admin`，201 |
| DELETE | `/api/device-codes/{code}` | 吊销设备码并断开绑定设备，仅 `admin`；不存在 404 |
| POST | `/api/devices/pair` | 人工修复配对：按设备码重新绑定；未登记 404、未绑定 400、码不符 409 |
| POST | `/api/devices/{id}/preview/offer` | 预览转发未接入（WEB-03/06），返回 502 `DEVICE_UNREACHABLE` |
| GET | `/api/jobs` | 任务分页列表，支持场区/栋舍/批次/场景/状态/创建时间过滤 |
| POST | `/api/jobs` | 创建任务，201 |
| GET | `/api/jobs/{id}` | 任务详情 |
| GET | `/api/jobs/{id}/attachments` | 任务附件列表，按追加顺序返回 `Upload`（含 `file_name` / `mime_type`） |
| POST | `/api/jobs/{id}/attachments` | 关联已登记的上传（`file_id`），重复追加幂等；上传不存在 404 |
| GET | `/api/sessions` | 会话分页列表，支持 `job_id` / `device_id` / `status` / 开始时间过滤 |
| GET | `/api/sessions/{id}` | 会话详情 |
| GET | `/api/sessions/{id}/events` | 会话内事件，按 `device_monotonic_ms` 排序 |
| GET | `/api/events` | 事件分页列表，按 `utc` 倒序；支持 `session_id` / `device_id` / `review` / `page` / `page_size` |
| GET | `/api/sessions/{id}/evaluation?version=` | 评估报告，默认最新版；无报告 404 |
| PUT | `/api/sessions/{id}/evaluation` | 导入算法评分报告，追加版本并同步会话评分 |
| POST | `/api/events/{id}/review` | 人工复核，只改 `review_*` 并留痕 |
| POST | `/api/commands` | 下发指令，201；可带 `job_id` 关联任务；`expected_task_state_version` 与设备当前任务态不一致 409 |
| GET | `/api/commands` | 指令列表，按签发时间倒序；支持 `device_id` / `job_id` / `limit`（1–200） |
| GET | `/api/commands/{id}` | 指令详情与执行结果 |
| POST | `/api/uploads` | 登记上传元数据，201；可带 `file_name` / `mime_type` |
| GET | `/api/uploads/{id}` | 上传进度与状态 |
| GET | `/api/uploads/{id}/content` | 附件原文；仅 `verified` / `archived` 可读，未校验 409 |
| POST | `/api/uploads/{id}/chunks?chunk_index=` | 上传一个分块（二进制） |
| POST | `/api/uploads/{id}/complete` | 校验本地文件并置为 `verified` |
| POST | `/api/auth/refresh` | 刷新并轮换令牌；旧令牌立即失效；公开 |
| POST | `/api/auth/logout` | 吊销刷新令牌，幂等 |
| GET | `/api/auth/me` | 当前身份：`user_id / username / display_name / role` |
| GET | `/api/audit?limit=` | 审计流水，仅 `admin`；`limit` 1–500，默认 100 |
| GET | `/api/users` | 账号列表，仅 `admin`；不含口令哈希 |
| POST | `/api/users` | 开设账号 `{ username, role, password, display_name? }`，201；重复 409 |
| PATCH | `/api/users/{id}` | 启用 / 停用 `{ status: "active" \| "disabled" }` |
| POST | `/api/users/{id}/password` | 重置口令 `{ password }`，至少 8 位 |
| DELETE | `/api/users/{id}` | 删除账号；刷新令牌级联清理 |
| GET | `/healthz` | `{ status: "ok", now }`，不鉴权 |

分页响应统一为 `{ items, page, page_size, total }`，默认 `page=1`、`page_size=50`，上限 200。

## 4. 写接口幂等

除 GET 外所有**人账号**写接口（含分块与完成）必须携带 `Idempotency-Key`，否则 400 `INVALID_ARGUMENT`。
设备侧接口（注册、WebSocket 心跳与指令回执）不要求该头，按 `device_id` 覆盖或 `command_id` 终态天然幂等。

- 同键 + 同请求 → 重放首次成功响应（状态码与 `data` 一致）；
- 同键 + 不同请求 → 409 `CONFLICT`；
- 同一键正在处理 → 409 `CONFLICT`，客户端稍后重试；
- 处理失败时释放占位，允许用同一键重试。

幂等作用域按业务拆分（`jobs.create`、`commands.create`、`evaluations.import`、`uploads.chunk` 等），
不同接口可复用同一个键值而不互相干扰。键默认保留 24 小时。

分块请求的指纹由 `文件 ID + chunk_index + Content-Length` 组成；
同一分块重传且长度一致时直接返回当前进度，不重复落盘。

### 4.1 设备接入：`/device` WebSocket

设备的心跳、指令推送、指令回执与作业总分只走 `ws://<host>:8080/device`，HTTP 侧只保留注册 `POST /api/devices/register`。
协议消息（`hello` / `hello_ok` / `heartbeat` / `command` / `command_result` / `summary` / `summary_ack` / `kick` / `error`）与字段定义见
[`设备接入协议_WebSocket_v1.1.md`](../../设备接入协议_WebSocket_v1.1.md)。

- 首条消息必须是 `hello`，携带 `device_id` 与 `device_code`；设备码未登记/已吊销回 `hello_err`（`UNAUTHORIZED`），绑定别的设备回 `FORBIDDEN`。
- 心跳 `state_version` 抬升全量版本，`task_state_version` 只在 `task_state` 变化时抬升；`faults` 保存当前故障快照（字符串数组，未知码原样保留）。
- 指令推送载荷含 `expected_task_state_version`；设备回执 `state` 只接受 `completed` / `rejected` / `failed`。
- 同一设备只保留一条连接，新连接顶替旧连接并向旧连接发 `kick`。
- 连接异常断开时，服务端立即把该设备进行中的会话按失败收口（`aborted`），任务随之完成；无宽限期、不补传离线数据。
- `summary` 上报作业总分：按 `idempotency_key` 幂等，写入该设备在该作业下最新一条会话的评估记录（`ended` / `aborted` 均受理），回 `summary_ack`；同键同体重放首次回执。逐帧 `frame` 尚未接入。
- 浏览器打开 `GET /device` 即是手机设备模拟器，走同一套 注册 → hello → 心跳 → 收指令 → 回执。

## 5. 关键校验

| 场景 | 行为 |
| --- | --- |
| 指令 `expected_task_state_version` 与设备当前任务态不一致 | 409，`details` 给出期望值与当前值 |
| 设备存在但从未上报状态 | 409，不能凭猜测的版本下发指令 |
| 设备回执 `state` 为 `accepted` / `timeout` | 设备收到 `INVALID_ARGUMENT` 错误帧 |
| 设备回执非本人指令 | 设备收到 `FORBIDDEN` 错误帧 |
| 指令已终态，又回报不同结果 | 设备收到 `CONFLICT` 错误帧，`details.current_state` |
| 下发指令引用不存在的 `job_id` | 404 |
| 配对码不存在 | 400 `INVALID_ARGUMENT` |
| 配对码过期 | 400 `INVALID_ARGUMENT` |
| 配对码已使用 | 409 `CONFLICT` |
| 上传 `sha256` 不是 64 位小写十六进制 | 400 |
| 分块越界或超过 `chunk_size` | 400 / 413 |
| 完成时仍有分块缺失 | 409，`details.missing_chunks` |
| 本地文件 SHA-256 与声明不一致 | 422 `UPLOAD_HASH_MISMATCH`，状态置 `failed` |
| 评估报告 `task_id` 与路径会话 ID 不一致 | 400 |
| 评估报告 `scene` 与任务场景不一致 | 400 |
| `score_status=scored` 但 `total_score` 为空（或反之） | 400 |
| 评估报告违规时间落在操作区间外、操作时间倒序 | 400 |
| 任务/会话/事件/评估报告不存在 | 404 |

时间入参必须是 ISO 8601；入库统一规范为 `YYYY-MM-DDTHH:mm:ss.sssZ`。
未知值用 `null`，接口不会用 0 或空串顶替。

## 6. 上传流程

1. `POST /api/uploads` 登记 `size_bytes`、`sha256`、`kind`，可带 `file_name` / `mime_type`
   供附件列表与预览使用；`chunk_size` 缺省 4 MiB（上限 64 MiB），服务端算出 `total_chunks`。
2. 按 `chunk_index` 从 0 开始 `POST .../chunks?chunk_index=N`，请求体为原始字节。
   落盘位置为 `<upload_dir>/<file_id>.part` 的第 `N * chunk_size` 字节。
3. `POST .../complete`：确认分块收齐后计算本地文件 SHA-256；
   一致则 `pending/uploading → verified`，不一致则 `failed` 并返回 422。

`cloud_receipt` 由云端校验回执写入（仓储 `verify()`），T02 未定义对应 HTTP 路径；
无回执时不会出现 `archived`。

4. `GET /api/uploads/{id}/content` 读取附件原文：只允许 `verified` / `archived`，
   返回原始二进制并带 `content-type` 与 `content-disposition`（图片/PDF 为 `inline`）；
   原文上限 100 MiB，超过返回 413。路径只取自库内 `storage_path`，不拼接请求参数。

## 7. WebSocket

- 地址：`ws://<host>:<port>/ws`
- 查询参数 `topics=a,b` 指定订阅；缺省订阅全部，未知主题直接关闭（1008）。
- 连接成功后服务端先发 `{ "type": "ready", "topics": [...] }`。
- 运行中可发送 `{ "type": "subscribe" | "unsubscribe", "topics": [...] }`。

推送消息：

```json
{
  "topic": "upload.progress",
  "data": { "file_id": "file-clip-0132", "progress": { "uploaded_chunks": 2, "...": "..." } },
  "sent_at": "2026-11-18T10:31:07.123Z"
}
```

当前已推送：`upload.progress`（分块落盘、完成校验）、`device.status`（注册、心跳、离线判定）、
`command.result`（设备回执、超时改判）。`device.events` 待会话/事件写入接口就位后在写入点调用 `hub.publish()`。

`command.result` 载荷：

```json
{
  "command_id": "cmd-20261127-0001",
  "device_id": "edge-01",
  "session_id": "sess-20261118-0007",
  "action": "start_job",
  "result": {
    "state": "completed",
    "code": null,
    "message": null,
    "finished_at": "2026-11-27T10:00:00.000Z"
  }
}
```

## 8. 实现位置

| 文件 | 作用 |
| --- | --- |
| `src/server/create-server.ts` | HTTP 服务、CORS、请求 ID、令牌、统一响应与错误 |
| `src/server/router.ts` | 方法 + 路径模板匹配，`:param` 解码 |
| `src/server/body.ts` | JSON 请求体解析（1 MB 上限） |
| `src/server/idempotency.ts` | 幂等校验与重放 |
| `src/server/validate.ts` / `query.ts` | 请求体与查询参数校验 |
| `src/server/hub.ts` | WebSocket 主题订阅与推送 |
| `src/server/command-events.ts` | 指令回执/超时的 `command.result` 推送载荷 |
| `src/server/handlers/*.ts` | 六对象与上传接口 |
| `src/cli/serve.ts` | 启动入口（自动迁移、优雅关闭） |

集成测试见 `tests/api.test.ts`：响应外壳、幂等重放/冲突、乐观锁、配对、复核留痕、
事件/指令列表过滤、任务附件、分块上传 + SHA-256 + 原文下载、指令回执与超时、WebSocket 推送、令牌保护。

## 9. 认证与授权（T04）

**模型**：账号口令（scrypt）→ 短期访问令牌（HS256 JWT，默认 900 秒）+ 刷新令牌（30 天，只存 SHA-256）。
刷新即轮换：旧令牌立即吊销；已吊销令牌再次出现视为泄漏，整账号令牌全部吊销（`reuse_detected`）。
访问令牌不落库，账号停用或角色变更在下次请求时即时生效（验签后回查账号）。

**角色矩阵**（集中定义在 `src/server/middleware/roles.ts`，高等级自动满足低等级）：

| 请求 | 要求 |
| --- | --- |
| `POST /api/auth/login`、`POST /api/auth/refresh` | 公开 |
| `POST /api/devices/register` | 设备码 `X-Device-Code`（管理员登记，一台一个；未登记 401，绑定别的设备 403） |
| `WS /device`（hello / 心跳 / 指令回执） | 设备码随 `hello` 报文提交（与注册同一套登记与绑定校验） |
| `GET /api/audit`、`GET/POST/PATCH/DELETE /api/users*`、`GET/POST/DELETE /api/device-codes*` | `admin` |
| 其余 `GET /api/*` | `viewer` |
| 其余写方法（`POST/PUT/PATCH/DELETE /api/*`） | `operator` |

开关：`requireAuth`（CLI 由 `HELMET_HUB_AUTH=off` 关闭）。关闭时保持免登录演示路径；
开启时未认证统一 401，角色不足 403，并写审计。

**设备码**：`device_code` 表（迁移 0006）一台一个，只由管理员维护，等同设备密码。
推荐格式 `SYH-XXXX`（前缀 `SYH` + 4 位 Crockford Base32 随机字符，去掉 I/L/O/U），
登记校验为「≥6 位、仅大写字母/数字/连字符、首字符为字母或数字」；比较时大小写不敏感、连字符不可省。
S1 注册时按码绑定并**自动配对**（首次注册即返回 `paired`）；码已被其他设备占用 403。
`GET /api/devices` 与详情**不再返回** `device_code`，码只经 `/api/device-codes` 给管理员；
移除码即吊销：该设备下次任何设备请求均 401。设备码只应通过 HTTPS 或可信内网传输。

**认证事件审计**（`audit_log.action`）：`auth.login`、`auth.login_failed`、`auth.login_rejected`、
`auth.refresh`、`auth.refresh_reuse`、`auth.logout`、`auth.unauthenticated`、`auth.forbidden`。
业务写接口（指令下发、配对、事件复核、评估导入 `evaluation.import`）的 `actor_id` / `actor_role` 由验签身份注入，
演示占位 `X-Actor-Id` 只在未开启鉴权时回落到请求头。

**建账号**：管理员在「设置 → 账号」直接开设（`POST /api/users`，口令至少 8 位），也可用
`npm run user -- create <用户名> <viewer|operator|admin>`，不传 `--password` 时生成随机口令并打印一次。

**账号管理约束**：账号名 2–32 位（字母、数字、`.` `_` `-`，不区分大小写唯一）；停用立即生效
（旧访问令牌下一次请求即 401，登录返回 403）；不能停用或删除当前登录账号；不能移除最后一个启用中的管理员；
停用会吊销该账号全部刷新令牌。审计动作：`user.create`、`user.status`、`user.password`、`user.delete`。

测试见 `tests/auth.test.ts` 与 `tests/users.test.ts`：登录与口令校验、三角色放行与越权留痕、刷新轮换与复用检测、
停用立即生效、账号开设/停用/改密/删除后即可登录与被拒的完整链路。
