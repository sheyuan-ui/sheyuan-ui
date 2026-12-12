# Python 设备 WebSocket 客户端参考

提供给设备开发人员的通信示例，对接现有管理服务的 HTTP 注册和 `/device` WebSocket。入口为 [device_client.py](device_client.py)，依赖 Python 3.11+ 和 `websockets==15.0.1`。

**默认模拟任务动作，不启动摄像头、不运行模型、不发送虚假评分或算法帧。** 真实设备请实现 `DemoHardware` 的异步方法，并接入下面的算法及设备回调。HLS 视频不经本客户端发送；视频时间映射和叠加仍待联调。

## 安装和运行

先在网页“设置 → 设备码库”登记一台设备专用的码，电脑与设备需能访问管理服务的 8080 端口。同一设备 ID 不要同时运行两个客户端；每台设备使用独立的本地数据库。

Linux / 设备端：

```bash
cd examples/device-python
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt

# 交互输入设备码，避免出现在 shell 历史中。
read -r -s -p 'Device code: ' HELMET_DEVICE_CODE; echo
export HELMET_DEVICE_CODE
python device_client.py --server http://192.168.1.100:8080 \
  --device-id helmet-01 --db ./device-client.db
```

Windows PowerShell：

```powershell
cd examples/device-python
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.txt

$deviceSecret = Read-Host 'Device code' -AsSecureString
$env:HELMET_DEVICE_CODE = [System.Net.NetworkCredential]::new('', $deviceSecret).Password
.venv/Scripts/python.exe device_client.py --server http://192.168.1.100:8080 --device-id helmet-01 --db ./device-client.db
```

示例默认对管理服务使用局域网直连，HTTP 和 WebSocket 不走系统代理。可信内网可使用 HTTP / WS，HTTPS 地址会自动对应 WSS。安装依赖如需代理，按本机网络配置给 pip 增加 `--proxy`。

运行后会自动 HTTP 注册（重复注册可返回 200），连接 `/device`，5 秒内发 `hello`；握手成功后立即同步真实空闲状态，再按服务器指定周期发心跳。请通过网页创建并下发作业，不要使用设备开始键自行创建作业。

## 已覆盖的协议行为

| 功能 | 示例行为 |
| --- | --- |
| 设备身份 | `HELMET_DEVICE_CODE` 环境变量；注册放请求头、hello 放报文，不放 WebSocket URL，不记录原始鉴权报文 |
| 心跳 | 电量未知为 null；含 `faults`、任务态、两个版本号、剩余空间和时间；Wi-Fi 与云连接值为演示值，需接实测传感器 |
| 版本 | 重连取 hello_ok 与本地版本的较大值继续递增；任务态变化才在运行中增加任务版本；遥测和故障只增加全量版本 |
| 指令 | 接收队列按 issued_at 排序；先检查有效期及 expected_task_state_version；expected_state_version 不做拒绝依据 |
| 指令去重 | 本地 SQLite 先记录执行标记，再执行硬件；完成结果落盘后发送。重复指令不再执行，可重发原回执 |
| 执行中掉电 | 无法判断动作是否完成时，重推指令返回 failed / EXECUTION_UNKNOWN，要求人工核对，不盲目重复硬件动作 |
| 动作 | 模拟 start/pause/resume/end；sync_time 使用 hello_ok 的软件时钟估计，不设置操作系统时钟；snapshot/reboot 未接入，明确回 rejected / NOT_IMPLEMENTED |
| 断线 | 连接结束后停止硬件、清空本连接命令队列并回到 idle；退避约 1、2、4、8、16、30 秒并加入 ±20% 抖动；旧作业不自动续作 |
| 踢线/鉴权失败 | stop 后退出，由管理员检查设备码或重复进程，不与另一客户端反复争抢 |
| 帧结果 | 算法按需调用，约 25 FPS 上限；不落本地库、不做断线补传；消息超过 256 KB 拒绝发送 |
| 总分 | 发送前 SQLite 提交，直到收到匹配 job_id / idempotency_key / total_score 的 summary_ack 才删除；重连及进程重启后同键补传 |

WebSocket 的 Ping/Pong 用于发现连接故障，**不能代替每秒业务心跳**。客户端只能在检测到断线后停录；测试中“拔网线到检测断线”的时间不能承诺为 0。生产设备应同时接网络链路/网卡事件，并在网络失联时直接停录。

## 接入真实设备和算法

