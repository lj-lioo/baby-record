import { formatSleepMinutes, hasCareRecords } from '../care.js';
import { cnDate } from '../dates.js';
import { esc, smoothPath } from '../ui.js';

const LEFT = 2;
const WIDTH = 96;
const TOP = 8;
const BOTTOM = 94;
const DECIMAL = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

export function careTrend(daily, metric, title, average = null) {
  const unit = metric === 'bottleMl' ? 'mL' : '次';
  const last = daily.length - 1;
  const sleep = metric === 'sleepMinutes';
  const values = daily.map((day) => sleep ? day.sleepMinutes || null : hasCareRecords(day) ? day[metric] : null);
  const present = values.filter((value) => value !== null);
  const low = present.length ? Math.min(...present) : 0;
  const high = present.length ? Math.max(...present) : 0;
  const padding = Math.max((high - low) * .12, sleep ? 10 : 1);
  const min = Math.max(0, low - padding);
  const max = high + padding;
  const yAt = (value) => BOTTOM - (value - min) / (max - min) * (BOTTOM - TOP);
  const points = daily.map((day, i) => ({
    date: cnDate(day.date),
    shortDate: day.date.slice(5).replace('-', '/'),
    value: values[i],
    x: LEFT + i / last * WIDTH,
    y: yAt(values[i]),
  }));
  const groups = [];
  for (const [i, point] of points.entries()) {
    if (point.value === null) continue;
    if (i === 0 || points[i - 1].value === null) groups.push([]);
    groups.at(-1).push(point);
  }
  const paths = groups.map((group) => smoothPath(group));
  const area = groups.map((group, i) => group.length < 2 ? ''
    : `${paths[i]} L${group.at(-1).x},${BOTTOM} L${group[0].x},${BOTTOM} Z`).join(' ');
  const format = (value) => sleep ? formatSleepMinutes(value) : `${DECIMAL.format(value)} ${unit}`;
  const html = `
    <div class="care-chart-summary"><p class="care-chart-readout" id="care-chart-readout" aria-hidden="true"></p><span class="care-chart-delta" hidden></span></div>
    <div class="care-chart-stage${present.length ? '' : ' no-axis'}">
    ${present.length ? `<div class="care-chart-y" aria-hidden="true">${[TOP, (TOP + BOTTOM) / 2, BOTTOM].map((y, i) =>
      `<span style="top:${y}%">${DECIMAL.format((max - i * (max - min) / 2) / (sleep ? 60 : 1))}</span>`).join('')}</div>` : ''}
    <div class="care-chart">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="care-area" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".22"/><stop offset="100%" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>
        <path class="care-chart-grid" d="M0 ${TOP}H100 M0 ${(TOP + BOTTOM) / 2}H100 M0 ${BOTTOM}H100"/>
        <path class="care-chart-area" d="${area}"/>
        ${average !== null ? `<path class="care-chart-mean" d="M0 ${yAt(average)}H100"/>` : ''}
        <path class="care-chart-line" d="${paths.join(' ')}"/>
      </svg>
      ${points.filter((point, i) => point.value !== null && (points.length <= 30 || points[i - 1]?.value == null && points[i + 1]?.value == null))
        .map(({ x, y }) => `<span class="care-chart-dot" style="left:${x}%;top:${y}%" aria-hidden="true"></span>`).join('')}
      <span class="care-chart-guide" aria-hidden="true"></span>
      <span class="care-chart-dot care-chart-active" aria-hidden="true"></span>
      <input class="care-chart-picker" type="range" min="0" max="${last}" step="1" aria-label="${esc(title)}每日数据">
      <div class="care-chart-hit" aria-hidden="true"></div>
    </div>
    <div class="care-axis small muted">${points.filter((_, i) => points.length <= 7 || [0, Math.round(last / 3), Math.round(last * 2 / 3), last].includes(i))
       .map((point) => `<span>${point.shortDate}</span>`).join('')}</div></div>`;

  function bind(root) {
    const input = root.querySelector('.care-chart-picker');
    const chart = input.parentElement;
    const hit = chart.querySelector('.care-chart-hit');
    const readout = root.querySelector('#care-chart-readout');
    const comparison = root.querySelector('.care-chart-delta');
    const dot = chart.querySelector('.care-chart-active');
    const guide = chart.querySelector('.care-chart-guide');
    const select = (index) => {
      const { date, value, x, y } = points[index];
      const text = value === null ? '无记录' : format(value);
      const label = `${date} · ${text}`;
      input.value = index;
      input.setAttribute('aria-valuetext', label);
      readout.innerHTML = `<span>${esc(date)} · </span><b>${esc(text)}</b>`;
      comparison.hidden = value === null || average === null;
      if (!comparison.hidden) {
        const delta = value - average;
        const difference = sleep ? Math.round(delta) : Math.round(delta * 100) / 100;
        comparison.textContent = difference === 0 ? '与日均持平' : `较日均 ${difference > 0 ? '+' : '−'}${format(Math.abs(difference))}`;
      }
      guide.style.left = dot.style.left = `${x}%`;
      guide.style.top = `${value === null ? TOP : y}%`;
      dot.style.top = `${y}%`;
      dot.hidden = value === null;
    };
    const selectAt = (event) => {
      const box = chart.getBoundingClientRect();
      const ratio = ((event.clientX - box.left) / box.width * 100 - LEFT) / WIDTH;
      select(Math.max(0, Math.min(last, Math.round(ratio * last))));
    };
    input.oninput = () => select(input.valueAsNumber);
    hit.onclick = selectAt;
    hit.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      input.focus({ preventScroll: true });
      hit.setPointerCapture(event.pointerId);
      selectAt(event);
    };
    hit.onpointermove = (event) => {
      if (event.isPrimary && (event.pointerType === 'mouse' || hit.hasPointerCapture(event.pointerId))) selectAt(event);
    };
    select(last);
  }

  return { html, bind };
}
