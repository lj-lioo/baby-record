import { CARE_LABELS as LABEL, FEEDING_DAY_START, STOOL_TYPES, activeSleep, careCalendarDate, careDay, careDetail, careNewest, feedingCycleDate, formatSleepMinutes, sleepOnDay, summarizeCare, validateCare } from '../care.js';
import { addDays, atLocal, cnDate, humanDuration, toLocalInput } from '../dates.js';
import { medDoses } from '../growth.js';
import { canEditGrowth, requireEditEvents } from '../roles.js';
import { store } from '../store.js';
import { closeSheet, confirmSheet, esc, lineIcon, openSheet, toast } from '../ui.js';
import { openCareVoice } from './care-voice.js';
import { openCareImport } from './care-import.js';
import { careTrend } from './care-trend.js';

const DOSE_SUGGESTIONS = ['维生素AD', '维生素K1', '益生菌'];
const STAT_LABELS = { nursing: '母乳', bottleMl: '奶粉', stool: '大便', urine: '小便', sleepMinutes: '睡眠', dose: '用药' };
const DAILY_COUNT = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const DAILY_VOLUME = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const FEED_CHOICES = { nursing: '母乳', bottle: '瓶喂' };
const CARE_ICONS = { feed: 'bottle', nursing: 'drop', bottle: 'bottle', bottleMl: 'bottle', stool: 'poop', urine: 'drop', sleep: 'moon', sleepMinutes: 'moon', dose: 'pill' };
const CARE_TONES = { feed: 'milk', nursing: 'milk', bottle: 'formula', bottleMl: 'formula', stool: 'poop', urine: 'pee', sleep: 'sleep', sleepMinutes: 'sleep', dose: 'med' };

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

function oldDoseEntries() {
  const entries = new Map();
  for (const med of store.meds()) {
    if (!med.series && med.start && med.start === med.end) {
      entries.set('med:' + med.id, { date: med.start, time: '', updatedAt: med.updatedAt, title: med.name, detail: med.dose, legacy: '原用药记录' });
    }
    for (const event of medDoses(med)?.list || []) {
      if (!event.done) continue;
      entries.set('event:' + event.id, { date: event.date, time: '', updatedAt: event.updatedAt, title: med.name, legacy: '日程已完成' });
    }
  }
  return [...entries.values()];
}

