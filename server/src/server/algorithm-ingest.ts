import type {
  AlgorithmConnectionContext,
  AlgorithmDeviceAuth,
  AlgorithmResult,
} from "../algorithm/receiver.ts";
import { WS_TOPICS } from "../contracts/api.ts";
import type { Repositories } from "../repos/index.ts";
import { notifyCommandWaiters } from "./command-waiters.ts";
import { toErrorPayload } from "./http-errors.ts";
import type { Hub } from "./hub.ts";
import type { SessionEndedEvent } from "./session-derive.ts";
import { ingestSummary } from "./summary-ingest.ts";

/**
 * 算法结果接收端（8765）的管理服务侧处理：
 * - 帧结果原样转发到 algorithm.result 主题；
 * - 评分（type=summary）按连接鉴权得到的设备号落库，回 summary_ack 或 error；
 * - 作业结束（job_end）由会话收口事件驱动，经接收端下发给算法。
 */

/**
 * 算法连接设备码校验：与 /device 的 hello 同一套设备码规则，
 * 但要求设备码已绑定到该设备号（必须先完成设备注册/配对）。
 */
export function verifyAlgorithmDevice(
  repos: Repositories,
  deviceId: string,
  deviceCode: string,
): AlgorithmDeviceAuth {
  const id = deviceId.trim();
  const code = deviceCode.trim().toUpperCase();
  if (id === "" || code === "") {
    return { ok: false, code: "INVALID_ARGUMENT", message: "device_id 与 device_code 不能为空" };
  }
  const record = repos.devices.findDeviceCode(code);
  if (record === null) {
    return { ok: false, code: "UNAUTHORIZED", message: "设备码未登记或已吊销" };
  }
  if (record.device_id === null) {
    return { ok: false, code: "UNAUTHORIZED", message: "设备码尚未绑定设备，请先完成设备注册" };
  }
  if (record.device_id !== id) {
    return { ok: false, code: "FORBIDDEN", message: "设备码已绑定其他设备" };
  }
  if (repos.devices.getDevice(id) === null) {
    return { ok: false, code: "UNAUTHORIZED", message: "设备未注册" };
  }
  return { ok: true };
}

/** 会话收口 → 算法侧 job_end（ended→end_job，aborted→offline） */
export function jobEndMessageFor(event: SessionEndedEvent): {
  type: "job_end";
  job_id: string;
  ended_at: string;
  reason: "end_job" | "offline";
} {
  return {
    type: "job_end",
    job_id: event.jobId,
    ended_at: event.endedAt,
    reason: event.status === "aborted" ? "offline" : "end_job",
  };
}

function echoString(input: Record<string, unknown>, field: string): string | null {
  const value = input[field];
  return typeof value === "string" && value !== "" ? value : null;
}

export function handleAlgorithmResult(
  hub: Hub,
  repos: Repositories,
  result: AlgorithmResult,
  context: AlgorithmConnectionContext,
  logger?: (message: string) => void,
): void {
  const input = result as Record<string, unknown>;
  if (result.type !== "summary") {
    hub.publish(WS_TOPICS.algorithmResult, result);
    return;
  }

  const jobId = echoString(input, "job_id");
  const idempotencyKey = echoString(input, "idempotency_key");
  const correlation = {
    ...(jobId === null ? {} : { job_id: jobId }),
    ...(idempotencyKey === null ? {} : { idempotency_key: idempotencyKey }),
  };

  if (context.deviceId === null) {
    context.reply({
      type: "error",
      code: "UNAUTHORIZED",
      message: "未鉴权的连接不能提交评分",
      ...correlation,
    });
    logger?.(`算法评分被拒：连接未鉴权 remote=${context.remote}`);
    return;
  }

  const deviceId = context.deviceId;
  try {
    const outcome = ingestSummary(repos, deviceId, input);
    context.reply(outcome.ack);
    // ack 先回，再唤醒推送 announce_score（仅首次落库会入队）
    if (outcome.announce_command_id !== null) notifyCommandWaiters(deviceId);
    logger?.(
      `算法评分已${outcome.replayed ? "重放" : "落库"} device=${deviceId} job_id=${outcome.ack.job_id} ` +
        `session_id=${outcome.ack.session_id} total_score=${outcome.ack.total_score} ` +
        `score_version=${outcome.ack.score_version}` +
        (outcome.announce_command_id !== null
          ? ` announce_command_id=${outcome.announce_command_id}`
          : ""),
    );
  } catch (error) {
    const payload = toErrorPayload(error);
    context.reply({
      type: "error",
      code: payload.code,
      message: payload.message,
      ...(payload.details === undefined ? {} : { details: payload.details }),
      ...correlation,
    });
    logger?.(
      `算法评分被拒 device=${deviceId} job_id=${jobId ?? "-"} code=${payload.code} ${payload.message}`,
    );
  }
}
