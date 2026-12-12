import {
  CARE_LABELS as LABEL, FEEDING_DAY_START, STOOL_TYPES, VITAMIN_K1, activeSleep, careCalendarDate, careDay,
  careDetail, careNewest, feedingCycleDate, formatSleepMinutes, isK1DoseName, isK1Schedule, k1DosesForEvent,
  k1ThursdayPlan, sleepOnDay, summarizeCare, validateCare,
} from '../care.js';
import { addDays, atLocal, cnDate, daysBetween, humanDuration, todayStr, toLocalInput, weekday } from '../dates.js';
import { ageOnDate, medDoses } from '../growth.js';
import { canEditGrowth, canEditProfile, requireEditEvents } from '../roles.js';
import { store } from '../store.js';
import { closeSheet, confirmSheet, esc, lineIcon, openSheet, toast } from '../ui.js';
import { openCareVoice } from './care-voice.js';
import { openCareImport } from './care-import.js';
import { careTrend } from './care-trend.js';
import { feedingAnalysis, renderFeedingAnalysis } from './care-analysis.js';
import { alarmState, openAlarmBatchSheet, openAlarmSheet } from './actions.js';
import { openEventDetail } from './home.js';
import { BATH_TITLE, careSchedule, scheduleRow, bindCareSchedule } from './care-schedule.js';
import { openBabyProfile } from './settings.js';

const VITAMIN_AD = '维生素AD';
const PROBIOTICS = '益生菌';
const DOSE_SUGGESTIONS = [VITAMIN_AD, PROBIOTICS, VITAMIN_K1];
const STAT_LABELS = { nursing: '母乳', bottleMl: '奶粉', stool: '大便', urine: '小便', sleepMinutes: '睡眠', dose: '用药' };
const DAILY_COUNT = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const DAILY_VOLUME = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const FEED_CHOICES = { nursing: '母乳', bottle: '瓶喂' };
const CARE_ICONS = { feed: 'bottle', nursing: 'drop', bottle: 'bottle', bottleMl: 'bottle', stool: 'poop', urine: 'drop', sleep: 'moon', sleepMinutes: 'moon', dose: 'pill' };
const CARE_TONES = { feed: 'milk', nursing: 'milk', bottle: 'formula', bottleMl: 'formula', stool: 'poop', urine: 'pee', sleep: 'sleep', sleepMinutes: 'sleep', dose: 'med' };
const DIAPER_REMINDER_AFTER = 3 * 60 * 60 * 1000;
const DIAPER_REMINDER_REPEAT = 30 * 60 * 1000;
const DIAPER_REMINDER_KEY = 'babyrecord.diaperAcknowledgment';

function careIcon(kind) {
  return `<span class="care-icon" data-tone="${CARE_TONES[kind] || 'med'}">${lineIcon(CARE_ICONS[kind] || 'pill')}</span>`;
}

function measure(value, unit) {
  return `<span class="care-average-measure">${value} <span class="care-average-unit">${unit}</span></span>`;
}

function durationMarkup(duration) {
  return duration.replace(/(\d+)\s*(天|小时|分钟)\s*/g, (_, value, unit) => measure(unit === '分钟' && duration.includes('小时') ? value.padStart(2, '0') : value, unit === '分钟' ? '分' : unit) + ' ').trim();
}
let selectedDate = '';
let statsEndDate = '';
let section = 'log';
let period = 7;
let metric = 'bottleMl';
let undoRecords = [];
let cycleRefresh;
let elapsedRefresh;
let diaperRefresh;
let diaperPromptSince;
let diaperAcknowledgment;
try { diaperAcknowledgment = JSON.parse(localStorage.getItem(DIAPER_REMINDER_KEY)); }
catch { /* 本机存储不可用时，继续使用当前页面的计时 */ }

function oldDoseEntries(records) {
  const entries = new Map();
  const recordedEvents = new Set(records.map((record) => record.doseEventId).filter(Boolean));
  for (const med of store.meds()) {
    if (!med.series && med.start && med.start === med.end) {
      entries.set('med:' + med.id, { date: med.start, time: '', updatedAt: med.updatedAt, title: med.name, detail: med.dose, legacy: '原用药记录' });
    }
    for (const event of medDoses(med)?.list || []) {
      if (!event.done || recordedEvents.has(event.id)) continue;
      entries.set('event:' + event.id, { date: event.date, time: '', updatedAt: event.updatedAt, title: med.name, legacy: '日程已完成' });
    }
  }
  return [...entries.values()];
}

function dailySummaryTiles(day) {
  const entries = [
    ['nursing', '母乳', measure(day.nursing, '次')],
    ['bottleMl', '瓶喂', measure(day.bottleMl, 'mL')],
    ['stool', '大便', measure(day.stool, '次')],
    ['urine', '小便', measure(day.urine, '次')],
    ['dose', '用药', measure(day.dose, '次')],
  ];
  return `<div class="care-tiles care-day-totals">${entries.map(([key, label, value]) =>
    `<div data-tone="${CARE_TONES[key]}"><strong>${value}</strong><span>${label}</span></div>`).join('')}</div>`;
}

function recentCareTimes(records, now, cycle) {
  const latest = {};
  for (const record of records) {
    if (cycle && careDay(record) !== cycle) continue;
    const key = record.kind === 'nursing' || record.kind === 'bottle' ? 'feed'
      : record.kind === 'stool' || record.kind === 'urine' ? record.kind
        : record.kind === 'sleep' && record.endDate ? 'wake' : '';
    if (!key) continue;
    const time = key === 'wake' ? atLocal(record.endDate, record.endTime) : atLocal(record.date, record.time);
    const timestamp = time.getTime();
    if (timestamp <= now && timestamp > (latest[key]?.timestamp ?? -Infinity)) latest[key] = { timestamp, record };
  }
  return latest;
}

