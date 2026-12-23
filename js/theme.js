// 早于样式表应用本机外观，避免夜间启动时先亮一下。与家庭记录分开保存。
(() => {
  const key = 'babyrecord.appearance.v1';
  const root = document.documentElement;
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const modes = ['light', 'dark', 'system', 'timed'];
  const valid = (s) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s);
  const prefs = { mode: 'timed', start: '20:00', end: '07:00' };
  let timer;
  function read() {
    try {
      const p = JSON.parse(localStorage.getItem(key));
      if (p && modes.includes(p.mode) && valid(p.start) && valid(p.end) && p.start !== p.end) {
        Object.assign(prefs, { mode: p.mode, start: p.start, end: p.end, override: p.override });
      }
    } catch { /* 无本机存储时仍能切换 */ }
  }
  function save() {
    try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { /* 仅本次有效 */ }
  }
  function state(now) {
    const { mode, start, end } = prefs;
    const next = (s) => {
      const at = new Date(now);
      const [h, m] = s.split(':').map(Number);
      at.setHours(h, m, 0, 0);
      if (at <= now) at.setDate(at.getDate() + 1);
      return at.getTime();
    };
    if (mode === 'timed') {
      const from = next(start), to = next(end);
      return { dark: to < from, until: Math.min(from, to) };
    }
    return { dark: mode === 'system' ? system.matches : mode === 'dark', until: now.getTime() + 86400000 };
  }
  function refresh() {
    clearTimeout(timer);
    const now = new Date();
    const auto = state(now);
    const tmp = prefs.override;
    if (tmp && (tmp.until <= now.getTime() || tmp.base !== auto.dark || tmp.until > auto.until)) {
      delete prefs.override;
      save();
    }
    const dark = prefs.override ? !auto.dark : auto.dark;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.appearance = prefs.mode;
    root.style.colorScheme = root.dataset.theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#101917' : '#F3F5F4');
    const hint = document.querySelector('#appearanceHint');
    if (hint) hint.textContent = description();
    if (prefs.mode === 'timed' || prefs.override) {
      timer = setTimeout(refresh, Math.max(1, (prefs.override?.until || auto.until) - Date.now() + 30));
    }
  }
  function description() {
    if (prefs.override) return '已临时切换，下次自动切换时恢复。';
    return { timed: `每天 ${prefs.start} 开启夜间，${prefs.end} 恢复日间。`,
      system: '自动跟随手机的深浅色设置。', light: '始终使用日间模式。', dark: '始终使用夜间模式。' }[prefs.mode];
  }
  function toggle() {
    if (prefs.mode === 'light' || prefs.mode === 'dark') prefs.mode = prefs.mode === 'dark' ? 'light' : 'dark';
    else if (prefs.override) delete prefs.override;
    else {
      const { dark, until } = state(new Date());
      prefs.override = { base: dark, until };
    }
    save();
    refresh();
  }
  function controls() {
    return `<section class="card appearance" aria-label="外观设置">
      <div class="appearance-head"><h2>夜间模式</h2><button type="button" class="care-link" data-theme-toggle>立即切换</button></div>
      <div class="appearance-modes">${['日间', '夜间', '跟随系统', '定时'].map((label, i) =>
        `<button type="button" data-mode="${modes[i]}" aria-pressed="${prefs.mode === modes[i] && !prefs.override}">${label}</button>`).join('')}</div>
      <div class="appearance-times">
        <label>夜间开启<input class="input" type="time" data-clock="start" value="${prefs.start}"></label>
        <label>日间恢复<input class="input" type="time" data-clock="end" value="${prefs.end}"></label>
      </div>
      <p class="small muted" id="appearanceHint" role="status">${description()}</p>
    </section>`;
  }
  function updateControls() {
    document.querySelectorAll('.appearance [data-mode]').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.mode === prefs.mode && !prefs.override)));
    document.querySelectorAll('.appearance [data-clock]').forEach((el) => { el.value = prefs[el.dataset.clock]; });
  }
  window.babyTheme = { controls };
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-theme-toggle]')) toggle();
    else {
      const mode = e.target.closest('.appearance [data-mode]')?.dataset.mode;
      if (!modes.includes(mode)) return;
      delete prefs.override;
      prefs.mode = mode;
      save();
      refresh();
    }
    updateControls();
  });
  document.addEventListener('change', (e) => {
    const which = e.target.dataset?.clock;
    if (!['start', 'end'].includes(which) || !e.target.closest('.appearance')) return;
    if (!valid(e.target.value) || e.target.value === prefs[which === 'start' ? 'end' : 'start']) {
      e.target.value = prefs[which];
      document.querySelector('#appearanceHint').textContent = '请设置两个不同的有效时间。';
      return;
    }
    prefs[which] = e.target.value;
    delete prefs.override;
    save();
    refresh();
    updateControls();
  });
  if (system.addEventListener) system.addEventListener('change', () => { refresh(); updateControls(); });
  else system.addListener(() => { refresh(); updateControls(); });
  window.addEventListener('storage', (event) => { if (event.key === key) { read(); refresh(); updateControls(); } });
  window.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); updateControls(); } });
  read();
  refresh();
})();
