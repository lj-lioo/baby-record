import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../sync/worker/src/index.js';
import { newSyncKey } from '../site/js/sync-core.js';

// 独立手机存储，沿用实际加密、同步和冲突处理代码。站点和 Worker 都在本地运行。
test('今日事项和日程共用同一预约，跨日、补记、改期及完成同步到另一台手机', async (t) => {
  const db = new DatabaseSync(':memory:');
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); db.close(); });
  db.exec(readFileSync(new URL('../sync/worker/migrations/0001_init.sql', import.meta.url), 'utf8'));
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { bind: (...args) => ({
        first: () => stmt.get(...args), all: () => ({ results: stmt.all(...args) }),
        run: () => ({ meta: { changes: stmt.run(...args).changes } }),
      }) };
    },
    batch: (statements) => statements.map((statement) => statement.run()),
  };
  const errors = [];
  const key = newSyncKey();
  const base = 'https://care.test';
  const day = (n) => '2026-12-' + n;
  const when = (n, time = '10:00:00') => new Date(day(n) + 'T' + time + '+08:00');
  const event = (id, title, category, n, more = {}) => ({
    id, title, category, date: day(n), updatedAt: 1, createdAt: 1, ...more,
  });
  const sync = async (page) => assert.equal(await page.evaluate(async () => {
    const m = await import('/js/sync.js');
    await m.syncNow('test');
    return m.syncStatus().lastError;
  }), '');
  async function phone(width, events, role) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true,
      locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(4000);
    await page.route('**/*', async (route) => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== base) return route.abort();
      if (url.pathname === '/config.js') return route.fulfill({ contentType: 'text/javascript',
        body: 'window.BABY_CONFIG = {syncApi:location.origin};' });
      if (url.pathname === '/v1/sync') {
        const res = await worker.fetch(new Request(req.url(), { method: 'POST', headers: req.headers(), body: req.postData() }), { DB });
        return route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
      }
      const file = url.pathname === '/' ? '/index.html' : url.pathname;
      return route.fulfill({ path: fileURLToPath(new URL('../site' + file, import.meta.url)) });
    });
    await page.addInitScript(({ events, role, key }) => {
      if (localStorage.getItem('babyrecord.v1')) return;
      localStorage.setItem('babyrecord.v1', JSON.stringify({ events, settings: { memberRole: role },
        snoozes: [{ eventId: 'v', id: 'old', fireAt: 1000 }, { eventId: 'else', id: 'keep', fireAt: 2000 }] }));
      localStorage.setItem('babyrecord.sync', JSON.stringify({ enabled: true, key }));
    }, { events, role, key });
    await page.clock.setFixedTime(when(13));
    await page.goto(base + '/#/care');
    await page.locator('.care-page').waitFor();
    await sync(page);
    return page;
  }
  const a = await phone(390, [
    event('v','疫苗接种','vaccine',15,{time:'10:30',note:'带上本子', earliest:day(14),
      reminders:[{id:'r',kind:'preset',preset:'eve20'},{id:'c',kind:'abs',at:day(14)+'T19:00'}]}),
    event('bath','朝朝洗澡','other',14,{time:'21:00'}),
    event('k1','维生素K1','other',17,{scheduleId:'vitk:1'}),
    event('done','已完成的体检','checkup',12,{done:true}),
    event('other','剪头发','other',15),
    event('replaced','被替代的剂次','vaccine',15,{scheduleId:'nip:dtap-1'}),
    event('penta','五联疫苗','paidvax',25,{scheduleId:'paid:penta-1'}),
  ], '爸爸');
  const b = await phone(320, [], '妈妈');
  const set = async (page, n, time) => {
    await page.clock.setFixedTime(when(n, time));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  };
  const card = (p) => p.locator('.care-medicine');
  const aRow = (id) => card(a).locator('[data-plan-id="'+id+'"]');
  const v = aRow('v');
  const arranged = (p) => card(p).locator('.care-arranged');
  const status = () => card(a).locator('.care-meta').innerText();
  const data = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('babyrecord.v1')));
  const update = async (p, patch) => p.evaluate(async (patch) => {
    const { store } = await import('/js/store.js');
    store.upsertEvent({ ...store.getEvent(patch.id), ...patch });
  }, patch);
  const move = async (n) => {
    await v.locator('[data-plan-action=move]').click();
    await a.locator('#pd-date').fill(day(n));
    await a.locator('#pd-save').click();
  };
  assert.equal(await arranged(a).count(), 0);
  await set(a, 14);
  assert.equal(await arranged(a).locator('.care-plan').count(), 2);
  assert.match(await aRow('other').innerText(), /明天 · 12月15日/);
  assert.match(await v.innerText(), /明天 · 12月15日 10:30/);
  assert.equal(await status(), '已完成 0 / 2 项');
  assert.equal(await aRow('k1').count(), 0);
  await set(a, 15, '00:01:00');
  assert.equal(await a.locator('#care-day').inputValue(), day(15));
  assert.equal(await arranged(a).count(), 0);
  assert.equal(await status(), '已完成 0 / 5 项');
  assert.equal(await v.evaluate((e) => e.classList.contains('is-scheduled')), true);
  assert.equal(await aRow('replaced').count(), 0);
  await aRow('other').locator('button').click();
  assert.equal(await status(), '已完成 1 / 5 项');
  await set(a, 16);
  assert.match(await v.innerText(), /原约15日 · 待确认/);
  assert.equal(await status(), '已完成 0 / 3 项');
  const bathTile = card(a).locator('[data-care-kind="bath"]');
  assert.match(await bathTile.innerText(), /原约12月15日/);
  await bathTile.click();
  assert.match(await bathTile.innerText(), /已完成/);
  assert.equal(await arranged(a).locator('.care-plan').count(), 2);
  assert.match(await aRow('k1').innerText(), /明天 · 12月17日/);
  // 本机写入失败不能让旧预约或旧提醒消失。
  await a.evaluate(() => {
    const original = Storage.prototype.setItem;
    window.restoreStorage = () => { Storage.prototype.setItem = original; };
    Storage.prototype.setItem = function (key, value) {
      if (key === 'babyrecord.v1') throw new Error('测试存储空间不足');
      return original.call(this, key, value);
    };
  });
  await move(21);
  assert.match(await a.locator('#toast').innerText(), /保存失败/);
  await a.evaluate(() => window.restoreStorage());
  assert.equal(await a.evaluate(async () => (await import('/js/store.js')).store.getEvent('v').date), day(15));
  assert.equal(await a.evaluate(async () => (await import('/js/store.js')).store.state.snoozes.length), 2);
  await a.locator('#pd-save').click();
  assert.equal(await v.count(), 0);
  assert.equal(await aRow('k1').count(), 1);
  await a.locator('.care-plan-undo button').click();
  await set(a, 17);
  assert.match(await v.innerText(), /原约15日 · 待确认/);
  assert.equal(await status(), '已完成 0 / 3 项');
  assert.equal(await aRow('k1').count(), 0);
  assert.equal(await card(a).getByRole('button', { name:'维生素K1', exact:true }).count(), 1);
  await a.locator('#care-back').click();
  assert.equal(await arranged(a).count(), 0);
  await a.locator('#care-today').click();
  assert.match(await v.innerText(), /原约15日 · 待确认/);
  await move(21);
  await sync(a); await sync(b);
  for (const page of [a, b]) {
    const state = await data(page);
    const matches = state.events.filter((e) => e.id === 'v');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].date, day(21));
    assert.equal(matches[0].note, '带上本子');
    assert.equal(matches[0].time, '10:30');
    assert.equal(matches[0].reminders[1].at, day(20)+'T19:00');
    assert.deepEqual(state.snoozes.map((s) => s.id), ['keep']);
  }
  await a.locator('[data-tab=home]').click();
  await a.locator('#g-2026-12-21 .item[data-id=v]').waitFor();
  assert.equal(await a.locator('#g-2026-12-15 .item[data-id=v]').count(), 0);
  await a.locator('[data-tab=care]').click();
  await set(a, 18);
  assert.match(await aRow('k1').innerText(), /原约17日 · 待确认/);
  await aRow('k1').locator('[data-plan-action=confirm]').click();
  assert.equal(await a.locator('#care-date').inputValue(), day(17));
  await a.locator('#care-time').fill('08:30');
  await a.locator('#care-form button[type=submit]').click();
  await a.locator('#care-form').waitFor({state:'detached'});
  await sync(a); await sync(b);
  assert.ok((await data(b)).care.some((r) => r.date === day(17) && r.doseEventId === 'k1'));
  for (const n of [18, 19]) {
    await set(a, n);
    assert.equal(await arranged(a).count(), 0);
    assert.equal(await v.count(), 0);
  }
  await set(a, 20);
  assert.match(await v.innerText(), /明天 · 12月21日/);
  await set(b, 20);
  assert.match(await arranged(b).innerText(), /明天 · 12月21日/);
  await set(a, 21); await set(b, 21);
  await v.locator('[data-plan-action=toggle]').click();
  assert.equal(await status(), '已完成 1 / 4 项');
  await sync(a); await sync(b);
  assert.match(await card(b).locator('[data-plan-id=v]').innerText(), /已完成/);
  await set(a, 22);
  assert.equal(await arranged(a).count(), 0);
  await update(a,event('exam','儿保体检','checkup',15));
  await aRow('exam').locator('[data-plan-action=confirm]').click();
  await a.locator('#dn-date').fill(day(20));
  await a.locator('#dn-ok').click();
  assert.equal(await arranged(a).count(), 0);
  assert.equal((await data(a)).events.find((e) => e.id==='exam').date, day(20));
  await set(a, 24);
  assert.match(await arranged(a).innerText(), /五联疫苗/);
  await aRow('penta').locator('[data-plan-action=move]').click();
  await update(a,{id:'penta',date:day(28)});
  await a.locator('#pd-date').fill(day(27));
  await a.locator('#pd-save').click();
  assert.equal((await data(a)).events.find((e) => e.id==='penta').date, day(28));
  await update(b,event('long','很长的体检日程'.repeat(8),'checkup',22));
  assert.equal(await card(b).evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await update(b,event('old','旧的体检','checkup',15,{date:'2026-10-10'}));
  assert.match(await arranged(b).innerText(), /原约10月10日 · 待确认/);
  await update(b,event('nye','跨年预约','checkup',31,{date:'2027-01-01'}));
  await set(b, 31);
  assert.match(await arranged(b).innerText(), /明天 · 2027年1月1日/);
  assert.deepEqual(errors, []);
});
