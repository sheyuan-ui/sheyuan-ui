/* 设备侧必要信号（计算板 / 电源通路 / 存储挂载 / 状态灯 / 小屏）。
   旧设备不传，或设备按《设备接口必要定义》传 -10000 哨兵时，统一存 NULL。 */

ALTER TABLE device_status ADD COLUMN board_mem_available_mb INTEGER
  CHECK (board_mem_available_mb IS NULL OR board_mem_available_mb >= 0);
ALTER TABLE device_status ADD COLUMN board_cpu_load_pct REAL
  CHECK (board_cpu_load_pct IS NULL OR (board_cpu_load_pct >= 0 AND board_cpu_load_pct <= 100));
ALTER TABLE device_status ADD COLUMN board_platform TEXT;

ALTER TABLE device_status ADD COLUMN power_last_session_closed INTEGER
  CHECK (power_last_session_closed IS NULL OR power_last_session_closed IN (0, 1));

ALTER TABLE device_status ADD COLUMN storage_mounted INTEGER
  CHECK (storage_mounted IS NULL OR storage_mounted IN (0, 1));
ALTER TABLE device_status ADD COLUMN storage_readonly INTEGER
  CHECK (storage_readonly IS NULL OR storage_readonly IN (0, 1));

ALTER TABLE device_status ADD COLUMN lamp_send_ok INTEGER
  CHECK (lamp_send_ok IS NULL OR lamp_send_ok IN (0, 1));
ALTER TABLE device_status ADD COLUMN lamp_last_code TEXT;
ALTER TABLE device_status ADD COLUMN lamp_effect TEXT;
ALTER TABLE device_status ADD COLUMN lamp_seq INTEGER
  CHECK (lamp_seq IS NULL OR lamp_seq >= 0);
ALTER TABLE device_status ADD COLUMN lamp_lit INTEGER
  CHECK (lamp_lit IS NULL OR lamp_lit IN (0, 1));
ALTER TABLE device_status ADD COLUMN lamp_color TEXT;

ALTER TABLE device_status ADD COLUMN screen_heartbeat_ok INTEGER
  CHECK (screen_heartbeat_ok IS NULL OR screen_heartbeat_ok IN (0, 1));
ALTER TABLE device_status ADD COLUMN screen_last_ack_age_ms INTEGER
  CHECK (screen_last_ack_age_ms IS NULL OR screen_last_ack_age_ms >= 0);
ALTER TABLE device_status ADD COLUMN screen_hb_missed INTEGER
  CHECK (screen_hb_missed IS NULL OR screen_hb_missed >= 0);
