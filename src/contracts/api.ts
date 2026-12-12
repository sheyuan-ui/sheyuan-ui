/**
 * T02 接口路径清单
 * 浏览器只调用管理服务，不向整个网段广播；设备细节由管理服务代理。
 */

export const API = {
  /* 设备与配对 */
  devices: "/api/devices",
  device: (id: string) => `/api/devices/${id}`,
  deviceStatus: (id: string) => `/api/devices/${id}/status`,
  deviceSessions: (id: string) => `/api/devices/${id}/sessions`,
  /** 设备侧：注册（X-Device-Code 鉴权，不走用户角色） */
  deviceRegister: "/api/devices/register",
  /** 设备侧：心跳上报 */
  deviceHeartbeat: (id: string) => `/api/devices/${id}/heartbeat`,
  deviceCodes: "/api/device-codes",
  deviceCode: (code: string) => `/api/device-codes/${encodeURIComponent(code)}`,
  pair: "/api/devices/pair",
  previewOffer: (deviceId: string) => `/api/devices/${deviceId}/preview/offer`,
  /** 预览会话查询与关闭（T10） */
  preview: (id: string) => `/api/previews/${id}`,

  /* 任务与附件 */
  jobs: "/api/jobs",
  job: (id: string) => `/api/jobs/${id}`,
  jobAttachments: (id: string) => `/api/jobs/${id}/attachments`,

  /* 会话与事件 */
  sessions: "/api/sessions",
  session: (id: string) => `/api/sessions/${id}`,
  sessionEvents: (id: string) => `/api/sessions/${id}/events`,
  events: "/api/events",
  eventReview: (id: string) => `/api/events/${id}/review`,

  /* 指令 */
  commands: "/api/commands",
  command: (id: string) => `/api/commands/${id}`,
  /** 设备侧：长轮询领取待执行指令（X-Device-Code 鉴权），wait 为等待秒数 */
  deviceCommands: (id: string) => `/api/devices/${id}/commands`,

  /* 上传 */
  uploads: "/api/uploads",
  upload: (id: string) => `/api/uploads/${id}`,
  uploadContent: (id: string) => `/api/uploads/${id}/content`,
  uploadChunks: (id: string) => `/api/uploads/${id}/chunks`,
  uploadComplete: (id: string) => `/api/uploads/${id}/complete`,
} as const;

/** WebSocket 订阅主题，由管理服务推送 */
export const WS_TOPICS = {
  algorithmFrame: "algorithm.frame",
  deviceStatus: "device.status",
  deviceEvents: "device.events",
  commandResult: "command.result",
  uploadProgress: "upload.progress",
} as const;

/** WebSocket 路径（T10）：/ws 单向推送事件，/ws/signal 双向信令 */
export const WS_PATHS = {
  events: "/ws",
  signal: "/ws/signal",
} as const;

/** 写接口必须携带的幂等头；重试不得产生重复任务或重复指令 */
export const HEADERS = {
  idempotencyKey: "Idempotency-Key",
  requestId: "X-Request-Id",
  auth: "Authorization",
} as const;
