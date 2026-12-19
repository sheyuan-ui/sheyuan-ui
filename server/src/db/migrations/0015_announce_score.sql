/* 新增第 8 个指令动作 announce_score（评分播报）以及播报分数列 total_score。
   SQLite 不能直接修改 CHECK 约束，按官方步骤重建 command 表：
   迁移器执行迁移时已关闭外键，提交前做 foreign_key_check；
   session.start_command_id / end_command_id 的引用保持原样。
   total_score 仅 announce_score 使用，0～100，可带小数。 */

CREATE TABLE command_new (
  command_id             TEXT PRIMARY KEY,
  device_id              TEXT NOT NULL REFERENCES device (device_id) ON DELETE RESTRICT,
  session_id             TEXT REFERENCES session (session_id) ON DELETE SET NULL,
  job_id                 TEXT REFERENCES job (job_id) ON DELETE SET NULL,
  expected_state_version INTEGER NOT NULL CHECK (expected_state_version >= 0),
  expected_task_state_version INTEGER,
  action                 TEXT NOT NULL
                         CHECK (action IN ('start_job', 'pause_job', 'resume_job', 'end_job',
                                           'snapshot', 'sync_time', 'reboot', 'announce_score')),
  issued_at              TEXT NOT NULL,
  expires_at             TEXT NOT NULL,
  result_state           TEXT NOT NULL
                         CHECK (result_state IN ('accepted', 'completed', 'rejected', 'timeout', 'failed')),
  result_code            TEXT,
  result_message         TEXT,
  finished_at            TEXT,
  issued_by              TEXT,
  created_at             TEXT NOT NULL,
  total_score            REAL CHECK (total_score IS NULL OR (total_score >= 0 AND total_score <= 100)),
  CHECK (expires_at >= issued_at),
  CHECK (action != 'announce_score' OR total_score IS NOT NULL)
);

INSERT INTO command_new (
  command_id, device_id, session_id, job_id, expected_state_version,
  expected_task_state_version, action, issued_at, expires_at,
  result_state, result_code, result_message, finished_at, issued_by, created_at
)
SELECT
  command_id, device_id, session_id, job_id, expected_state_version,
  expected_task_state_version, action, issued_at, expires_at,
  result_state, result_code, result_message, finished_at, issued_by, created_at
FROM command;

DROP TABLE command;
ALTER TABLE command_new RENAME TO command;

CREATE INDEX idx_command_device ON command (device_id, issued_at);
CREATE INDEX idx_command_state ON command (result_state, expires_at);
CREATE INDEX idx_command_job ON command (job_id);
