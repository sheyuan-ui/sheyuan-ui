/**
 * 路由注册入口：按领域把各组 handler 挂到 Router 上，注册顺序即匹配优先级。
 */
import type { Router } from "../router.ts";
import { registerAuthRoutes } from "./auth.ts";
import { registerCommandRoutes } from "./commands.ts";
import { registerDeviceRoutes } from "./devices.ts";
import { registerEvaluationRoutes } from "./evaluations.ts";
import { registerEventRoutes } from "./events.ts";
import { registerJobRoutes } from "./jobs.ts";
import { registerPreviewRoutes } from "./preview.ts";
import { registerSessionRoutes } from "./sessions.ts";
import { registerUploadRoutes } from "./uploads.ts";

export function registerAllRoutes(router: Router): void {
  registerAuthRoutes(router);
  registerDeviceRoutes(router);
  registerPreviewRoutes(router);
  registerJobRoutes(router);
  registerSessionRoutes(router);
  registerEvaluationRoutes(router);
  registerEventRoutes(router);
  registerCommandRoutes(router);
  registerUploadRoutes(router);
}