function elapsedTime(since) {
  return since == null ? '—' : `<time data-care-since="${since}"></time>`;
}

function refreshCareElapsed(root) {
  clearTimeout(elapsedRefresh);
  const clocks = root.querySelectorAll('[data-care-since]');
  const tick = () => {
    if (!clocks[0]?.isConnected || document.hidden) return;
    const now = Date.now();
    for (const clock of clocks) {
      const minutes = Math.max(0, Math.floor((now - Number(clock.dataset.careSince)) / 60000));
      const duration = humanDuration(minutes * 60000);
      clock.innerHTML = durationMarkup(duration);
    }
    elapsedRefresh = setTimeout(tick, 60000 - now % 60000);
  };
  tick();
}

function openCareReminder(kind, title, action, acknowledge = closeSheet) {
  const heading = `care-${kind}-reminder`;
  const button = `care-${kind}-ack`;
  openSheet(`<h3 id="${heading}" class="care-reminder-title">${esc(title)}</h3>
    <button type="button" class="btn block" id="${button}">${esc(action)}</button>`, (panel) => {
    const confirm = panel.querySelector('#' + button);
    confirm.onclick = acknowledge;
    confirm.focus();
  }, undefined, { dismissible: false, labelledBy: heading });
}

function refreshDiaperReminder(root) {
  clearTimeout(diaperRefresh);
  const clock = root.querySelector('.care-quick [data-care-kind="urine"] [data-care-since]');
  const since = Number(clock?.dataset.careSince);
  if (document.getElementById('care-diaper-reminder') && since !== diaperPromptSince) closeSheet();
  if (!clock) return;

  const check = () => {
    if (!clock.isConnected || document.hidden || document.getElementById('care-diaper-reminder')) return;
    const acknowledgedAt = diaperAcknowledgment?.since === since ? diaperAcknowledgment.at : 0;
    const delay = Math.max(since + DIAPER_REMINDER_AFTER, acknowledgedAt + DIAPER_REMINDER_REPEAT) - Date.now();
    if (delay > 0 || document.querySelector('#sheet:not([hidden]), #alarm:not([hidden])')) {
      diaperRefresh = setTimeout(check, delay > 0 ? delay : 1000);
      return;
    }
    diaperPromptSince = since;
    openCareReminder('diaper', '该换尿布了', '现在就去换', () => {
      diaperAcknowledgment = { since, at: Date.now() };
      try { localStorage.setItem(DIAPER_REMINDER_KEY, JSON.stringify(diaperAcknowledgment)); }
      catch { /* 当前页面仍会按确认时间继续计时 */ }
      closeSheet();
      refreshDiaperReminder(root);
    });
  };
  // 让保存记录等同步操作先完成，再检查是否有其他弹窗占用。
  queueMicrotask(check);
}

function quickTile(kind, label, recent, onCurrentCycle, cycle) {
  const record = recent?.record;
  const method = kind === 'feed' && record ? (record.kind === 'nursing' ? ' 亲喂' : ' 瓶喂') : '';
  const recordedAt = record ? esc(record.time) : '—';
  const nextDay = record?.date > cycle ? '<span class="care-average-unit">次日</span> ' : '';
  const value = onCurrentCycle ? elapsedTime(recent?.timestamp) : nextDay + recordedAt;
  const detail = onCurrentCycle
    ? (record ? `距上次 · ${recordedAt}${method}` : '暂无记录')
    : (record ? '最后记录' + method : '该周期无记录');
  return `<button type="button" class="care-state-tile" data-care-kind="${kind}" data-tone="${CARE_TONES[kind]}" aria-label="${label}">
    <span class="care-tile-top">${careIcon(kind)}<span class="care-tile-label">${label}</span></span>
    <strong class="care-tile-value${onCurrentCycle ? ' care-quick-elapsed' : ''}">${value}</strong>
    <small class="care-tile-meta">${detail}</small>
  </button>`;
}

function quickActions(onCurrentCycle, canUndo, recent, sleep, cycle) {
  return `<section class="card care-quick">
    <div class="care-heading"><h2>${onCurrentCycle ? '快捷记录' : '补记当天'}</h2>
      <button type="button" class="care-link care-import-link" id="care-import">批量补录 ${lineIcon('r')}</button></div>
    <button type="button" class="btn block care-voice-button" id="care-voice" aria-label="语音听写">
      <span class="care-mic">${lineIcon('mic')}</span><span>语音听写，快速记录</span><small>“刚喂了60毫升”</small>
    </button>
    <div class="care-quick-grid">
      ${quickTile('feed', '喂奶', recent.feed, onCurrentCycle, cycle)}
      ${sleep}
      ${quickTile('stool', '大便', recent.stool, onCurrentCycle, cycle)}
      ${quickTile('urine', '小便', recent.urine, onCurrentCycle, cycle)}
    </div>
    ${canUndo ? '<button type="button" class="care-link" id="care-undo">撤销刚才记录</button>' : ''}
  </section>`;
}

function sleepCard(minutes, active, lastWake, editable, onCurrentCycle) {
  const since = active ? atLocal(active.date, active.time).getTime() : lastWake?.timestamp;
  const total = minutes ? formatSleepMinutes(minutes) : '';
  const status = active ? '睡眠中' : '活跃中';
  const interactive = editable && onCurrentCycle;
  const tag = interactive ? 'button' : 'section';
  const action = interactive ? ` type="button" id="care-sleep" aria-label="睡眠，${status}，${active ? '记录醒来' : '记录入睡'}"` : '';
  return `<${tag}${action} class="care-sleep care-state-tile${onCurrentCycle ? ' care-state-active' : ''}" data-tone="sleep">
    <span class="care-tile-top">${careIcon('sleep')}<span class="care-tile-label">睡眠</span>
      ${onCurrentCycle ? `<span class="care-sleep-status">${status}</span>` : ''}</span>
    ${onCurrentCycle ? `<strong class="care-tile-value care-sleep-elapsed" title="${active ? '距上次入睡' : '距上次醒来'}">${elapsedTime(since)}</strong>`
      : `<strong class="care-tile-value care-sleep-total">${total ? durationMarkup(total) : '—'}</strong>`}
    <small class="care-tile-meta">${total ? (onCurrentCycle ? '已睡 ' + total : '该周期总睡眠') : '暂无睡眠时长'}</small>
  </${tag}>`;
}

