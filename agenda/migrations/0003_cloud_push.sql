-- 方案 C · 阶段 4 PR-2 云端普通日程推送表与提醒投影列（默认关闭）
-- 说明：
-- 1. 仅扩展独立日程 D1（baby-record-agenda），不改动原家庭 E2EE 同步库。
-- 2. 按所有者决策精简：不含 quiet_start / quiet_end / mute_until 免打扰字段，只保留设备级 enabled 总开关与 state。
-- 3. Cloudflare D1 远端默认全局强制外键约束，迁移中不切换外键开关。
--    本地 SQLite 测试由 test/support/cloud-agenda-d1.mjs 独立开启外键约束。

ALTER TABLE events ADD COLUMN push_at INTEGER;

CREATE INDEX IF NOT EXISTS ix_event_due
  ON events (push_at, space_id, event_id)
  WHERE status = 'active' AND deleted_at IS NULL AND push_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS push_subscriptions (
  space_id        TEXT    NOT NULL,
  device_id       TEXT    NOT NULL,
  endpoint_hash   TEXT    UNIQUE,
  sub_box         BLOB,
  key_id          TEXT,
  vapid_id        TEXT,
  generation      TEXT    NOT NULL,
  pref_rev        INTEGER NOT NULL DEFAULT 1 CHECK (pref_rev >= 1),
  state           TEXT    NOT NULL CHECK (state IN ('verifying', 'active', 'disabled', 'expired', 'revoked')),
  enabled         INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  enabled_at      INTEGER,
  challenge_hash  TEXT,
  challenge_until INTEGER,
  failures        INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  next_allowed_at INTEGER,
  last_success_at INTEGER,
  last_error      TEXT,
  last_mutation_id TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (space_id, device_id),
  FOREIGN KEY (space_id, device_id) REFERENCES devices (space_id, device_id),
  CHECK (enabled = 0 OR (state = 'active' AND enabled_at IS NOT NULL)),
  CHECK (
    state NOT IN ('verifying', 'active')
    OR (endpoint_hash IS NOT NULL AND sub_box IS NOT NULL AND key_id IS NOT NULL AND vapid_id IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS push_deliveries (
  space_id       TEXT    NOT NULL,
  event_id       TEXT    NOT NULL,
  trigger_at     INTEGER NOT NULL,
  device_id      TEXT    NOT NULL,
  event_revision INTEGER NOT NULL,
  generation     TEXT    NOT NULL,
  state          TEXT    NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'skipped', 'failed')),
  attempts       INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at        INTEGER NOT NULL,
  claim_id       TEXT,
  lease_until    INTEGER,
  dispatch_at    INTEGER,
  error_code     TEXT,
  sent_at        INTEGER,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (space_id, event_id, trigger_at, device_id),
  FOREIGN KEY (space_id, event_id) REFERENCES events (space_id, event_id),
  FOREIGN KEY (space_id, device_id) REFERENCES push_subscriptions (space_id, device_id)
);

CREATE INDEX IF NOT EXISTS ix_retry
  ON push_deliveries (next_at)
  WHERE state = 'pending';

CREATE INDEX IF NOT EXISTS ix_lease
  ON push_deliveries (lease_until)
  WHERE state = 'sending';

CREATE INDEX IF NOT EXISTS ix_device_open
  ON push_deliveries (space_id, device_id)
  WHERE state IN ('pending', 'sending');

CREATE INDEX IF NOT EXISTS ix_gc
  ON push_deliveries (updated_at)
  WHERE state IN ('sent', 'failed', 'skipped');
