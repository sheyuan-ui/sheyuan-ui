"""设备 /device WebSocket 客户端参考；Python >= 3.11。

默认硬件适配器只模拟状态，不录制视频，也不运行算法。请先阅读同目录 README。
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import math
import os
from pathlib import Path
import random
import shutil
import sqlite3
import time
from datetime import datetime, timezone
from typing import Any
from urllib.error import HTTPError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidHandshake

LOG = logging.getLogger("device-client")
MAX_BYTES = 1024 * 1024
# 算法侧要求 25～30 FPS；示例按 30 FPS 上限发送，超出部分直接丢弃。
FRAME_FPS = 30
TERMINAL_SUMMARY_ERRORS = {"NOT_FOUND", "INVALID_ARGUMENT", "CONFLICT"}
# 《设备接口必要定义》：设备无值时统一填 -10000，不论声明类型都不是业务值；
# 服务端按“未提供”处理并存 NULL，不会拒绝心跳。
NO_VALUE = -10000


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def timestamp(value: str) -> float:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


class StopClient(Exception):
    """鉴权失败或被踢线时停机，避免同一设备的两个进程反复争抢连接。"""


class LocalStore:
    """只有控制数据和待确认评分入本地库；帧结果从不进入此库。"""

    def __init__(self, path: Path, device_id: str):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS commands (
                id TEXT PRIMARY KEY, result TEXT
            );
            CREATE TABLE IF NOT EXISTS summaries (
                key TEXT PRIMARY KEY, body TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending', reason TEXT
            );
        """)
        owner = self.get("device_id", device_id)
        if owner != device_id:
            raise ValueError("本地数据库属于另一台设备，请使用不同的 --db")
        self.set("device_id", device_id)

    def get(self, key: str, default: Any) -> Any:
        row = self.db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return default if row is None else json.loads(row[0])

    def set(self, key: str, value: Any) -> None:
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, json.dumps(value)))

    def command(self, command_id: str) -> tuple[bool, dict | None]:
        row = self.db.execute("SELECT result FROM commands WHERE id=?", (command_id,)).fetchone()
        return (False, None) if row is None else (True, json.loads(row[0]) if row[0] else None)

    def begin_command(self, command_id: str) -> None:
        # 先留执行标记再碰硬件。掉电后无法判断动作是否完成时，不能自动重复执行。
        with self.db:
            self.db.execute("INSERT INTO commands(id) VALUES (?)", (command_id,))

    def finish_command(self, result: dict) -> None:
        with self.db:
            self.db.execute("UPDATE commands SET result=? WHERE id=?",
                            (json.dumps(result), result["command_id"]))

    def queue_summary(self, job_id: str, score: float) -> dict:
        if not job_id or not math.isfinite(score) or not 0 <= score <= 100:
            raise ValueError("job_id 必填，total_score 必须为 0～100 的有限数值")
        # 仅创建一次新提交；网络重试只读取这一条，绝不重新生成 key。
        body = {"type": "summary", "job_id": job_id, "total_score": score,
                "idempotency_key": str(uuid4())}
        with self.db:
            self.db.execute("INSERT INTO summaries(key, body) VALUES (?, ?)",
                            (body["idempotency_key"], json.dumps(body)))
        return body

    def pending(self) -> dict | None:
        row = self.db.execute("SELECT body FROM summaries WHERE status='pending' ORDER BY rowid LIMIT 1").fetchone()
        return json.loads(row[0]) if row else None

    def acknowledge(self, ack: dict) -> bool:
        row = self.db.execute("SELECT body FROM summaries WHERE key=?",
                              (ack.get("idempotency_key"),)).fetchone()
        if row is None:
            return False
        body = json.loads(row[0])
        # 不仅按 type 删除：必须确认是这台设备发送的这一份评分。
        if ack.get("job_id") != body["job_id"] or ack.get("total_score") != body["total_score"]:
            return False
        with self.db:
            self.db.execute("DELETE FROM summaries WHERE key=?", (body["idempotency_key"],))
        return True

    def needs_review(self, key: str, reason: str) -> None:
        with self.db:
            self.db.execute("UPDATE summaries SET status='needs_review', reason=? WHERE key=?", (reason, key))

    def close(self) -> None:
        self.db.close()


