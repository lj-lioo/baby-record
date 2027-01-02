// 今日事项和喂养页按同一自然日显示。
import { reminderNote } from '../cloud-reminder-time.js';
import { isBath } from '../bath.js';
import { eventDoseKey, isK1Schedule } from '../care.js';
import { addDays, cnDate, todayStr, toLocalInput } from '../dates.js';
import { replacementHints, seriesOfSid } from '../paidvax.js';
import { canEditEvents, requireEditEvents } from '../roles.js';
import { store } from '../store.js';
import { esc, lineIcon, toast } from '../ui.js';
import { markDone } from './paidcat.js';
import { openPlannedSheet } from './planned.js';
import { getMergedEvent, isCloudEvent, cloudSyncBadge } from '../agenda-merged.js';
import { enqueueCloudOp, flushCloudOutbox, isCloudAgendaEnabled, syncCloudAgenda } from '../cloud-agenda-client.js';
import { getCloudAuth, getCloudCache, getCloudOutbox, removeOutboxItem } from '../cloud-agenda-store.js';

const canWriteCloud = () => {
  if (!isCloudAgendaEnabled() || !canEditEvents()) return false;
  const auth = getCloudAuth();
  return !!auth && (auth.role === 'admin' || auth.role === 'editor');
};

const isCloudServerActive = (ev) => {
  const auth = getCloudAuth();
  if (!auth?.spaceId) return false;
  const raw = getCloudCache(auth.spaceId).events[ev.id];
  return raw ? raw.status === 'active' : !ev.done;
};

async function markCloudEventDone(event) {
  const auth = getCloudAuth();
  if (!auth?.spaceId) { toast('未绑定云端日程设备'); return; }
  const outboxItems = getCloudOutbox(auth.spaceId).items;
  if (outboxItems.some((i) => i.eventId === event.id && i.status === 'sync_conflict')) {
    toast('该日程存在同步冲突，请先刷新核对或在云端管理面板处理', 4000);
    return;
  }
  if (outboxItems.some((i) => i.eventId === event.id && i.status === 'pending_sync')) {
    toast('该日程有待同步修改，请先同步完成或在云端管理面板处理后再操作', 4000);
    return;
  }
  let queued;
  try {
    queued = enqueueCloudOp({
      op: 'update',
      eventId: event.id,
      expectedVersion: event.revision,
      payload: {
        title: event.title,
        date: event.date,
        time: event.time || '',
        note: event.note || '',
        reminders: Array.isArray(event.reminders) ? event.reminders : [],
        status: 'done',
      },
    });
  } catch (err) {
    toast(err.message || '无法加入待同步队列');
    return;
  }
  if (!queued.ok || !queued.item) { toast('当前状态无法修改云端日程'); return; }
  const reqId = queued.item.requestId;
  let flushRes;
  try { flushRes = await flushCloudOutbox({ force: true }); }
  catch { flushRes = { ok: false, networkError: true }; }
  const afterItem = getCloudOutbox(auth.spaceId).items.find((i) => i.requestId === reqId);
  if (!afterItem) {
    await syncCloudAgenda({ force: true, flush: false }).catch(() => {});
    toast('已完成云端日程');
    return;
  }
  if (afterItem.status === 'sync_conflict') {
    toast('云端版本已变化（同步冲突），请核对后再试', 4000);
    return;
  }
  if (afterItem.status === 'sync_failed' && afterItem.terminal) {
    try { removeOutboxItem(auth.spaceId, reqId); } catch { /* ignore */ }
    toast(`操作被拒绝（${afterItem.errorCode || 'error'}）`, 4000);
    return;
  }
  if (flushRes.unauthorized) {
    toast('设备凭据已被撤销，同步已暂停', 4000);
    return;
  }
  toast('当前离线，已完成操作已加入待同步队列（⏳ 待同步）', 3500);
}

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
  const cloudWritable = cloud && canWriteCloud() && !event._preview && !event._syncState && isCloudServerActive(event);
  const syncText = cloud ? cloudSyncBadge(event) : '';
  const badges = cloud ? ['☁️ 云端日程', syncText, event._dupHint ? '可能与本地重复' : ''].filter(Boolean).join(' · ') : '';
  const status = [
    badges, reminderNote(event),
    due ? event.done ? completionText(event) : [event.time, '未完成'].filter(Boolean).join(' · ')
      : late ? `原约${original} · 待确认${cloud && event.time ? ' · ' + event.time : ''}` : `明天 · ${day}${event.time ? ' ' + event.time : ''}`,
  ].filter(Boolean).join(' · ');
  const title = esc(event.title);
  const check = `<span class="care-med-check${event.done ? ' is-filled' : ''}" aria-hidden="true">${event.done ? lineIcon('check') : ''}</span>`;
  const copy = `<span class="care-plan-copy"><strong>${title}</strong><small>${esc(status)}</small></span>`;
  const action = late ? '补记' : event.done ? '取消完成' : '完成';
  const planVersion = cloud ? event.revision : event.updatedAt;
  const allowToggle = (due || late) && (!cloud || (cloudWritable && !event.done));
  const allowMove = current && !event.done && (appointment(event) || !due) && (!cloud || cloudWritable);
  return `<div class="care-plan${due ? (event.done ? ' is-complete' : ' is-scheduled') : late ? ' is-late' : ' is-tomorrow'}" data-plan-id="${esc(event.id)}" data-plan-version="${esc(planVersion)}"${cloud ? ' data-source="cloud"' : ''}${event._syncState ? ` data-sync-state="${esc(event._syncState)}"` : ''}>
    ${allowToggle ? `<button type="button" class="care-plan-main" data-plan-action="${late ? 'confirm' : 'toggle'}"
      aria-label="${action}，${title}，${esc(status)}">${check}${copy}</button>`
      : `<div class="care-plan-main"><span class="care-plan-icon">${lineIcon('cal')}</span>${copy}</div>`}
    ${allowMove ? `<button type="button" class="care-link" data-plan-action="move" aria-label="改期，${title}">改期</button>` : ''}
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
      if (isCloudEvent(event)) {
        if (!canWriteCloud()) { toast('当前设备或身份为只读，无法修改云端日程'); return; }
        if (event._preview) { toast('该日程尚未同步到云端，请等待同步完成后再修改'); return; }
        if (String(event.revision) !== row.dataset.planVersion) {
          toast('云端日程已更新，请重新查看'); return;
        }
        if (button.dataset.planAction === 'move') {
          openPlannedSheet(event, { fromCare: true });
        } else if (button.dataset.planAction === 'confirm' || button.dataset.planAction === 'toggle') {
          if (event.done || !isCloudServerActive(event)) {
            toast('已完成的云端日程请管理员在「云端普通日程 → 操作日志」中撤销');
            return;
          }
          void markCloudEventDone(event);
        }
        return;
      }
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
