import type { DeviceStatus, DeviceTaskState } from "../contracts/types.ts";
import type { Db } from "../db/open.ts";
import { ConflictError, NotFoundError, ValidationError } from "../db/errors.ts";
import { nowIso, toIso } from "../db/time.ts";
import { withTransaction } from "../db/transaction.ts";

export type PairStatus = "unpaired" | "paired" | "revoked";

export interface DeviceRecord {
  device_id: string;
  alias: string | null;
  pair_status: PairStatus;
  ip_address: string | null;
  /** 注册时上报的设备档案；未注册过为 null */
  model: string | null;
  firmware_version: string | null;
  created_at: string;
  updated_at: string;
}

export type PairByCodeResult = { ok: true; device_id: string; device_code: string }
  | { ok: false; reason: "not_found" | "unbound" | "mismatch" | "device_not_found" };

/** 设备码库条目：code 是设备唯一身份证，device_id 在配对时绑定 */
export interface DeviceCodeRecord {
  code: string;
  device_id: string | null;
  /** 绑定设备的配对状态；未绑定为 null */
  pair_status: PairStatus | null;
  created_at: string;
  paired_at: string | null;
}

interface DeviceCodeRow {
  code: string;
  device_id: string | null;
  pair_status: PairStatus | null;
  created_at: string;
  paired_at: string | null;
}

interface DeviceRow {
  device_id: string;
  alias: string | null;
  pair_status: PairStatus;
  ip_address: string | null;
  model: string | null;
  firmware_version: string | null;
  created_at: string;
  updated_at: string;
}

interface StatusRow {
  device_id: string;
  model: string;
  firmware_version: string;
  battery_pct: number | null;
  wifi_connected: number;
  wifi_ssid: string | null;
  wifi_rssi_dbm: number | null;
  hub_reachable: number;
  cloud_reachable: number;
  task_state: DeviceTaskState;
  faults: string | null;
  storage_free_bytes: number;
  storage_total_bytes: number | null;
  board_mem_available_mb: number | null;
  board_cpu_load_pct: number | null;
  board_platform: string | null;
  power_last_session_closed: number | null;
  storage_mounted: number | null;
  storage_readonly: number | null;
  lamp_send_ok: number | null;
  lamp_last_code: string | null;
  lamp_effect: string | null;
  lamp_seq: number | null;
  lamp_lit: number | null;
  lamp_color: string | null;
  screen_heartbeat_ok: number | null;
  screen_last_ack_age_ms: number | null;
  screen_hb_missed: number | null;
  camera_node_map: string | null;
  camera_opened_left: number | null;
  camera_opened_right: number | null;
  camera_frame_ts_mono_ns: string | null;
  camera_ts_source: string | null;
  power_normal_off: number | null;
  power_force_off: number | null;
  audio_path_ok: number | null;
  audio_last_play_ok: number | null;
  audio_last_play_code: string | null;
  audio_hp_plugged: number | null;
  network_provision_state: string | null;
  last_seen: string;
  state_version: number;
  task_state_version: number;
}

