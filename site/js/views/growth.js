// v1.9.0 生长记录页：列表 + 身高/体重/头围曲线
import { store } from '../store.js';
import { esc, lineIcon, toast, trySave, confirmSheet, openSheet, closeSheet } from '../ui.js';
import { openBabyProfile } from './settings.js';
import { canEditGrowth, requireEditEvents } from '../roles.js';
import { cnDate, daysBetween, todayStr } from '../dates.js';
import {
  ageOnDate, growthSorted, medsSorted, medPeriod, medDoses, deltaTip, validateGrowth, chartSvg, seriesFor, growthBand,
  HEIGHT_MIN, HEIGHT_MAX, WEIGHT_MIN, WEIGHT_MAX, HEAD_MIN, HEAD_MAX,
} from '../growth.js';

const TABS = [
  { id: 'height', label: '身高' },
  { id: 'weight', label: '体重' },
  { id: 'head', label: '头围' },
  { id: 'list', label: '记录列表' },
];
const METRICS = {
  height: { label: '身高', unit: 'cm' },
  weight: { label: '体重', unit: 'kg' },
  head: { label: '头围', unit: 'cm' },
};

let activeTab = 'height'; // v1.12.3 默认第一个标签

export function renderGrowth(root) {
  const bday = store.state.settings.babyBirthday || '';
  const list = growthSorted();
  const points = activeTab === 'list' ? [] : seriesFor(activeTab);
  root.innerHTML = `
    <header class="topbar growth-topbar">
      <h1>生长记录</h1>
      ${canEditGrowth() ? '<button class="btn" id="btnAddGrowth" aria-label="添加">＋ 添加</button>' : ''}
    </header>
    ${!bday && canEditGrowth() ? `<div class="banner"><div class="bt"><b>还没填宝宝生日</b>设置里填生日后，列表会显示日龄/月龄。</div>
      <button class="btn secondary" id="btnGoSetBday" style="flex:none">去设置</button></div>` : ''}
    <div class="gr-tabs" role="tablist">
      ${TABS.map((t) => `<button type="button" role="tab" class="gr-tab${activeTab === t.id ? ' on' : ''}" data-tab="${t.id}" aria-selected="${activeTab === t.id}">${esc(t.label)}</button>`).join('')}
    </div>
    <div id="grBody">${activeTab === 'list' ? renderList(list, bday) : renderChart(activeTab, points)}</div>
    ${renderMeds()}
    <p class="small muted" style="text-align:center;margin:8px 0 24px">数据本机保存并可云同步 · 曲线与增减仅供参考，非医疗建议</p>
  `;

  const q = (s) => root.querySelector(s);
  if (points.length) bindChart(q('.gr-chart-card'), points, METRICS[activeTab].unit);
  q('#btnGoSetBday') && (q('#btnGoSetBday').onclick = () => openBabyProfile({ onSaved: () => renderGrowth(root) }));
  const bag = q('#btnAddGrowth');
  if (bag) bag.onclick = () => { if (!requireEditEvents('当前身份不能添加生长记录')) return; openEditor(null, root); };
  root.querySelectorAll('.gr-tab').forEach((btn) => {
    btn.onclick = () => { activeTab = btn.dataset.tab; renderGrowth(root); };
  });
  root.querySelectorAll('[data-gid]').forEach((el) => {
    el.onclick = () => {
      if (!canEditGrowth()) { /* 老人可看列表，点开只读：暂不进编辑 */ return; }
      openEditor(el.dataset.gid, root);
    };
  });
  const bam = q('#btnAddMed');
  if (bam) bam.onclick = () => { if (!requireEditEvents('当前身份不能添加用药')) return; openMedEditor(null, root); };
  root.querySelectorAll('[data-mid]').forEach((el) => {
    el.onclick = () => {
      if (!canEditGrowth()) return;
      openMedEditor(el.dataset.mid, root);
    };
  });
}

