"""持久化、指令去重与真实 TypeScript 服务端互通测试。"""
import asyncio
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4
from datetime import datetime, timedelta, timezone

from device_client import DemoHardware, DeviceClient, LocalStore


class StoreTests(unittest.TestCase):
    def test_score_survives_restart_and_only_matching_ack_deletes(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "local.db"
            store = LocalStore(path, "device-a")
            score = store.queue_summary("job-a", 86.5)
            store.close()
            store = LocalStore(path, "device-a")
            try:
                self.assertEqual(store.pending(), score)
                self.assertFalse(store.acknowledge({**score, "total_score": 0}))
                self.assertIsNotNone(store.pending())
                store.needs_review(score["idempotency_key"], "INVALID_ARGUMENT")
                self.assertIsNone(store.pending())  # 不自动重试，但原始记录仍在本地。
                self.assertEqual(store.db.execute("SELECT count(*) FROM summaries").fetchone()[0], 1)
                self.assertTrue(store.acknowledge(score))
            finally:
                store.close()


class CountingHardware(DemoHardware):
    def __init__(self):
        self.starts = 0
        self.stops = 0

    async def start(self, job):
        self.starts += 1

    async def stop(self):
        self.stops += 1


class LostAckClient(DeviceClient):
    async def receive(self):
        # 刻意丢弃已落服务端数据库的 ack，模拟确认未送到设备的断线。
        raw = await self.ws.recv()
        reply = json.loads(raw)
        if reply.get("type") != "summary_ack":
            raise AssertionError(reply)
        self.lost_ack = reply
        await self.ws.close()


class CommandSafetyTests(unittest.IsolatedAsyncioTestCase):
    async def test_expired_conflicting_and_interrupted_commands_never_start_hardware(self):
        with tempfile.TemporaryDirectory() as folder:
            store = LocalStore(Path(folder) / "device.db", "reference-device")
            hardware = CountingHardware()
            client = DeviceClient("http://127.0.0.1:8080", "reference-device", "REFERENCE-TEST", store, hardware)
            reports = []

            async def send(message):
                reports.append(message)

            async def heartbeat():
                pass

            client.send, client.heartbeat = send, heartbeat
            future = (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()
            command = {"command_id": "expired", "action": "start_job", "job_id": "job",
                       "job": {"job_id": "job"}, "expires_at": "2000-01-01T00:00:00Z"}
            try:
                await client.execute(command)
                self.assertEqual(reports[-1]["code"], "COMMAND_EXPIRED")
                await client.execute({**command, "command_id": "conflict", "expires_at": future,
                                      "expected_task_state_version": 999})
                self.assertEqual(reports[-1]["code"], "CONFLICT")
                store.begin_command("interrupted")
                await client.execute({**command, "command_id": "interrupted", "expires_at": future})
                self.assertEqual(reports[-1]["code"], "EXECUTION_UNKNOWN")
                self.assertEqual(hardware.starts, 0)
            finally:
                store.close()


class RealHubTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder = tempfile.TemporaryDirectory()
        flags = subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0
        self.process = await asyncio.create_subprocess_exec(
            "node", str(Path(__file__).with_name("test_hub.mjs")),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            creationflags=flags,
        )
        line = await asyncio.wait_for(self.process.stdout.readline(), timeout=10)
        self.base = json.loads(line)["base_url"]
        self.store = LocalStore(Path(self.folder.name) / "device.db", "reference-device")
        self.hardware = CountingHardware()
        self.client = DeviceClient(self.base, "reference-device", "REFERENCE-TEST", self.store, self.hardware)
        self.task = None

    async def asyncTearDown(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        self.store.close()
        self.process.stdin.close()
        try:
            await asyncio.wait_for(self.process.wait(), timeout=5)
        except TimeoutError:
            self.process.kill()
            await self.process.wait()
        self.folder.cleanup()

    def http(self, path, body=None):
        headers = {"Content-Type": "application/json", "Idempotency-Key": str(uuid4())}
        request = Request(self.base + path, data=None if body is None else json.dumps(body).encode(), headers=headers)
        with build_opener(ProxyHandler({})).open(request, timeout=5) as response:
            return json.load(response)["data"]

    async def wait_until(self, predicate):
        async with asyncio.timeout(5):
            while not predicate():
                if self.task and self.task.done():
                    self.task.result()
                await asyncio.sleep(0.02)

    async def connect_client(self):
        self.task = asyncio.create_task(self.client.session())
        await self.wait_until(lambda: self.client.connected)

    async def start_job(self):
        command = await asyncio.to_thread(self.http, "/api/commands", {
            "device_id": "reference-device", "action": "start_job", "job_id": "reference-job",
            "expected_state_version": self.client.state_version,
            "expected_task_state_version": self.client.task_version,
        })
        await self.wait_until(lambda: self.client.task_state == "recording")
        return command

    async def test_command_frame_faults_score_and_disconnect(self):
        await self.connect_client()
        command = await self.start_job()
        self.assertEqual(self.hardware.starts, 1)
        # 已执行指令重推不会再次启动硬件（此时任务版本已经改变）。
        await self.client.execute(command)
        self.assertEqual(self.hardware.starts, 1)
        self.client.set_faults(["camera_lost"])
        await self.client.heartbeat()
        await asyncio.sleep(0.05)
        status = await asyncio.to_thread(self.http, "/api/devices/reference-device/status")
        self.assertEqual(status["faults"], ["camera_lost"])
        self.assertTrue(await self.client.send_frame(0, 0, [{"model_id": "example", "result": {}}]))
        await self.client.finish_local_job(86.5)
        await self.wait_until(lambda: self.store.db.execute("SELECT count(*) FROM summaries").fetchone()[0] == 0)
        sessions = await asyncio.to_thread(self.http, "/api/devices/reference-device/sessions")
        self.assertEqual(sessions[0]["score"]["value"], 86.5)
        await self.client.ws.close()
        await asyncio.wait_for(self.task, timeout=5)

    async def test_lost_ack_restart_replays_same_score_version(self):
        await self.connect_client()
        await self.start_job()
        await self.client.finish_local_job()
        self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)
        body = self.store.queue_summary("reference-job", 75.5)
        lost = LostAckClient(self.base, "reference-device", "REFERENCE-TEST", self.store)
        await asyncio.wait_for(lost.session(), timeout=5)
        self.assertEqual(self.store.pending(), body)
        self.assertEqual(lost.lost_ack["total_score"], 75.5)
        # 模拟进程退出后重新读取本地持久化队列。
        path = Path(self.folder.name) / "device.db"
        self.store.close()
        self.store = LocalStore(path, "reference-device")
        self.client = DeviceClient(self.base, "reference-device", "REFERENCE-TEST", self.store)
        await self.connect_client()
        await self.wait_until(lambda: self.store.pending() is None)
        sessions = await asyncio.to_thread(self.http, "/api/devices/reference-device/sessions")
        self.assertEqual(sessions[0]["score"]["score_version"], lost.lost_ack["score_version"])

    async def test_terminal_summary_error_keeps_local_record(self):
        self.store.queue_summary("missing-job", 50)
        await self.connect_client()
        await self.wait_until(lambda: self.store.pending() is None)
        row = self.store.db.execute("SELECT status FROM summaries").fetchone()
        self.assertEqual(row[0], "needs_review")

    async def test_run_stops_recording_when_connection_closes(self):
        self.task = asyncio.create_task(self.client.run())
        await self.wait_until(lambda: self.client.connected)
        await self.start_job()
        stops_before = self.hardware.stops
        await self.client.ws.close()
        await self.wait_until(lambda: self.client.job is None and self.hardware.stops > stops_before)
        self.assertEqual(self.client.task_state, "idle")


if __name__ == "__main__":
    unittest.main()