function dailyItemTile({ key, name, kind = 'dose', complete, state = '', details, eventId, existingDoseId, disabled = false }) {
  const statusId = 'care-med-status-' + key;
  return `<button type="button" class="care-med-tile ${state}" data-care-kind="${kind}"
    ${kind === 'dose' ? `data-care-medicine="${esc(name)}"` : ''}
    ${eventId ? `data-care-event-id="${esc(eventId)}"` : ''}
    ${existingDoseId ? `data-care-existing-dose="${esc(existingDoseId)}"` : ''} aria-label="${esc(name)}"
    aria-describedby="${statusId}" ${disabled ? 'disabled' : ''}>
    <span class="care-med-progress" aria-hidden="true"><span class="care-med-check${complete ? ' is-filled' : ''}">${complete ? lineIcon('check') : ''}</span></span>
    <strong>${esc(name)}</strong>
    <span class="care-med-details" id="${statusId}">
      ${details.filter(Boolean).map((detail) => `<small>${esc(detail)}</small>`).join('')}
    </span>
  </button>`;
}

function dailyItemsCard(records, date, onCurrentCycle, scheduleDate, thursdayPlan) {
  const doses = records.filter((record) => record.kind === 'dose' && careDay(record) === date).sort(careNewest);
  const ad = doses.find((record) => record.name === VITAMIN_AD);
  const adStatus = ad ? ['已完成', ad.time].filter(Boolean).join(' ') : '未完成';
  const { events, extra, arranged } = careSchedule(store.events(), scheduleDate, onCurrentCycle);
  const scheduled = events.filter(isK1Schedule);
  const plan = scheduled.length === 1 ? scheduled[0] : null;
  const plannedDoses = plan ? k1DosesForEvent(records, plan).sort(careNewest) : [];
  const existing = plannedDoses[0];
  const ambiguous = scheduled.length > 1 || plannedDoses.length > 1 ||
    !!(existing && (existing.date !== plan.date || existing.doseEventId && existing.doseEventId !== plan.id));
  const k1 = existing || doses.find((record) => isK1DoseName(record.name));
  const k1Time = k1 && (k1.time ? `${k1.time} 已服` : '时间未记');
  const k1Summary = ambiguous ? '请核对日程'
    : plan?.done ? (k1 ? '' : '日程已完成')
    : !plan ? (k1 ? '' : '无用药安排')
    : existing ? '待完成日程' : scheduleDate === date ? '待服' : '今日待服';
  const bathEvents = events.filter((event) => event.title === BATH_TITLE);
  const bath = bathEvents.find((event) => !event.done) ?? bathEvents[0];
  const total = 1 + Number(scheduled.length > 0) + Number(!!bath) + extra.length;
  const completed = Number(!!ad) + Number(!!plan?.done) + Number(!!bath?.done) + extra.filter((e) => e.done).length;
  return `<section class="card care-medicine">
    <div class="care-heading"><h2>${onCurrentCycle ? '今日事项' : '当日事项'}</h2>
      <span class="care-meta">已完成 ${completed} / ${total} 项</span></div>
    <div class="care-medicine-actions">
      ${dailyItemTile({ key: 'ad', name: VITAMIN_AD, complete: !!ad, state: 'is-daily', details: [adStatus] })}
      ${dailyItemTile({ key: 'k1', name: VITAMIN_K1, eventId: plan?.id, existingDoseId: existing?.id,
        disabled: !plan || plan.done || ambiguous, complete: !!plan && (plan.done || !!k1),
        state: scheduled.length ? 'is-scheduled' : '', details: [k1Time, k1Summary] })}
      ${dailyItemTile({ key: 'bath', name: BATH_TITLE, kind: 'bath', eventId: bath?.id, disabled: !bath,
        complete: !!bath?.done, state: bath ? 'is-scheduled' : '',
        details: [bath ? bath.time || '全天' : '无洗澡安排', bath?.done ? '已完成' : ''] })}
      ${extra.map((e) => scheduleRow(e, scheduleDate, onCurrentCycle)).join('')}
    </div>
    ${arranged.length ? `<section class="care-arranged" aria-label="已安排">
      <h3>已安排</h3>${arranged.map((e) => scheduleRow(e, scheduleDate, true)).join('')}
    </section>` : ''}
    ${thursdayPlan && (thursdayPlan.changes.length || thursdayPlan.blocked.length)
      ? '<button type="button" class="care-link" id="care-k1-thursday">K1 改到周四</button>' : ''}
  </section>`;
}

