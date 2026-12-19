/**
 *  vendored：sheyuan-ui/sheyuan-ui @ 9ea16e1  src/contracts/types.ts
 *  契约唯一来源在上游仓库；此处只读复制，不在本仓库单方面修改字段。
 *
 * T02 数据契约：设备、任务、会话、事件、指令、上传
 * 字段与《总体设计说明 V1.0》§7.7 对齐，前端、管理服务、设备三方共用。
 * 统一 snake_case，便于直接序列化入库与接口传输；时间统一 UTC ISO 8601。
 */

export type ISODateTime = string;
export type DeviceId = string;
export type JobId = string;
export type SessionId = string;
export type EventId = string;
export type CommandId = string;
export type FileId = string;

/* ------------------------------ 设备 ------------------------------ */

/** 设备自身任务态，由设备上报；在线/离线/故障由心跳推导（T07），不写进原始数据 */
export type DeviceTaskState =
  | "idle"
  | "starting"
  | "recording"
  | "paused"
  | "stopping"
  | "error";

export interface WifiStatus {
  connected: boolean;
  ssid: string | null;
  /** dBm，未知为 null */
  rssi_dbm: number | null;
}

export interface DeviceStatus {
  device_id: DeviceId;
  model: string;
  firmware_version: string;
  /** 0–100，未知为 null，不可用 0 代替 */
  battery_pct: number | null;
  wifi: WifiStatus;
  /** 管理服务能否访问到设备 */
  hub_reachable: boolean;
  cloud_reachable: boolean;
  task_state: DeviceTaskState;
  /**
   * 当前故障快照（去重、顺序无关）：
   * 阻断 camera_lost / storage_fail / over_temp；
   * 非阻断 wifi_lost / battery_low。
   * 未知码原样保留；[] = 明确无故障，null = 设备未上报/未知。
   */
  faults: string[] | null;
  storage_free_bytes: number;
  /** 剩余空间所属分区总容量；旧设备不传为 null */
  storage_total_bytes: number | null;
  /** 以下为设备侧必要信号；旧设备不传或传 -10000 哨兵时为 null */
  /** 计算板可用内存（MB） */
  board_mem_available_mb: number | null;
  /** 计算板 CPU 负载（%） */
  board_cpu_load_pct: number | null;
  /** 计算板平台标识 */
  board_platform: string | null;
  /** 上次会话是否正常关闭 */
  power_last_session_closed: boolean | null;
  /** 存储分区是否已挂载 */
  storage_mounted: boolean | null;
  /** 存储分区是否只读 */
  storage_readonly: boolean | null;
  /** 状态灯：驱动发送是否成功 */
  lamp_send_ok: boolean | null;
  /** 状态灯：最近一次下发的灯效码 */
  lamp_last_code: string | null;
  /** 状态灯：当前灯效 */
  lamp_effect: string | null;
  /** 状态灯：下发序号 */
  lamp_seq: number | null;
  /** 状态灯：亮/灭（已下发目标，非物理点亮确认） */
  lamp_lit: boolean | null;
  /** 状态灯：灯色 */
  lamp_color: string | null;
  /** 小屏：最近一次心跳应答是否正常 */
  screen_heartbeat_ok: boolean | null;
  /** 小屏：距上次应答的毫秒数 */
  screen_last_ack_age_ms: number | null;
  /** 小屏：连续未应答次数 */
  screen_hb_missed: number | null;
  /** 相机：设备节点与左右目归属 */
  camera_node_map: string | null;
  /** 相机：左目打开结果 */
  camera_opened_left: boolean | null;
  /** 相机：右目打开结果 */
  camera_opened_right: boolean | null;
  /** 相机：最近一帧时间戳（单调时钟 ns）；超出 JS 安全整数，按字符串原样保存 */
  camera_frame_ts_mono_ns: string | null;
  /** 相机：帧时间戳来源 */
  camera_ts_source: string | null;
  /** 电源：K1 长按 3 s 正常关机状态位 */
  power_normal_off: boolean | null;
  /** 电源：K1 按住 8 s 强制断电状态位（硬件直断，通常取不到） */
  power_force_off: boolean | null;
  /** 播报：通路是否可用 */
  audio_path_ok: boolean | null;
  /** 播报：最近一条播报是否成功 */
  audio_last_play_ok: boolean | null;
  /** 播报：最近一条播报结果码 */
  audio_last_play_code: string | null;
  /** 耳机是否插入 */
  audio_hp_plugged: boolean | null;
  /** 配网状态 */
  network_provision_state: string | null;
  /** 设备上报时刻（UTC），用于离线判定与旧帧标记 */
  last_seen: ISODateTime;
  /** 全量状态版本，每次状态变更 +1；仅用于心跳新旧判定 */
  state_version: number;
  /** 任务状态版本，只在 task_state 变化时 +1；指令下发与回执的前置条件 */
  task_state_version: number;
}

