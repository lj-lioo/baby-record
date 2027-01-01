// @ts-check
// 额度按首次标记的北京时间自然日计算，与日程原约和设备时区无关。
export const DAY_MS = 86400000;
export const DAILY_ROUNDS = 12;
export const EVENT_ROUNDS = 6;

/** @param {number} now */
export function beijingDayStart(now) {
  const offset = 8 * 3600000;
  return Math.floor((now + offset) / DAY_MS) * DAY_MS - offset;
}

/** 仅传入固定 SQL 字段或占位符。@param {string} trigger */
export function hasEventRoom(trigger) {
  return `(push_used_json IS NULL OR json_array_length(push_used_json) < ${EVENT_ROUNDS}
    OR EXISTS (SELECT 1 FROM json_each(push_used_json) WHERE value = ${trigger}))`;
}

// 只数当前设备当日的非空标记。重试复用首次标记，跨日不再领取。
export const deviceRoom = `(
  (budget_at IS NOT NULL AND budget_at BETWEEN ? AND ?) OR (budget_at IS NULL AND
    (SELECT COUNT(*) FROM push_deliveries b INDEXED BY ix_delivery_budget
     WHERE b.space_id = push_deliveries.space_id AND b.device_id = push_deliveries.device_id
       AND b.budget_at BETWEEN ? AND ?) < ${DAILY_ROUNDS}
    AND NOT EXISTS (SELECT 1 FROM push_deliveries b INDEXED BY ix_delivery_budget
     WHERE b.space_id = push_deliveries.space_id AND b.device_id = push_deliveries.device_id
       AND b.budget_at > ? AND b.event_id = push_deliveries.event_id
       AND b.trigger_at <> push_deliveries.trigger_at))
)`;

/* 供 BETWEEN 使用，包含当天最后一毫秒。 */
/** @param {number} now */
export function budgetDay(now) {
  const day = beijingDayStart(now);
  return [day, day + DAY_MS - 1];
}

/** @param {number} now */
export function deviceRoomArgs(now) {
  const range = budgetDay(now);
  return [...range, ...range, now - 300000];
}