function dailyLog(date, records, historical, editable) {
  const rows = [...records, ...historical].filter((record) => record.kind === 'sleep' ? sleepOnDay(record, date) : careDay(record) === date).sort(careNewest);
  const paper = rows.filter((record) => record.paper);
  const renderRow = (record) => {
    const continued = record.kind === 'sleep' && careDay(record) !== date;
    const time = continued ? '续睡' : record.time || (record.kind === 'dose' ? '时间未记' : '—');
    const details = record.legacy ? record.detail : careDetail(record);
    const parts = details ? details.split(' · ') : [];
    let inline = '';
    if (record.kind === 'bottle') inline = parts.shift();
    if (record.kind === 'sleep' && record.endDate) inline = parts.pop();
    const content = `<span class="care-time">${record.date > date ? '次日<br>' : ''}${esc(time)}</span>${careIcon(record.kind || 'dose')}<span class="care-row-content">
      <span class="care-row-main"><strong>${esc(record.title || (record.kind === 'dose' ? record.name : LABEL[record.kind]))}</strong>${inline ? ` <span class="care-inline-detail">${esc(inline)}</span>` : ''}</span>
      <small>${[record.legacy, ...parts, record.note].filter(Boolean).map(esc).join(' · ')}</small></span>`;
    return `<li>${editable && !record.legacy
      ? `<button type="button" class="care-row" data-care-id="${esc(record.id)}">${content}<span class="care-edit"><span class="agy-sr">编辑</span>${lineIcon('more')}</span></button>`
      : `<div class="care-row">${content}</div>`}</li>`;
  };
  return `<section class="card care-timeline"><div class="care-heading"><h2>当天记录</h2><span class="care-meta">共 ${rows.length} 条</span></div>
    ${rows.length ? `<ul>${rows.filter((record) => !record.paper).map(renderRow).join('')}
      ${paper.length ? `<li><details class="care-paper-page">
        <summary>纸本记录 <span class="small muted">08:00 至次日 08:00 · ${paper.length} 项</span></summary>
        <ul>${paper.map(renderRow).join('')}</ul>
      </details></li>` : ''}</ul>` : '<p class="small muted">这一天还没有记录。</p>'}
    <a class="care-link" href="#/growth">查看原用药记录</a>
  </section>`;
}

function renderStats({ daily, totals, daysWithValues, recordedDays, dosesByName, milkByType }, chart) {
  const buttons = (list, attr, active) => list.map(([id, label]) =>
    `<button type="button" ${attr}="${id}" ${CARE_TONES[id] ? `data-tone="${CARE_TONES[id]}"` : ''} aria-pressed="${id === active}">${label}</button>`).join('');
  const dailyVolume = (ml, days) => DAILY_VOLUME.format(ml / days);
  const dailyCount = (count, days) => DAILY_COUNT.format(count / days);
  const metrics = Object.entries(STAT_LABELS);
  const average = (key) => {
    const days = daysWithValues[key];
    if (!days) return '<span class="care-average-empty">—</span>';
    const total = totals[key];
    if (key === 'sleepMinutes') {
      return `<span class="care-average-duration">${durationMarkup(formatSleepMinutes(total / days))}</span>`;
    }
    if (key === 'bottleMl') return measure(dailyVolume(total, days), 'mL/天');
    return measure(dailyCount(total, days), '次/天');
  };
  const dailyValue = (day, key) => {
    const value = day[key];
    if (key === 'sleepMinutes') return value ? formatSleepMinutes(value) : '—';
    return key === 'bottleMl' ? `${value} mL` : value;
  };
  return `
    <section class="card care-stats">
      <div class="care-heading care-stats-heading"><h2 class="care-average-heading">近 ${period} 天日均<span class="agy-sr">汇总</span></h2>
        <div class="care-pills care-stat-period" aria-label="统计区间">${buttons([7, 30, 90].map((n) => [n, `${n}天`]), 'data-care-period', period)}</div></div>
      <p class="small muted">${cnDate(daily[0].date, true)} — ${cnDate(daily.at(-1).date, true)} · ${recordedDays
        ? '各项日均只计该项大于 0 的日期' : '这段时间还没有记录'}</p>
      <div class="care-tiles care-average-tiles">
        ${metrics.map(([key, label]) => `<button class="care-stat-tile" type="button" data-care-metric="${key}" data-tone="${CARE_TONES[key]}" aria-pressed="${key === metric}">
          <span class="care-tile-top">${careIcon(key)}<span class="care-tile-label">${label}</span></span>
          <strong class="care-tile-value">${average(key)}</strong></button>`).join('')}
      </div>
    </section>
    <section class="card care-stats care-trend-card" data-tone="${CARE_TONES[metric]}">
      <div class="care-heading"><h2>每日趋势</h2><span class="care-meta">日均 ${average(metric)}</span></div>
      <div class="care-pills care-trend-pills" aria-label="趋势指标">${buttons(metrics, 'data-care-metric', metric)}</div>
      ${chart}
      <details class="care-breakdown">
        <summary>查看每日明细 ${lineIcon('r')}</summary>
        ${milkByType.length ? `<p class="small muted care-average">各奶类日均 · ${milkByType.map(([label, ml, days]) => `${label} ${dailyVolume(ml, days)} mL/天`).join(' · ')}</p>` : ''}
        ${daysWithValues.nursingMl ? `<p class="small muted care-average">亲喂实测日均 ${dailyVolume(totals.nursingMl, daysWithValues.nursingMl)} mL/天 · ${dailyCount(totals.nursingMeasured, daysWithValues.nursingMeasured)} 次测量/天</p>` : ''}
        ${dosesByName.length ? `<ul class="care-dose-totals" aria-label="按药品统计">${dosesByName.map(([name, n, days]) =>
          `<li><span>${esc(name)}</span><b>${dailyCount(n, days)} 次/天</b></li>`).join('')}</ul>` : ''}
        <table>
          <thead><tr><th>日期</th>${metrics.map(([, label]) => `<th>${label}</th>`).join('')}</tr></thead>
          <tbody>${[...daily].reverse().map((d) => `<tr><th scope="row">${cnDate(d.date)}</th>
            ${metrics.map(([key]) => `<td>${dailyValue(d, key)}</td>`).join('')}</tr>`).join('')}</tbody>
        </table>
      </details>
      <p class="small muted care-caption">按实际录入汇总。无记录的日期不代表未喂养或未用药。</p>
    </section>`;
}

