import type { Repositories } from "../repos/index.ts";
import { withTransaction } from "../db/transaction.ts";
import { HttpError } from "./http-errors.ts";
import { requestFingerprint } from "./idempotency.ts";
import { enqueueAnnounceScore } from "./score-announce.ts";
import { nullableNum, str } from "./validate.ts";

/**
 * 评分确认可能要等设备重新上线，幂等记录必须远长于普通 HTTP 写接口的 24 小时。
 * 设备端会一直保留到收到 summary_ack；服务端按 10 年保存，实际等同不过期。
 */
const SUMMARY_IDEMPOTENCY_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

export interface SummaryAck {
  type: "summary_ack";
  job_id: string;
  idempotency_key: string;
  session_id: string;
  total_score: number;
  score_version: number;
  received_at: string;
}

export interface SummaryIngestOutcome {
  ack: SummaryAck;
  /** 同一幂等键同体重放：不重复计分，也不重复下发播报指令 */
  replayed: boolean;
  /** 首次落库时入队的播报指令（announce_score）id；重放时为 null */
  announce_command_id: string | null;
}

/**
 * 作业最终评分落库（S6-2）。
 * 写入该设备在该作业下最新一条会话的评估记录，ended / aborted 会话都受理；
 * 同 idempotency_key 同权重放首次 summary_ack，不重复计分；
 * 首次落库在同一事务内入队一条 announce_score 播报指令，由调用方回完 ack 后唤醒推送。
 */
export function ingestSummary(
  repos: Repositories,
  deviceId: string,
  input: Record<string, unknown>,
): SummaryIngestOutcome {
  const jobId = str(input, "job_id");
  const idempotencyKey = str(input, "idempotency_key");
  const totalScore = nullableNum(input, "total_score", { min: 0, max: 100 });
  if (totalScore === null) {
    throw new HttpError("INVALID_ARGUMENT", "total_score 必填", { field: "total_score" });
  }

  const scope = `device.summary:${deviceId}`;
  const fingerprint = requestFingerprint(
    JSON.stringify({ job_id: jobId, total_score: totalScore }),
  );

  return withTransaction(repos.evaluations.db, () => {
    const reservation = repos.idempotency.reserve(
      scope,
      idempotencyKey,
      fingerprint,
      SUMMARY_IDEMPOTENCY_TTL_MS,
    );
    if (reservation.kind === "conflict") {
      throw new HttpError(
        "CONFLICT",
        "idempotency_key 已用于不同的评分内容",
        { reason: "idempotency_conflict" },
      );
    }
    if (reservation.kind === "in_progress") {
      throw new HttpError("CONFLICT", "同一评分正在处理，请稍后重试", {
        reason: "in_progress",
      });
    }
    if (reservation.kind === "replay") {
      return {
        ack: JSON.parse(reservation.response_json) as SummaryAck,
        replayed: true,
        announce_command_id: null,
      };
    }

    const job = repos.jobs.get(jobId);
    if (job === null) throw new HttpError("NOT_FOUND", `作业不存在：${jobId}`);

    const session = repos.sessions.findLatestByJobAndDevice(jobId, deviceId);
    if (session === null) {
      throw new HttpError("CONFLICT", "该设备在该作业下没有会话", { reason: "no_session" });
    }

    const report = repos.evaluations.append(session.session_id, {
      task_id: session.session_id,
      scene: job.scenario,
      total_score: totalScore,
      score_status: "scored",
      operations: [],
    });

    repos.audit.append({
      actor_id: deviceId,
      actor_role: null,
      action: "evaluation.summary",
      target_type: "session",
      target_id: session.session_id,
      detail: {
        job_id: jobId,
        device_id: deviceId,
        total_score: totalScore,
        score_version: report.score_version,
        idempotency_key: idempotencyKey,
      },
    });

    const ack: SummaryAck = {
      type: "summary_ack",
      job_id: jobId,
      idempotency_key: idempotencyKey,
      session_id: session.session_id,
      total_score: totalScore,
      score_version: report.score_version,
      received_at: report.received_at,
    };
    repos.idempotency.complete(scope, idempotencyKey, 200, JSON.stringify(ack));
    const announce = enqueueAnnounceScore(repos, {
      deviceId,
      jobId,
      sessionId: session.session_id,
      totalScore,
    });
    return { ack, replayed: false, announce_command_id: announce.command_id };
  });
}
