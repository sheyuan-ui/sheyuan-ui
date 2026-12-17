import { AlgorithmReceiver } from "../algorithm/receiver.ts";

const port = Number(process.env.HELMET_HUB_ALGORITHM_PORT ?? 8765);
const host = process.env.HELMET_HUB_ALGORITHM_HOST ?? "0.0.0.0";

if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error(`HELMET_HUB_ALGORITHM_PORT 不合法：${process.env.HELMET_HUB_ALGORITHM_PORT ?? ""}`);
}

const receiver = new AlgorithmReceiver({
  port,
  host,
  logger: (message) => console.log(message),
});

const address = await receiver.start();
console.log(`算法结果接收端已启动：ws://${address.address}:${address.port}`);
console.log(`算法端连接地址：ws://<本机IP>:${address.port}`);
console.log("统计日志每 5 秒输出一次：连接数、累计条数、接收速率、帧号、异常数");

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  console.log(`收到 ${signal}，正在关闭算法结果接收端…`);
  await receiver.stop();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
