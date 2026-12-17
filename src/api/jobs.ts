import { API } from "../contracts/api";
import type {
  Command,
  GeoPoint,
  Job,
  Page,
  Scenario,
  Session,
  Upload,
} from "../contracts/types";
import { request } from "./client";

export interface CreateJobPayload {
  farm_id: string;
  house_id: string;
  scenario: Scenario;
  batch_id: string;
  owner_name: string;
  location: {
    farm_id: string;
    farm_name: string;
    house_id: string;
    house_name: string;
    geo: GeoPoint | null;
  };
  attachment_ids: string[];
  status: Job["status"];
  remark: string | null;
}

export interface JobHistoryData {
  jobs: Page<Job>;
  sessions: Page<Session>;
}

const HISTORY_PAGE_SIZE = 200;

export function fetchJobHistory(signal?: AbortSignal): Promise<JobHistoryData> {
  return Promise.all([
    request<Page<Job>>(`${API.jobs}?page_size=${HISTORY_PAGE_SIZE}`, { signal }),
    request<Page<Session>>(`${API.sessions}?page_size=${HISTORY_PAGE_SIZE}`, { signal }),
  ]).then(([jobs, sessions]) => ({ jobs, sessions }));
}

/** 单个任务详情；用于按 job_id 取负责人等创建时固化的字段 */
export function fetchJob(jobId: string, signal?: AbortSignal): Promise<Job> {
  return request<Job>(API.job(encodeURIComponent(jobId)), { signal });
}

export function createJob(payload: CreateJobPayload): Promise<Job> {
  return request<Job>(API.jobs, { json: payload });
}

/** 任务附件元数据（文件名/MIME/大小），供列表与预览展示 */
export function fetchJobAttachments(jobId: string, signal?: AbortSignal): Promise<Upload[]> {
  return request<Upload[]>(API.jobAttachments(encodeURIComponent(jobId)), { signal });
}

/**
 * 结束任务：设备核对 job_id 与正在执行的任务一致后停止录制。
 * 不带任务状态版本前置条件，避免设备刚上报新状态时把结束指令拒掉。
 */
export function dispatchEndJob(
  deviceId: string,
  expectedStateVersion: number,
  jobId: string,
): Promise<Command> {
  return request<Command>(API.commands, {
    json: {
      device_id: deviceId,
      action: "end_job",
      expected_state_version: expectedStateVersion,
      job_id: jobId,
    },
  });
}

export function dispatchStartJob(
  deviceId: string,
  expectedStateVersion: number,
  expectedTaskStateVersion: number,
  jobId: string,
): Promise<Command> {
  return request<Command>(API.commands, {
    json: {
      device_id: deviceId,
      action: "start_job",
      expected_state_version: expectedStateVersion,
      expected_task_state_version: expectedTaskStateVersion,
      job_id: jobId,
    },
  });
}