-- 错题：按 (install_id, incident_id) 去重。只存脱敏后的文本，不存来源 IP。
CREATE TABLE incidents (
  install_id TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  step TEXT NOT NULL,
  error_code TEXT NOT NULL,
  signature TEXT NOT NULL,
  scheme_id TEXT NOT NULL,
  scheme_version TEXT NOT NULL,
  category TEXT NOT NULL,
  resolved INTEGER NOT NULL,
  symptom TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  fix_notes TEXT NOT NULL,
  fix_commands TEXT NOT NULL,
  env TEXT NOT NULL,
  occurrences INTEGER NOT NULL,
  app_version TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (install_id, incident_id)
);
CREATE INDEX incidents_group ON incidents (step, error_code, signature);
CREATE INDEX incidents_last_seen ON incidents (last_seen);

-- 运行摘要：按 (install_id, run_id) 去重。
CREATE TABLE runs (
  install_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  scheme_id TEXT NOT NULL,
  scheme_version TEXT NOT NULL,
  topology TEXT NOT NULL,
  features TEXT NOT NULL,
  roles INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL,
  steps TEXT NOT NULL,
  failed_step TEXT,
  error_code TEXT,
  os_id TEXT,
  os_version TEXT,
  arch TEXT,
  virt TEXT,
  app_version TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (install_id, run_id)
);
CREATE INDEX runs_at ON runs (at);

-- 限流计数：key 是 "<种类>:<匿名 installId>" 或 "<种类>:*"（全局），day 是 UTC 日期。
CREATE TABLE rate (
  key TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, day)
);

-- 公开 manifest（只有一行）
CREATE TABLE manifest (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
