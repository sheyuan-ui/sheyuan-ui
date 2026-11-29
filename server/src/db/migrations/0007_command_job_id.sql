/* 指令关联任务：设备取指令时据此带出任务快照。
   可空——snapshot / sync_time / reboot 不属于任何任务。 */

ALTER TABLE command ADD COLUMN job_id TEXT REFERENCES job (job_id) ON DELETE SET NULL;

CREATE INDEX idx_command_job ON command (job_id);
