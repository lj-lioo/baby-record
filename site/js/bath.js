// 旧排期只用来确定首次到期日。固定切换日，避免晚打开的设备把已过期的洗澡跳过去。
import { addDays, daysBetween } from './dates.js';

export const BATH_TITLE = '朝朝洗澡';
// 老排期只有标题，滚动排期已有原约日。改名后继续使用稳定标识。
export const isBath = (e) => e?.specialType === 'bath' || /^\d{4}-\d{2}-\d{2}$/.test(e?.bathDue) ||
  (!e?.specialType && e?.title === BATH_TITLE && (e.category === 'other' || e.category == null));
const SWITCH_DAY = '2026-12-21';

function moveBath(event, date) {
  const delta = daysBetween(event.date, date);
  const reminders = event.reminders.map((r) => r.kind === 'abs' && r.at
    ? { ...r, at: addDays(r.at.slice(0, 10), delta) + r.at.slice(10) } : r);
  return { ...event, date, reminders };
}

export function bathPlan(events) {
  const baths = events.filter(isBath);
  const last = baths.filter((e) => e.done).sort((a, b) => b.date.localeCompare(a.date))[0];
  const pending = baths.filter((e) => !e.done)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const active = pending.find((e) => e.bathDue);
  if (active || last?.bathDue) return { active, last };

  // 不改写历史或批量删除旧日程。已错过的旧计划只在没有后续排期时沿用最近的一次。
  const upcoming = pending.filter((e) => !last || e.date > last.date);
  const first = upcoming.find((e) => e.date >= SWITCH_DAY) || upcoming.at(-1);
  if (!first) return { last };
  const due = addDays(first.date, 1);
  return { last, active: { ...moveBath(first, due), bathDue: due } };
}

export function withBathPlan(events) {
  if (!events.some(isBath)) return events;
  const { active } = bathPlan(events);
  const visible = events.filter((e) => !isBath(e) || e.done);
  if (active) visible.push(active);
  return visible;
}

// 同一轮在两台手机上勾选时，下一次仍使用同一个编号。
export const nextBathId = (event) => 'bath-next-' + event.bathDue;

export function finishBath(event, today) {
  const date = addDays(today, 3);
  const log = { ...moveBath(event, today), done: true, bathDue: event.date };
  const next = { ...moveBath(event, date), id: nextBathId(log), bathDue: date,
    scheduleId: '', createdAt: Date.now(), alarmAdded: false, alarmTagged: false, alarmSig: '' };
  return [log, next];
}

export function reopenBath(log) {
  return { ...moveBath(log, log.bathDue), done: false };
}