将 `DemoHardware.start/pause/resume/stop` 替换为硬件实现。`start(job)` 的参数是服务端下发的作业快照；设备不额外查询任务详情。所有硬件动作需可取消或可独立中止，耗时调用不能直接阻塞 asyncio。示例给指令执行设置了 30 秒超时；真实设备需按指令有效期和录制生命周期设计超时、失败恢复。

采集入口统一产生 `frame_id`，两个模型汇总后调用：

```python
# 在客户端同一个 asyncio 事件循环中调用。
# frame_time_ms = 当前采集帧 PTS - 本会话首帧 PTS，以毫秒计；不能用 time.time()。
# chicken_result / hand_result 使用算法侧已经定义的 JSON 对象。
await client.send_frame(
    frame_id=frame_id,
    frame_time_ms=frame_time_ms,
    models=[
        {"model_id": chicken_model_id, "result": chicken_result},
        {"model_id": hand_model_id, "result": hand_result},
    ],
    image={"width": width, "height": height, "mirrored": mirrored},
)
```

模型标识和 `image` 位置按协议修订稿承载示例提供，最终与对接方对齐；示例不伪造鸡只框或手部坐标。暂停恢复不重置本会话帧时间，编码分段保持连续，新会话从 0 重计。调用方不要把旧帧跨作业缓存到新 job 下。

相机故障等状态变化：

```python
client.set_faults(["camera_lost"])
# 故障恢复：client.set_faults([])
```

阻断故障的持续 5 秒阈值、stopping → error 和具体故障传感器需要设备开发人员实现；不要仅上报 faults 后继续无条件录制。示例的版本更新和传输可以复用。

设备停止键或算法作业结束时，先停录、由心跳收口，并可传入真实评分：

```python
await client.finish_local_job(total_score=86.5)
```

若评分稍后才算出，保留原 job_id，在算出时调用：

```python
client.queue_summary(job_id, total_score)  # 每次调用代表一份新评分/重算，生成新键。
```

回调必须在相同事件循环内调用；若算法在另一线程，使用 `asyncio.run_coroutine_threadsafe` 或 `loop.call_soon_threadsafe` 投递，不能从别的线程直接使用此 SQLite 连接。

也可在客户端停止时，显式排队一次真实评分并启动补传：

```bash
python device_client.py --server http://192.168.1.100:8080 \
  --device-id helmet-01 --db ./device-client.db \
  --queue-summary '<已有该设备会话的job_id>' 86.5
```

**普通重启不要再带 `--queue-summary`**：待确认数据会从同一数据库自动读取；重复使用这个参数是新提交，服务端会当作重算增加版本。部署时把 `--db` 指向可持久化目录，不能放会在重启时清空的临时目录。示例使用 SQLite FULL 同步以减少崩溃丢失风险，真实硬件仍应进行掉电验证。

## 评分错误与人工处理

`INTERNAL` 或没有收到确认会按原键继续重试，间隔约 10 秒。设备停止和掉电后待传评分保留，不会因为连接关闭而删除。

当前服务端的通用 `error` 消息不一定包含请求类型或 idempotency_key，不能可靠区分它属于心跳、指令还是评分。示例同时只发送一份待确认评分；如等待期间收到 `NOT_FOUND` / `INVALID_ARGUMENT` / `CONFLICT`，会保守地将该条评分标为 `needs_review` 并保留完整内容，不自动换键或删除。**这不代表已经判定该错误一定来自评分**；该限制可能暂停一份有效评分，生产接入应对齐错误关联字段或另行处理。

需要人工核对时查询本地 `summaries` 表中的 body/status/reason。修复问题后，以原键、原内容恢复 `pending` 才是网络重试；确需修改评分时显式创建新提交。不要直接把所有记录改成 pending 或删除数据库。`commands` 表也用于跨重启去重，生产环境应另行设计保留期限及单进程运行约束。

## 验证

仓库内集成测试依赖 Node 和已安装依赖的 `server/`，设备人员只运行客户端不需要 Node：

```bash
python -m unittest -v test_device_client.py
```

测试使用临时本地 SQLite 文件和仓库的真实 TypeScript 服务端（服务端内存数据库），覆盖注册握手、指令去重、faults、帧发送、最终评分、ack 丢失后的重连及进程重启补传、终止错误保留记录。真实录制、RTSP/HLS、算法和物理断电不在自动化测试范围内。

协议参考：[设备接入协议实时展示修订稿](../../设备接入协议_WebSocket_v1.1_实时展示修订稿.md)。依赖 API 参考：[websockets 15.0.1 asyncio 客户端文档](https://websockets.readthedocs.io/en/15.0.1/reference/asyncio/client.html)。
