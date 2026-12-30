// 「📆 改计划日」：计划接种/体检日期与时间（事项的 date/time）。不能早于最早日期；晚于最迟日期会提醒但允许保存（补种）。
import { store } from '../store.js';
import { esc, openSheet, closeSheet, toast } from '../ui.js';
import { todayStr, cnDate, weekday, addDays, daysBetween, parseYmd } from '../dates.js';
import { windowOf, planOutside } from '../windows.js';
import { maybeCascade } from './paidcat.js';
import { requireEditEvents } from '../roles.js';
import { canEditRole } from '../role-policy.js';
import { alarmState, openAlarmSheet } from './actions.js';
import { alarmSig } from '../shortcuts.js';
import { enqueueCloudOp, flushCloudOutbox, isCloudAgendaEnabled, syncCloudAgenda } from '../cloud-agenda-client.js';
import { getCloudAuth, getCloudCache, getCloudOutbox, removeOutboxItem } from '../cloud-agenda-store.js';
import { rebaseRemindersOnUpdate } from '../cloud-agenda-rules.js';
import { getMergedEvent, isCloudEvent } from '../agenda-merged.js';

const canWriteCloud = () => {
  if (!isCloudAgendaEnabled() || !canEditRole(store.state.settings.memberRole)) return false;
  const auth = getCloudAuth();
  return !!auth && (auth.role === 'admin' || auth.role === 'editor');
};

const isCloudServerActive = (ev) => {
  const auth = getCloudAuth();
  if (!auth?.spaceId) return false;
  const raw = getCloudCache(auth.spaceId).events[ev.id];
  return raw ? raw.status === 'active' : !ev.done;
};

const fmt = (d) => `${cnDate(d, d.slice(0, 4) !== todayStr().slice(0, 4))} ${weekday(d)}`;

// from 之后（不含 from）的 n 个周六/周日
function nextWeekend(from, n) {
  const out = [];
  for (let i = 1; i < 40 && out.length < n; i++) {
    const d = addDays(from, i), wd = parseYmd(d).getDay();
    if (wd === 6 || wd === 0) out.push(d);
  }
  return out;
}

