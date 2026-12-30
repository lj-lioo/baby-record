-- 方案 C · 云端普通日程独立 D1 数据模型（阶段 2 / PR-13）
-- 说明：
-- 1. 与原家庭 E2EE 同步库（sync/worker/migrations/0001_init.sql）完全隔离。
-- 2. 所有核心表按 space_id 隔离；不依赖 SQLite TRIGGER，全部通过 batch() + last_mutation_id + CHECK 闸门保障原子性。
-- 3. Cloudflare D1 远端默认全局强制外键约束，迁移中不切换外键开关。
--    本地 SQLite 测试由 test/support/cloud-agenda-d1.mjs 独立开启外键约束。

CREATE TABLE IF NOT EXISTS spaces (
  space_id   TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL,
  status     TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  timezone   TEXT    NOT NULL DEFAULT 'Asia/Shanghai',
  min_seq    INTEGER NOT NULL DEFAULT 1 CHECK (min_seq >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bootstrap_codes (
  code_hash         TEXT    PRIMARY KEY,
  space_id          TEXT,
  expires_at        INTEGER NOT NULL,
  used_at           INTEGER,
  used_by_device_id TEXT,
  last_mutation_id  TEXT,
  CHECK (used_at IS NULL OR used_by_device_id IS NOT NULL),
  FOREIGN KEY (space_id) REFERENCES spaces (space_id)
);

CREATE TABLE IF NOT EXISTS devices (
  space_id             TEXT    NOT NULL,
  device_id            TEXT    NOT NULL,
  label                TEXT    NOT NULL,
  role                 TEXT    NOT NULL CHECK (role IN ('admin', 'editor', 'viewer')),
  token_hash           TEXT    NOT NULL UNIQUE,
  status               TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_by_device_id TEXT,
  created_at           INTEGER NOT NULL,
  revoked_at           INTEGER,
  revoked_by_device_id TEXT,
  last_seen_at         INTEGER,
  last_mutation_id     TEXT    NOT NULL,
  PRIMARY KEY (space_id, device_id),
  FOREIGN KEY (space_id) REFERENCES spaces (space_id)
);
CREATE INDEX IF NOT EXISTS idx_devices_space_status_role
  ON devices (space_id, status, role);

CREATE TABLE IF NOT EXISTS device_invites (
  invite_id            TEXT    PRIMARY KEY,
  space_id             TEXT    NOT NULL,
  code_hash            TEXT    NOT NULL UNIQUE,
  role                 TEXT    NOT NULL CHECK (role IN ('admin', 'editor', 'viewer')),
  created_by_device_id TEXT    NOT NULL,
  expires_at           INTEGER NOT NULL,
  used_at              INTEGER,
  used_by_device_id    TEXT,
  last_mutation_id     TEXT,
  CHECK (used_at IS NULL OR used_by_device_id IS NOT NULL),
  FOREIGN KEY (space_id) REFERENCES spaces (space_id),
  FOREIGN KEY (space_id, created_by_device_id) REFERENCES devices (space_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_device_invites_space_expires
  ON device_invites (space_id, expires_at);

CREATE TABLE IF NOT EXISTS grants (
  space_id             TEXT    NOT NULL,
  grant_id             TEXT    NOT NULL,
  agent_name           TEXT    NOT NULL,
  token_hash           TEXT    NOT NULL UNIQUE,
  can_write            INTEGER NOT NULL DEFAULT 0 CHECK (can_write IN (0, 1)),
  status               TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  max_events           INTEGER NOT NULL DEFAULT 64 CHECK (max_events BETWEEN 1 AND 64),
  max_writes           INTEGER NOT NULL DEFAULT 250 CHECK (max_writes BETWEEN 1 AND 250),
  write_count          INTEGER NOT NULL DEFAULT 0 CHECK (write_count >= 0 AND write_count <= max_writes),
  created_by_device_id TEXT    NOT NULL,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  revoked_at           INTEGER,
  revoked_by_device_id TEXT,
  last_mutation_id     TEXT    NOT NULL,
  PRIMARY KEY (space_id, grant_id),
  FOREIGN KEY (space_id) REFERENCES spaces (space_id),
  FOREIGN KEY (space_id, created_by_device_id) REFERENCES devices (space_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_grants_space_status
  ON grants (space_id, status);

CREATE TABLE IF NOT EXISTS events (
  space_id         TEXT    NOT NULL,
  event_id         TEXT    NOT NULL,
  title            TEXT    NOT NULL,
  title_norm       TEXT    NOT NULL,
  date             TEXT    NOT NULL,
  time             TEXT    NOT NULL DEFAULT '',
  timezone         TEXT    NOT NULL DEFAULT 'Asia/Shanghai',
  category         TEXT    NOT NULL DEFAULT 'other' CHECK (category = 'other'),
  note             TEXT    NOT NULL DEFAULT '',
  reminders_json   TEXT    NOT NULL DEFAULT '[]',
  status           TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'cancelled')),
  completed_at     INTEGER,
  source_type      TEXT    NOT NULL CHECK (source_type IN ('device', 'grant')),
  source_id        TEXT    NOT NULL,
  source_label     TEXT    NOT NULL DEFAULT '',
  revision         INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  updated_by_type  TEXT    NOT NULL CHECK (updated_by_type IN ('device', 'grant')),
  updated_by_id    TEXT    NOT NULL,
  deleted_at       INTEGER,
  last_mutation_id TEXT    NOT NULL,
  PRIMARY KEY (space_id, event_id),
  FOREIGN KEY (space_id) REFERENCES spaces (space_id)
);
CREATE INDEX IF NOT EXISTS idx_events_space_date_time
  ON events (space_id, date, time);
CREATE INDEX IF NOT EXISTS idx_events_space_dedup
  ON events (space_id, date, time, title_norm);
CREATE INDEX IF NOT EXISTS idx_events_space_mutation
  ON events (space_id, last_mutation_id);

CREATE TABLE IF NOT EXISTS grant_events (
  space_id      TEXT    NOT NULL,
  grant_id      TEXT    NOT NULL,
  event_id      TEXT    NOT NULL,
  added_at      INTEGER NOT NULL,
  added_by_type TEXT    NOT NULL CHECK (added_by_type IN ('device', 'grant')),
  added_by_id   TEXT    NOT NULL,
  PRIMARY KEY (space_id, grant_id, event_id),
  FOREIGN KEY (space_id, grant_id) REFERENCES grants (space_id, grant_id),
  FOREIGN KEY (space_id, event_id) REFERENCES events (space_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_grant_events_space_event
  ON grant_events (space_id, event_id);

CREATE TABLE IF NOT EXISTS requests (
  space_id        TEXT    NOT NULL,
  actor_type      TEXT    NOT NULL CHECK (actor_type IN ('device', 'grant')),
  actor_id        TEXT    NOT NULL,
  request_id      TEXT    NOT NULL,
  action          TEXT    NOT NULL,
  payload_hash    TEXT    NOT NULL,
  status          TEXT    NOT NULL CHECK (status IN ('applied', 'rejected', 'undone', 'conflict')),
  expected_count  INTEGER NOT NULL DEFAULT 0 CHECK (expected_count >= 0),
  committed_count INTEGER NOT NULL DEFAULT 0 CHECK (committed_count >= 0),
  result_json     TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (space_id, actor_type, actor_id, request_id),
  CHECK (status != 'applied' OR (expected_count > 0 AND committed_count = expected_count)),
  FOREIGN KEY (space_id) REFERENCES spaces (space_id)
);

CREATE TABLE IF NOT EXISTS changes (
  space_id    TEXT    NOT NULL,
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  entity_type TEXT    NOT NULL CHECK (entity_type IN ('event')),
  entity_id   TEXT    NOT NULL,
  revision    INTEGER NOT NULL CHECK (revision >= 1),
  change_type TEXT    NOT NULL CHECK (change_type IN ('upsert', 'delete')),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (space_id, seq),
  FOREIGN KEY (space_id) REFERENCES spaces (space_id)
);
CREATE INDEX IF NOT EXISTS idx_changes_space_entity
  ON changes (space_id, entity_type, entity_id, seq);

CREATE TABLE IF NOT EXISTS audit (
  space_id            TEXT    NOT NULL,
  audit_id            TEXT    NOT NULL,
  request_id          TEXT,
  actor_type          TEXT    NOT NULL CHECK (actor_type IN ('device', 'grant', 'system')),
  actor_id            TEXT    NOT NULL,
  action              TEXT    NOT NULL,
  target_ids_json     TEXT    NOT NULL,
  before_json         TEXT,
  after_versions_json TEXT,
  created_at          INTEGER NOT NULL,
  PRIMARY KEY (space_id, audit_id),
  FOREIGN KEY (space_id) REFERENCES spaces (space_id)
);
CREATE INDEX IF NOT EXISTS idx_audit_space_created
  ON audit (space_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_space_request
  ON audit (space_id, actor_type, actor_id, request_id);
