import { satisfies, type AuthUser, type Role } from "../../auth/roles.ts";
import { HttpError } from "../http-errors.ts";

export type Policy = Role | "public" | "device";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** 预览只读画面：现场操作员常以最低权限账号看预览，按 viewer 放行 */
const PREVIEW_ROUTES: readonly RegExp[] = [
  /^\/api\/devices\/[^/]+\/preview\/offer$/,
  /^\/api\/previews\/[^/]+$/,
];

const DEVICE_ROUTES: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  { method: "POST", pattern: /^\/api\/devices\/register$/ },
];

/** 设备侧接口：由设备码鉴权，不参与人账号角色矩阵；心跳与指令走 /device 长连接 */
export function isDeviceRoute(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  return DEVICE_ROUTES.some((route) => route.method === upper && route.pattern.test(pathname));
}

/**
 * 三角色矩阵（集中一处，避免每个路由各写一份）：
 * - 登录 / 刷新：公开；
 * - 设备注册：设备码；心跳、取指令、回执走 /device 长连接，不经 HTTP；
 * - 审计查询、设备码库：admin；
 * - 其余读写：GET 需 viewer，写操作需 operator；admin 自动满足。
 */
export function requiredPolicy(method: string, pathname: string): Policy {
  if (pathname === "/api/auth/login" || pathname === "/api/auth/refresh") return "public";
  if (isDeviceRoute(method, pathname)) return "device";
  if (!pathname.startsWith("/api/")) return "public";
  if (pathname === "/api/audit") return "admin";
  // 设备码是设备钥匙：登记、查看与吊销只归管理员
  if (pathname === "/api/device-codes" || pathname.startsWith("/api/device-codes/")) {
    return "admin";
  }
  // 账号开设、停用、改密与删除都只归管理员
  if (pathname === "/api/users" || pathname.startsWith("/api/users/")) return "admin";
  if (PREVIEW_ROUTES.some((pattern) => pattern.test(pathname))) return "viewer";
  return WRITE_METHODS.has(method.toUpperCase()) ? "operator" : "viewer";
}

/** 未认证 401，角色不足 403；错误由统一响应层渲染 */
export function enforcePolicy(policy: Policy, actor: AuthUser | null): void {
  if (policy === "public") return;
  if (policy === "device") {
    throw new HttpError("INTERNAL", "设备接口由设备码鉴权，不进入角色矩阵");
  }
  if (actor === null) throw new HttpError("UNAUTHORIZED");
  if (!satisfies(actor.role, policy)) {
    throw new HttpError("FORBIDDEN", `需要 ${policy} 及以上角色`, {
      required_role: policy,
      current_role: actor.role,
    });
  }
}
