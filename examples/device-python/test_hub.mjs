// 仅测试使用：启动仓库内真实管理服务，所有业务数据都位于内存数据库。
import { join } from "node:path";
import { createInterface } from "node:readline";
import { migrate, openDatabase } from "../../server/src/db/index.ts";
import { createRepositories } from "../../server/src/repos/index.ts";
import { mockJob } from "../../server/src/contracts/mock.ts";
import { createHelmetServer } from "../../server/src/server/index.ts";

const db = openDatabase({ file: ":memory:" });
migrate(db, join(import.meta.dirname, "../../server/src/db/migrations"));
const repos = createRepositories(db);
repos.devices.registerDeviceCode("REFERENCE-TEST");
repos.jobs.create({ ...structuredClone(mockJob), job_id: "reference-job", status: "created", attachment_ids: [] });
const app = createHelmetServer({ db, uploadDir: join(import.meta.dirname, ".test-unused-uploads"),
  requireAuth: false, heartbeatIntervalMs: 100, offlineTimeoutMs: 60_000 });
const address = await app.listen(0, "127.0.0.1");
console.log(JSON.stringify({ base_url: `http://127.0.0.1:${address.port}` }));
const input = createInterface({ input: process.stdin });
input.once("close", async () => { await app.close(); db.close(); });
