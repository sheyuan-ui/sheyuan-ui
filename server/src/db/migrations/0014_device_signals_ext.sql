/* 设备侧必要信号第二批（相机 / 电源关机位 / 播报 / 配网）。
   旧设备不传，或设备按《设备接口必要定义》传 -10000 哨兵时，统一存 NULL。 */

ALTER TABLE device_status ADD COLUMN camera_node_map TEXT;
ALTER TABLE device_status ADD COLUMN camera_opened_left INTEGER
  CHECK (camera_opened_left IS NULL OR camera_opened_left IN (0, 1));
ALTER TABLE device_status ADD COLUMN camera_opened_right INTEGER
  CHECK (camera_opened_right IS NULL OR camera_opened_right IN (0, 1));
/* 纳秒时间戳超出 JS 安全整数范围，按字符串原样保存 */
ALTER TABLE device_status ADD COLUMN camera_frame_ts_mono_ns TEXT;
ALTER TABLE device_status ADD COLUMN camera_ts_source TEXT;

ALTER TABLE device_status ADD COLUMN power_normal_off INTEGER
  CHECK (power_normal_off IS NULL OR power_normal_off IN (0, 1));
ALTER TABLE device_status ADD COLUMN power_force_off INTEGER
  CHECK (power_force_off IS NULL OR power_force_off IN (0, 1));

ALTER TABLE device_status ADD COLUMN audio_path_ok INTEGER
  CHECK (audio_path_ok IS NULL OR audio_path_ok IN (0, 1));
ALTER TABLE device_status ADD COLUMN audio_last_play_ok INTEGER
  CHECK (audio_last_play_ok IS NULL OR audio_last_play_ok IN (0, 1));
ALTER TABLE device_status ADD COLUMN audio_last_play_code TEXT;
ALTER TABLE device_status ADD COLUMN audio_hp_plugged INTEGER
  CHECK (audio_hp_plugged IS NULL OR audio_hp_plugged IN (0, 1));

ALTER TABLE device_status ADD COLUMN network_provision_state TEXT;