function openK1ThursdaySheet(plan) {
  if (!requireEditEvents()) return;
  const formatChanges = ({ changes }) => JSON.stringify(changes.map(({ event, date }) => [event.id, event.updatedAt, date]));
  const { changes, blocked } = plan;
  openSheet(`<h3>维生素K1改到周四</h3>
    ${changes.length ? `<p class="small">将 ${changes.length} 次待完成的周二日程改到同一周的周四。</p>
      <ul class="cc-list">${changes.map(({ event, date }) => `<li><span class="cc-old">${cnDate(event.date)} 周二</span> →
        <b class="cc-new">${cnDate(date)} 周四</b> ${esc(event.time)}</li>`).join('')}</ul>` : ''}
    ${blocked.length ? `<p class="small muted">有 ${blocked.length} 条日程所在周已有其他 K1 日程或服用记录，请先核对。
      ${blocked.map((event) => cnDate(event.date)).join('、')}</p>` : ''}
    <div class="btn-row"><button type="button" class="btn ghost" id="care-k1-cancel">${changes.length ? '取消' : '关闭'}</button>
      ${changes.length ? '<button type="button" class="btn" id="care-k1-confirm">改到周四</button>' : ''}</div>`, (sheet) => {
    sheet.querySelector('#care-k1-cancel').onclick = closeSheet;
    const confirm = sheet.querySelector('#care-k1-confirm');
    if (confirm) confirm.onclick = () => {
      if (!requireEditEvents()) return;
      const current = k1ThursdayPlan(store.events(), store.care(), todayStr());
      if (formatChanges(current) !== formatChanges(plan)) {
        closeSheet();
        toast('K1 日程已有变化，请重新核对');
        return;
      }
      try { store.upsertEvents(current.changes.map(({ event, date, reminders }) => ({ ...event, date, reminders }))); }
      catch { toast('K1 日程未保存，请重试'); return; }
      closeSheet();
      toast(`已将 ${changes.length} 次 K1 日程改到周四`);
      const alarms = changes.map(({ event }) => store.getEvent(event.id)).filter((event) => alarmState(event) === 'changed');
      if (alarms.length === 1) openAlarmSheet(alarms[0]);
      if (alarms.length > 1) openAlarmBatchSheet(alarms.map((event) => event.id));
    };
  });
}

