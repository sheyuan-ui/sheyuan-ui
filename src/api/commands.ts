import { API } from "../contracts/api";
import type { Command } from "../contracts/types";
import { request } from "./client";

export interface CommandQuery {
  device_id?: string;
  job_id?: string;
  limit?: number;
}

/** 指令列表按签发时间倒序；用于刷新后恢复当前任务与本轮 command_id。 */
export function fetchCommands(
  query: CommandQuery = {},
  signal?: AbortSignal,
): Promise<Command[]> {
  const params = new URLSearchParams();
  if (query.device_id !== undefined) params.set("device_id", query.device_id);
  if (query.job_id !== undefined) params.set("job_id", query.job_id);
  params.set("limit", String(query.limit ?? 50));
  return request<Command[]>(`${API.commands}?${params.toString()}`, { signal });
}