class DemoHardware:
    """替换这里接入录制、暂停、停止和传感器；异步操作不能阻塞心跳。"""

    async def start(self, job: dict) -> None:
        LOG.info("模拟开始作业 %s（不启动摄像头）", job["job_id"])

    async def pause(self) -> None:
        pass

    async def resume(self) -> None:
        pass

    async def stop(self) -> None:
        # 真实适配器必须能重复调用，且返回时已经停录；不能仅停止网络发送。
        pass


class DeviceClient:
    def __init__(self, base_url: str, device_id: str, code: str, store: LocalStore,
                 hardware: DemoHardware | None = None):
        url = urlsplit(base_url.rstrip("/"))
        if url.scheme not in {"http", "https"} or not url.netloc or url.path not in {"", "/"} or url.query or url.fragment or url.username:
            raise ValueError("--server 应为 http(s)://主机:端口，不带路径、账号或查询参数")
        self.base_url = base_url.rstrip("/")
        self.ws_url = urlunsplit(("wss" if url.scheme == "https" else "ws", url.netloc, "/device", "", ""))
        self.device_id, self.code, self.store = device_id, code.strip().upper(), store
        self.hardware = hardware or DemoHardware()
        self.model, self.firmware = "python-reference", "reference-1.0"
        self.state_version = store.get("state_version", 0)
        self.task_version = store.get("task_state_version", 0)
        self.task_state = "idle"  # 启动前必须保证硬件停录；重启不续作旧任务。
        self.job: dict | None = None
        self.faults: list[str] = []
        self.ws: Any = None
        self.connected = False
        self.interval = 1.0
        self.server_epoch = time.time()
        self.server_monotonic = time.monotonic()
        self.send_lock = asyncio.Lock()
        self.commands: asyncio.PriorityQueue = asyncio.PriorityQueue()
        self.sequence = 0
        self.summary_inflight: dict | None = None
        self.summary_sent_at = 0.0
        self.summary_wakeup = asyncio.Event()
        self.last_frame_time = -1
        self.next_frame_send = 0.0
        self.last_telemetry: dict | None = None

    def server_now(self) -> float:
        # 用 hello_ok 的服务器时间 + 单调时钟流逝量检查 expires_at，不改系统时钟。
        return self.server_epoch + time.monotonic() - self.server_monotonic

    def versions(self) -> None:
        self.store.set("state_version", self.state_version)
        self.store.set("task_state_version", self.task_version)

    def transition(self, state: str) -> None:
        if state != self.task_state:
            self.task_state = state
            self.state_version += 1
            self.task_version += 1
            self.versions()

    def set_faults(self, faults: list[str]) -> None:
        # 故障变化只增加全量版本；5 秒阻断故障判定应由硬件适配层实现。
        normalized = sorted(set(faults))
        if normalized != self.faults:
            self.faults = normalized
            self.state_version += 1
            self.versions()

    def register(self) -> None:
        body = {"device_id": self.device_id, "model": self.model, "firmware_version": self.firmware}
        request = Request(self.base_url + "/api/devices/register", json.dumps(body).encode(),
                          {"Content-Type": "application/json", "X-Device-Code": self.code}, method="POST")
        # 设备到管理服务使用局域网直连，不将设备码送给系统代理。
        try:
            with build_opener(ProxyHandler({})).open(request, timeout=10) as response:
                json.load(response)
        except HTTPError as error:
            if error.code in {401, 403}:
                raise StopClient(f"注册鉴权失败 HTTP {error.code}，请检查设备码绑定") from None
            raise

    async def send(self, message: dict) -> None:
        text = json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        if len(text.encode()) > MAX_BYTES:
            raise ValueError(f"消息超过 {MAX_BYTES // 1024} KB")
        async with self.send_lock:
            if self.ws is None:
                raise ConnectionError("设备当前未连接")
            await self.ws.send(text)

    async def heartbeat(self) -> None:
        # 示例没有真实电量和网络传感器。上线时请替换为设备实测值。
        storage = shutil.disk_usage(Path.cwd())
        telemetry = {"battery_pct": None,
                     "wifi": {"connected": True, "ssid": None, "rssi_dbm": None},
                     "cloud_reachable": False, "storage_free_bytes": storage.free,
                     "storage_total_bytes": storage.total,
                     # 设备侧必要信号：示例无对应硬件，统一填 NO_VALUE。
                     "board_mem_available_mb": NO_VALUE, "board_cpu_load_pct": NO_VALUE,
                     "board_platform": NO_VALUE, "power_last_session_closed": NO_VALUE,
                     "storage_mounted": NO_VALUE, "storage_readonly": NO_VALUE,
                     "lamp_send_ok": NO_VALUE, "lamp_last_code": NO_VALUE, "lamp_effect": NO_VALUE,
                     "lamp_seq": NO_VALUE, "lamp_lit": NO_VALUE, "lamp_color": NO_VALUE,
                     "screen_heartbeat_ok": NO_VALUE, "screen_last_ack_age_ms": NO_VALUE,
                     "screen_hb_missed": NO_VALUE}
        if telemetry != self.last_telemetry:
            self.last_telemetry = telemetry
            self.state_version += 1
            self.versions()
        await self.send({"type": "heartbeat", **telemetry,
                         "task_state": self.task_state, "faults": self.faults,
                         "state_version": self.state_version, "task_state_version": self.task_version,
                         "last_seen": iso_now()})

    async def heartbeat_loop(self) -> None:
        while True:
            await asyncio.sleep(self.interval)
            await self.heartbeat()

    async def summary_loop(self) -> None:
        # 当前服务端 error 不总携带请求 ID，所以同时只等待一份评分确认。
        while True:
            self.summary_wakeup.clear()
            body = self.store.pending()
            now = time.monotonic()
            if body and (self.summary_inflight is None or now - self.summary_sent_at >= 10):
                self.summary_inflight = body
                self.summary_sent_at = now
                await self.send(body)
            try:
                await asyncio.wait_for(self.summary_wakeup.wait(), timeout=1)
            except TimeoutError:
                pass

    def queue_summary(self, job_id: str, total_score: float) -> dict:
        body = self.store.queue_summary(job_id, total_score)
        self.summary_wakeup.set()
        return body

    async def send_frame(self, frame_id: int, frame_time_ms: int, models: list[dict],
                         image: dict | None = None) -> bool:
        """供算法模块调用；参数时间必须来自编码器 PTS，不使用 time.time()。

        此处只发已经汇总的 models，不猜模型标识和画面来源。不缓存、不补传。
        """
        if not self.connected or self.job is None or self.task_state != "recording":
            return False
        now = time.monotonic()
        if now < self.next_frame_send:
            return False
        if type(frame_id) is not int or not 0 <= frame_id <= 2**53 - 1 or type(frame_time_ms) is not int or frame_time_ms < 0 or frame_time_ms < self.last_frame_time:
            raise ValueError("帧号须为非负整数，帧时间须为非负且单调不减的整数")
        if not models:
            raise ValueError("models 不能为空")
        self.next_frame_send = now + 1 / FRAME_FPS
        self.last_frame_time = frame_time_ms
        # 发送堵塞时终止连接，让 run() 停录；不让旧帧无限积压。
        try:
            body = {"type": "frame", "job_id": self.job["job_id"], "frame_id": frame_id,
                    "frame_time_ms": frame_time_ms, "models": models}
            if image is not None:
                body["image"] = image
            await asyncio.wait_for(self.send(body), timeout=1)
        except TimeoutError:
            await self.ws.close()
            return False
        return True

    async def finish_local_job(self, total_score: float | None = None) -> None:
        """设备停止按键/算法结束回调：停录后通过心跳收口，可选择提交真实评分。"""
        if self.job is None:
            return
        job_id = self.job["job_id"]
        self.transition("stopping")
        try:
            if self.connected:
                with contextlib.suppress(ConnectionClosed, ConnectionError, TimeoutError):
                    await self.heartbeat()
        finally:
            await self.hardware.stop()
        self.job = None
        self.transition("idle")
        # 评分必须先落盘，即使接下来的心跳或网络发送失败也不会丢失。
        if total_score is not None:
            self.queue_summary(job_id, total_score)
        if self.connected:
            await self.heartbeat()

    async def receive(self) -> None:
        async for raw in self.ws:
            message = json.loads(raw)
            kind = message.get("type")
            if kind == "command":
                self.sequence += 1
                # 服务端本就按 issued_at 推送；此队列对已到达的待执行指令排序。
                await self.commands.put((timestamp(message["issued_at"]), self.sequence, message))
            elif kind == "summary_ack":
                if self.store.acknowledge(message):
                    if self.summary_inflight and message.get("idempotency_key") == self.summary_inflight["idempotency_key"]:
                        self.summary_inflight = None
                    self.summary_wakeup.set()
                    LOG.info("评分已确认并从本地待传队列删除")
            elif kind == "kick":
                # 被顶替也停录以避免两个采集进程同时操作硬件；不再争抢连接。
                raise StopClient("收到 kick，请排查重复设备进程或设备码吊销")
            elif kind == "error":
                code = message.get("code")
                LOG.warning("服务端 error code=%s", code)  # 不打印原始报文/设备码。
                if self.summary_inflight and code in TERMINAL_SUMMARY_ERRORS:
                    # error 无关联 ID，不能认定一定是评分错误。保守暂停这一份，保留记录给人工检查。
                    self.store.needs_review(self.summary_inflight["idempotency_key"],
                                            f"unattributed_server_error:{code}")
                    self.summary_inflight = None
                    self.summary_wakeup.set()
                    LOG.warning("待确认评分保留为 needs_review；错误无请求关联信息，请人工核对后重试")

    async def execute(self, command: dict) -> None:
        command_id = command["command_id"]
        found, previous = self.store.command(command_id)
        if found:
            if previous is None:
                previous = self.result(command_id, "failed", "EXECUTION_UNKNOWN", "执行中断，请人工核对硬件")
                self.store.finish_command(previous)
            await self.send(previous)
            return
        self.store.begin_command(command_id)
        state, code, message = "completed", None, None
        try:
            expected = command.get("expected_task_state_version")
            action = command.get("action")
            if timestamp(command["expires_at"]) <= self.server_now():
                state, code = "rejected", "COMMAND_EXPIRED"
            elif expected is not None and expected != self.task_version:
                state, code = "rejected", "CONFLICT"
            elif action == "start_job":
                if self.task_state != "idle":
                    state, code = "rejected", "BUSY"
                elif not command.get("job_id") or not isinstance(command.get("job"), dict) or command["job"].get("job_id") != command["job_id"]:
                    state, code = "rejected", "INVALID_ARGUMENT"
                else:
                    self.transition("starting")
                    await self.hardware.start(command["job"])
                    self.job = command["job"]
                    self.last_frame_time = -1
                    self.next_frame_send = 0
                    self.transition("recording")
            elif action in {"pause_job", "resume_job", "end_job"}:
                if self.job is None or command.get("job_id") != self.job["job_id"]:
                    state, code = "rejected", "CONFLICT"
                elif action == "pause_job" and self.task_state == "recording":
                    await self.hardware.pause()
                    self.transition("paused")
                elif action == "resume_job" and self.task_state == "paused":
                    await self.hardware.resume()
                    self.transition("recording")
                elif action == "end_job" and self.task_state in {"recording", "paused"}:
                    self.transition("stopping")
                    await self.hardware.stop()
                    self.job = None
                    self.transition("idle")
                else:
                    state, code = "rejected", "CONFLICT"
            elif action == "sync_time":
                pass  # 使用 hello_ok 提供的时间估计；精确设备校时需硬件侧接入。
            else:
                # 不能把未接入的抓拍或真实重启伪报成功。
                state, code = "rejected", "NOT_IMPLEMENTED"
        except asyncio.CancelledError:
            raise  # 留下执行中标记；重连/重启后不可重复动硬件。
        except Exception:
            await self.hardware.stop()
            self.job = None
            self.transition("error")
            state, code, message = "failed", "HARDWARE_ERROR", "硬件执行失败，请检查设备日志"
            LOG.error("硬件执行失败（未打印可能含设备码的异常报文）")
        result = self.result(command_id, state, code, message)
        self.store.finish_command(result)
        await self.send(result)
        await self.heartbeat()

    @staticmethod
    def result(command_id: str, state: str, code: str | None, message: str | None) -> dict:
        return {"type": "command_result", "command_id": command_id, "state": state,
                "code": code, "message": message, "finished_at": iso_now()}

    async def command_loop(self) -> None:
        while True:
            _, _, command = await self.commands.get()
            # 示例适配器必须在此时间内完成。真实长任务应拆成可取消、非阻塞操作。
            await asyncio.wait_for(self.execute(command), timeout=30)

    async def session(self) -> None:
        await asyncio.to_thread(self.register)
        async with connect(self.ws_url, proxy=None, max_size=MAX_BYTES, open_timeout=10,
                           close_timeout=2, ping_interval=5, ping_timeout=5, compression=None) as ws:
            self.ws = ws
            await self.send({"type": "hello", "device_id": self.device_id, "device_code": self.code,
                             "model": self.model, "firmware_version": self.firmware})
            hello = json.loads(await asyncio.wait_for(ws.recv(), timeout=5))
            if hello.get("type") != "hello_ok":
                raise StopClient(f"握手失败 code={hello.get('code', 'INVALID_REPLY')}")
            self.server_epoch = timestamp(hello["server_time"])
            self.server_monotonic = time.monotonic()
            self.interval = max(0.1, hello["heartbeat_interval_ms"] / 1000)
            self.state_version = max(self.state_version, hello["state_version"]) + 1
            self.task_version = max(self.task_version, hello["task_state_version"]) + 1
            self.versions()
            self.summary_inflight = None
            self.commands = asyncio.PriorityQueue()  # 不执行旧连接排队的控制指令。
            self.connected = True
            # 启动命令执行器前先同步真实 idle，不能回放掉线前 recording。
            await self.heartbeat()
            tasks = [asyncio.create_task(f()) for f in
                     (self.receive, self.heartbeat_loop, self.command_loop, self.summary_loop)]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            finally:
                self.connected = False
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

    async def run(self) -> None:
        delay = 1.0
        await self.hardware.stop()
        try:
            while True:
                started = time.monotonic()
                try:
                    await self.session()
                except (StopClient, asyncio.CancelledError):
                    raise
                except (OSError, ConnectionClosed, InvalidHandshake, TimeoutError) as error:
                    LOG.warning("连接中断或未建立（%s），等待重连", type(error).__name__)
                finally:
                    self.connected = False
                    self.ws = None
                    await self.hardware.stop()
                    self.job = None
                    self.transition("idle")
                if time.monotonic() - started >= 30:
                    delay = 1.0
                await asyncio.sleep(delay * random.uniform(0.8, 1.2))
                delay = min(30, delay * 2)
        finally:
            await self.hardware.stop()


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default="http://127.0.0.1:8080")
    parser.add_argument("--device-id", required=True)
    parser.add_argument("--db", type=Path, default=Path("device-client.db"))
    parser.add_argument("--queue-summary", nargs=2, metavar=("JOB_ID", "SCORE"),
                        help="将一份真实评分写入待传队列，然后连接并补传；重复调用代表新的评分版本")
    args = parser.parse_args()
    code = os.environ.get("HELMET_DEVICE_CODE", "")
    if not code:
        parser.error("请先设置环境变量 HELMET_DEVICE_CODE（勿写入命令行或提交到仓库）")
    store = LocalStore(args.db, args.device_id)
    try:
        client = DeviceClient(args.server, args.device_id, code, store)
        if args.queue_summary:
            try:
                client.queue_summary(args.queue_summary[0], float(args.queue_summary[1]))
            except ValueError as error:
                parser.error(str(error))
        await client.run()
    finally:
        store.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        asyncio.run(main())
    except StopClient as error:
        LOG.error("%s", error)
        raise SystemExit(1)
    except KeyboardInterrupt:
        LOG.info("已停止客户端并停止硬件录制")
