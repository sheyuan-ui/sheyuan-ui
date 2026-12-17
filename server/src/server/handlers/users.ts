import { PASSWORD_MIN_LENGTH, hashPassword } from "../../auth/password.ts";
import { ROLES } from "../../auth/roles.ts";
import { readJsonBody } from "../body.ts";
import { HttpError } from "../http-errors.ts";
import { requestFingerprint, withIdempotency } from "../idempotency.ts";
import type { Router } from "../router.ts";
import { asObject, enumOf, str } from "../validate.ts";
import type { UserRecord, UserStatus } from "../../repos/users.ts";

/**
 * 账号管理接口路径。
 * 与 AUTH_API 同样不写进 server/src/contracts/api.ts：那份是上游只读副本。
 */
export const USERS_API = {
  users: "/api/users",
  user: (userId: string) => `/api/users/${encodeURIComponent(userId)}`,
  password: (userId: string) => `/api/users/${encodeURIComponent(userId)}/password`,
} as const;

const USERNAME_PATTERN = /^[A-Za-z0-9._-]{2,32}$/;
const STATUSES: readonly UserStatus[] = ["active", "disabled"];

/** 对外只暴露账号资料，永远不带 password_hash */
function toPublic(user: UserRecord) {
  return {
    user_id: user.user_id,
    username: user.username,
    display_name: user.display_name,
    role: user.role,
    status: user.status,
    created_at: user.created_at,
    updated_at: user.updated_at,
    last_login_at: user.last_login_at,
  };
}

function passwordOf(input: Record<string, unknown>): string {
  const password = str(input, "password");
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new HttpError("INVALID_ARGUMENT", `口令至少 ${PASSWORD_MIN_LENGTH} 位`, {
      password: `min:${PASSWORD_MIN_LENGTH}`,
    });
  }
  return password;
}

/** 账号管理：管理员开设、停用、改密与删除，全部写审计。 */
export function registerUserRoutes(router: Router): void {
  router.add("GET", USERS_API.users, (ctx) => ({
    status: 200,
    data: ctx.repos.users.list().map(toPublic),
  }));

  router.add("POST", USERS_API.users, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    return withIdempotency(ctx, "users.create", requestFingerprint(body.raw), () => {
      const input = asObject(body.value);
      const username = str(input, "username").trim();
      if (!USERNAME_PATTERN.test(username)) {
        throw new HttpError("INVALID_ARGUMENT", "账号需 2-32 位，仅限字母、数字、点、下划线与连字符", {
          username: "[A-Za-z0-9._-]{2,32}",
        });
      }
      const role = enumOf(input, "role", ROLES);
      const password = passwordOf(input);
      const displayName =
        input.display_name === undefined
          ? username
          : str(input, "display_name", { allowEmpty: true }).trim() || username;

      if (ctx.repos.users.findByUsername(username) !== null) {
        throw new HttpError("CONFLICT", `账号已存在：${username}`);
      }

      const record = ctx.repos.users.create({
        username,
        display_name: displayName,
        password_hash: hashPassword(password),
        role,
      });
      ctx.repos.audit.append({
        actor_id: ctx.auth?.user_id ?? null,
        actor_role: ctx.auth?.role ?? null,
        action: "user.create",
        target_type: "user",
        target_id: record.user_id,
        detail: { username: record.username, role: record.role },
      });
      return { status: 201, data: toPublic(record) };
    });
  });

  router.add("PATCH", "/api/users/:user_id", async (ctx) => {
    const userId = ctx.params.user_id ?? "";
    const body = await readJsonBody(ctx.req);
    return withIdempotency(ctx, `users.update:${userId}`, requestFingerprint(body.raw), () => {
      const status = enumOf(asObject(body.value), "status", STATUSES);
      const user = ctx.repos.users.get(userId);
      if (user === null) throw new HttpError("NOT_FOUND", `账号不存在：${userId}`);

      if (status === "disabled") {
        if (ctx.auth?.user_id === userId) {
          throw new HttpError("CONFLICT", "不能停用当前登录的账号");
        }
        if (user.role === "admin" && user.status === "active" && ctx.repos.users.countActiveAdmins() <= 1) {
          throw new HttpError("CONFLICT", "至少保留一个启用中的管理员账号");
        }
      }

      if (user.status !== status) {
        ctx.repos.users.setStatus(userId, status);
        if (status === "disabled") {
          ctx.repos.refreshTokens.revokeAllForUser(userId, "disabled");
        }
        ctx.repos.audit.append({
          actor_id: ctx.auth?.user_id ?? null,
          actor_role: ctx.auth?.role ?? null,
          action: "user.status",
          target_type: "user",
          target_id: userId,
          detail: { username: user.username, status },
        });
      }

      const updated = ctx.repos.users.get(userId);
      return { status: 200, data: toPublic(updated as UserRecord) };
    });
  });

  router.add("POST", "/api/users/:user_id/password", async (ctx) => {
    const userId = ctx.params.user_id ?? "";
    const body = await readJsonBody(ctx.req);
    return withIdempotency(ctx, `users.password:${userId}`, requestFingerprint(body.raw), () => {
      const password = passwordOf(asObject(body.value));
      const user = ctx.repos.users.get(userId);
      if (user === null) throw new HttpError("NOT_FOUND", `账号不存在：${userId}`);

      ctx.repos.users.setPassword(userId, hashPassword(password));
      ctx.repos.audit.append({
        actor_id: ctx.auth?.user_id ?? null,
        actor_role: ctx.auth?.role ?? null,
        action: "user.password",
        target_type: "user",
        target_id: userId,
        detail: { username: user.username },
      });
      return { status: 200, data: { user_id: userId } };
    });
  });

  router.add("DELETE", "/api/users/:user_id", (ctx) => {
    const userId = ctx.params.user_id ?? "";
    return withIdempotency(
      ctx,
      `users.delete:${userId}`,
      requestFingerprint(JSON.stringify({ user_id: userId })),
      () => {
        const user = ctx.repos.users.get(userId);
        if (user === null) throw new HttpError("NOT_FOUND", `账号不存在：${userId}`);
        if (ctx.auth?.user_id === userId) {
          throw new HttpError("CONFLICT", "不能删除当前登录的账号");
        }
        if (user.role === "admin" && user.status === "active" && ctx.repos.users.countActiveAdmins() <= 1) {
          throw new HttpError("CONFLICT", "至少保留一个启用中的管理员账号");
        }

        ctx.repos.users.delete(userId);
        ctx.repos.audit.append({
          actor_id: ctx.auth?.user_id ?? null,
          actor_role: ctx.auth?.role ?? null,
          action: "user.delete",
          target_type: "user",
          target_id: userId,
          detail: { username: user.username, role: user.role },
        });
        return { status: 200, data: { user_id: userId, username: user.username } };
      },
    );
  });
}