function renderList(list, bday) {
  if (!list.length) {
    return `<section class="card album-empty">
      <div style="font-size:48px;text-align:center">📏</div>
      <p style="text-align:center;margin:8px 0 4px;font-weight:700">还没有生长记录</p>
      <p class="small muted" style="text-align:center;margin:0">点右上角「添加」，记下身高、体重、头围。</p>
    </section>`;
  }
  return list.map((g) => {
    const age = ageOnDate(bday, g.date);
    const tip = deltaTip(g, list);
    return `<section class="card gr-card" data-gid="${esc(g.id)}" role="button" tabindex="0">
      <div class="gr-date">${esc(g.date)}${age ? ` <span class="gr-age">${esc(age)}</span>` : ''}</div>
      <div class="gr-tip">${esc(tip)}</div>
      <div class="gr-metrics">
        <div class="gr-m"><span class="gr-ml">身高</span><span class="gr-mv">${g.height != null ? esc(g.height) + ' cm' : '—'}</span></div>
        <div class="gr-m"><span class="gr-ml">体重</span><span class="gr-mv">${g.weight != null ? esc(g.weight) + ' kg' : '—'}</span></div>
        <div class="gr-m"><span class="gr-ml">头围</span><span class="gr-mv">${g.head != null ? esc(g.head) + ' cm' : '—'}</span></div>
      </div>
      ${g.note ? `<p class="gr-note">${esc(g.note)}</p>` : ''}
    </section>`;
  }).join('');
}

function renderChart(metric, points) {
  const meta = METRICS[metric];
  const latest = points.at(-1);
  const prev = points.at(-2);
  const { babyBirthday, babySex } = store.state.settings;
  const band = growthBand(points, metric, babyBirthday, babySex);
  const changeText = (a, b, unit) => {
    const diff = Math.round((b.value - a.value) * 100) / 100;
    return diff === 0 ? '持平' : (diff > 0 ? '+' : '') + diff + ' ' + unit;
  };
  const measurements = Object.fromEntries(Object.keys(METRICS).map((key) => [key, key === metric ? points : seriesFor(key)]));
  const mini = Object.entries(METRICS).map(([key, m]) => {
    const rows = measurements[key];
    const last = rows.at(-1);
    const change = rows.length > 1 ? changeText(rows.at(-2), last, m.unit) : '';
    return `<div><span>${m.label}</span><strong>${last?.value ?? '—'}</strong>${last ? ` <small>${m.unit}</small>
      <span class="gr-mini-date">${cnDate(last.date)}</span><small>${change ? '较上次 ' + change : '首次测量'}</small>` : ''}</div>`;
  });
  return `<section class="card gr-chart-card">
    <div class="agy-growth-chart-head"><h2>当前${meta.label} <span>${latest ? '· ' + cnDate(latest.date) : ''}</span></h2>
      ${points.length ? `<span class="agy-gr-badge">共 ${points.length} 次测量</span>` : ''}</div>
    ${latest ? `<div class="agy-gr-main"><strong>${latest.value}</strong><small>${meta.unit}</small></div>
      <p class="agy-gr-compare">${prev ? `较上次（${cnDate(prev.date)}）<strong>${changeText(prev, latest, meta.unit)}</strong>` : '首次测量'}
        ${babyBirthday ? ` · ${esc(ageOnDate(babyBirthday, latest.date))}` : ''}</p>` : ''}
    <div class="gr-chart">${chartSvg(points, { unit: meta.unit, band })}
      ${latest ? `<input class="gr-chart-picker" type="range" min="0" max="${points.length - 1}" step="1" value="${points.length - 1}" aria-label="查看${meta.label}测量记录">` : ''}
    </div>
    ${latest ? '<p class="gr-chart-readout" aria-hidden="true"></p>' : ''}
    ${band.length ? `<p class="agy-gr-note gr-ref-label"><i></i>${babySex === 'male' ? '男童' : '女童'}月龄参考带（±2 SD） · <a href="https://www.nhc.gov.cn/wjw/c100311/202211/923e7646561d4b88b72da9097d4da4d5.shtml" target="_blank" rel="noopener noreferrer">WS/T 423—2022</a></p>`
      : latest ? `<p class="agy-gr-note">${!babyBirthday || !babySex ? '在设置里补全生日、性别后可查看月龄参考带。' : '参考带适用于出生至未满 24 月龄的测量记录。'}</p>` : ''}
  </section>
  ${Object.values(measurements).some((rows) => rows.length) ? `<div class="agy-gr-minis">${mini.join('')}</div>` : ''}`;
}

