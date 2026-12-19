import { randomUUID } from "node:crypto";
import type { Command } from "../contracts/types.ts";
import { isoAfter, nowIso } from "../db/time.ts";
import type { Repositories } from "../repos/index.ts";

/** 播报指令有效期：比普通指令长，设备短暂重连后仍能收到 */
export const ANNOUNCE_SCORE_TTL_MS = 60_000;

export interface AnnounceScoreInput {
  deviceId: string;
  jobId: string;
  sessionId: string;
  totalScore: number;
}

/**
 * 评分首次落库后入队播报指令（announce_score），由 /device 长连接推送给设备，
 * 设备播完回 command_result。只负责入队，推送由调用方 notifyCommandWaiters 唤醒。
 */
export function enqueueAnnounceScore(
  repos: Repositories,
  input: AnnounceScoreInput,
): Command {
  const issuedAt = nowIso();
  const status = repos.devices.getStatus(input.deviceId);
  const created = repos.commands.create(
    {
      command_id: randomUUID(),
      device_id: input.deviceId,
      session_id: input.sessionId,
      job_id: input.jobId,
      expected_state_version: status?.state_version ?? 0,
      expected_task_state_version: null,
      action: "announce_score",
      issued_at: issuedAt,
      expires_at: isoAfter(issuedAt, ANNOUNCE_SCORE_TTL_MS),
      result: { state: "accepted", code: null, message: null, finished_at: null },
    },
    { issued_by: null, total_score: input.totalScore },
  );
  repos.audit.append({
    actor_id: null,
    actor_role: null,
    action: "command.issue",
    target_type: "command",
    target_id: created.command_id,
    detail: {
      device_id: input.deviceId,
      action: "announce_score",
      job_id: input.jobId,
      total_score: input.totalScore,
    },
  });
  return created;
}