function dailySummaryTiles(day) {
  const entries = [
    ['nursing', '母乳', measure(day.nursing, '次')],
    ['bottleMl', '瓶喂', measure(day.bottleMl, 'mL')],
    ['stool', '便/尿', `${day.stool}/${day.urine}`],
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
    <span class="care-tile-top">${careIcon(kind)}<span class="care-tile-label">${label}</span><span class="care-add-dot">${lineIcon('plus')}</span></span>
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
  const title = active ? '睡眠中' : onCurrentCycle ? '清醒' : '睡眠';
  const since = active ? atLocal(active.date, active.time).getTime() : lastWake?.timestamp;
  const showAction = editable && onCurrentCycle;
  const total = minutes ? formatSleepMinutes(minutes) : '';
  return `<section class="care-sleep care-state-tile${onCurrentCycle ? ' care-state-active' : ''}" data-tone="sleep">
    <div class="care-tile-top">${careIcon('sleep')}<h2 class="care-tile-label">${title}</h2>
      ${showAction ? `<button type="button" class="care-sleep-action" id="care-sleep-${active ? 'end' : 'start'}">${active ? '醒来' : '睡觉'}</button>` : ''}</div>
    ${onCurrentCycle ? `<strong class="care-tile-value care-sleep-elapsed" title="${active ? '距上次入睡' : '距上次醒来'}">${elapsedTime(since)}</strong>`
      : `<strong class="care-tile-value care-sleep-total">${total ? durationMarkup(total) : '—'}</strong>`}
    <small class="care-tile-meta">${total ? (onCurrentCycle ? '已睡 ' + total : '该周期总睡眠') : '暂无睡眠时长'}</small>
  </section>`;
}

function medicineCard(records, date, current) {
  const doses = records.filter((record) => record.kind === 'dose' && careDay(record) === date).sort(careNewest);
  const latest = DOSE_SUGGESTIONS.map((name) => doses.find((record) => record.name === name));
  return `<section class="card care-medicine">
    <div class="care-heading"><h2>${current ? '今日用药' : '当日用药'}</h2>
      <span class="care-meta">已服 ${latest.filter(Boolean).length} / ${DOSE_SUGGESTIONS.length}</span></div>
    <div class="care-medicine-actions">
      ${DOSE_SUGGESTIONS.map((name, index) => {
        const entry = latest[index];
        return `<button type="button" class="care-med-tile${entry ? ' is-taken' : ''}" data-care-kind="dose" data-care-medicine="${esc(name)}" aria-label="${esc(name)}">
          <span class="care-med-check">${entry ? lineIcon('check') : ''}</span>
          <strong>${esc(name)}</strong><small>${entry ? `${esc(entry.time)} 已服`.trim() : '未记录'}</small></button>`;
      }).join('')}
    </div>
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

export function renderCare(root) {
  const now = Date.now();
  const [today, time] = toLocalInput(now).split('T');
  const currentCycle = feedingCycleDate(today, time);
  const isStats = section === 'stats';
  const defaultDate = isStats ? addDays(currentCycle, -1) : currentCycle;
  const latestDate = isStats ? defaultDate : currentCycle;
  const chosenDate = isStats ? statsEndDate : selectedDate;
  const date = chosenDate && chosenDate <= latestDate ? chosenDate : defaultDate;
  const editable = canEditGrowth();
  const records = store.care();
  const historical = oldDoseEntries();
  const onCurrentCycle = date === currentCycle;
  const sleepingNow = !isStats && onCurrentCycle ? activeSleep(records) : null;
  const recent = isStats ? {} : recentCareTimes(records, now, onCurrentCycle ? '' : date);
  const canUndo = () => undoRecords.length > 0 &&
    undoRecords.every((record) => careDay(record) === date && store.getCare(record.id)?.updatedAt === record.updatedAt);
  const report = summarizeCare(records, historical, date, isStats ? period : 1);
  const trend = isStats ? careTrend(report.daily, metric, STAT_LABELS[metric], report.daysWithValues[metric]
    ? report.totals[metric] / report.daysWithValues[metric] : null) : null;
  const dateBadge = date === today ? '今天' : date === addDays(today, -1) ? '昨天' : '';
  const sleep = isStats ? '' : sleepCard(report.totals.sleepMinutes, sleepingNow, recent.wake, editable, onCurrentCycle);
  clearTimeout(cycleRefresh);
  cycleRefresh = setTimeout(() => {
    if (root.querySelector('.care-page')) renderCare(root);
  }, atLocal(addDays(currentCycle, 1), FEEDING_DAY_START).getTime() - now);
  root.innerHTML = `<div class="care-page">
    <header class="topbar care-topbar"><h1>喂养记录</h1>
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
      ${editable ? medicineCard(records, date, onCurrentCycle) : ''}
      <section class="card"><div class="care-heading"><h2>${date === today ? '今天' : cnDate(date)}汇总</h2>
        <button type="button" class="care-link" aria-label="查看统计" data-care-section="stats">统计 ${lineIcon('r')}</button></div>${dailySummaryTiles(report.totals)}</section>
      ${dailyLog(date, records, historical, editable)}` : renderStats(report, trend.html)}
  </div>`;
  trend?.bind(root);
  refreshCareElapsed(root);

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
  const sleepStart = root.querySelector('#care-sleep-start');
  if (sleepStart) sleepStart.onclick = () => openEditor('sleep', date, null, showSleep, { sleepAction: 'start' });
  const sleepEnd = root.querySelector('#care-sleep-end');
  if (sleepEnd) sleepEnd.onclick = () => {
    const active = activeSleep(store.care());
    if (active) openEditor('sleep', date, active, showSleep, { sleepAction: 'wake' });
    else toast('请先记录入睡');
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
  const importButton = root.querySelector('#care-import');
  if (importButton) importButton.onclick = () => openCareImport((records) => {
    undoRecords = [];
    setDate(careDay(records[0]));
  });
  root.querySelectorAll('[data-care-kind]').forEach((button) => {
    button.onclick = () => openEditor(button.dataset.careKind, date, null, (saved) => {
      undoRecords = saved;
      setDate(careDay(saved[0]));
    }, { doseName: button.dataset.careMedicine });
  });
  root.querySelectorAll('[data-care-id]').forEach((button) => {
    button.onclick = () => {
      const existing = store.getCare(button.dataset.careId);
      if (existing) openEditor(existing.kind, careDay(existing), existing, (saved) => setDate(careDay(saved[0])));
    };
  });
  const undo = root.querySelector('#care-undo');
  if (undo) undo.onclick = () => {
    if (!requireEditEvents() || !canUndo()) return;
    try { store.deleteCareBatch(undoRecords.map((record) => record.id)); undoRecords = []; renderCare(root); toast('已撤销'); }
    catch { toast('撤销未保存，请重试'); }
  };
}

function openEditor(kind, cycle, existing, onSaved, { sleepAction = '', doseName = '' } = {}) {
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
  const date = existing?.date ?? (cycle === currentCycle ? today : cycle);
  const time = existing?.time ?? (cycle === currentCycle && (!sleeping || starting) ? now : '');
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
      ${!waking ? `<div class="care-form-date">${field('date', sleeping ? '入睡日期' : '实际日期', `type="date" value="${esc(date)}" max="${today}"`)}
        ${field('time', sleeping ? '入睡时间' : kind === 'dose' ? '时间（可选）' : '时间', `type="time" value="${esc(time)}"`)}</div>` : ''}
      ${showWake ? `<div class="care-form-date">
        ${field('endDate', '醒来日期', `type="date" value="${esc(endDate)}" max="${today}"`)}
        ${field('endTime', '醒来时间', `type="time" value="${esc(endTime)}"`)}
      </div>` : ''}
      ${!waking ? '<p class="small muted" id="care-cycle-preview" aria-live="polite"></p>' : ''}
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
    const followCycle = (!existing || waking) && (cycle !== currentCycle || today !== currentCycle);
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
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!requireEditEvents()) return;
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
        stool: data.get('stool'), name: doseName || data.get('name'), dose: doseName ? '1' : data.get('dose'),
        paper: existing?.paper, endDate: data.get('endDate'), endTime: data.get('endTime'),
      }));
      const latest = toLocalInput(Date.now());
      const error = inputs.map((input) => validateCare(input, latest)).find(Boolean);
      if (error) { showError(error); return; }
      let saved;
      try {
        if (starting) {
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
        showError(waking && error.message === '醒来时间不能早于入睡时间'
          ? error.message : '本机保存失败，请重试');
        return;
      }
      closeSheet();
      onSaved(saved);
      toast('已保存');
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
