import { randomUUID } from "node:crypto";
import type { Command, DeviceTaskState, JobStatus } from "../contracts/types.ts";
import { nowIso } from "../db/time.ts";
import { withTransaction } from "../db/transaction.ts";
import type { Repositories } from "../repos/index.ts";

/**
 * 会话与任务状态由服务端派生：
 * - start_job 回执完成 → 建进行中的会话，任务置 running；
 * - pause_job / resume_job 回执 → 任务置 paused / running；
 * - end_job 回执 → 结束该设备会话，任务无进行中会话时 completed；
 * - 心跳自报 starting/recording/paused → 补建会话（回执丢失兜底）；
 * - 心跳自报 idle → 结束该设备会话；
 * - 设备连接断开或离线超过宽限 → 会话按最后心跳时刻 aborted，任务无会话时 completed。
 * 前端不再自行推断运行状态，一律以这里的会话与任务状态为准。
 */

export const DEFAULT_SESSION_OFFLINE_GRACE_MS = 0;

const LIVE_JOB_STATUSES: readonly JobStatus[] = ["dispatched", "running", "paused"];
const RECORDING_TASK_STATES: readonly DeviceTaskState[] = ["starting", "recording", "paused"];

interface StartCommandRow {
  command_id: string;
  job_id: string;
  issued_by: string | null;
  result_state: Command["result"]["state"];
  finished_at: string | null;
}

interface ActiveSessionRow {
  session_id: string;
  job_id: string;
  device_id: string;
  started_at: string;
  last_seen: string;
}

interface OpenJobRow {
  job_id: string;
  status: JobStatus;
  created_at: string;
}

export interface HeartbeatDeriveInput {
  deviceId: string;
  taskState: DeviceTaskState;
  /** 服务端收到心跳的时刻；会话时间统一用服务端时钟 */
  at?: string;
}

export interface ReconcileOptions {
  now?: Date;
  graceMs?: number;
  logger?: (message: string) => void;
  onSessionEnded?: SessionEndedListener;
}

export interface ReconcileResult {
  sessions_ended: number;
  jobs_completed: number;
}

/** 会话收口事件：通知算法作业结束（job_end）用，不落库 */
export interface SessionEndedEvent {
  deviceId: string;
  jobId: string;
  sessionId: string;
  /** 会话结束时刻（服务端时钟） */
  endedAt: string;
  /** ended=正常结束；aborted=掉线或离线收口 */
  status: "ended" | "aborted";
  endOrigin: "command" | "heartbeat" | "offline" | "manual";
  endCommandId: string | null;
}

export type SessionEndedListener = (event: SessionEndedEvent) => void;

function laterOf(a: string, b: string): string {
  return a >= b ? a : b;
}

function isOpenJob(status: JobStatus): boolean {
  return status === "dispatched" || status === "running" || status === "paused";
}

function issuedBy(repos: Repositories, commandId: string): string | null {
  const row = repos.commands.db
    .prepare("SELECT issued_by FROM command WHERE command_id = ?")
    .get(commandId) as unknown as { issued_by: string | null } | undefined;
  return row?.issued_by ?? null;
}

function setJobStatus(repos: Repositories, jobId: string, status: JobStatus): boolean {
  const job = repos.jobs.get(jobId);
  if (!job || !isOpenJob(job.status) || job.status === status) return false;
  repos.jobs.updateStatus(jobId, status);
  return true;
}

/** 任务没有进行中的会话时落终态；有任一 active 会话就不动。 */
function completeJobIfNoActiveSession(repos: Repositories, jobId: string): boolean {
  const job = repos.jobs.get(jobId);
  if (!job || !isOpenJob(job.status)) return false;
  if (repos.sessions.countActiveByJob(jobId) > 0) return false;
  repos.jobs.updateStatus(jobId, "completed");
  return true;
}

/**
 * 下发失败兜底：start_job 已拒绝/失败/超时，且同一任务没有仍在等待或已完成的
 * start_job 指令、也没有进行中会话时，任务置 completed，避免永远停在 dispatched。
 */