/**
 * 设备四态（T07）：运行中/在线/离线/故障。
 * 由 DeviceStatus + 服务端在场状态实时派生，不入库；
 * 离线优先于故障，避免用过期快照误报故障。
 */
export type DeviceRuntimeState = "running" | "online" | "offline" | "fault";

export type DeviceStateReason =
  | "task_active"
  | "idle"
  | "heartbeat_timeout"
  | "never_seen"
  | "device_error"
  | "hub_unreachable";

export interface DeviceRuntimeView {
  state: DeviceRuntimeState;
  reason: DeviceStateReason;
  online: boolean;
  /** 最后一次收到心跳的时刻（服务端时钟） */
  last_seen: ISODateTime | null;
  /** 本次离线起点；在线为 null */
  offline_since: ISODateTime | null;
  /** 已离线时长（毫秒）；在线或从未上报为 null */
  offline_ms: number | null;
}

/* ------------------------------ 任务 ------------------------------ */

export type Scenario = "broiler" | "layer";

export type JobStatus =
  | "created"
  | "dispatched"
  | "running"
  | "paused"
  | "completed"
  | "cancelled";

export interface GeoPoint {
  lat: number;
  lng: number;
  accuracy_m: number;
  /** 坐标来源；不代表每台头盔的实时位置 */
  source: "ipad_gps" | "manual";
  captured_at: ISODateTime;
}

export interface LocationSnapshot {
  farm_id: string;
  farm_name: string;
  house_id: string;
  house_name: string;
  /** 室内定位失败或未授权时为 null，不阻止创建任务 */
  geo: GeoPoint | null;
}

export interface Job {
  job_id: JobId;
  farm_id: string;
  house_id: string;
  scenario: Scenario;
  batch_id: string;
  owner_name: string;
  /** 创建时固化，后续场区档案变更不影响历史记录 */
  location: LocationSnapshot;
  attachment_ids: FileId[];
  status: JobStatus;
  remark: string | null;
  created_at: ISODateTime;
}

/* ------------------------------ 会话 ------------------------------ */

export type SessionStatus = "active" | "ended" | "aborted";

/** 校时质量；未校时不得声称帧级同步 */
export type ClockQuality = "synced" | "unsynced" | "drift";

export type ScoreStatus = "provisional" | "final" | "unavailable";

export interface SessionScore {
  status: ScoreStatus;
  /** 0–100；数据不足为 null，界面显示 “--”，不默认 100 */
  value: number | null;
  valid_event_count: number;
  /** 规则覆盖率 0–1 */
  coverage: number;
  rule_version: string;
  model_version: string;
  /** 人工复核导致评分变化时递增，另存版本 */
  score_version: number;
}

export interface Session {
  session_id: SessionId;
  job_id: JobId;
  device_id: DeviceId;
  operator_id: string;
  started_at: ISODateTime;
  ended_at: ISODateTime | null;
  status: SessionStatus;
  clock_quality: ClockQuality;
  /** 与 UTC 的偏差（毫秒），未校时为 null */
  clock_offset_ms: number | null;
  score: SessionScore;
}

/* ------------------------------ 评估报告 ------------------------------ */

/** 算法侧计分状态；与 SessionScore.status 语义不同，报告原样保存 */
export type EvaluationScoreStatus = "scoring_not_defined" | "insufficient_data" | "scored";

export type RuleResultOutcome = "compliant" | "noncompliant" | "unknown" | "not_applicable";

export interface RuleResult {
  rule_id: string;
  rule_name: string;
  result: RuleResultOutcome;
  /** 违规发生时间，距本轮开始的秒数；无违规则为 null */
  violation_time_seconds: number | null;
  score: number | null;
  /** 因本条规则被扣除的分值 */
  deducted_points: number | null;
  reason: string;
}

export interface OperationResult {
  operation_id: string;
  /** 距本轮开始的秒数 */
  start_time_seconds: number;
  end_time_seconds: number | null;
  score: number | null;
  rule_results: RuleResult[];
}

/** 算法侧评分输出：一轮作业（会话）一份，按 score_version 留档 */
export interface EvaluationReport {
  task_id: SessionId;
  scene: Scenario;
  total_score: number | null;
  score_status: EvaluationScoreStatus;
  operations: OperationResult[];
  /** 服务端生成：与 session.score 的版本一致 */
  score_version: number;
  received_at: ISODateTime;
}

export type EvaluationReportInput = Omit<EvaluationReport, "score_version" | "received_at">;

/* ------------------------------ 事件 ------------------------------ */

