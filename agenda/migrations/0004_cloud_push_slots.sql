-- 由 D1 迁移记录保证 ALTER 只执行一次。NULL 计划沿用 0003，不回填。
ALTER TABLE events ADD COLUMN push_plan_json TEXT
  CHECK (push_plan_json IS NULL OR push_at IS NULL);
-- 仅服务端首次标记出网时追加，本次迁移及事件编辑均不写入。
ALTER TABLE events ADD COLUMN push_used_json TEXT
  CHECK (push_used_json IS NULL OR (json_valid(push_used_json)
    AND json_type(push_used_json) = 'array' AND json_array_length(push_used_json) <= 6));

CREATE TABLE IF NOT EXISTS event_push_slots (
  space_id       TEXT    NOT NULL,
  event_id       TEXT    NOT NULL,
  trigger_at     INTEGER NOT NULL,
  event_revision INTEGER NOT NULL CHECK (event_revision >= 1),
  kind           TEXT    NOT NULL CHECK (kind IN ('base','onTime','follow','snooze')),
  PRIMARY KEY (space_id, event_id, trigger_at),
  FOREIGN KEY (space_id, event_id) REFERENCES events (space_id, event_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_slot_due ON event_push_slots (trigger_at, space_id, event_id);

ALTER TABLE push_deliveries ADD COLUMN click_tag TEXT;
ALTER TABLE push_deliveries ADD COLUMN budget_at INTEGER;
CREATE INDEX IF NOT EXISTS ix_delivery_click ON push_deliveries (click_tag)
  WHERE click_tag IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_delivery_budget ON push_deliveries (space_id, device_id, budget_at)
  WHERE budget_at IS NOT NULL;
