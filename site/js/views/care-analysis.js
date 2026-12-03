import { careDay, FEEDING_DAY_START, summarizeCare } from '../care.js';
import { addDays, cnDate, daysBetween, parseYmd } from '../dates.js';
import { ageOnDate } from '../growth.js';
import { esc } from '../ui.js';

const REPORT_WEEKDAY = 5; // 周五 08:00，最近完成的周期为周四
const SEX_LABELS = { male: '男宝', female: '女宝' };
const METRICS = [
  { key: 'nursing', label: '母乳亲喂', unit: '次' },
  { key: 'bottle', label: '瓶喂次数', unit: '次' },
  { key: 'bottleMl', label: '瓶喂奶量', unit: 'mL' },
  { key: 'stool', label: '大便', unit: '次' },
  { key: 'urine', label: '小便', unit: '次' },
];
const FEEDING_KINDS = new Set(['nursing', 'bottle', 'stool', 'urine']);
const format = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const formatGrowth = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

// CDC 发布的 WHO 0–24 月龄体重参考数据，取整月 M（中位数），单位 kg。
// https://www.cdc.gov/growthcharts/who-data-files.htm
const WEIGHT_MEDIANS = {
  male: [3.3464, 4.4709, 5.5675, 6.3762, 7.0023, 7.5105, 7.934, 8.297, 8.6151, 8.9014, 9.1649, 9.4122,
    9.6479, 9.8749, 10.0953, 10.3108, 10.5228, 10.7319, 10.9385, 11.143, 11.3462, 11.5486, 11.7504, 11.9514, 12.1515],
  female: [3.2322, 4.1873, 5.1282, 5.8458, 6.4237, 6.8985, 7.297, 7.6422, 7.9487, 8.2254, 8.48, 8.7192,
    8.9481, 9.1699, 9.387, 9.6008, 9.8124, 10.0226, 10.2315, 10.4393, 10.6464, 10.8534, 11.0608, 11.2688, 11.4775],
};

function referenceWeight(sex, birthday, date) {
  if (!birthday || !date || !Object.hasOwn(WEIGHT_MEDIANS, sex)) return null;
  const months = daysBetween(birthday, date) / (365.25 / 12);
  if (!(months >= 0 && months < 24)) return null;
  const whole = Math.floor(months);
  const values = WEIGHT_MEDIANS[sex];
  return values[whole] + (values[whole + 1] - values[whole]) * (months - whole);
}

function average(days, key) {
  const recorded = days.filter((day) => day[key] > 0);
  return {
    count: recorded.length,
    value: recorded.length ? recorded.reduce((total, day) => total + day[key], 0) / recorded.length : null,
  };
}

function growthMetric(records, key) {
  const latest = records.find((record) => record[key] > 0);
  if (!latest) return null;
  const previous = records.find((record) => record.date < latest.date && record[key] > 0);
  return {
    value: latest[key], date: latest.date,
    change: previous ? latest[key] - previous[key] : null,
    days: previous ? daysBetween(previous.date, latest.date) : null,
  };
}

export function feedingAnalysis(records, growth, { babyName, babyBirthday, babySex }, cycle) {
  const sinceRefresh = (parseYmd(cycle).getDay() + 7 - REPORT_WEEKDAY) % 7;
  const cutoff = addDays(cycle, -sinceRefresh);
  const last = addDays(cutoff, -1);
  const start = addDays(cutoff, -7);
  const fortnight = Array.from({ length: 14 }, (_, index) => addDays(cutoff, index - 14));
  const feeding = records.filter((record) => !record.deleted && FEEDING_KINDS.has(record.kind) && careDay(record) <= last);
  const recordedDates = feeding.map(careDay);
  const dates = [...new Set([...recordedDates, ...fortnight])].sort();
  const history = summarizeCare(feeding, [], last, dates);
  const week = history.daily.slice(-7);
  const previous = history.daily.slice(-14, -7);
  const feedingDays = week.filter((day) => day.nursing || day.bottle);
  const firstRecorded = history.daily.find((day) => METRICS.some(({ key }) => day[key] > 0))?.date;
  const measurements = growth.filter((record) => record.date && record.date <= last && (!babyBirthday || record.date >= babyBirthday))
    .sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt - a.updatedAt);
  const weight = growthMetric(measurements, 'weight');
  return {
    start, last, next: addDays(cutoff, 7),
    name: babyName || '宝宝', age: ageOnDate(babyBirthday, cutoff), sex: SEX_LABELS[babySex] || '',
    firstRecorded, recent: week.slice(-3),
    feedingDays: feedingDays.length, mixedDays: feedingDays.filter((day) => day.nursing && day.bottle).length,
    metrics: METRICS.map(({ key, label, unit }) => ({
      key, label, unit, total: week.reduce((sum, day) => sum + day[key], 0),
      previous: average(previous, key), daily: average(week, key), cumulative: history.totals[key],
    })),
    nursingMeasured: week.reduce((sum, day) => sum + day.nursingMeasured, 0),
    nursingMl: week.reduce((sum, day) => sum + day.nursingMl, 0),
    height: growthMetric(measurements, 'height'), weight,
    reference: referenceWeight(babySex, babyBirthday, weight?.date),
  };
}

