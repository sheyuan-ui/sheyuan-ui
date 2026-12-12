/**
 * T10 预览协商接口：POST /api/devices/:id/preview/offer 发起协商，
 * GET/DELETE /api/previews/:id 查询与关闭；设备离线直接拒绝，成功与失败均写审计。
 */
import { API } from "../../contracts/api.ts";
import type { PreviewAnswer, PreviewView } from "../../contracts/types.ts";
import type { PreviewRecord } from "../../repos/previews.ts";
import { deriveDeviceState } from "../../device/state.ts";
import { readJsonBody } from "../body.ts";
import { HttpError } from "../http-errors.ts";
import type { Router } from "../router.ts";
import { asObject, nullableStr, str } from "../validate.ts";

/** SDP 至少要有版本行与媒体行，否则不浪费时间调网关 */
function validateOffer(sdp: string): string {
  const trimmed = sdp.trim();
  if (trimmed.length < 20 || !/^v=\d/m.test(trimmed) || !/^m=/m.test(trimmed)) {
    throw new HttpError("INVALID_ARGUMENT", "offer_sdp 不是合法的 SDP", { sdp: "invalid" });
  }
  return trimmed;
}

function signalUrl(host: string | undefined, secure: boolean): string {
  const scheme = secure ? "wss" : "ws";
  return `${scheme}://${host ?? "localhost:8080"}/ws/signal`;
}

function toView(record: PreviewRecord): PreviewView {
  return {
    preview_id: record.preview_id,
    device_id: record.device_id,
    session_id: record.session_id,
    state: record.state,
    created_at: record.created_at,
    expires_at: record.expires_at,
    closed_at: record.closed_at,
    failure: record.failure,
  };
}

export function registerPreviewRoutes(router: Router): void {
  router.add("POST", API.previewOffer(":id"), async (ctx) => {
    const deviceId = ctx.params.id as string;
    const device = ctx.repos.devices.getDevice(deviceId);
    if (!device) throw new HttpError("NOT_FOUND", `设备不存在：${deviceId}`);

    const body = await readJsonBody(ctx.req);
    const input = asObject(body.value);
    const offerSdp = validateOffer(str(input, "sdp"));
    if (input.type !== undefined && input.type !== "offer") {
      throw new HttpError("INVALID_ARGUMENT", "type 只能为 offer", { type: "offer" });
    }
    const sessionId = nullableStr(input, "session_id");
    const peer = nullableStr(input, "peer");

    // 设备离线时不开协商：否则网关会一直等一条不存在的流
    const presence = ctx.repos.presence.get(deviceId);
    const runtime = deriveDeviceState({ status: ctx.repos.devices.getStatus(deviceId), presence });
    if (presence === null || !presence.online) {
      throw new HttpError("DEVICE_UNREACHABLE", "设备当前不在线，无法发起预览", {
        reason: "device_offline",
        state: runtime.state,
      });
    }

    const preview = ctx.repos.previews.create(
      {
        device_id: deviceId,
        session_id: sessionId,
        peer,
        offer_sdp: offerSdp,
        ttl_ms: ctx.previewTtlMs,
      },
    );

    const secure = (ctx.req.headers["x-forwarded-proto"] ?? "") === "https";
    const signal = signalUrl(ctx.req.headers.host, secure);

    let answer;
    try {
      answer = await ctx.mediaGateway.createAnswer({
        device_id: deviceId,
        preview_id: preview.preview_id,
        offer_sdp: offerSdp,
        signal_url: signal,
      });
    } catch (error) {
      const reason =
        error instanceof HttpError
          ? (error.details?.reason ?? "negotiation_failed")
          : "negotiation_failed";
      const failed = ctx.repos.previews.markFailed(preview.preview_id, reason);
      ctx.repos.audit.append({
        actor_id: ctx.auth?.user_id ?? null,
        actor_role: ctx.auth?.role ?? null,
        action: "preview.offer",
        target_type: "preview",
        target_id: preview.preview_id,
        detail: { device_id: deviceId, result: "failed", reason },
      });
      if (error instanceof HttpError) {
        // details 只读：新建错误补上预览信息，不原地改
        throw new HttpError(error.code, error.message, {
          ...(error.details ?? {}),
          preview_id: preview.preview_id,
          state: failed.state,
        });
      }
      throw new HttpError("DEVICE_UNREACHABLE", "协商失败", {
        reason,
        preview_id: preview.preview_id,
      });
    }

    const active = ctx.repos.previews.markActive(preview.preview_id, answer.answer_sdp);
    ctx.repos.audit.append({
      actor_id: ctx.auth?.user_id ?? null,
      actor_role: ctx.auth?.role ?? null,
      action: "preview.offer",
      target_type: "preview",
      target_id: active.preview_id,
      detail: { device_id: deviceId, result: "active", gateway: ctx.mediaGateway.kind },
    });

    const payload: PreviewAnswer = {
      preview_id: active.preview_id,
      device_id: deviceId,
      answer_sdp: answer.answer_sdp,
      answer_type: "answer",
      ice_servers: answer.ice_servers,
      expires_at: active.expires_at,
      signal_url: signal,
      created_at: active.created_at,
    };
    return { status: 201, data: payload };
  });

  router.add("GET", API.preview(":id"), (ctx) => {
    const previewId = ctx.params.id as string;
    const record = ctx.repos.previews.get(previewId);
    if (!record) throw new HttpError("NOT_FOUND", `预览会话不存在：${previewId}`);
    return { status: 200, data: toView(record) };
  });

  router.add("DELETE", API.preview(":id"), (ctx) => {
    const previewId = ctx.params.id as string;
    const record = ctx.repos.previews.get(previewId);
    if (!record) throw new HttpError("NOT_FOUND", `预览会话不存在：${previewId}`);

    const closed = ctx.repos.previews.close(previewId);
    void ctx.mediaGateway
      .close?.({ device_id: closed.device_id, preview_id: previewId })
      .catch((error: unknown) => {
        ctx.repos.audit.append({
          actor_id: ctx.auth?.user_id ?? null,
          actor_role: ctx.auth?.role ?? null,
          action: "preview.close",
          target_type: "preview",
          target_id: previewId,
          detail: { gateway_error: String(error) },
        });
      });
    ctx.repos.audit.append({
      actor_id: ctx.auth?.user_id ?? null,
      actor_role: ctx.auth?.role ?? null,
      action: "preview.close",
      target_type: "preview",
      target_id: previewId,
      detail: { device_id: closed.device_id },
    });

    return { status: 200, data: toView(closed) };
  });
}
