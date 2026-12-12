import type { Command, Scenario } from "../contracts/types.ts";
import type { Repositories } from "../repos/index.ts";

/** 设备取指令/被推送时带出的任务快照；不落库，字段全取自 job 表 */
export interface DeviceJobSnapshot {
  job_id: string;
  farm_name: string;
  house_name: string;
  batch_id: string;
  scenario: Scenario;
  owner_name: string;
  /** 任务下发时间，取指令的 issued_at */
  dispatched_at: string;
}

/** 指令关联任务存在时拼快照；job_id 为空或任务不存在返回 null */
export function jobSnapshotForCommand(
  repos: Repositories,
  command: Command,
): DeviceJobSnapshot | null {
  if (command.job_id === null) return null;
  const job = repos.jobs.get(command.job_id);
  if (job === null) return null;
  return {
    job_id: job.job_id,
    farm_name: job.location.farm_name,
    house_name: job.location.house_name,
    batch_id: job.batch_id,
    scenario: job.scenario,
    owner_name: job.owner_name,
    dispatched_at: command.issued_at,
  };
}