const amount = (value, unit) => value ? `${format.format(value)} ${unit}` : '—';

function comparison({ daily, previous, unit }) {
  if (!daily.count || !previous.count) return '';
  const difference = Math.round((daily.value - previous.value) * 10) / 10;
  return `较前一周${difference === 0 ? '持平' : ` ${difference > 0 ? '+' : '−'}${amount(Math.abs(difference), unit)}/天`}（前期 ${previous.count} 天有记录）`;
}

function renderGrowth(label, measurement, unit) {
  if (!measurement) return `<li>${label} · 暂无实测</li>`;
  const { value, date, change, days } = measurement;
  return `<li>${label} <strong>${formatGrowth.format(value)} ${unit}</strong> · ${cnDate(date)}实测${change === null ? ''
    : `<small>较 ${days} 天前${change === 0 ? '持平' : ` ${change > 0 ? '+' : '−'}${formatGrowth.format(Math.abs(change))} ${unit}`}</small>`}</li>`;
}

export function renderFeedingAnalysis(report) {
  const { start, last, next, firstRecorded, recent, metrics, feedingDays, mixedDays, nursingMeasured, nursingMl,
    name, age, sex, height, weight, reference } = report;
  const summary = feedingDays ? `本期 7 天中有 ${feedingDays} 天录了喂养${mixedDays ? `，其中 ${mixedDays} 天同时记录亲喂和瓶喂` : ''}。`
    : '本期 7 天暂无喂养记录，可查看已录的历史数据。';
  return `<section class="card care-analysis" aria-labelledby="care-analysis-title">
    <h2 id="care-analysis-title">宝宝喂养分析</h2>
    <p class="small muted">本期 ${cnDate(start, true)}—${cnDate(last)} · 下次 ${cnDate(next)} ${FEEDING_DAY_START} 更新</p>
    <h3>一周观察</h3>
    <p>${summary}</p>
    <div class="care-analysis-averages">
      ${metrics.filter(({ key }) => key === 'nursing' || key === 'bottleMl').map((metric) => {
        const change = comparison(metric);
        return `<div>
        <span>${metric.label}日均</span>
        <strong>${metric.daily.count ? `${amount(metric.daily.value, metric.unit)}/天` : '—'}</strong>
        ${metric.daily.count ? `<small>${metric.daily.count} 天有记录</small>` : ''}
        ${change ? `<small>${change}</small>` : ''}
      </div>`;
      }).join('')}
    </div>
    <h3>最近 3 个周期</h3>
    <table class="care-analysis-table">
      <thead><tr><th scope="col">日期</th><th scope="col">亲喂</th><th scope="col">瓶喂奶量</th><th scope="col">大便</th><th scope="col">小便</th></tr></thead>
      <tbody>${[...recent].reverse().map((day) => `<tr><th scope="row">${cnDate(day.date)}</th>
        <td>${amount(day.nursing, '次')}</td>
        <td>${amount(day.bottleMl, 'mL')}${day.bottle ? `<small>${amount(day.bottle, '次')}</small>` : ''}</td>
        <td>${amount(day.stool, '次')}</td><td>${amount(day.urine, '次')}</td></tr>`).join('')}</tbody>
    </table>
    <h3>近一周与累计</h3>
    ${firstRecorded ? `<p class="small muted">累计自 ${cnDate(firstRecorded, true)} 至本期结束</p>` : ''}
    <table class="care-analysis-table">
      <thead><tr><th scope="col">记录项目</th><th scope="col">近 7 天</th><th scope="col">累计</th></tr></thead>
      <tbody>${metrics.map(({ label, total, cumulative, unit }) => `<tr><th scope="row">${label}</th><td>${amount(total, unit)}</td><td>${amount(cumulative, unit)}</td></tr>`).join('')}</tbody>
    </table>
    ${nursingMeasured ? `<p class="small muted">本期 ${nursingMeasured} 次亲喂另有实测，共 ${amount(nursingMl, 'mL')}。</p>` : ''}
    <h3>宝宝生长</h3>
    <p>${[name, age || '月龄待填写', sex || '性别待填写'].map(esc).join(' · ')}（截至本期）</p>
    <ul class="care-analysis-growth">${renderGrowth('身高', height, 'cm')}${renderGrowth('体重', weight, 'kg')}</ul>
    ${reference === null ? '' : `<p class="small muted">按 ${cnDate(weight.date)} 实测日龄和性别，WHO 同龄体重中位数约 ${amount(reference, 'kg')}。这是一项参考，连续实测更能反映生长变化。</p>`}
    <p class="small muted care-analysis-note">「—」表示该项未记录。日均仅用该项有记录的天数，两周漏记情况会影响比较。评估喂养情况还需结合尿布和连续的生长测量。亲喂次数无法换算成奶量。</p>
    ${reference === null ? '' : '<a class="care-link" href="https://www.cdc.gov/growthcharts/who-data-files.htm" rel="noopener noreferrer" target="_blank">WHO 体重参考数据</a>'}
  </section>`;
}