export function settleFailedStart(repos: Repositories, jobId: string): boolean {
  const job = repos.jobs.get(jobId);
  if (!job || !isOpenJob(job.status)) return false;
  if (repos.sessions.countActiveByJob(jobId) > 0) return false;
  const outstanding = Number(
    repos.commands.db
      .prepare(
        `SELECT COUNT(*) AS n FROM command
         WHERE job_id = ? AND action = 'start_job' AND result_state IN ('accepted', 'completed')`,
      )
      .get(jobId)?.n ?? 0,
  );
  if (outstanding > 0) return false;
  repos.jobs.updateStatus(jobId, "completed");
  return true;
}

interface EnsureSessionInput {
  jobId: string;
  deviceId: string;
  startedAt: string;
  operatorId: string | null;
  origin: "command" | "heartbeat";
  commandId: string | null;
}

/** 设备开始作业：没有会话就建；同设备换了任务就先结束旧会话。 */
function ensureSession(
  repos: Repositories,
  input: EnsureSessionInput,
  onEnded?: SessionEndedListener,
): boolean {
  const job = repos.jobs.get(input.jobId);
  if (!job || job.status === "cancelled") return false;

  const existing = repos.sessions.findActiveByDevice(input.deviceId);
  if (existing) {
    if (existing.job_id === input.jobId) return false;
    const endedAt = laterOf(input.startedAt, existing.started_at);
    repos.sessions.end(existing.session_id, "ended", endedAt, {
      end_origin: input.origin,
      end_command_id: input.commandId,
    });
    onEnded?.({
      deviceId: input.deviceId,
      jobId: existing.job_id,
      sessionId: existing.session_id,
      endedAt,
      status: "ended",
      endOrigin: input.origin,
      endCommandId: input.commandId,
    });
    completeJobIfNoActiveSession(repos, existing.job_id);
  }

  repos.sessions.create(
    {
      session_id: randomUUID(),
      job_id: input.jobId,
      device_id: input.deviceId,
      operator_id: input.operatorId ?? "system",
      started_at: input.startedAt,
      ended_at: null,
      status: "active",
      clock_quality: "unsynced",
      clock_offset_ms: null,
      score: {
        status: "unavailable",
        value: null,
        valid_event_count: 0,
        coverage: 0,
        rule_version: "derived-1",
        model_version: "none",
        score_version: 1,
      },
    },
    { start_origin: input.origin, start_command_id: input.commandId },
  );

  // 迟到的开始回执可能落在任务已结束之后：以真实会话为准重新置为运行中
  if (job.status !== "running") repos.jobs.updateStatus(input.jobId, "running");
  return true;
}

/**
 * 指令回执完成后的派生入口。
 * at 用服务端收到回执的时刻，避免设备未校时把会话起止写成未来时间。
 */
export function applyCommandResult(
  repos: Repositories,
  command: Command,
  at: string = nowIso(),
  onEnded?: SessionEndedListener,
): void {
  if (command.result.state !== "completed") {
    if (command.action === "start_job" && command.job_id !== null) {
      settleFailedStart(repos, command.job_id);
    }
    return;
  }

  switch (command.action) {
    case "start_job": {
      if (command.job_id === null) return;
      ensureSession(
        repos,
        {
          jobId: command.job_id,
          deviceId: command.device_id,
          startedAt: at,
          operatorId: issuedBy(repos, command.command_id),
          origin: "command",
          commandId: command.command_id,
        },
        onEnded,
      );
      return;
    }
    case "pause_job": {
      if (command.job_id !== null) setJobStatus(repos, command.job_id, "paused");
      return;
    }
    case "resume_job": {
      if (command.job_id !== null) setJobStatus(repos, command.job_id, "running");
      return;
    }
    case "end_job": {
      const target = command.session_id !== null
        ? repos.sessions.get(command.session_id)
        : repos.sessions.findActiveByDevice(command.device_id);
      let ended: SessionEndedEvent | null = null;
      if (target && target.status === "active") {
        const endedAt = laterOf(at, target.started_at);
        repos.sessions.end(target.session_id, "ended", endedAt, {
          end_origin: "command",
          end_command_id: command.command_id,
        });
        ended = {
          deviceId: target.device_id,
          jobId: target.job_id,
          sessionId: target.session_id,
          endedAt,
          status: "ended",
          endOrigin: "command",
          endCommandId: command.command_id,
        };
      }
      if (command.job_id !== null) completeJobIfNoActiveSession(repos, command.job_id);
      if (ended !== null) onEnded?.(ended);
      return;
    }
    default:
      return;
  }
}