export interface EventTime {
  /** 设备单调时钟，与视频共用；恢复网络后不改写片段内时间轴 */
  device_monotonic_ms: number;
  /** 对应 UTC，仅用于跨设备展示 */
  utc: ISODateTime;
}

export interface EventClip {
  start_ms: number;
  end_ms: number;
}

export type Evaluability = "evaluable" | "low_confidence" | "not_evaluable";

export type ReviewConclusion = "pending" | "confirmed" | "rejected" | "supplemented";

export interface EventReview {
  conclusion: ReviewConclusion;
  reviewer_id: string | null;
  reviewed_at: ISODateTime | null;
  remark: string | null;
}

export interface Event {
  event_id: EventId;
  session_id: SessionId;
  time: EventTime;
  action: string;
  /** 0–1 */
  confidence: number;
  rule_id: string | null;
  evaluability: Evaluability;
  clip: EventClip;
  review: EventReview;
}

/* ------------------------------ 指令 ------------------------------ */

export type CommandAction =
  | "start_job"
  | "pause_job"
  | "resume_job"
  | "end_job"
  | "snapshot"
  | "sync_time"
  | "reboot"
  /** 评分播报：管理服务在评分首次落库后入队，随指令推送带 total_score */
  | "announce_score";

/** 五种结果，超时与拒绝必须可区分，否则界面无法给出正确提示 */
export type CommandOutcome =
  | "accepted"
  | "completed"
  | "rejected"
  | "timeout"
  | "failed";

export interface CommandResult {
  state: CommandOutcome;
  /** 设备返回的错误码，成功为 null */
  code: string | null;
  message: string | null;
  finished_at: ISODateTime | null;
}

export interface Command {
  command_id: CommandId;
  device_id: DeviceId;
  session_id: SessionId | null;
  /** 指令所属任务；snapshot/sync_time/reboot 为 null */
  job_id: JobId | null;
  /** 下发时的全量状态版本，仅作诊断记录，不参与校验 */
  expected_state_version: number;
  /** 下发时的任务状态版本；与设备当前值不一致返回 409，未提供则不校验 */
  expected_task_state_version: number | null;
  action: CommandAction;
  issued_at: ISODateTime;
  expires_at: ISODateTime;
  result: CommandResult;
}

/* ------------------------------ 上传 ------------------------------ */

export type UploadKind =
  | "job_meta"
  | "event_log"
  | "screenshot"
  | "event_clip"
  | "full_recording";

export type UploadStatus =
  | "pending"
  | "uploading"
  | "failed"
  | "verified"
  | "archived";

export interface UploadProgress {
  uploaded_bytes: number;
  chunk_size: number;
  total_chunks: number;
  uploaded_chunks: number;
}

export interface CloudReceipt {
  receipt_id: string;
  verified_at: ISODateTime;
}

export interface Upload {
  file_id: FileId;
  /** 文件持有者：设备或管理服务 */
  owner_id: string;
  job_id: JobId | null;
  session_id: SessionId | null;
  kind: UploadKind;
  /** 原始文件名；设备未上报时为 null */
  file_name: string | null;
  /** MIME 类型，供附件预览判断；未知为 null */
  mime_type: string | null;
  size_bytes: number;
  sha256: string;
  progress: UploadProgress;
  status: UploadStatus;
  /** 校验成功回执；为空不得显示“已归档” */
  cloud_receipt: CloudReceipt | null;
  attempts: number;
  last_error: string | null;
}

/* ------------------------------ 实时预览（T10） ------------------------------ */

/** 预览会话状态：协商中 → 已建立 → 已关闭/失败 */
export type PreviewState = "offering" | "active" | "closed" | "failed";

/** 下发给浏览器的 ICE 配置，与 W3C RTCIceServer 对齐 */
export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** 协商成功应答：答案 SDP 与信令地址，媒体流不经过管理服务 */
export interface PreviewAnswer {
  preview_id: string;
  device_id: DeviceId;
  answer_sdp: string;
  answer_type: "answer";
  ice_servers: IceServerConfig[];
  expires_at: ISODateTime;
  /** 浏览器应连接的 /ws/signal 地址（trickle ICE 与关闭） */
  signal_url: string;
  created_at: ISODateTime;
}

/** 预览会话视图：不含 SDP 正文，供状态查询与关闭返回 */
export interface PreviewView {
  preview_id: string;
  device_id: DeviceId;
  session_id: SessionId | null;
  state: PreviewState;
  created_at: ISODateTime;
  expires_at: ISODateTime;
  closed_at: ISODateTime | null;
  failure: string | null;
}

/* ------------------------------ 通用 ------------------------------ */

export interface PageQuery {
  page: number;
  page_size: number;
}

export interface Page<T> {
  items: T[];
  page: number;
  page_size: number;
  total: number;
}

export interface ApiResponse<T> {
  data: T;
  request_id: string;
}
