-- T10 信令与协商：预览会话
-- 只增不改：0001–0005 保持不变。
-- 说明：媒体流本身不经过管理服务，本表只记录协商过程（offer/answer 与生命周期），
--       便于鉴权、审计、并发上限与超时清理。

CREATE TABLE preview_session (
  preview_id  TEXT PRIMARY KEY,
  device_id   TEXT NOT NULL REFERENCES device (device_id) ON DELETE CASCADE,
  -- 可选：关联到具体作业会话，便于回溯“这次预览是在哪次作业里发起的”
  session_id  TEXT,
  state       TEXT NOT NULL CHECK (state IN ('offering', 'active', 'closed', 'failed')),
  -- 发起方标识（浏览器 UA 摘要或前端自报），仅用于排障
  peer        TEXT,
  offer_sdp   TEXT NOT NULL,
  answer_sdp  TEXT,
  -- 失败原因：device_offline / media_gateway_unconfigured / negotiation_failed / expired
  failure     TEXT,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  closed_at   TEXT
);

CREATE INDEX idx_preview_device_state ON preview_session (device_id, state);
CREATE INDEX idx_preview_expires ON preview_session (state, expires_at);