/**
 * 心跳兜底：回执丢失时按设备自报的运行态补建/结束会话。
 * 只认任务列表里仍开放的任务，避免把历史任务重新拉起来。
 */
export function applyHeartbeat(
  repos: Repositories,
  input: HeartbeatDeriveInput,
  onEnded?: SessionEndedListener,
): void {
  const at = input.at ?? nowIso();
  const active = repos.sessions.findActiveByDevice(input.deviceId);

  if (RECORDING_TASK_STATES.includes(input.taskState)) {
    if (active) {
      if (input.taskState === "paused") setJobStatus(repos, active.job_id, "paused");
      return;
    }
    const candidate = repos.commands.db
      .prepare(
        `SELECT c.command_id, c.job_id, c.issued_by, c.result_state, c.finished_at
         FROM command c JOIN job j ON j.job_id = c.job_id
         WHERE c.device_id = ? AND c.action = 'start_job' AND c.job_id IS NOT NULL
           AND c.result_state NOT IN ('rejected', 'failed')
           AND j.status IN ('dispatched', 'running', 'paused')
         ORDER BY c.issued_at DESC, c.command_id DESC LIMIT 1`,
      )
      .get(input.deviceId) as unknown as StartCommandRow | undefined;
    if (!candidate) return;

    ensureSession(
      repos,
      {
        jobId: candidate.job_id,
        deviceId: input.deviceId,
        startedAt: at,
        operatorId: candidate.issued_by,
        origin: "heartbeat",
        commandId: candidate.command_id,
      },
      onEnded,
    );
    if (input.taskState === "paused") setJobStatus(repos, candidate.job_id, "paused");
    return;
  }

  if (input.taskState === "idle" && active) {
    const endedAt = laterOf(at, active.started_at);
    repos.sessions.end(active.session_id, "ended", endedAt, { end_origin: "heartbeat" });
    onEnded?.({
      deviceId: input.deviceId,
      jobId: active.job_id,
      sessionId: active.session_id,
      endedAt,
      status: "ended",
      endOrigin: "heartbeat",
      endCommandId: null,
    });
    completeJobIfNoActiveSession(repos, active.job_id);
  }
}

/**
 * 设备连接异常断开即视为掉线（T16 无宽限）：进行中的会话按最后心跳时刻 aborted。
 * 新连接替换旧连接、服务关闭时由调用方跳过，避免误收口。
 */
export function abortSessionsOnDisconnect(
  repos: Repositories,
  deviceId: string,
  at: string = nowIso(),
  onEnded?: SessionEndedListener,
): number {
  const events: SessionEndedEvent[] = [];
  const count = withTransaction(repos.devices.db, () => {
    const rows = repos.sessions.db
      .prepare(
        `SELECT session_id, job_id, started_at FROM session
         WHERE device_id = ? AND status = 'active'`,
      )
      .all(deviceId) as unknown as Array<{
        session_id: string;
        job_id: string;
        started_at: string;
      }>;
    for (const row of rows) {
      const endedAt = laterOf(at, row.started_at);
      repos.sessions.end(row.session_id, "aborted", endedAt, {
        end_origin: "offline",
      });
      completeJobIfNoActiveSession(repos, row.job_id);
      events.push({
        deviceId,
        jobId: row.job_id,
        sessionId: row.session_id,
        endedAt,
        status: "aborted",
        endOrigin: "offline",
        endCommandId: null,
      });
    }
    return rows.length;
  });
  if (onEnded) for (const event of events) onEnded(event);
  return count;
}

/**
 * 周期校正：结束离线超宽限设备的会话，并把没有进行中会话的开放性任务落终态。
 * 从未开始过的任务只在参与设备全部离线（或从未出现）且派发已过宽限时结束。
 */
