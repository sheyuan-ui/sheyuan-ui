/**
 * T10 预览会话仓储：记录每次协商的 offer/answer、状态与过期时间。
 * 媒体流不落库，这里只保存鉴权、审计、并发上限与超时清理所需的数据。
 */
import { randomUUID } from "node:crypto";
import { NotFoundError, ValidationError } from "../db/errors.ts";
import type { Db } from "../db/open.ts";
import { nowIso, toIso } from "../db/time.ts";

/** 预览会话状态：协商中 → 已建立 → 已关闭/失败 */
export type PreviewState = "offering" | "active" | "closed" | "failed";

export interface PreviewRecord {
  preview_id: string;
  device_id: string;
  session_id: string | null;
  state: PreviewState;
  peer: string | null;
  offer_sdp: string;
  answer_sdp: string | null;
  failure: string | null;
  created_at: string;
  expires_at: string;
  closed_at: string | null;
}

interface PreviewRow {
  preview_id: string;
  device_id: string;
  session_id: string | null;
  state: string;
  peer: string | null;
  offer_sdp: string;
  answer_sdp: string | null;
  failure: string | null;
  created_at: string;
  expires_at: string;
  closed_at: string | null;
}

function toRecord(row: PreviewRow): PreviewRecord {
  return {
    preview_id: row.preview_id,
    device_id: row.device_id,
    session_id: row.session_id,
    state: row.state as PreviewState,
    peer: row.peer,
    offer_sdp: row.offer_sdp,
    answer_sdp: row.answer_sdp,
    failure: row.failure,
    created_at: row.created_at,
    expires_at: row.expires_at,
    closed_at: row.closed_at,
  };
}

export interface CreatePreviewInput {
  device_id: string;
  session_id?: string | null;
  peer?: string | null;
  offer_sdp: string;
  /** 有效期（毫秒），从创建时刻起算 */
  ttl_ms: number;
}

/** 预览会话仓储：只记录协商与生命周期，不承载媒体流。 */
export class PreviewRepository {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  create(input: CreatePreviewInput, createdAt: string = nowIso()): PreviewRecord {
    if (!input.device_id) throw new ValidationError("device_id 不能为空");
    if (!input.offer_sdp) throw new ValidationError("offer_sdp 不能为空");
    const created = toIso(createdAt);
    const expires = new Date(Date.parse(created) + input.ttl_ms).toISOString();
    const previewId = `pv-${randomUUID()}`;

    this.db
      .prepare(
        `INSERT INTO preview_session
           (preview_id, device_id, session_id, state, peer, offer_sdp, created_at, expires_at)
         VALUES (?, ?, ?, 'offering', ?, ?, ?, ?)`,
      )
      .run(
        previewId,
        input.device_id,
        input.session_id ?? null,
        input.peer ?? null,
        input.offer_sdp,
        created,
        expires,
      );

    return this.get(previewId) as PreviewRecord;
  }

  get(previewId: string): PreviewRecord | null {
    const row = this.db
      .prepare("SELECT * FROM preview_session WHERE preview_id = ?")
      .get(previewId) as unknown as PreviewRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** 协商成功：写入 answer 并置为 active。只对仍处于 offering 的记录生效。 */
  markActive(previewId: string, answerSdp: string): PreviewRecord {
    const changes = this.db
      .prepare(
        `UPDATE preview_session
         SET state = 'active', answer_sdp = ?, failure = NULL
         WHERE preview_id = ? AND state = 'offering'`,
      )
      .run(answerSdp, previewId).changes;
    if (Number(changes) === 0) throw new NotFoundError("待协商的预览会话", previewId);
    return this.get(previewId) as PreviewRecord;
  }

  /** 协商失败：记录原因，便于排障与告警。 */
  markFailed(previewId: string, failure: string): PreviewRecord {
    this.db
      .prepare(
        `UPDATE preview_session
         SET state = 'failed', failure = ?, closed_at = COALESCE(closed_at, ?)
         WHERE preview_id = ? AND state IN ('offering', 'active')`,
      )
      .run(failure, nowIso(), previewId);
    return this.get(previewId) as PreviewRecord;
  }

  /** 关闭；已关闭或已失败的记录原样返回，保证重复调用幂等。 */
  close(previewId: string, closedAt: string = nowIso()): PreviewRecord {
    const at = toIso(closedAt);
    this.db
      .prepare(
        `UPDATE preview_session
         SET state = 'closed', closed_at = COALESCE(closed_at, ?)
         WHERE preview_id = ? AND state IN ('offering', 'active')`,
      )
      .run(at, previewId);
    const record = this.get(previewId);
    if (!record) throw new NotFoundError("预览会话", previewId);
    return record;
  }

  listActiveByDevice(deviceId: string): PreviewRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM preview_session
         WHERE device_id = ? AND state IN ('offering', 'active')
         ORDER BY created_at DESC`,
      )
      .all(deviceId) as unknown as PreviewRow[];
    return rows.map(toRecord);
  }

  /** 超时清理：邀请已过有效期仍未完成协商的记录置为 failed，返回受影响条数。 */
  expireStale(now: string = nowIso()): number {
    const changes = this.db
      .prepare(
        `UPDATE preview_session
         SET state = 'failed', failure = 'expired', closed_at = COALESCE(closed_at, ?)
         WHERE state = 'offering' AND expires_at < ?`,
      )
      .run(toIso(now), toIso(now)).changes;
    return Number(changes);
  }
}
