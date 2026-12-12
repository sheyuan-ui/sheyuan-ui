import { randomUUID } from "node:crypto";
import { API } from "../../contracts/api.ts";
import type { Command, CommandAction } from "../../contracts/types.ts";
import { isoAfter, nowIso } from "../../db/time.ts";
import { withTransaction } from "../../db/transaction.ts";
import { readJsonBody } from "../body.ts";
import { notifyCommandWaiters } from "../command-waiters.ts";
import { HttpError } from "../http-errors.ts";
import { requestFingerprint, withIdempotency } from "../idempotency.ts";
import { queryInt, queryStr } from "../query.ts";
import type { Router } from "../router.ts";
import { asObject, enumOf, int, isoStr, nullableStr, str } from "../validate.ts";

const ACTIONS: readonly CommandAction[] = [
  "start_job",
  "pause_job",
  "resume_job",
  "end_job",
  "snapshot",
  "sync_time",
  "reboot",
];

export function registerCommandRoutes(router: Router): void {
  router.add("GET", API.commands, (ctx) => {
    return {
      status: 200,
      data: ctx.repos.commands.list({
        device_id: queryStr(ctx.url, "device_id"),
        job_id: queryStr(ctx.url, "job_id"),
        limit: queryInt(ctx.url, "limit", { min: 1, max: 200 }),
      }),
    };
  });

  router.add("POST", API.commands, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    return withIdempotency(ctx, "commands.create", requestFingerprint(body.raw), () => {
      const input = asObject(body.value);
      const deviceId = str(input, "device_id");
      const action = enumOf(input, "action", ACTIONS);
      // 全量版本仅作诊断：电量、网络变化也会抬它，不能拿来做指令前置条件
      const expectedVersion = int(input, "expected_state_version", { min: 0 });
      const expectedTaskVersion = input.expected_task_state_version === undefined ||
          input.expected_task_state_version === null
        ? null
        : int(input, "expected_task_state_version", { min: 0 });
      const sessionId = nullableStr(input, "session_id");
      const jobId = nullableStr(input, "job_id");

      const issuedAt = input.issued_at === undefined ? nowIso() : isoStr(input, "issued_at");
      const expiresAt =
        input.expires_at !== undefined
          ? isoStr(input, "expires_at")
          : isoAfter(
              issuedAt,
              input.ttl_ms === undefined ? 10_000 : int(input, "ttl_ms", { min: 1_000, max: 600_000 }),
            );

      const command: Command = {
        command_id: input.command_id === undefined ? randomUUID() : str(input, "command_id"),
        device_id: deviceId,
        session_id: sessionId,
        job_id: jobId,
        expected_state_version: expectedVersion,
        expected_task_state_version: expectedTaskVersion,
        action,
        issued_at: issuedAt,
        expires_at: expiresAt,
        result: { state: "accepted", code: null, message: null, finished_at: null },
      };

      // 版本校验与落库同一事务，避免设备刚好上报新状态时把旧版本指令写进去
      const created = withTransaction(ctx.repos.devices.db, () => {
        const current = ctx.repos.devices.getStatus(deviceId);
        if (!current) {
          if (!ctx.repos.devices.getDevice(deviceId)) {
            throw new HttpError("NOT_FOUND", `设备不存在：${deviceId}`);
          }
          throw new HttpError("CONFLICT", "设备尚未上报状态，无法校验版本", {
            device_id: deviceId,
          });
        }
        if (
          expectedTaskVersion !== null &&
          current.task_state_version !== expectedTaskVersion
        ) {
          throw new HttpError("CONFLICT", "设备任务状态已变化，请刷新后重试", {
            expected_task_state_version: String(expectedTaskVersion),
            current_task_state_version: String(current.task_state_version),
          });
        }
        if (sessionId !== null && !ctx.repos.sessions.get(sessionId)) {
          throw new HttpError("NOT_FOUND", `会话不存在：${sessionId}`);
        }
        if (jobId !== null && !ctx.repos.jobs.get(jobId)) {
          throw new HttpError("NOT_FOUND", `任务不存在：${jobId}`);
        }

        const row = ctx.repos.commands.create(command, {
          issued_by: ctx.auth?.user_id ?? null,
        });
        ctx.repos.audit.append({
          actor_id: ctx.auth?.user_id ?? null,
          actor_role: ctx.auth?.role ?? null,
          action: "command.issue",
          target_type: "command",
          target_id: row.command_id,
          detail: { device_id: deviceId, action, job_id: jobId },
        });
        return row;
      });
      notifyCommandWaiters(deviceId);
      return { status: 201, data: created };
    });
  });

  router.add("GET", API.command(":id"), (ctx) => {
    const commandId = ctx.params.id as string;
    const command = ctx.repos.commands.get(commandId);
    if (!command) throw new HttpError("NOT_FOUND", `指令不存在：${commandId}`);
    return { status: 200, data: command };
  });
}