export function renderCare(root) {
  const now = Date.now();
  const [today, time] = toLocalInput(now).split('T');
  const { babyName, babyBirthday } = store.state.settings;
  const age = ageOnDate(babyBirthday, today);
  const totalDays = age ? daysBetween(babyBirthday, today) + 1 : 0;
  const editProfile = canEditProfile();
  const ageText = age ? `已出生${age}` : editProfile ? '点此设置生日' : '未设置生日';
  const dateText = `${cnDate(today, true)} ${weekday(today)}`;
  const currentCycle = feedingCycleDate(today, time);
  const isStats = section === 'stats';
  const defaultDate = isStats ? addDays(currentCycle, -1) : currentCycle;
  const latestDate = isStats ? defaultDate : currentCycle;
  const chosenDate = isStats ? statsEndDate : selectedDate;
  const date = chosenDate && chosenDate <= latestDate ? chosenDate : defaultDate;
  const editable = canEditGrowth();
  const records = store.care();
  const historical = oldDoseEntries(records);
  const onCurrentCycle = date === currentCycle;
  const scheduleDate = onCurrentCycle ? today : date;
  const thursdayPlan = !isStats && editable && onCurrentCycle ? k1ThursdayPlan(store.events(), records, today) : null;
  const sleepingNow = !isStats && onCurrentCycle ? activeSleep(records) : null;
  const recent = isStats ? {} : recentCareTimes(records, now, onCurrentCycle ? '' : date);
  const canUndo = () => undoRecords.length > 0 &&
    undoRecords.every((record) => careDay(record) === date && store.getCare(record.id)?.updatedAt === record.updatedAt);
  const report = summarizeCare(records, historical, date, isStats ? period : 1);
  const trend = isStats ? careTrend(report.daily, metric, STAT_LABELS[metric], report.daysWithValues[metric]
    ? report.totals[metric] / report.daysWithValues[metric] : null) : null;
  const statsWeek = isStats && (period === 7 ? report : summarizeCare(records, [], date, 7));
  const analysis = statsWeek ? renderFeedingAnalysis(feedingAnalysis(records, store.growth(), store.state.settings, currentCycle, historical, statsWeek)) : '';
  const dateBadge = date === today ? '今天' : date === addDays(today, -1) ? '昨天' : '';
  const sleep = isStats ? '' : sleepCard(report.totals.sleepMinutes, sleepingNow, recent.wake, editable, onCurrentCycle);
  const nextChange = Math.min(atLocal(addDays(currentCycle, 1), FEEDING_DAY_START).getTime(), atLocal(addDays(today, 1)).getTime());
  clearTimeout(cycleRefresh);
  cycleRefresh = setTimeout(() => {
    if (root.querySelector('.care-page')) renderCare(root);
  }, nextChange - now);
  root.innerHTML = `<div class="care-page">
    <header class="topbar care-topbar">
      <div class="care-profile">
        <img src="icons/icon-192.png" alt="" width="34" height="34">
        <div class="care-profile-text">
          <h1><span class="care-profile-name">${esc((babyName || '').trim() || '宝宝记录')}</span>${totalDays ? `<span class="title-days">（${totalDays}天）</span>` : ''}</h1>
          <div class="sub">${esc(ageText)} · <span>${esc(dateText)}</span></div>
        </div>
        ${editProfile ? '<button type="button" id="care-profile-edit" aria-label="编辑宝宝名字和出生资料"></button>' : ''}
      </div>
      <div class="care-switch care-pills" aria-label="喂养页面">
        <button type="button" data-care-section="log" aria-pressed="${section === 'log'}">记录</button>
        <button type="button" data-care-section="stats" aria-pressed="${section === 'stats'}">统计</button>
      </div></header>
    <div class="care-date-nav">
      <button type="button" id="care-back" aria-label="前一天">${lineIcon('l')}</button>
      <label class="care-date-label">
        <span aria-hidden="true">${esc(date.replace(/^(\d+)-(\d+)-(\d+)$/, (_, y, m, d) => `${y}年${Number(m)}月${Number(d)}日`))}</span>
        ${dateBadge ? `<small aria-hidden="true">${dateBadge}</small>` : ''}
        <input type="date" id="care-day" aria-label="${isStats ? '统计截止日期' : '记录周期日期'}" value="${esc(date)}" max="${latestDate}">
      </label>
      <button type="button" id="care-next" aria-label="后一天" ${date >= latestDate ? 'disabled' : ''}>${lineIcon('r')}</button>
    </div>
    <div class="care-cycle-guide">
      <p>${lineIcon('clock')}${isStats ? `每天 ${FEEDING_DAY_START} 纳入刚结束的喂养周期` : `${cnDate(date)} ${FEEDING_DAY_START} 至次日 ${FEEDING_DAY_START} · 凌晨归入本周期`}</p>
      ${date !== defaultDate ? `<button type="button" class="care-link" id="care-today">${isStats ? '最近一期' : currentCycle === today ? '今天' : '当前周期'}</button>` : ''}
    </div>
    ${section === 'log' ? `${editable ? quickActions(onCurrentCycle, canUndo(), recent, sleep, date) : `<div class="card">${sleep}</div>`}
      ${editable ? dailyItemsCard(records, date, onCurrentCycle, scheduleDate, thursdayPlan) : ''}
      <section class="card"><div class="care-heading"><h2>${date === today ? '今天' : cnDate(date)}汇总</h2>
        <button type="button" class="care-link" aria-label="查看统计" data-care-section="stats">统计 ${lineIcon('r')}</button></div>${dailySummaryTiles(report.totals)}</section>
      ${dailyLog(date, records, historical, editable)}` : renderStats(report, trend.html) + analysis}
  </div>`;
  trend?.bind(root);
  if (editable && !isStats) bindCareSchedule(root, scheduleDate, onCurrentCycle);
  refreshCareElapsed(root);
  refreshDiaperReminder(root);
  const profile = root.querySelector('#care-profile-edit');
  if (profile) profile.onclick = () => openBabyProfile();

  const setDate = (next) => {
    if (isStats) {
      if (next && next <= latestDate) statsEndDate = next === defaultDate ? '' : next;
    } else {
      const [today, time] = toLocalInput(Date.now()).split('T');
      const currentCycle = feedingCycleDate(today, time);
      if (next && next <= currentCycle) selectedDate = next === currentCycle ? '' : next;
    }
    renderCare(root);
  };
  root.querySelector('#care-day').onchange = (event) => setDate(event.target.value);
  root.querySelector('#care-back').onclick = () => setDate(addDays(date, -1));
  root.querySelector('#care-next').onclick = () => setDate(addDays(date, 1));
  const resetDate = root.querySelector('#care-today');
  if (resetDate) resetDate.onclick = () => {
    if (isStats) statsEndDate = '';
    else selectedDate = '';
    renderCare(root);
  };
  root.querySelectorAll('[data-care-section]').forEach((button) => {
    button.onclick = () => { section = button.dataset.careSection; renderCare(root); };
  });
  root.querySelectorAll('[data-care-period]').forEach((button) => {
    button.onclick = () => { period = Number(button.dataset.carePeriod); renderCare(root); };
  });
  root.querySelectorAll('[data-care-metric]').forEach((button) => {
    button.onclick = () => { metric = button.dataset.careMetric; renderCare(root); };
  });
  const showSleep = (saved) => {
    undoRecords = [];
    setDate(sleepOnDay(saved[0], date) ? date : careDay(saved[0]));
  };
  const sleepTile = root.querySelector('#care-sleep');
  if (sleepTile) sleepTile.onclick = () => {
    const active = activeSleep(store.care());
    openEditor('sleep', date, active, showSleep, { sleepAction: active ? 'wake' : 'start' });
  };
  const voice = root.querySelector('#care-voice');
  if (voice) {
    const openVoice = () => {
      if (document.querySelector('#care-voice-thread')) return;
      openCareVoice({ day: selectedDate, onSaved: (records) => {
        undoRecords = [];
        setDate(careDay(records[0]));
      } });
    };
    voice.onclick = openVoice;
    let touchStart;
    voice.addEventListener('touchstart', (event) => {
      touchStart = event.touches.length === 1 ? event.touches[0] : null;
    }, { passive: true });
    voice.addEventListener('touchend', (event) => {
      const touch = event.changedTouches[0];
      if (!touchStart || !touch || event.touches.length || touch.identifier !== touchStart.identifier
          || Math.hypot(touch.clientX - touchStart.clientX, touch.clientY - touchStart.clientY) > 10) return;
      event.preventDefault();
      openVoice();
    }, { passive: false });
  }
  const thursday = root.querySelector('#care-k1-thursday');
  if (thursday) thursday.onclick = () => openK1ThursdaySheet(thursdayPlan);
  const importButton = root.querySelector('#care-import');
  if (importButton) importButton.onclick = () => openCareImport((records) => {
    undoRecords = [];
    setDate(careDay(records[0]));
  });
  root.querySelectorAll('[data-care-kind]').forEach((button) => {
    button.onclick = () => {
      const { careKind, careMedicine, careEventId, careExistingDose } = button.dataset;
      const event = careEventId && store.getEvent(careEventId);
      if (careKind === 'bath') {
        if (event) openEventDetail(event);
        return;
      }
      const existing = careExistingDose ? store.getCare(careExistingDose) : null;
      if (careMedicine === VITAMIN_K1 && (!event || careExistingDose && !existing)) {
        renderCare(root);
        toast('维生素K1的日程或记录已更新，请重新查看');
        return;
      }
      openEditor(careKind, date, existing, (saved) => {
        undoRecords = existing ? [] : saved;
        setDate(careDay(saved[0]));
      }, { doseName: existing?.name ?? careMedicine, scheduledDose: event ? { ...event } : null });
    };
  });
  root.querySelectorAll('[data-care-id]').forEach((button) => {
    button.onclick = () => {
      const existing = store.getCare(button.dataset.careId);
      if (existing) openEditor(existing.kind, careDay(existing), existing, (saved) => setDate(careDay(saved[0])),
        { doseName: existing.doseEventId ? existing.name : '' });
    };
  });
  const undo = root.querySelector('#care-undo');
  if (undo) undo.onclick = () => {
    if (!requireEditEvents() || !canUndo()) return;
    try { store.deleteCareBatch(undoRecords.map((record) => record.id)); undoRecords = []; renderCare(root); toast('已撤销'); }
    catch { toast('撤销未保存，请重试'); }
  };
}