export function reconcileDerivedState(
  repos: Repositories,
  options: ReconcileOptions = {},
): ReconcileResult {
  const now = options.now ?? new Date();
  const graceMs = options.graceMs ?? DEFAULT_SESSION_OFFLINE_GRACE_MS;
  if (!Number.isInteger(graceMs) || graceMs < 0) {
    throw new Error("sessionOfflineGraceMs 必须为不小于 0 的整数");
  }
  const cutoff = new Date(now.getTime() - graceMs).toISOString();

  let sessionsEnded = 0;
  const staleSessions = repos.sessions.db
    .prepare(
      `SELECT s.session_id, s.job_id, s.device_id, s.started_at, p.last_seen
       FROM session s JOIN device_presence p ON p.device_id = s.device_id
       WHERE s.status = 'active' AND p.online = 0 AND p.last_seen < ?`,
    )
    .all(cutoff) as unknown as ActiveSessionRow[];

  for (const row of staleSessions) {
    const endedAt = laterOf(row.last_seen, row.started_at);
    repos.sessions.end(row.session_id, "aborted", endedAt, { end_origin: "offline" });
    sessionsEnded += 1;
    options.onSessionEnded?.({
      deviceId: row.device_id,
      jobId: row.job_id,
      sessionId: row.session_id,
      endedAt,
      status: "aborted",
      endOrigin: "offline",
      endCommandId: null,
    });
    options.logger?.(
      `设备 ${row.device_id} 离线超过 ${Math.round(graceMs / 1000)} 秒，会话 ${row.session_id} 已结束`,
    );
  }

  let jobsCompleted = 0;
  const openJobs = repos.jobs.db
    .prepare(
      "SELECT job_id, status, created_at FROM job WHERE status IN ('dispatched', 'running', 'paused')",
    )
    .all() as unknown as OpenJobRow[];

  for (const job of openJobs) {
    if (repos.sessions.countActiveByJob(job.job_id) > 0) continue;

    if (repos.sessions.countByJob(job.job_id) > 0) {
      // 会话都已结束，任务还挂着：补终态
      repos.jobs.updateStatus(job.job_id, "completed");
      jobsCompleted += 1;
      continue;
    }

    const participants = (
      repos.commands.db
        .prepare(
          "SELECT DISTINCT device_id FROM command WHERE job_id = ? AND action = 'start_job'",
        )
        .all(job.job_id) as unknown as { device_id: string }[]
    ).map((row) => row.device_id);

    if (participants.length === 0) {
      // 没有关联设备的下发记录：派发已过宽限就收尾
      if (job.created_at < cutoff) {
        repos.jobs.updateStatus(job.job_id, "completed");
        jobsCompleted += 1;
      }
      continue;
    }

    const anyAlive = participants.some((deviceId) => {
      const presence = repos.presence.get(deviceId);
      return presence !== null && (presence.online || presence.last_seen >= cutoff);
    });
    if (!anyAlive) {
      repos.jobs.updateStatus(job.job_id, "completed");
      jobsCompleted += 1;
      options.logger?.(
        `任务 ${job.job_id} 的参与设备均已离线，未见进行中会话，已结束`,
      );
    }
  }

  return { sessions_ended: sessionsEnded, jobs_completed: jobsCompleted };
}

/** 仅供测试与日志：任务当前是否仍处于开放性状态 */
export function isLiveJob(status: JobStatus): boolean {
  return LIVE_JOB_STATUSES.includes(status);
}

/**
 * 服务端视角的任务在途判定：存在开放性 job，且已向该设备下发过 start_job。
 * 设备自报录制但任务已收口（例如离线宽限后完成）时，这里为 false，
 * 运行态按在线展示，避免「没有任务却在运行」。
 */
export function deviceHasActiveTask(repos: Repositories, deviceId: string): boolean {
  const row = repos.commands.db
    .prepare(
      `SELECT 1 AS ok FROM command c JOIN job j ON j.job_id = c.job_id
       WHERE c.device_id = ? AND c.action = 'start_job'
         AND j.status IN ('dispatched', 'running', 'paused')
       LIMIT 1`,
    )
    .get(deviceId);
  return row !== undefined;
}