export function openPlannedSheet(ev, { fromCare = false, onSaved } = {}) {
  if (!requireEditEvents()) return;
  const cloud = isCloudEvent(ev);
  if (cloud) {
    if (!canWriteCloud()) { toast('当前设备或身份为只读，无法改期云端日程'); return; }
    if (ev._preview) { toast('该日程尚未同步到云端，请等待同步完成后再改期'); return; }
    if (!isCloudServerActive(ev)) { toast('该云端日程已完成，无法改期'); return; }
  }
  const version = cloud ? ev.revision : ev.updatedAt;
  const w = cloud ? null : windowOf(ev, store.state.settings.babyBirthday);
  const noun = ev.category === 'checkup' ? '体检' : ev.category === 'other' ? '' : '接种';
  const base = w && w.earliest > todayStr() ? w.earliest : todayStr();
  const min = fromCare ? base : w?.earliest;
  const initial = fromCare && ev.date < base ? base : ev.date;
  const moveCustom = (cloud || fromCare) && ev.reminders?.some((r) => r.kind === 'abs' && r.at);
  const chips = fromCare || cloud ? [] : [...new Set([...(w && w.earliest >= todayStr() ? [w.earliest] : []), ...nextWeekend(addDays(base, -1), 4)])].filter((d) => !w || d >= w.earliest).slice(0, 4);
  openSheet(`
    <h3>${fromCare ? '改期' : cloud ? '📆 云端日程改期' : '📆 改计划' + noun + '日'}</h3>
    <p style="margin:0 0 8px;font-weight:700">${esc(ev.title)}${cloud ? ` <span class="tag" style="background:var(--checkup)">☁️ v${esc(String(version))}</span>` : ''}${fromCare ? ' · 原约' + esc(cnDate(ev.date)) + ' ' + esc(ev.time) : ''}</p>
    ${w && !fromCare ? `<div class="pd-win">🪟 ${noun || ''}窗口${w.ref ? '（参考）' : ''}：<b>最早 ${esc(fmt(w.earliest))}</b>${w.latest ? ` – <b>最迟 ${esc(fmt(w.latest))}</b>` : '起（未规定最迟）'}</div>` : ''}
    <div class="${fromCare ? '' : 'row2'}" style="margin-top:10px">
      <div class="field"><label for="pd-date">${fromCare ? '新预约日期' : '计划日期'}</label><input id="pd-date" type="date" class="input" value="${esc(initial)}" ${min ? `min="${esc(min)}"` : ''}></div>
      ${fromCare ? '' : `<div class="field"><label for="pd-time">时间</label><input id="pd-time" type="time" class="input" value="${esc(ev.time || '')}"></div>`}
    </div>
    ${chips.length ? `<div class="quick" id="pd-chips" style="margin:-6px 0 10px">${chips.map((d) => `<button type="button" data-d="${d}">${w && d === w.earliest ? '最早 ' : ''}${esc(fmt(d))}</button>`).join('')}</div>` : ''}
    <div id="pd-warn"></div>
    ${!cloud && alarmState(ev) !== 'none' ? '<p class="note small">改期后，请核对苹果「提醒事项」中的旧闹钟。</p>' : ''}
    ${moveCustom ? '<p class="small muted">自定义提醒将随预约日期一起移动，时刻保持不变。</p>' : ''}
    ${!fromCare && !cloud ? '<p class="small muted" style="margin:4px 0 10px">预设提醒随计划日期更新，固定的自定义提醒需要单独修改。</p>' : ''}
    <div class="btn-row">
      <button type="button" class="btn ghost" id="pd-cancel">取消</button>
      <button type="button" class="btn" id="pd-save">${fromCare ? '保存到日程' : '保存计划日'}</button>
    </div>`, (s) => {
    s.dataset.kind = 'planned';
    const q = (sel) => s.querySelector(sel);
    const check = () => {
      const d = q('#pd-date').value;
      const out = d ? planOutside(d, w) : '';
      q('#pd-warn').innerHTML = !d ? '<p class="bad small">请选择日期</p>'
        : fromCare && d < todayStr() ? '<p class="pd-bad">请选择今天或以后的日期</p>'
        : out === 'early' ? `<p class="pd-bad">⛔ 早于最早${noun}日（${esc(fmt(w.earliest))}），门诊不能提前${noun || '安排'}。请选 ${esc(fmt(w.earliest))} 或之后。</p>`
          : out === 'late' ? `<p class="pd-warn">⚠️ 晚于最迟日期（${esc(fmt(w.latest))}），请核对预约时间。</p>`
            : w && !fromCare ? '<p class="ok small" style="margin:0 0 8px">✓ 在窗口内</p>' : '';
      q('#pd-save').disabled = !d || out === 'early' || (fromCare && d < todayStr());
      s.querySelectorAll('#pd-chips button').forEach((b) => b.classList.toggle('on', b.dataset.d === d));
    };
    q('#pd-date').oninput = check; q('#pd-date').onchange = check;
    s.querySelectorAll('#pd-chips button').forEach((b) => { b.onclick = () => { q('#pd-date').value = b.dataset.d; check(); }; });
    q('#pd-cancel').onclick = closeSheet;
    q('#pd-save').onclick = async () => {
      const date = q('#pd-date').value, time = fromCare ? (ev.time || '') : q('#pd-time').value || '';
      if (!requireEditEvents() || !date || planOutside(date, w) === 'early' || (fromCare && date < todayStr())) { check(); return; }
      if (cloud) {
        if (!canWriteCloud()) { toast('当前设备或身份为只读，无法改期云端日程'); return; }
        const cur = getMergedEvent(ev.id);
        if (!cur || !isCloudEvent(cur) || cur.done || cur.revision !== version || !isCloudServerActive(cur)) {
          closeSheet(); toast('云端日程已更新，请重新查看'); return;
        }
        if (cur.date === date && (cur.time || '') === time) { closeSheet(); return; }
        const auth = getCloudAuth();
        if (!auth?.spaceId) { toast('未绑定云端日程设备'); return; }
        const outboxItems = getCloudOutbox(auth.spaceId).items;
        if (outboxItems.some((i) => i.eventId === cur.id && i.status === 'sync_conflict')) {
          q('#pd-warn').innerHTML = '<p class="pd-bad">该日程存在同步冲突，请先刷新核对或在云端管理面板处理</p>';
          return;
        }
        if (outboxItems.some((i) => i.eventId === cur.id && i.status === 'pending_sync')) {
          q('#pd-warn').innerHTML = '<p class="pd-bad">该日程有待同步修改，请先同步完成或在云端管理面板处理后再改期</p>';
          return;
        }
        let reminders;
        try {
          reminders = rebaseRemindersOnUpdate({
            beforeDate: cur.date,
            beforeTime: cur.time || '',
            beforeReminders: Array.isArray(cur.reminders) ? cur.reminders : [],
            newDate: date,
            newTime: time,
          });
        } catch (err) {
          q('#pd-warn').innerHTML = `<p class="pd-bad">${esc(err.message || '提醒设置与时间不兼容')}</p>`;
          return;
        }
        const saveBtn = q('#pd-save');
        saveBtn.disabled = true;
        let queued;
        try {
          queued = enqueueCloudOp({
            op: 'update',
            eventId: cur.id,
            expectedVersion: cur.revision,
            payload: { title: cur.title, date, time, note: cur.note || '', reminders, status: 'active' },
          });
        } catch (err) {
          saveBtn.disabled = false;
          q('#pd-warn').innerHTML = `<p class="pd-bad">${esc(err.message || '无法加入待同步队列')}</p>`;
          return;
        }
        if (!queued.ok || !queued.item) { saveBtn.disabled = false; toast('当前状态无法改期'); return; }
        const reqId = queued.item.requestId;
        let flushRes;
        try { flushRes = await flushCloudOutbox({ force: true }); }
        catch { flushRes = { ok: false, networkError: true }; }
        const afterItem = getCloudOutbox(auth.spaceId).items.find((i) => i.requestId === reqId);
        if (!afterItem) {
          await syncCloudAgenda({ force: true, flush: false }).catch(() => {});
          const updated = getMergedEvent(cur.id);
          closeSheet();
          toast(`云端计划日已改为 ${cnDate(date)} ${weekday(date)}${time ? ' ' + time : ''}`, 3000);
          window.dispatchEvent(new CustomEvent('select-date', { detail: date }));
          if (updated) onSaved?.(updated);
          return;
        }
        saveBtn.disabled = false;
        if (flushRes.unauthorized) {
          q('#pd-warn').innerHTML = '<p class="pd-bad">设备凭据已被撤销，同步已暂停</p>';
          return;
        }
        if (afterItem.status === 'sync_conflict') {
          q('#pd-warn').innerHTML = '<p class="pd-bad">云端版本已变化（同步冲突），请关闭刷新核对后再改期</p>';
          return;
        }
        if (afterItem.status === 'sync_failed' && afterItem.terminal) {
          try { removeOutboxItem(auth.spaceId, reqId); } catch { /* ignore */ }
          q('#pd-warn').innerHTML = `<p class="pd-bad">改期被拒绝（${esc(afterItem.errorCode || 'error')}）</p>`;
          return;
        }
        if (afterItem.status === 'pending_sync' || flushRes.networkError) {
          closeSheet();
          toast('当前离线，改期已加入待同步队列（⏳ 待同步）', 3500);
          window.dispatchEvent(new CustomEvent('select-date', { detail: date }));
          return;
        }
        q('#pd-warn').innerHTML = `<p class="pd-bad">改期尚未同步（${esc(afterItem.errorCode || 'error')}）</p>`;
        return;
      }
      const cur = store.getEvent(ev.id);
      if (!cur || cur.done || cur.updatedAt !== version) { closeSheet(); toast('日程已更新，请重新查看'); return; }
      if (cur.date === date && (cur.time || '') === time) { closeSheet(); return; }
      const shift = daysBetween(cur.date, date);
      const reminders = moveCustom ? cur.reminders.map((r) => {
        if (r.kind !== 'abs' || !/^\d{4}-\d{2}-\d{2}T/.test(r.at)) return r;
        return { ...r, at: addDays(r.at.slice(0, 10), shift) + r.at.slice(10) };
      }) : cur.reminders;
      let saved;
      try { saved = store.upsertEvent({ ...cur, date, time, reminders }); }
      catch { toast('本机保存失败，请重试'); return; }
      const review = alarmState(saved) === 'changed' && alarmSig(cur) !== alarmSig(saved);
      closeSheet();
      toast(`计划日已改为 ${cnDate(date)} ${weekday(date)}${time ? ' ' + time : ''}${review ? '，请核对旧闹钟' : ''}`, 3000);
      window.dispatchEvent(new CustomEvent('select-date', { detail: date }));
      if (cur.date !== date && maybeCascade(cur.id)) return;
      if (review) openAlarmSheet(saved);
      else onSaved?.(saved);
    };
    check();
  });
}
