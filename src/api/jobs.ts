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

export function createJob(payload: CreateJobPayload): Promise<Job> {
  return request<Job>(API.jobs, { json: payload });
}

/** 任务附件元数据（文件名/MIME/大小），供列表与预览展示 */
export function fetchJobAttachments(jobId: string, signal?: AbortSignal): Promise<Upload[]> {
  return request<Upload[]>(API.jobAttachments(encodeURIComponent(jobId)), { signal });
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