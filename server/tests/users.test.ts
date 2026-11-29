import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { hashPassword } from "../src/auth/password.ts";
import { migrate, openDatabase } from "../src/db/index.ts";
import type { Db } from "../src/db/open.ts";
import { createRepositories, type Repositories } from "../src/repos/index.ts";
import type { AuditEntry } from "../src/repos/index.ts";
import { createHelmetServer, type HelmetServer } from "../src/server/index.ts";

/**
 * 账号管理接口验收：管理员开设账号后即可登录；停用立即失效；删除后无法登录；
 * 每一步都落审计。与 auth.test.ts 一样用 requireAuth: true 的实例。
 */

const JWT_SECRET = "unit-test-secret-0123456789abcdef";
const ADMIN_PASSWORD = "Passw0rd!";
const migrationsDir = join(import.meta.dirname, "../src/db/migrations");

let db: Db;
let repos: Repositories;
let app: HelmetServer;
let baseUrl: string;
let uploadDir: string;
let adminToken: string;
let operatorToken: string;

interface CreatedUser {
  user_id: string;
  username: string;
  role: string;
  status: string;
}

async function call(path: string, init: RequestInit = {}) {
  const res = await fetch(`${baseUrl}${path}`, init);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

function headers(token?: string): Record<string, string> {
  const base: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) base.authorization = `Bearer ${token}`;
  return base;
}

let keySeq = 0;

function write(
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  token: string,
  payload?: unknown,
) {
  keySeq += 1;
  return call(path, {
    method,
    headers: { ...headers(token), "idempotency-key": `users-test-${keySeq}` },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

async function login(username: string, password = ADMIN_PASSWORD) {
  return call("/api/auth/login", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ username, password }),
  });
}

async function mustLogin(username: string, password = ADMIN_PASSWORD) {
  const { status, body } = await login(username, password);
  assert.equal(status, 200, `登录失败：${JSON.stringify(body)}`);
  return body.data as { access_token: string };
}

function auditsOf(action: string): AuditEntry[] {
  return repos.audit.list(500).filter((entry) => entry.action === action);
}

async function createUser(
  username: string,
  role: "viewer" | "operator" | "admin",
  password = ADMIN_PASSWORD,
): Promise<CreatedUser> {
  const { status, body } = await write("POST", "/api/users", adminToken, {
    username,
    role,
    password,
    display_name: `${username}-name`,
  });
  assert.equal(status, 201, `创建账号失败：${JSON.stringify(body)}`);
  return body.data as CreatedUser;
}

