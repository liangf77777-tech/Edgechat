-- 成员在线状态：只记录"最近一次已认证活动"的时间，在线与否按时间窗口推算。
-- 该字段仅在管理端接口（/api/admin/users）返回，普通用户拿不到。
ALTER TABLE users ADD COLUMN last_seen_at TEXT;

CREATE INDEX IF NOT EXISTS idx_users_last_seen
  ON users(last_seen_at);
