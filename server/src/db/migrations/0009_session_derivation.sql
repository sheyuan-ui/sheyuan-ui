/* 会话起止由指令回执、心跳与离线宽限派生：
   记录起点/终点来源和关联指令，便于追溯“这条会话是谁、因何开始或结束”。
   start_origin：command=start_job 回执，heartbeat=设备心跳自报运行态，manual=人工建会话
   end_origin：command=end_job 回执，heartbeat=心跳回到 idle，
              offline=离线超过宽限，manual=人工结束
   历史会话（含演示数据）这两列为 NULL。 */

ALTER TABLE session ADD COLUMN start_origin TEXT
  CHECK (start_origin IN ('command', 'heartbeat', 'manual'));

ALTER TABLE session ADD COLUMN end_origin TEXT
  CHECK (end_origin IN ('command', 'heartbeat', 'offline', 'manual'));

ALTER TABLE session ADD COLUMN start_command_id TEXT
  REFERENCES command (command_id) ON DELETE SET NULL;

ALTER TABLE session ADD COLUMN end_command_id TEXT
  REFERENCES command (command_id) ON DELETE SET NULL;

/* 同一台设备在同一时刻只能有一个进行中的会话，避免重复回执或心跳重复建会话。 */
CREATE UNIQUE INDEX idx_session_active_device
  ON session (device_id) WHERE status = 'active';

/* 指令记录下发人；派生会话时用作 operator_id。设备侧发起的指令为 NULL。 */
ALTER TABLE command ADD COLUMN issued_by TEXT;