before(async () => {
  db = openDatabase({ file: ":memory:" });
  migrate(db, migrationsDir);
  repos = createRepositories(db);

  repos.users.create({
    username: "admin-a",
    display_name: "管理员 A",
    password_hash: hashPassword(ADMIN_PASSWORD),
    role: "admin",
  });
  repos.users.create({
    username: "op-a",
    display_name: "操作员 A",
    password_hash: hashPassword(ADMIN_PASSWORD),
    role: "operator",
  });

  uploadDir = await mkdtemp(join(tmpdir(), "helmet-hub-users-"));
  app = createHelmetServer({
    db,
    uploadDir,
    requireAuth: true,
    jwtSecret: JWT_SECRET,
    accessTokenTtlSeconds: 900,
    logger: () => {},
  });
  const address = await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${address.port}`;

  adminToken = (await mustLogin("admin-a")).access_token;
  operatorToken = (await mustLogin("op-a")).access_token;
});

after(async () => {
  await app.close();
  db.close();
  await rm(uploadDir, { recursive: true, force: true });
});

describe("账号列表权限", () => {
  test("只有管理员能读账号列表，且响应不含口令哈希", async () => {
    const denied = await call("/api/users", { headers: headers(operatorToken) });
    assert.equal(denied.status, 403);

    const allowed = await call("/api/users", { headers: headers(adminToken) });
    assert.equal(allowed.status, 200);
    const list = allowed.body.data as Array<Record<string, unknown>>;
    assert.ok(list.some((item) => item.username === "admin-a"));
    assert.ok(list.every((item) => !("password_hash" in item)));
  });
});

describe("开设账号", () => {
  test("管理员开设的账号能立即登录，并写入 user.create 审计", async () => {
    const created = await createUser("new-op", "operator");
    assert.equal(created.role, "operator");
    assert.equal(created.status, "active");

    const pair = await mustLogin("new-op");
    const me = await call("/api/auth/me", { headers: headers(pair.access_token) });
    assert.equal(me.status, 200);
    assert.equal((me.body.data as { role: string }).role, "operator");

    const audit = auditsOf("user.create").find((entry) => entry.target_id === created.user_id);
    assert.ok(audit);
    assert.equal(audit.actor_role, "admin");
  });

  test("重复账号不区分大小写返回 409", async () => {
    const { status, body } = await write("POST", "/api/users", adminToken, {
      username: "NEW-OP",
      role: "viewer",
      password: ADMIN_PASSWORD,
    });
    assert.equal(status, 409);
    assert.equal(body.code, "CONFLICT");
  });

  test("账号格式与口令长度在服务端校验", async () => {
    const badName = await write("POST", "/api/users", adminToken, {
      username: "含 空格",
      role: "viewer",
      password: ADMIN_PASSWORD,
    });
    assert.equal(badName.status, 400);

    const weak = await write("POST", "/api/users", adminToken, {
      username: "weak-pass-user",
      role: "viewer",
      password: "short",
    });
    assert.equal(weak.status, 400);
    assert.equal(weak.body.code, "INVALID_ARGUMENT");
    assert.ok(repos.users.findByUsername("weak-pass-user") === null);
  });
});

describe("停用与删除", () => {
  test("停用后旧访问令牌立即失效，重新登录被拒", async () => {
    const created = await createUser("temp-user", "viewer");
    const pair = await mustLogin("temp-user");

    const disabled = await write("PATCH", `/api/users/${created.user_id}`, adminToken, {
      status: "disabled",
    });
    assert.equal(disabled.status, 200);
    assert.equal((disabled.body.data as CreatedUser).status, "disabled");

    const me = await call("/api/auth/me", { headers: headers(pair.access_token) });
    assert.equal(me.status, 401);

    const relogin = await login("temp-user");
    assert.equal(relogin.status, 403);

    const audit = auditsOf("user.status").find((entry) => entry.target_id === created.user_id);
    assert.ok(audit);
  });

  test("管理员不能停用或删除当前登录的账号", async () => {
    const self = repos.users.findByUsername("admin-a");
    assert.ok(self);

    const disable = await write("PATCH", `/api/users/${self.user_id}`, adminToken, {
      status: "disabled",
    });
    assert.equal(disable.status, 409);

    const remove = await write("DELETE", `/api/users/${self.user_id}`, adminToken);
    assert.equal(remove.status, 409);
  });

  test("删除账号后从列表消失且无法登录", async () => {
    const created = await createUser("del-user", "operator");
    await mustLogin("del-user");

    const removed = await write("DELETE", `/api/users/${created.user_id}`, adminToken);
    assert.equal(removed.status, 200);

    const relogin = await login("del-user");
    assert.equal(relogin.status, 401);

    const list = await call("/api/users", { headers: headers(adminToken) });
    const names = (list.body.data as Array<{ username: string }>).map((item) => item.username);
    assert.ok(!names.includes("del-user"));

    const audit = auditsOf("user.delete").find((entry) => entry.target_id === created.user_id);
    assert.ok(audit);

    const again = await write("DELETE", `/api/users/${created.user_id}`, adminToken);
    assert.equal(again.status, 404);
  });
});

describe("重置口令", () => {
  test("改密后新口令可登录，旧口令失效", async () => {
    const created = await createUser("pw-user", "viewer", "OldPass123");

    const reset = await write("POST", `/api/users/${created.user_id}/password`, adminToken, {
      password: "NewPass456",
    });
    assert.equal(reset.status, 200);

    const fresh = await login("pw-user", "NewPass456");
    assert.equal(fresh.status, 200);

    const stale = await login("pw-user", "OldPass123");
    assert.equal(stale.status, 401);

    const weak = await write("POST", `/api/users/${created.user_id}/password`, adminToken, {
      password: "short",
    });
    assert.equal(weak.status, 400);

    const audit = auditsOf("user.password").find((entry) => entry.target_id === created.user_id);
    assert.ok(audit);
  });
});

describe("审计流水", () => {
  test("管理员可读取包含账号操作的审计", async () => {
    const { status, body } = await call("/api/audit?limit=100", { headers: headers(adminToken) });
    assert.equal(status, 200);
    const actions = new Set((body.data as AuditEntry[]).map((entry) => entry.action));
    for (const action of ["user.create", "user.status", "user.password", "user.delete"]) {
      assert.ok(actions.has(action), `审计缺少 ${action}`);
    }
  });
});
