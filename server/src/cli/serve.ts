import { resolve } from "node:path";
import { AlgorithmReceiver } from "../algorithm/receiver.ts";
import { WS_TOPICS } from "../contracts/api.ts";
import { migrate, openDatabase } from "../db/index.ts";
import { createHelmetServer } from "../server/index.ts";

const dbPath = process.env.HELMET_HUB_DB ?? resolve(import.meta.dirname, "../../data/helmet-hub.db");
const uploadDir =
  process.env.HELMET_HUB_UPLOAD_DIR ?? resolve(import.meta.dirname, "../../data/uploads");
const migrationsDir = resolve(import.meta.dirname, "../db/migrations");
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";

if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error(`PORT 不合法：${process.env.PORT ?? ""}`);
}

const db = openDatabase({ file: dbPath });
migrate(db, migrationsDir);

const userCount = Number(
  (db.prepare("SELECT COUNT(*) AS n FROM app_user").get() as unknown as { n: number }).n,
);
if (userCount === 0 && process.env.HELMET_HUB_AUTH !== "off") {
  console.log("库中暂无账号：先执行 npm run user -- create <用户名> admin 再登录");
}

function intEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} 必须为正整数`);
  return value;
}

const app = createHelmetServer({
  db,
  uploadDir,
  token: process.env.HELMET_HUB_TOKEN,
  // 现场默认开启三角色鉴权；本地免登录联调可设 HELMET_HUB_AUTH=off
  requireAuth: process.env.HELMET_HUB_AUTH !== "off",
  jwtSecret: process.env.HELMET_HUB_JWT_SECRET,
  heartbeatIntervalMs: intEnv("HELMET_HUB_HEARTBEAT_INTERVAL_MS"),
  offlineTimeoutMs: intEnv("HELMET_HUB_OFFLINE_TIMEOUT_MS"),
  sessionOfflineGraceMs: intEnv("HELMET_HUB_SESSION_OFFLINE_GRACE_MS"),
  commandSweepIntervalMs: intEnv("HELMET_HUB_COMMAND_SWEEP_INTERVAL_MS"),
  frameRateLimit: intEnv("HELMET_HUB_FRAME_RATE_LIMIT"),
  maxMessageBytes: intEnv("HELMET_HUB_MAX_MESSAGE_BYTES"),
  // 预览网关读 HELMET_HUB_MEDIA_GATEWAY_URL / _TIMEOUT_MS / HELMET_HUB_ICE_SERVERS，未配置时为占位实现
  previewTtlMs: intEnv("HELMET_HUB_PREVIEW_TTL_MS"),
  logger: (message) => console.error(message),
});
const address = await app.listen(port, host);

console.log(`管理服务已启动：http://${host}:${address.port}`);
console.log(`WebSocket：ws://${host}:${address.port}/ws`);
console.log(`信令通道：ws://${host}:${address.port}/ws/signal`);
console.log(`数据库：${dbPath}`);
console.log(`上传目录：${uploadDir}`);

// 算法结果接收端：算法端作为 WebSocket Client 推送到此端口，结果转发到 hub 的 algorithm.result 主题
let algorithm: AlgorithmReceiver | undefined;
if (process.env.HELMET_HUB_ALGORITHM !== "off") {
  const algorithmPort = Number(process.env.HELMET_HUB_ALGORITHM_PORT ?? 8765);
  if (!Number.isInteger(algorithmPort) || algorithmPort < 0 || algorithmPort > 65_535) {
    throw new Error(`HELMET_HUB_ALGORITHM_PORT 不合法：${process.env.HELMET_HUB_ALGORITHM_PORT ?? ""}`);
  }
  algorithm = new AlgorithmReceiver({
    port: algorithmPort,
    host: process.env.HELMET_HUB_ALGORITHM_HOST ?? "0.0.0.0",
    logger: (message) => console.error(message),
    onResult: (result) => app.hub.publish(WS_TOPICS.algorithmResult, result),
  });
  const algorithmAddress = await algorithm.start();
  console.log(`算法结果接收：ws://${algorithmAddress.address}:${algorithmAddress.port}`);
}

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  console.log(`收到 ${signal}，正在关闭…`);
  await algorithm?.stop();
  await app.close();
  db.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));