function bindChart(card, points, unit) {
  const chart = card.querySelector('.gr-chart');
  const svg = chart.querySelector('svg');
  const input = chart.querySelector('.gr-chart-picker');
  const readout = card.querySelector('.gr-chart-readout');
  const focus = svg.querySelector('.gr-chart-focus');
  const coords = Array.from(svg.querySelectorAll('.gr-chart-point'), (dot) => ({ x: dot.cx.baseVal.value, y: dot.cy.baseVal.value }));
  const select = (index) => {
    const { date, value } = points[index];
    const { x, y } = coords[index];
    const age = ageOnDate(store.state.settings.babyBirthday, date);
    const label = [cnDate(date, true), age, value + ' ' + unit].filter(Boolean).join(' · ');
    input.value = index;
    input.setAttribute('aria-valuetext', label);
    readout.textContent = label;
    focus.setAttribute('transform', `translate(${x} ${y})`);
  };
  const selectAt = (event) => {
    const matrix = svg.getScreenCTM();
    if (!matrix) return;
    const { x, y } = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    let nearest = 0;
    for (let i = 1; i < coords.length; i++) {
      const distance = Math.abs(coords[i].x - x);
      const previous = Math.abs(coords[nearest].x - x);
      if (distance < previous || distance === previous && Math.abs(coords[i].y - y) <= Math.abs(coords[nearest].y - y)) nearest = i;
    }
    select(nearest);
  };
  input.oninput = () => select(input.valueAsNumber);
  svg.onpointerdown = (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    input.focus({ preventScroll: true });
    svg.setPointerCapture(event.pointerId);
    selectAt(event);
  };
  svg.onpointermove = (event) => {
    if (event.isPrimary && (event.pointerType === 'mouse' || svg.hasPointerCapture(event.pointerId))) selectAt(event);
  };
  select(points.length - 1);
}

