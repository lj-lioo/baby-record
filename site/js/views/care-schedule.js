// 今日事项和喂养页按同一自然日显示。
import { isBath } from '../bath.js';
import { eventDoseKey, isK1Schedule } from '../care.js';
import { addDays, cnDate, todayStr, toLocalInput } from '../dates.js';
import { replacementHints, seriesOfSid } from '../paidvax.js';
import { requireEditEvents } from '../roles.js';
import { store } from '../store.js';
import { esc, lineIcon, toast } from '../ui.js';
import { markDone } from './paidcat.js';
import { openPlannedSheet } from './planned.js';
import { getMergedEvent, isCloudEvent, cloudSyncBadge } from '../agenda-merged.js';

const appointment = (event) => ['vaccine', 'paidvax', 'checkup'].includes(event.category) || isK1Schedule(event);
const byTime = (a, b) => (a.time || '99').localeCompare(b.time || '99');

// 普通日程只提前一天展示，逾期无下限。这里只读原约日，不增加响铃实例。
export const ordinarySchedule = event => ['other', 'unknown'].includes(event.category) &&
  !isBath(event) && !eventDoseKey(event);
export const inScheduleWindow = (event, tomorrow) => !!event.date && event.date <= tomorrow &&
  !event.done && !event.cancelled && !event.deleted;

export function careSchedule(all, date, current) {
  const tomorrow = addDays(date, 1);
  const replaced = replacementHints(all);
  const events = [], arranged = [];
  let nextBath;
  for (const event of all) {
    if (event.cancelled || event.deleted) continue;
    if (isBath(event) && !event.done) {
      if (current) {
        if (event.date <= date) events.push(event);
        else nextBath = event;
      }
      continue;
    }
    if (!event.date || event.date > tomorrow) continue;
    // 与日历一致，隐藏已由自费计划替代的未完成剂次。
    if (!event.done && event.category === 'vaccine' && replaced.has(event.scheduleId)) continue;
    if (event.date === date) {
      events.push(event);
    } else if (current && inScheduleWindow(event, tomorrow) && (appointment(event) || ordinarySchedule(event))) {
      arranged.push(event);
    }
  }
  events.sort(byTime);
  const extra = events.filter((event) => !isBath(event) && !eventDoseKey(event));
  // 明天的预约在前，其次为最近错过的预约。待确认没有自动过期时间。
  arranged.sort((a, b) => b.date.localeCompare(a.date) || byTime(a, b));
  return { events, extra, arranged, nextBath };
}

export function completionText(event) {
  if (!event?.done) return '';
  if (!event.completedAt) return '已完成';
  const [day, time] = toLocalInput(event.completedAt).split('T');
  return '已完成 ' + (day === event.date ? time : cnDate(day) + ' ' + time);
}

export function scheduleRow(event, date, current) {
  const due = event.date === date;
  const late = event.date < date;
  const day = cnDate(event.date, event.date.slice(0, 4) !== date.slice(0, 4));
  const original = !ordinarySchedule(event) && event.date.slice(0, 7) === date.slice(0, 7) ? Number(event.date.slice(8)) + '日' : day;
  const cloud = isCloudEvent(event);
  const syncText = cloud ? cloudSyncBadge(event) : '';
  const badges = cloud ? ['☁️ 云端日程', syncText, event._dupHint ? '可能与本地重复' : ''].filter(Boolean).join(' · ') : '';
  const status = [
    badges,
    due ? event.done ? completionText(event) : [event.time, '未完成'].filter(Boolean).join(' · ')
      : late ? `原约${original} · 待确认` : `明天 · ${day}${event.time ? ' ' + event.time : ''}`,
  ].filter(Boolean).join(' · ');
  const title = esc(event.title);
  const check = `<span class="care-med-check${event.done ? ' is-filled' : ''}" aria-hidden="true">${event.done ? lineIcon('check') : ''}</span>`;
  const copy = `<span class="care-plan-copy"><strong>${title}</strong><small>${esc(status)}</small></span>`;
  const action = late ? '补记' : event.done ? '取消完成' : '完成';
  return `<div class="care-plan${due ? (event.done ? ' is-complete' : ' is-scheduled') : late ? ' is-late' : ' is-tomorrow'}" data-plan-id="${esc(event.id)}" data-plan-version="${esc(event.updatedAt)}"${cloud ? ' data-source="cloud"' : ''}${event._syncState ? ` data-sync-state="${esc(event._syncState)}"` : ''}>
    ${!cloud && (due || late) ? `<button type="button" class="care-plan-main" data-plan-action="${late ? 'confirm' : 'toggle'}"
      aria-label="${action}，${title}，${esc(status)}">${check}${copy}</button>`
      : `<div class="care-plan-main"><span class="care-plan-icon">${lineIcon('cal')}</span>${copy}</div>`}
    ${!cloud && current && !event.done && (appointment(event) || !due) ? `<button type="button" class="care-link" data-plan-action="move" aria-label="改期，${title}">改期</button>` : ''}
  </div>`;
}

function saveChange(event) {
  try { store.upsertEvent(event); return true; }
  catch { toast('本机保存失败，请重试'); return false; }
}

// 保存会同步刷新首页。仅对还未再次变动、也没有联动后续剂次的记录提供快速撤销。
function offerUndo(root, before, saved) {
  const card = root.querySelector('.care-medicine');
  if (!card || seriesOfSid(before.scheduleId)) return;
  card.querySelector('.care-plan-undo')?.remove();
  const bar = document.createElement('div');
  bar.className = 'care-plan-undo';
  bar.innerHTML = `<span>${esc(before.title)} · ${saved.done ? '已补记' : '已改至' + cnDate(saved.date)}</span><button type="button" class="care-link">撤销</button>`;
  const version = saved.updatedAt;
  bar.querySelector('button').onclick = () => {
    if (!requireEditEvents()) return;
    const latest = store.getEvent(before.id);
    if (!latest || latest.updatedAt !== version || latest.date !== saved.date || latest.done !== saved.done) {
      bar.remove(); toast('日程已更新，请重新查看'); return;
    }
    if (saveChange(before)) {
      window.dispatchEvent(new CustomEvent('select-date', { detail: before.date }));
      toast('已撤销');
    }
  };
  card.append(bar);
  setTimeout(() => bar.remove(), 5000);
}

export function bindCareSchedule(root, date, current, openDose) {
  root.querySelectorAll('[data-plan-action]').forEach((button) => {
    button.onclick = () => {
      if (!requireEditEvents()) return;
      const row = button.closest('[data-plan-id]');
      const event = getMergedEvent(row.dataset.planId);
      if (isCloudEvent(event)) { toast('云端日程当前为只读预览'); return; }
      if (!event || String(event.updatedAt) !== row.dataset.planVersion || (current && date !== todayStr())) {
        toast('日程已更新，请重新查看'); return;
      }
      const onSaved = (saved) => offerUndo(root, event, saved);
      switch (button.dataset.planAction) {
        case 'move': openPlannedSheet(event, { fromCare: true, onSaved }); break;
        case 'confirm':
          if (isK1Schedule(event)) openDose(event);
          else markDone(event.id, { confirmDate: true, onSaved });
          break;
        case 'toggle':
          if (event.date === date) saveChange({ ...event, done: !event.done });
          break;
      }
    };
  });
}
