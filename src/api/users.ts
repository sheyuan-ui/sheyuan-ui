import { request } from "./client";
import type { Role } from "./session";

export type UserStatus = "active" | "disabled";

export interface UserAccount {
  user_id: string;
  username: string;
  display_name: string;
  role: Role;
  status: UserStatus;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
}

export interface AuditRecord {
  audit_id: string;
  actor_id: string | null;
  actor_role: Role | null;
  action: string;
  target_type: string;
  target_id: string | null;
  detail_json: string | null;
  created_at: string;
}

/** 账号与审计路径；与 api/auth 一样单独维护，不写进只读的 T02 契约副本 */
const USERS_API = {
  list: "/api/users",
  user: (userId: string) => `/api/users/${encodeURIComponent(userId)}`,
  password: (userId: string) => `/api/users/${encodeURIComponent(userId)}/password`,
  audit: "/api/audit",
} as const;

export function fetchUsers(signal?: AbortSignal): Promise<UserAccount[]> {
  return request<UserAccount[]>(USERS_API.list, { signal });
}

export function createUser(input: {
  username: string;
  role: Role;
  password: string;
  display_name?: string;
}): Promise<UserAccount> {
  return request<UserAccount>(USERS_API.list, { json: input });
}

export function updateUserStatus(userId: string, status: UserStatus): Promise<UserAccount> {
  return request<UserAccount>(USERS_API.user(userId), {
    method: "PATCH",
    json: { status },
  });
}

export function resetUserPassword(userId: string, password: string): Promise<{ user_id: string }> {
  return request<{ user_id: string }>(USERS_API.password(userId), {
    json: { password },
  });
}

export function deleteUser(userId: string): Promise<{ user_id: string; username: string }> {
  return request<{ user_id: string; username: string }>(USERS_API.user(userId), {
    method: "DELETE",
  });
}

export function fetchAudit(limit = 100, signal?: AbortSignal): Promise<AuditRecord[]> {
  return request<AuditRecord[]>(`${USERS_API.audit}?limit=${limit}`, { signal });
}
