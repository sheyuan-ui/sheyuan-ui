/**
 * 仓储汇总入口：集中实例化各表仓储，供路由与业务层通过 ctx.repos 取用。
 */
import type { Db } from "../db/open.ts";
import { AuditRepository } from "./audit.ts";
import { CommandRepository } from "./commands.ts";
import { DeviceRepository } from "./devices.ts";
import { EvaluationRepository } from "./evaluations.ts";
import { EventRepository } from "./events.ts";
import { IdempotencyRepository } from "./idempotency.ts";
import { JobRepository } from "./jobs.ts";
import { PresenceRepository } from "./presence.ts";
import { PreviewRepository } from "./previews.ts";
import { RefreshTokenRepository } from "./refresh-tokens.ts";
import { SessionRepository } from "./sessions.ts";
import { UploadRepository } from "./uploads.ts";
import { UserRepository } from "./users.ts";

export { AuditRepository, type ActorRole, type AuditEntry, type AuditInput } from "./audit.ts";
export { CommandRepository } from "./commands.ts";
export {
  DeviceRepository,
  type DeviceRecord,
  type PairCodeResult,
  type PairStatus,
} from "./devices.ts";
export { EvaluationRepository } from "./evaluations.ts";
export { EventRepository } from "./events.ts";
export { IdempotencyRepository, type IdempotencyReservation } from "./idempotency.ts";
export { JobRepository, type JobFilter } from "./jobs.ts";
export { PresenceRepository, type PresenceRecord } from "./presence.ts";
export {
  PreviewRepository,
  type CreatePreviewInput,
  type PreviewRecord,
  type PreviewState,
} from "./previews.ts";
export {
  SessionRepository,
  type ScoreChangeReason,
  type ScoreVersion,
  type SessionFilter,
} from "./sessions.ts";
export { UploadRepository } from "./uploads.ts";
export {
  RefreshTokenRepository,
  type RefreshTokenRecord,
  type RevokeReason,
} from "./refresh-tokens.ts";
export { UserRepository, type UserRecord, type UserStatus, type CreateUserInput } from "./users.ts";

export interface Repositories {
  devices: DeviceRepository;
  presence: PresenceRepository;
  previews: PreviewRepository;
  jobs: JobRepository;
  sessions: SessionRepository;
  evaluations: EvaluationRepository;
  events: EventRepository;
  commands: CommandRepository;
  uploads: UploadRepository;
  idempotency: IdempotencyRepository;
  audit: AuditRepository;
  users: UserRepository;
  refreshTokens: RefreshTokenRepository;
}

export function createRepositories(db: Db): Repositories {
  const sessions = new SessionRepository(db);
  return {
    devices: new DeviceRepository(db),
    presence: new PresenceRepository(db),
    previews: new PreviewRepository(db),
    jobs: new JobRepository(db),
    sessions,
    evaluations: new EvaluationRepository(db, sessions),
    events: new EventRepository(db),
    commands: new CommandRepository(db),
    uploads: new UploadRepository(db),
    idempotency: new IdempotencyRepository(db),
    audit: new AuditRepository(db),
    users: new UserRepository(db),
    refreshTokens: new RefreshTokenRepository(db),
  };
}