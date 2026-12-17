import { API } from "../contracts/api";
import type { Event, Page, ReviewConclusion } from "../contracts/types";
import { request } from "./client";

export interface EventQuery {
  session_id?: string;
  device_id?: string;
  review?: ReviewConclusion;
  page?: number;
  page_size?: number;
}

export function fetchEvents(
  query: EventQuery = {},
  signal?: AbortSignal,
): Promise<Page<Event>> {
  const params = new URLSearchParams();
  if (query.session_id !== undefined) params.set("session_id", query.session_id);
  if (query.device_id !== undefined) params.set("device_id", query.device_id);
  if (query.review !== undefined) params.set("review", query.review);
  params.set("page", String(query.page ?? 1));
  params.set("page_size", String(query.page_size ?? 200));
  return request<Page<Event>>(`${API.events}?${params.toString()}`, { signal });
}

export interface ReviewInput {
  conclusion: Exclude<ReviewConclusion, "pending"> | "pending";
  remark?: string | null;
}

/** 人工复核：只改 review_*，原始 AI 判定保留；服务端记 event.review 审计。 */
export function reviewEvent(eventId: string, input: ReviewInput): Promise<Event> {
  return request<Event>(API.eventReview(encodeURIComponent(eventId)), {
    method: "POST",
    json: { conclusion: input.conclusion, remark: input.remark ?? null },
  });
}
