import {
  API,
  WS_TOPICS,
} from "../../contracts/api.ts";
import { nowIso } from "../../db/time.ts";
import { deriveDeviceState } from "../../device/state.ts";
import type { Repositories } from "../../repos/index.ts";
import { readJsonBody } from "../body.ts";
import type { DeviceSummary } from "../dto.ts";
import { HttpError } from "../http-errors.ts";
import { requestFingerprint, withIdempotency } from "../idempotency.ts";
import { deviceHasActiveTask } from "../session-derive.ts";
import { queryInt } from "../query.ts";
import type { Router } from "../router.ts";
import { asObject, nullableStr, str } from "../validate.ts";

function summaries(repos: Repositories, now: string = nowIso()): DeviceSummary[] {
  const statuses = new Map(repos.devices.listStatuses().map((status) => [status.device_id, status]));
  return repos.devices.listDevices().map((device) => {
    const status = statuses.get(device.device_id) ?? null;
    return {
      device_id: device.device_id,
      alias: device.alias,
      pair_status: device.pair_status,
      status,
      runtime: deriveDeviceState({
        status,
        presence: repos.presence.get(device.device_id),
        taskActive: deviceHasActiveTask(repos, device.device_id),
        now,
      }),
    };
  });
}

/** 设备码是钥匙：码必须已绑定到路径/指令归属的设备 */
export function registerDeviceRoutes(router: Router): void {
  router.add("GET", API.devices, (ctx) => ({
    status: 200,
    data: summaries(ctx.repos),
  }));

  router.add("GET", API.device(":id"), (ctx) => {
    const deviceId = ctx.params.id as string;
    const device = summaries(ctx.repos).find((item) => item.device_id === deviceId);
    if (!device) throw new HttpError("NOT_FOUND", `设备不存在：${deviceId}`);
    return { status: 200, data: device };
  });

  router.add("GET", API.deviceStatus(":id"), (ctx) => {
    const deviceId = ctx.params.id as string;
    if (!ctx.repos.devices.getDevice(deviceId)) {
      throw new HttpError("NOT_FOUND", `设备不存在：${deviceId}`);
    }
    const status = ctx.repos.devices.getStatus(deviceId);
    if (!status) throw new HttpError("NOT_FOUND", `设备尚未上报状态：${deviceId}`);
    return { status: 200, data: status };
  });

  router.add("GET", API.deviceSessions(":id"), (ctx) => {
    const deviceId = ctx.params.id as string;
    if (!ctx.repos.devices.getDevice(deviceId)) {
      throw new HttpError("NOT_FOUND", `设备不存在：${deviceId}`);
    }
    const limit = queryInt(ctx.url, "limit", { min: 1, max: 200 }) ?? 50;
    return { status: 200, data: ctx.repos.sessions.listByDevice(deviceId, limit) };
  });

  /* -------- 设备侧：注册与心跳（设备码鉴权，不走人账号角色矩阵） -------- */

  router.add("POST", API.deviceRegister, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const input = asObject(body.value);
    const deviceId = str(input, "device_id");
    const code = ctx.device;
    if (!code) throw new HttpError("INTERNAL", "设备注册缺少设备码鉴权结果");
    // 码已绑到别的设备：设备号与码不符，拒绝注册
    if (code.deviceId !== null && code.deviceId !== deviceId) {
      throw new HttpError("FORBIDDEN", "设备码已绑定其他设备");
    }
    const before = ctx.repos.devices.getDevice(deviceId);
    const existed = before !== null;

    const device = ctx.repos.devices.register(deviceId, {
      alias: nullableStr(input, "alias"),
      model: str(input, "model"),
      firmwareVersion: str(input, "firmware_version"),
    });
    // 注册即配对：码合法且未绑定时绑定到上报的设备号
    const paired = ctx.repos.devices.pairByDeviceCode(code.code, deviceId);
    if (!paired.ok) {
      throw new HttpError(
        paired.reason === "mismatch" ? "FORBIDDEN" : "INTERNAL",
        "设备码与设备不匹配",
        { reason: paired.reason },
      );
    }
    const pairedDevice = ctx.repos.devices.getDevice(deviceId) ?? device;
    const { presence, cameOnline } = ctx.repos.presence.markSeen(deviceId);
    if (cameOnline) {
      const runtime = deriveDeviceState({
        status: ctx.repos.devices.getStatus(deviceId),
        presence,
        taskActive: deviceHasActiveTask(ctx.repos, deviceId),
      });
      ctx.hub.publish(WS_TOPICS.deviceStatus, {
        device_id: deviceId,
        online: true,
        last_seen: presence.last_seen,
        state: runtime.state,
        state_reason: runtime.reason,
      });
    }
    ctx.repos.audit.append({
      actor_id: null,
      actor_role: null,
      action: "device.register",
      target_type: "device",
      target_id: deviceId,
    });
    if (before?.pair_status !== "paired") {
      ctx.repos.audit.append({
        actor_id: null,
        actor_role: null,
        action: "device.pair",
        target_type: "device",
        target_id: deviceId,
      });
    }

    return {
      status: existed ? 200 : 201,
      data: {
        device_id: pairedDevice.device_id,
        alias: pairedDevice.alias,
        pair_status: pairedDevice.pair_status,
        model: pairedDevice.model,
        firmware_version: pairedDevice.firmware_version,
        server_time: nowIso(),
        heartbeat_interval_ms: ctx.devicePolicy.heartbeatIntervalMs,
        offline_timeout_ms: ctx.devicePolicy.offlineTimeoutMs,
      },
    };
  });

  router.add("POST", API.pair, async (ctx) => {
    const body = await readJsonBody(ctx.req);
    return withIdempotency(ctx, "devices.pair", requestFingerprint(body.raw), () => {
      const input = asObject(body.value);
      const deviceCode = str(input, "device_code");
      const deviceId = input.device_id === undefined ? null : str(input, "device_id");
      const ipAddress = nullableStr(input, "ip_address");
      const result = ctx.repos.devices.pairByDeviceCode(deviceCode, deviceId, ipAddress);

      if (!result.ok) {
        if (result.reason === "not_found") {
          throw new HttpError("NOT_FOUND", "设备码不在库中", { reason: result.reason });
        }
        if (result.reason === "unbound") {
          throw new HttpError("INVALID_ARGUMENT", "设备码未绑定设备，无法配对", {
            reason: result.reason,
          });
        }
        if (result.reason === "device_not_found") {
          throw new HttpError("NOT_FOUND", "设备尚未注册", { reason: result.reason });
        }
        throw new HttpError("CONFLICT", "设备码与设备不匹配", { reason: result.reason });
      }

      ctx.repos.audit.append({
        actor_id: ctx.auth?.user_id ?? null,
        actor_role: ctx.auth?.role ?? null,
        action: "device.pair",
        target_type: "device",
        target_id: result.device_id,
      });

      return {
        status: 200,
        data: {
          device_id: result.device_id,
          pair_status: "paired",
          device_code: result.device_code,
        },
      };
    });
  });

  router.add("POST", API.previewOffer(":id"), (ctx) => {
    ctx.req.resume();
    throw new HttpError(
      "DEVICE_UNREACHABLE",
      "预览转发通道未接入（WEB-03/06），当前无法协商 WebRTC",
    );
  });
}