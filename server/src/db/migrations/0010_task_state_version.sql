/* 任务状态版本与全量状态版本分离：
   state_version 仍随任何状态变化 +1，只用于心跳新旧判定；
   task_state_version 只在 task_state 变化时 +1，指令下发与回执用它做前置条件，
   避免电量、网络等遥测变化导致指令被误拒。
   历史设备未上报 task_state_version，先用 state_version 回填。 */

ALTER TABLE device_status ADD COLUMN task_state_version INTEGER NOT NULL DEFAULT 0;

UPDATE device_status SET task_state_version = state_version;

/* 指令记录下发时的任务状态版本；老指令或未提供时为 NULL，不做版本校验。 */
ALTER TABLE command ADD COLUMN expected_task_state_version INTEGER;