function openEditor(kind, cycle, existing, onSaved, { sleepAction = '', doseName = '', scheduledDose = null } = {}) {
  if (!requireEditEvents('当前身份可以查看喂养记录')) return;
  const pickingFeed = kind === 'feed';
  const feeding = pickingFeed || Object.hasOwn(FEED_CHOICES, kind);
  const toileting = kind === 'stool' || kind === 'urine';
  const sleeping = kind === 'sleep';
  const starting = sleepAction === 'start';
  const waking = sleepAction === 'wake';
  const showWake = sleeping && !starting;
  const requireWake = waking || showWake && !!existing?.endDate;
  const initialFeed = feeding ? existing?.kind || '' : '';
  const [today, now] = toLocalInput(Date.now()).split('T');
  const currentCycle = feedingCycleDate(today, now);
  const fixedDate = scheduledDose?.date || (existing?.doseEventId ? existing.date : '');
  const date = fixedDate || (existing?.date ?? (cycle === currentCycle ? today : cycle));
  const time = existing?.time ?? ((fixedDate ? date === today : cycle === currentCycle && (!sleeping || starting)) ? now : '');
  const endDate = existing?.endDate ?? (waking ? cycle === currentCycle ? today : cycle : '');
  const endTime = existing?.endTime ?? (waking && cycle === currentCycle ? now : '');
  const title = starting ? '记录入睡' : waking ? '记录醒来'
    : (existing ? '编辑' : '记录') + (feeding ? '喂奶' : doseName || LABEL[kind]);
  const field = (name, label, attrs) => `<div class="field"><label for="care-${name}">${label}</label>
    <input class="input" id="care-${name}" name="${name}" ${attrs}></div>`;
  const select = (name, label, choices, value) => `<div class="field"><label for="care-${name}">${label}</label>
    <select class="input care-select" id="care-${name}" name="${name}">${Object.entries(choices).map(([id, option]) =>
      `<option value="${id}" ${id === value ? 'selected' : ''}>${option}</option>`).join('')}</select></div>`;
  openSheet(`<h3>${esc(title)}</h3>
    <form id="care-form" novalidate>
      ${!waking ? `<div class="care-form-date">${field('date', sleeping ? '入睡日期' : '实际日期', `type="date" value="${esc(date)}" max="${today}" ${fixedDate ? 'readonly' : ''}`)}
        ${field('time', sleeping ? '入睡时间' : kind === 'dose' ? '时间（可选）' : '时间', `type="time" value="${esc(time)}"`)}</div>` : ''}
      ${showWake ? `<div class="care-form-date">
        ${field('endDate', '醒来日期', `type="date" value="${esc(endDate)}" max="${today}"`)}
        ${field('endTime', '醒来时间', `type="time" value="${esc(endTime)}"`)}
      </div>` : ''}
      ${!waking ? '<p class="small muted" id="care-cycle-preview" aria-live="polite"></p>' : ''}
      ${scheduledDose ? `<p class="small muted">保存后同步完成日程「${esc(scheduledDose.title)}」。</p>` : ''}
      ${feeding ? `<fieldset class="care-options" aria-label="喂奶方式">
        ${Object.entries(FEED_CHOICES).map(([id, label]) => `<label>
          <input type="${pickingFeed ? 'checkbox' : 'radio'}" name="feed" value="${id}" ${id === initialFeed ? 'checked' : ''}>
          <span>${label}</span></label>`).join('')}
        </fieldset>
        <div id="care-bottle-fields" ${initialFeed !== 'bottle' ? 'hidden' : ''}>${field('ml', '实际喝下的奶量（mL）',
          `type="number" inputmode="decimal" min="0.1" step="0.1" value="${esc(existing?.kind === 'bottle' ? existing.ml : '')}"`)}</div>
        <div id="care-nursing-fields" ${initialFeed !== 'nursing' ? 'hidden' : ''}>${field('minutes', '亲喂时长（分钟 · 可选）',
          `type="number" inputmode="numeric" min="1" step="1" value="${esc(existing?.minutes)}"`)}</div>` : ''}
      ${kind === 'stool' ? select('stool', '性状（可选）', { '': '未标注', ...STOOL_TYPES }, existing?.stool || '') : ''}
      ${kind === 'dose' && !doseName ? `${field('name', '药品或补充剂', `maxlength="60" value="${esc(existing?.name)}"`)}
        <div class="care-pills care-dose-options">${[...new Set([...DOSE_SUGGESTIONS, ...store.meds().map((m) => m.name).filter(Boolean)])].slice(0, 8)
          .map((name) => `<button type="button" data-dose-name="${esc(name)}">${esc(name)}</button>`).join('')}</div>
        ${field('dose', '本次实际用量（可选）', `maxlength="80" value="${esc(existing?.dose)}"`)}` : ''}
      ${!sleepAction ? field('note', '备注（可选）', `maxlength="160" value="${esc(existing?.note)}"`) : ''}
      <p class="care-error small" role="alert" id="care-error" hidden></p>
      <div class="btn-row"><button type="button" class="btn ghost" id="care-cancel">取消</button>
        <button type="submit" class="btn">${toileting && !existing ? '确认记录' : '保存'}</button></div>
      ${existing && !waking ? '<button type="button" class="btn danger block care-delete" id="care-delete">删除这条记录</button>' : ''}
    </form>`, (sheet) => {
    const form = sheet.querySelector('#care-form');
    const dateInput = form.elements.namedItem(waking ? 'endDate' : 'date');
    const timeInput = form.elements.namedItem(waking ? 'endTime' : 'time');
    const cyclePreview = sheet.querySelector('#care-cycle-preview');
    const followCycle = !fixedDate && (!existing || waking) && (cycle !== currentCycle || today !== currentCycle);
    let dateEdited = false;
    const updateCycle = () => {
      if (!cyclePreview) return;
      if (!dateInput.value || !timeInput.value && kind !== 'dose') {
        cyclePreview.textContent = '早上 ' + FEEDING_DAY_START + ' 前的记录归入前一天的周期。';
        return;
      }
      const day = feedingCycleDate(dateInput.value, timeInput.value);
      const nextMorning = day !== dateInput.value ? ' · 次日 ' + timeInput.value : '';
      cyclePreview.textContent = (sleeping ? '入睡于 ' : '计入 ') + cnDate(day) + '周期' + nextMorning;
    };
    dateInput.oninput = () => { dateEdited = true; updateCycle(); };
    timeInput.oninput = () => {
      if (followCycle && !dateEdited) dateInput.value = careCalendarDate(cycle, timeInput.value);
      updateCycle();
    };
    updateCycle();
    const showError = (message) => {
      const error = sheet.querySelector('#care-error');
      error.textContent = message;
      error.hidden = false;
    };
    const outdated = () => existing && store.getCare(existing.id)?.updatedAt !== existing.updatedAt;
    sheet.querySelector('#care-cancel').onclick = closeSheet;
    sheet.querySelectorAll('[data-dose-name]').forEach((button) => {
      button.onclick = () => { form.elements.namedItem('name').value = button.dataset.doseName; };
    });
    if (feeding) {
      const bottle = sheet.querySelector('#care-bottle-fields');
      const nursing = sheet.querySelector('#care-nursing-fields');
      const bottleChoice = form.querySelector('[name="feed"][value="bottle"]');
      const nursingChoice = form.querySelector('[name="feed"][value="nursing"]');
      const updateFeedFields = () => {
        bottle.hidden = !bottleChoice.checked;
        nursing.hidden = !nursingChoice.checked || bottleChoice.checked;
      };
      bottleChoice.onchange = nursingChoice.onchange = updateFeedFields;
    }
    form.onsubmit = async (event) => {
      event.preventDefault();
      const submit = form.querySelector('button[type="submit"]');
      if (submit.disabled || !requireEditEvents()) return;
      if (outdated()) { showError('这条记录已更新，请关闭后重新打开'); return; }
      const data = new FormData(form);
      if (requireWake && (!data.get('endDate') || !data.get('endTime'))) {
        showError('请填写醒来的日期和时间');
        return;
      }
      const kinds = feeding ? data.getAll('feed') : [kind];
      if (!kinds.length) {
        showError('至少选择母乳或瓶喂');
        return;
      }
      const inputs = kinds.map((selected) => ({
        id: existing?.id, kind: selected, date: data.get('date') ?? existing?.date,
        time: data.get('time') ?? existing?.time, note: data.get('note') ?? existing?.note,
        ml: selected === 'bottle' ? data.get('ml') : existing?.kind === 'nursing' ? existing.ml : null,
        milk: existing?.milk, minutes: kinds.includes('bottle') ? null : data.get('minutes'),
        stool: data.get('stool'), name: doseName || data.get('name'), dose: doseName ? (existing?.dose ?? '1') : data.get('dose'),
        paper: existing?.paper, endDate: data.get('endDate'), endTime: data.get('endTime'),
      }));
      const latest = toLocalInput(Date.now());
      const error = inputs.map((input) => validateCare(input, latest)).find(Boolean);
      if (error) { showError(error); return; }
      let saved;
      try {
        if (scheduledDose) {
          submit.disabled = true;
          const record = await store.recordScheduledK1(inputs[0], scheduledDose, existing?.updatedAt);
          if (!record) {
            submit.disabled = false;
            showError('维生素K1的日程或记录已更新，请关闭后重新查看');
            return;
          }
          saved = [record];
        } else if (starting) {
          const { date, time } = inputs[0];
          const started = store.startSleep(date, time);
          if (!started) { showError('已有一段睡眠正在记录，请先记录醒来'); return; }
          saved = [started];
        } else if (waking) {
          const input = inputs[0];
          saved = store.finishSleep(input.endDate, input.endTime);
          if (!saved.length) { showError('这段睡眠已结束'); return; }
        } else {
          saved = existing ? [store.upsertCare(inputs[0])] : store.addCare(inputs);
        }
      } catch (error) {
        submit.disabled = false;
        showError(waking && error.message === '醒来时间不能早于入睡时间'
          ? error.message : '本机保存失败，请重试');
        return;
      }
      closeSheet();
      onSaved(saved);
      if (saved.some((record) => record.kind === 'nursing')) {
        openCareReminder('nursing', '记得抹乳头膏哦！', '现在去抹！');
      } else {
        toast('已保存');
      }
    };
    const del = sheet.querySelector('#care-delete');
    if (del) del.onclick = async () => {
      if (!await confirmSheet('确定删除这条记录？已同步的家庭设备也会更新。', '删除', true) || !requireEditEvents()) return;
      if (outdated()) { toast('这条记录已更新，请重新打开'); return; }
      try { store.deleteCare(existing.id); toast('已删除'); }
      catch { toast('删除未保存，请重试'); }
    };
  });
}