function toDevice(row: DeviceRow): DeviceRecord {
  return {
    device_id: row.device_id,
    alias: row.alias,
    pair_status: row.pair_status,
    ip_address: row.ip_address,
    model: row.model,
    firmware_version: row.firmware_version,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toStatus(row: StatusRow): DeviceStatus {
  return {
    device_id: row.device_id,
    model: row.model,
    firmware_version: row.firmware_version,
    battery_pct: row.battery_pct,
    wifi: {
      connected: row.wifi_connected === 1,
      ssid: row.wifi_ssid,
      rssi_dbm: row.wifi_rssi_dbm,
    },
    hub_reachable: row.hub_reachable === 1,
    cloud_reachable: row.cloud_reachable === 1,
    task_state: row.task_state,
    faults: row.faults === null ? null : (JSON.parse(row.faults) as string[]),
    storage_free_bytes: row.storage_free_bytes,
    storage_total_bytes: row.storage_total_bytes,
    board_mem_available_mb: row.board_mem_available_mb,
    board_cpu_load_pct: row.board_cpu_load_pct,
    board_platform: row.board_platform,
    power_last_session_closed: toNullableBool(row.power_last_session_closed),
    storage_mounted: toNullableBool(row.storage_mounted),
    storage_readonly: toNullableBool(row.storage_readonly),
    lamp_send_ok: toNullableBool(row.lamp_send_ok),
    lamp_last_code: row.lamp_last_code,
    lamp_effect: row.lamp_effect,
    lamp_seq: row.lamp_seq,
    lamp_lit: toNullableBool(row.lamp_lit),
    lamp_color: row.lamp_color,
    screen_heartbeat_ok: toNullableBool(row.screen_heartbeat_ok),
    screen_last_ack_age_ms: row.screen_last_ack_age_ms,
    screen_hb_missed: row.screen_hb_missed,
    camera_node_map: row.camera_node_map,
    camera_opened_left: toNullableBool(row.camera_opened_left),
    camera_opened_right: toNullableBool(row.camera_opened_right),
    camera_frame_ts_mono_ns: row.camera_frame_ts_mono_ns,
    camera_ts_source: row.camera_ts_source,
    power_normal_off: toNullableBool(row.power_normal_off),
    power_force_off: toNullableBool(row.power_force_off),
    audio_path_ok: toNullableBool(row.audio_path_ok),
    audio_last_play_ok: toNullableBool(row.audio_last_play_ok),
    audio_last_play_code: row.audio_last_play_code,
    audio_hp_plugged: toNullableBool(row.audio_hp_plugged),
    network_provision_state: row.network_provision_state,
    last_seen: row.last_seen,
    state_version: row.state_version,
    task_state_version: row.task_state_version,
  };
}

function toNullableBool(value: number | null): boolean | null {
  return value === null ? null : value === 1;
}

function fromNullableBool(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

export class DeviceRepository {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** 心跳可自动注册未配对设备；已存在的设备不改别名与配对状态。 */
  register(
    deviceId: string,
    options: {
      alias?: string | null;
      ipAddress?: string | null;
      model?: string | null;
      firmwareVersion?: string | null;
    } = {},
  ): DeviceRecord {
    if (!deviceId) throw new ValidationError("device_id 不能为空");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO device (device_id, alias, pair_status, ip_address, model, firmware_version, created_at, updated_at)
         VALUES (?, ?, 'unpaired', ?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET
           alias = COALESCE(device.alias, excluded.alias),
           ip_address = COALESCE(excluded.ip_address, device.ip_address),
           model = COALESCE(excluded.model, device.model),
           firmware_version = COALESCE(excluded.firmware_version, device.firmware_version),
           updated_at = excluded.updated_at`,
      )
      .run(
        deviceId,
        options.alias ?? null,
        options.ipAddress ?? null,
        options.model ?? null,
        options.firmwareVersion ?? null,
        now,
        now,
      );
    const device = this.getDevice(deviceId);
    if (!device) throw new NotFoundError("设备", deviceId);
    return device;
  }

  getDevice(deviceId: string): DeviceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM device WHERE device_id = ?")
      .get(deviceId) as unknown as DeviceRow | undefined;
    return row ? toDevice(row) : null;
  }

  listDevices(): DeviceRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM device ORDER BY created_at, device_id")
      .all() as unknown as DeviceRow[];
    return rows.map(toDevice);
  }

  setPairStatus(deviceId: string, status: PairStatus, ipAddress: string | null = null): DeviceRecord {
    const now = nowIso();
    const changes = this.db
      .prepare(
        `UPDATE device
         SET pair_status = ?, ip_address = COALESCE(?, ip_address), updated_at = ?
         WHERE device_id = ?`,
      )
      .run(status, ipAddress, now, deviceId).changes;
    if (Number(changes) === 0) throw new NotFoundError("设备", deviceId);
    const device = this.getDevice(deviceId);
    if (!device) throw new NotFoundError("设备", deviceId);
    return device;
  }

  setAlias(deviceId: string, alias: string | null): DeviceRecord {
    const changes = this.db
      .prepare("UPDATE device SET alias = ?, updated_at = ? WHERE device_id = ?")
      .run(alias, nowIso(), deviceId).changes;
    if (Number(changes) === 0) throw new NotFoundError("设备", deviceId);
    const device = this.getDevice(deviceId);
    if (!device) throw new NotFoundError("设备", deviceId);
    return device;
  }

  /**
   * 写入设备最新状态。state_version 更小的上报视为陈旧数据丢弃，返回 false。
   * 未注册设备（新头盔）自动登记为待配对。
   */
  upsertStatus(status: DeviceStatus, receivedAt: string = nowIso()): boolean {
    if (!status.device_id) throw new ValidationError("device_id 不能为空");
    const now = toIso(receivedAt);

    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO device (device_id, created_at, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (device_id) DO NOTHING`,
        )
        .run(status.device_id, now, now);

      const changes = this.db
        .prepare(
          `INSERT INTO device_status (
             device_id, model, firmware_version, battery_pct,
             wifi_connected, wifi_ssid, wifi_rssi_dbm,
             hub_reachable, cloud_reachable, task_state, faults,
             storage_free_bytes, storage_total_bytes,
             board_mem_available_mb, board_cpu_load_pct, board_platform,
             power_last_session_closed, storage_mounted, storage_readonly,
             lamp_send_ok, lamp_last_code, lamp_effect, lamp_seq, lamp_lit, lamp_color,
             screen_heartbeat_ok, screen_last_ack_age_ms, screen_hb_missed,
             camera_node_map, camera_opened_left, camera_opened_right,
             camera_frame_ts_mono_ns, camera_ts_source,
             power_normal_off, power_force_off,
             audio_path_ok, audio_last_play_ok, audio_last_play_code, audio_hp_plugged,
             network_provision_state,
             last_seen, state_version, task_state_version, received_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (device_id) DO UPDATE SET
             model = excluded.model,
             firmware_version = excluded.firmware_version,
             battery_pct = excluded.battery_pct,
             wifi_connected = excluded.wifi_connected,
             wifi_ssid = excluded.wifi_ssid,
             wifi_rssi_dbm = excluded.wifi_rssi_dbm,
             hub_reachable = excluded.hub_reachable,
             cloud_reachable = excluded.cloud_reachable,
             task_state = excluded.task_state,
             faults = excluded.faults,
             storage_free_bytes = excluded.storage_free_bytes,
             storage_total_bytes = excluded.storage_total_bytes,
             board_mem_available_mb = excluded.board_mem_available_mb,
             board_cpu_load_pct = excluded.board_cpu_load_pct,
             board_platform = excluded.board_platform,
             power_last_session_closed = excluded.power_last_session_closed,
             storage_mounted = excluded.storage_mounted,
             storage_readonly = excluded.storage_readonly,
             lamp_send_ok = excluded.lamp_send_ok,
             lamp_last_code = excluded.lamp_last_code,
             lamp_effect = excluded.lamp_effect,
             lamp_seq = excluded.lamp_seq,
             lamp_lit = excluded.lamp_lit,
             lamp_color = excluded.lamp_color,
             screen_heartbeat_ok = excluded.screen_heartbeat_ok,
             screen_last_ack_age_ms = excluded.screen_last_ack_age_ms,
             screen_hb_missed = excluded.screen_hb_missed,
             camera_node_map = excluded.camera_node_map,
             camera_opened_left = excluded.camera_opened_left,
             camera_opened_right = excluded.camera_opened_right,
             camera_frame_ts_mono_ns = excluded.camera_frame_ts_mono_ns,
             camera_ts_source = excluded.camera_ts_source,
             power_normal_off = excluded.power_normal_off,
             power_force_off = excluded.power_force_off,
             audio_path_ok = excluded.audio_path_ok,
             audio_last_play_ok = excluded.audio_last_play_ok,
             audio_last_play_code = excluded.audio_last_play_code,
             audio_hp_plugged = excluded.audio_hp_plugged,
             network_provision_state = excluded.network_provision_state,
             last_seen = excluded.last_seen,
             state_version = excluded.state_version,
             task_state_version = MAX(excluded.task_state_version, device_status.task_state_version),
             received_at = excluded.received_at
           WHERE excluded.state_version >= device_status.state_version`,
        )
        .run(
          status.device_id,
          status.model,
          status.firmware_version,
          status.battery_pct,
          status.wifi.connected ? 1 : 0,
          status.wifi.ssid,
          status.wifi.rssi_dbm,
          status.hub_reachable ? 1 : 0,
          status.cloud_reachable ? 1 : 0,
          status.task_state,
          status.faults === null ? null : JSON.stringify(status.faults),
          status.storage_free_bytes,
          status.storage_total_bytes,
          status.board_mem_available_mb,
          status.board_cpu_load_pct,
          status.board_platform,
          fromNullableBool(status.power_last_session_closed),
          fromNullableBool(status.storage_mounted),
          fromNullableBool(status.storage_readonly),
          fromNullableBool(status.lamp_send_ok),
          status.lamp_last_code,
          status.lamp_effect,
          status.lamp_seq,
          fromNullableBool(status.lamp_lit),
          status.lamp_color,
          fromNullableBool(status.screen_heartbeat_ok),
          status.screen_last_ack_age_ms,
          status.screen_hb_missed,
          status.camera_node_map,
          fromNullableBool(status.camera_opened_left),
          fromNullableBool(status.camera_opened_right),
          status.camera_frame_ts_mono_ns,
          status.camera_ts_source,
          fromNullableBool(status.power_normal_off),
          fromNullableBool(status.power_force_off),
          fromNullableBool(status.audio_path_ok),
          fromNullableBool(status.audio_last_play_ok),
          status.audio_last_play_code,
          fromNullableBool(status.audio_hp_plugged),
          status.network_provision_state,
          toIso(status.last_seen),
          status.state_version,
          status.task_state_version,
          now,
        ).changes;

      return Number(changes) > 0;
    });
  }

  getStatus(deviceId: string): DeviceStatus | null {
    const row = this.db
      .prepare("SELECT * FROM device_status WHERE device_id = ?")
      .get(deviceId) as unknown as StatusRow | undefined;
    return row ? toStatus(row) : null;
  }

  /** 按最近上报排序，供设备总览；没有状态上报的设备不出现。 */
  listStatuses(): DeviceStatus[] {
    const rows = this.db
      .prepare("SELECT * FROM device_status ORDER BY last_seen DESC, device_id")
      .all() as unknown as StatusRow[];
    return rows.map(toStatus);
  }

  /* ---------------- 设备码库 ---------------- */

  listDeviceCodes(): DeviceCodeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT c.code, c.device_id, d.pair_status, c.created_at, c.paired_at
         FROM device_code c
         LEFT JOIN device d ON d.device_id = c.device_id
         ORDER BY c.created_at, c.code`,
      )
      .all() as unknown as DeviceCodeRow[];
    return rows.map(toDeviceCode);
  }

  /** 登记设备码；只登记白名单，绑定设备在配对时完成。 */
  registerDeviceCode(
    code: string,
    deviceId: string | null = null,
    createdAt: string = nowIso(),
  ): DeviceCodeRecord {
    const normalized = normalizeDeviceCode(code);
    const now = toIso(createdAt);
    if (this.db.prepare("SELECT 1 AS ok FROM device_code WHERE code = ?").get(normalized)) {
      throw new ConflictError(`设备码已在库中：${normalized}`);
    }
    if (deviceId !== null && this.getDevice(deviceId) === null) {
      throw new NotFoundError("设备", deviceId);
    }
    this.db
      .prepare("INSERT INTO device_code (code, device_id, created_at) VALUES (?, ?, ?)")
      .run(normalized, deviceId, now);
    const record = this.listDeviceCodes().find((item) => item.code === normalized);
    if (!record) throw new NotFoundError("设备码", normalized);
    return record;
  }

  /** 移除设备码；已绑定的设备同步断开配对。 */
  removeDeviceCode(code: string): { code: string; device_id: string | null } | null {
    const normalized = normalizeDeviceCode(code);
    return withTransaction(this.db, () => {
      const row = this.db
        .prepare("SELECT code, device_id FROM device_code WHERE code = ?")
        .get(normalized) as unknown as
        | { code: string; device_id: string | null }
        | undefined;
      if (!row) return null;
      this.db.prepare("DELETE FROM device_code WHERE code = ?").run(normalized);
      if (row.device_id !== null) {
        this.db
          .prepare("UPDATE device SET pair_status = 'unpaired', updated_at = ? WHERE device_id = ?")
          .run(nowIso(), row.device_id);
      }
      return { code: row.code, device_id: row.device_id };
    });
  }

  /** 设备鉴权：按码取库内条目；未登记返回 null。 */
  findDeviceCode(code: string): { code: string; device_id: string | null } | null {
    const normalized = normalizeDeviceCode(code);
    const row = this.db
      .prepare("SELECT code, device_id FROM device_code WHERE code = ?")
      .get(normalized) as unknown as
      | { code: string; device_id: string | null }
      | undefined;
    return row ?? null;
  }

  /**
   * 设备注册时按码配对：码必须在库中；未绑定设备时用注册上报的设备号绑定。
   * 设备码是持久身份，重复注册直接返回成功。
   */
  pairByDeviceCode(
    code: string,
    deviceId: string | null = null,
    ipAddress: string | null = null,
    pairedAt: string = nowIso(),
  ): PairByCodeResult {
    const normalized = normalizeDeviceCode(code);
    const now = toIso(pairedAt);
    return withTransaction(this.db, () => {
      const row = this.db
        .prepare("SELECT code, device_id FROM device_code WHERE code = ?")
        .get(normalized) as unknown as
        | { code: string; device_id: string | null }
        | undefined;
      if (!row) return { ok: false, reason: "not_found" } as const;

      let target = row.device_id;
      if (target === null) {
        if (deviceId === null) return { ok: false, reason: "unbound" } as const;
        if (this.getDevice(deviceId) === null) {
          return { ok: false, reason: "device_not_found" } as const;
        }
        target = deviceId;
      } else if (deviceId !== null && deviceId !== target) {
        return { ok: false, reason: "mismatch" } as const;
      }

      this.db
        .prepare(
          "UPDATE device_code SET device_id = ?, paired_at = COALESCE(paired_at, ?) WHERE code = ?",
        )
        .run(target, now, normalized);
      this.db
        .prepare(
          `UPDATE device
           SET pair_status = 'paired', ip_address = COALESCE(?, ip_address), updated_at = ?
           WHERE device_id = ?`,
        )
        .run(ipAddress, now, target);

      return { ok: true, device_id: target, device_code: normalized } as const;
    });
  }
}

function normalizeDeviceCode(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (normalized.length === 0) throw new ValidationError("设备码不能为空");
  return normalized;
}

function toDeviceCode(row: DeviceCodeRow): DeviceCodeRecord {
  return {
    code: row.code,
    device_id: row.device_id,
    pair_status: row.pair_status,
    created_at: row.created_at,
    paired_at: row.paired_at,
  };
}