function openEditor(id, growthRoot) {
  if (!requireEditEvents('当前身份不能修改生长记录')) return;
  const existing = id ? store.getGrowth(id) : null;
  const bday = store.state.settings.babyBirthday || '';
  const g = existing || { date: todayStr(), height: '', weight: '', head: '', note: '' };
  openSheet(`
    <h3>${existing ? '编辑记录' : '添加记录'}</h3>
    <div class="field"><label for="gr-date">日期</label>
      <input id="gr-date" type="date" class="input" value="${esc(g.date)}" ${bday ? `min="${esc(bday)}"` : ''} max="${esc(todayStr())}"></div>
    <div class="field"><label for="gr-h">身高（cm）</label>
      <input id="gr-h" type="number" class="input" inputmode="decimal" step="0.1" min="${HEIGHT_MIN}" max="${HEIGHT_MAX}"
        value="${g.height != null && g.height !== '' ? esc(g.height) : ''}" placeholder="例如 53.5"></div>
    <div class="field"><label for="gr-w">体重（kg）</label>
      <input id="gr-w" type="number" class="input" inputmode="decimal" step="0.01" min="${WEIGHT_MIN}" max="${WEIGHT_MAX}"
        value="${g.weight != null && g.weight !== '' ? esc(g.weight) : ''}" placeholder="例如 4.2"></div>
    <div class="field"><label for="gr-hd">头围（cm，可不填）</label>
      <input id="gr-hd" type="number" class="input" inputmode="decimal" step="0.1" min="${HEAD_MIN}" max="${HEAD_MAX}"
        value="${g.head != null && g.head !== '' ? esc(g.head) : ''}" placeholder="可选"></div>
    <div class="field"><label for="gr-note">备注（可不填）</label>
      <input id="gr-note" class="input" maxlength="200" value="${esc(g.note || '')}" placeholder="可选：测量地点等"></div>
    <p class="small muted" id="grErr" hidden style="color:var(--danger);font-weight:700"></p>
    <div class="btn-row" style="margin-top:10px">
      <button class="btn ghost" id="grCancel">取消</button>
      <button class="btn" id="grSave">保存</button>
    </div>
    ${existing ? `<div class="btn-row" style="margin-top:8px"><button class="btn danger" id="grDel">删除</button></div>` : ''}
  `, (sh) => {
    sh.querySelector('#grCancel').onclick = closeSheet;
    sh.querySelector('#grSave').onclick = () => {
      if (!requireEditEvents('当前身份不能修改生长记录')) return;
      const payload = {
        id: existing?.id,
        date: sh.querySelector('#gr-date').value,
        height: sh.querySelector('#gr-h').value,
        weight: sh.querySelector('#gr-w').value,
        head: sh.querySelector('#gr-hd').value,
        note: sh.querySelector('#gr-note').value,
        createdAt: existing?.createdAt,
      };
      const err = validateGrowth(payload, bday);
      const errEl = sh.querySelector('#grErr');
      if (err) { errEl.hidden = false; errEl.textContent = err; return; }
      if (!trySave(() => store.upsertGrowth(payload))) return;
      toast(existing ? '已保存' : '已添加');
      closeSheet();
      renderGrowth(growthRoot);
    };
    const del = sh.querySelector('#grDel');
    if (del) del.onclick = async () => {
      if (!requireEditEvents('当前身份不能删除记录')) return;
      const ok = await confirmSheet('确定删除这条生长记录吗？其他家人同步后也会删掉。', '删除', true);
      if (!ok || !requireEditEvents('当前身份不能删除记录')) return;
      if (!trySave(() => store.deleteGrowth(existing.id))) return;
      toast('已删除');
      closeSheet();
      renderGrowth(growthRoot);
    };
  });
}

// v1.12.0 用药记录（放在生长记录下方）：在用排上面，已停用在下
function medRow(m, on) {
  const doses = medDoses(m);
  const last = m.end && m.end < todayStr() ? m.end : todayStr();
  const days = m.start ? Math.max(0, daysBetween(m.start, last) + 1) : 0;
  const count = doses ? doses.done : days;
  const unit = doses ? '次' : '天';
  return `<div class="md-row${on ? ' on' : ''}" data-mid="${esc(m.id)}" role="button" tabindex="0">
    <span class="agy-med-icon">${lineIcon('pill')}</span>
    <div class="agy-med-info">
      <div class="md-top"><span class="md-name">${esc(m.name)}</span></div>
      ${m.dose ? `<div class="md-dose">${esc(m.dose)}</div>` : ''}
      <div class="md-period">${esc([m.freq, medPeriod(m)].filter(Boolean).join(' · '))}</div>
      ${pillsHtml(doses)}
      ${m.note ? `<div class="md-note">${esc(m.note)}</div>` : ''}
    </div>
    <span class="agy-med-count" aria-label="${doses ? '日程完成' : '计划跨度'} ${count} ${unit}"><small>${doses ? '日程完成' : '已历'}</small><b>${count}</b> ${unit}</span>
  </div>`;
}
function pillsHtml(d) {
  if (!d) return '';
  return `<div class="md-pills" aria-label="日程完成 ${d.done}/共 ${d.total} 次">
    <span class="md-pill-row">${d.list.map((e) => `<span class="md-pill${e.done ? ' on' : ''}" title="${esc(e.date)}${e.done ? ' 日程完成' : ''}"></span>`).join('')}</span>
    <span class="md-pill-txt">日程完成 ${d.done}/共 ${d.total} 次</span></div>`;
}
function renderMeds() {
  const { active, past } = medsSorted();
  return `<section class="card md-card" id="medsCard">
    <div class="md-head"><h2>长期用药计划 ${active.length ? `<small>在用 ${active.length}</small>` : ''}</h2>
      ${canEditGrowth() ? '<button class="btn secondary" id="btnAddMed" aria-label="添加用药">＋ 添加</button>' : ''}</div>
    <p class="small muted md-guide">这里管理用药频次和起止日期。每次实际用药请到<a href="#/care">喂养页记录</a>。</p>
    ${!active.length && !past.length ? '<p class="small muted">暂无用药计划</p>' : ''}
    ${active.length ? `${active.map((m) => medRow(m, true)).join('')}` : ''}
    ${past.length ? `<div class="md-sec">已结束的计划 · ${past.length}</div>${past.map((m) => medRow(m, false)).join('')}` : ''}
  </section>`;
}

