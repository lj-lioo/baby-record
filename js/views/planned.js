// 「📆 改计划日」：计划接种/体检日期与时间（事项的 date/time）。不能早于最早日期；晚于最迟日期会提醒但允许保存（补种）。
import { store } from '../store.js';
import { esc, openSheet, closeSheet, toast } from '../ui.js';
import { todayStr, cnDate, weekday, addDays, daysBetween, parseYmd } from '../dates.js';
import { windowOf, planOutside } from '../windows.js';
import { maybeCascade } from './paidcat.js';
import { requireEditEvents } from '../roles.js';
import { alarmState, openAlarmSheet } from './actions.js';
import { alarmSig } from '../shortcuts.js';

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
  const version = ev.updatedAt;
  const w = windowOf(ev, store.state.settings.babyBirthday);
  const noun = ev.category === 'checkup' ? '体检' : ev.category === 'other' ? '' : '接种';
  const base = w && w.earliest > todayStr() ? w.earliest : todayStr();
  const min = fromCare ? base : w?.earliest;
  const initial = fromCare && ev.date < base ? base : ev.date;
  const moveCustom = fromCare && ev.reminders?.some((r) => r.kind === 'abs' && r.at);
  const chips = fromCare ? [] : [...new Set([...(w && w.earliest >= todayStr() ? [w.earliest] : []), ...nextWeekend(addDays(base, -1), 4)])].filter((d) => !w || d >= w.earliest).slice(0, 4);
  openSheet(`
    <h3>${fromCare ? '改期' : '📆 改计划' + noun + '日'}</h3>
    <p style="margin:0 0 8px;font-weight:700">${esc(ev.title)}${fromCare ? ' · 原约' + esc(cnDate(ev.date)) + ' ' + esc(ev.time) : ''}</p>
    ${w && !fromCare ? `<div class="pd-win">🪟 ${noun || ''}窗口${w.ref ? '（参考）' : ''}：<b>最早 ${esc(fmt(w.earliest))}</b>${w.latest ? ` – <b>最迟 ${esc(fmt(w.latest))}</b>` : '起（未规定最迟）'}</div>` : ''}
    <div class="${fromCare ? '' : 'row2'}" style="margin-top:10px">
      <div class="field"><label for="pd-date">${fromCare ? '新预约日期' : '计划日期'}</label><input id="pd-date" type="date" class="input" value="${esc(initial)}" ${min ? `min="${esc(min)}"` : ''}></div>
      ${fromCare ? '' : `<div class="field"><label for="pd-time">时间</label><input id="pd-time" type="time" class="input" value="${esc(ev.time || '')}"></div>`}
    </div>
    ${chips.length ? `<div class="quick" id="pd-chips" style="margin:-6px 0 10px">${chips.map((d) => `<button type="button" data-d="${d}">${w && d === w.earliest ? '最早 ' : ''}${esc(fmt(d))}</button>`).join('')}</div>` : ''}
    <div id="pd-warn"></div>
    ${alarmState(ev) !== 'none' ? '<p class="note small">改期后，请核对苹果「提醒事项」中的旧闹钟。</p>' : ''}
    ${moveCustom ? '<p class="small muted">自定义提醒将随预约日期一起移动，时刻保持不变。</p>' : ''}
    ${!fromCare ? '<p class="small muted" style="margin:4px 0 10px">预设提醒随计划日期更新，固定的自定义提醒需要单独修改。</p>' : ''}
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
    q('#pd-save').onclick = () => {
      const date = q('#pd-date').value, time = fromCare ? ev.time : q('#pd-time').value || '';
      if (!requireEditEvents() || !date || planOutside(date, w) === 'early' || (fromCare && date < todayStr())) { check(); return; }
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