function openMedEditor(id, growthRoot) {
  if (!requireEditEvents('当前身份不能修改用药')) return;
  const existing = id ? store.getMed(id) : null;
  const m = existing || { name: '', dose: '', start: todayStr(), end: '', note: '' };
  openSheet(`
    <h3>${existing ? '编辑用药计划' : '添加用药计划'}</h3>
    <div class="field"><label for="md-name">药品</label>
      <input id="md-name" class="input" maxlength="60" value="${esc(m.name)}" placeholder="例如 维生素AD"></div>
    <div class="field"><label for="md-dose">剂量 / 用法</label>
      <input id="md-dose" class="input" maxlength="80" value="${esc(m.dose)}" placeholder="例如 一天一粒"></div>
    <div class="field"><label for="md-start">开始日期</label>
      <input id="md-start" type="date" class="input" value="${esc(m.start)}"></div>
    <div class="field"><label for="md-end">结束日期（还在吃就不填）</label>
      <input id="md-end" type="date" class="input" value="${esc(m.end)}"></div>
    <div class="field"><label for="md-note">备注（可不填）</label>
      <input id="md-note" class="input" maxlength="200" value="${esc(m.note || '')}" placeholder="可选"></div>
    <p class="small muted" id="mdErr" hidden style="color:var(--danger);font-weight:700"></p>
    <div class="btn-row" style="margin-top:10px">
      <button class="btn ghost" id="mdCancel">取消</button>
      ${existing && !existing.end ? '<button class="btn secondary" id="mdStop">今天停用</button>' : ''}
      <button class="btn" id="mdSave">保存</button>
    </div>
    ${existing ? '<div class="btn-row" style="margin-top:8px"><button class="btn danger" id="mdDel">删除</button></div>' : ''}
  `, (sh) => {
    const v = (s) => sh.querySelector(s).value;
    const save = (patch = {}) => {
      if (!requireEditEvents('当前身份不能修改用药')) return;
      const p = { id: existing?.id, planOnly: !existing || existing.planOnly, createdAt: existing?.createdAt, series: existing?.series || '', name: v('#md-name'), dose: v('#md-dose'), start: v('#md-start'), end: v('#md-end'), note: v('#md-note'), ...patch };
      const errEl = sh.querySelector('#mdErr');
      const err = !p.name.trim() ? '请填写药品' : !/^\d{4}-\d{2}-\d{2}$/.test(p.start) ? '请选择开始日期' : (p.end && p.end < p.start ? '结束日期不能早于开始日期' : '');
      if (err) { errEl.hidden = false; errEl.textContent = err; return; }
      if (!trySave(() => store.upsertMed(p))) return;
      toast(existing ? '已保存' : '已添加');
      closeSheet();
      renderGrowth(growthRoot);
    };
    sh.querySelector('#mdCancel').onclick = closeSheet;
    sh.querySelector('#mdSave').onclick = () => save();
    const stop = sh.querySelector('#mdStop');
    if (stop) stop.onclick = () => save({ end: todayStr() });
    const del = sh.querySelector('#mdDel');
    if (del) del.onclick = async () => {
      if (!requireEditEvents('当前身份不能删除记录')) return;
      const ok = await confirmSheet('确定删除这条用药记录吗？其他家人同步后也会删掉。', '删除', true);
      if (!ok || !requireEditEvents('当前身份不能删除记录')) return;
      if (!trySave(() => store.deleteMed(existing.id))) return;
      toast('已删除');
      closeSheet();
      renderGrowth(growthRoot);
    };
  });
}
