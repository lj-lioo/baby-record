import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { routeCloudAgenda } from '../agenda/cloud/router.mjs';
import { cloudAgendaD1 } from './support/cloud-agenda-d1.mjs';
import { memoryD1 } from './support/memory-d1.mjs';
import syncWorker from '../sync/worker/src/index.js';
import { newSyncKey } from '../site/js/sync-core.js';

const BASE = 'https://cloud-client.test';
const ADMIN_SECRET = 'test-admin-secret-pr16-123456';
const NOW = Date.parse('2026-12-30T10:00:00+08:00');
const TODAY = '2026-12-30';
const YESTERDAY = '2026-12-29';
const TOMORROW = '2026-12-31';

async function setupCloudBackend(t) {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  const env = {
    AGENDA_DB: DB,
    CLOUD_AGENDA_ENABLED: 'true',
    CLOUD_AGENDA_ADMIN_SECRET: ADMIN_SECRET,
    ALLOWED_ORIGINS: BASE,
  };
  const send = async (path, { method = 'POST', token, body, origin = BASE } = {}) => {
    const headers = { Origin: origin };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const req = new Request(`${BASE}/v1/cloud-agenda/${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = await routeCloudAgenda(req, env);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, headers: res.headers, json, text };
  };

  const boot = await send('admin/bootstrap-code', { token: ADMIN_SECRET, body: {} });
  assert.equal(boot.status, 200);
  const joined = await send('bootstrap', {
    body: { bootstrapCode: boot.json.bootstrapCode, spaceName: '朝朝测试空间', deviceLabel: '测试手机A' },
  });
  assert.equal(joined.status, 200);
  const auth = {
    spaceId: joined.json.spaceId,
    deviceId: joined.json.deviceId,
    role: joined.json.role,
    label: '测试手机A',
    token: joined.json.token,
  };
  return { db, DB, env, send, auth };
}

async function openApp(browser, { configJs, initData, routeHandler, routePath = '/' }) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    serviceWorkers: 'block',
  });
  const page = await ctx.newPage();
  const errors = [];
  const cloudRequests = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== BASE) return route.abort();
    if (url.pathname.startsWith('/v1/cloud-agenda/')) {
      cloudRequests.push({ method: req.method(), path: url.pathname, body: req.postData() });
    }
    if (url.pathname === '/config.js' && configJs !== undefined) {
      return route.fulfill({ contentType: 'text/javascript', body: configJs });
    }
    if (routeHandler) {
      const handled = await routeHandler(route, req, url);
      if (handled) return;
    }
    const file = url.pathname === '/' ? '/index.html' : url.pathname;
    return route.fulfill({ path: fileURLToPath(new URL('../site' + file, import.meta.url)) });
  });
  if (initData) {
    await page.addInitScript(({ data }) => {
      for (const [k, v] of Object.entries(data)) {
        if (localStorage.getItem(k) === null) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
      }
    }, { data: initData });
  }
  await page.clock.setFixedTime(NOW);
  await page.goto(BASE + routePath);
  return { ctx, page, errors, cloudRequests };
}

test('C12：显式关闭时零请求、零存储写入、babyrecord.v1 零变化', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const initialV1 = JSON.stringify({
    events: [{ id: 'fam_1', title: '本地日常', category: 'other', date: TODAY, time: '09:00', reminders: [], done: false, createdAt: 1, updatedAt: 1 }],
    photos: [], growth: [], meds: [], care: [], snoozes: [], fired: {},
    settings: { memberRole: '爸爸' },
  });
  const { ctx, page, errors, cloudRequests } = await openApp(browser, {
    configJs: `window.BABY_CONFIG = { cloudAgendaEnabled: false, cloudAgendaApi: '' };`,
    initData: { 'babyrecord.v1': initialV1 },
    routePath: '/#/',
  });
  t.after(() => ctx.close());

  await page.locator('#remindCard').waitFor();
  const afterHome = await page.evaluate(() => ({
    v1: localStorage.getItem('babyrecord.v1'),
    cloudKeys: Object.keys(localStorage).filter((k) => k.startsWith('babyrecord.cloudAgenda.')),
    enabled: window.BABY_CONFIG?.cloudAgendaEnabled,
    api: window.BABY_CONFIG?.cloudAgendaApi,
  }));
  assert.equal(afterHome.enabled, false);
  assert.equal(afterHome.api, '');
  assert.equal(await page.locator('#cloudSyncBtn').count(), 0);
  assert.deepEqual(afterHome.cloudKeys, []);
  assert.equal(JSON.parse(afterHome.v1).events.length, 1);

  await page.goto(BASE + '/#/care');
  await page.locator('.care-page').waitFor();
  await page.goto(BASE + '/#/settings');
  await page.locator('#agents').waitFor();
  assert.equal(await page.locator('#cloudAgendaEntry').count(), 0);

  // 直接调用客户端 API 同样零网络、零写入
  const disabledResult = await page.evaluate(async () => {
    const client = await import('/js/cloud-agenda-client.js');
    const merged = await import('/js/agenda-merged.js');
    const { store } = await import('/js/store.js');
    const s = await client.syncCloudAgenda();
    const e = client.enqueueCloudOp({ op: 'create', payload: { title: '测试', date: '2026-12-30', time: '' } });
    const f = await client.flushCloudOutbox();
    return {
      isEnabled: client.isCloudAgendaEnabled(),
      s, e, f,
      sameRef: merged.mergedDisplayEvents().length === store.displayEvents().length,
      cloudKeys: Object.keys(localStorage).filter((k) => k.startsWith('babyrecord.cloudAgenda.')),
    };
  });
  assert.equal(disabledResult.isEnabled, false);
  assert.equal(disabledResult.s.disabled, true);
  assert.equal(disabledResult.e.disabled, true);
  assert.equal(disabledResult.f.disabled, true);
  assert.equal(disabledResult.sameRef, true);
  assert.deepEqual(disabledResult.cloudKeys, []);
  assert.deepEqual(cloudRequests, []);
  assert.deepEqual(errors, []);
});

test('双域隔离、A3 展示窗口、重复提示、只读保护与原家庭同步零泄露', async (t) => {
  const browser = await chromium.launch();
  const cloud = await setupCloudBackend(t);
  const syncMem = await memoryD1();
  t.after(async () => {
    await browser.close();
    syncMem.db.close();
  });

  // 在云端 D1 预置 4 条普通日程：昨天逾期、今天、明天预告、以及与本地同名同日同刻重复项
  const createOnServer = async (reqId, title, date, time, note = '') => {
    const r = await cloud.send('events', {
      token: cloud.auth.token,
      body: { requestId: reqId, title, date, time, note },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.eventIds[0];
  };
  const idOverdue = await createOnServer('req_overdue_01', '寄快递', YESTERDAY, '10:00');
  const idToday = await createOnServer('req_today_0001', '整理书架', TODAY, '15:00', '客厅书柜');
  const idTomorrow = await createOnServer('req_tomorrow_1', '买水果', TOMORROW, '18:00');
  const idDup = await createOnServer('req_dup_000001', '取干洗衣服', TODAY, '16:00');

  // 模拟服务端稍后状态，核对同步、缓存、合并视图及原约待确认。
  const snooze = { mode: 'snooze', at: NOW + 600000 };
  cloud.db.prepare('UPDATE events SET push_at=NULL, push_plan_json=?, push_used_json=? WHERE event_id=?')
    .run(JSON.stringify(snooze), '[123456789]', idOverdue);
  const syncKey = newSyncKey();
  let syncPostedEvents = 0;
  const { ctx, page, errors } = await openApp(browser, {
    configJs: `window.BABY_CONFIG = { syncApi: location.origin, cloudAgendaEnabled: true, cloudAgendaApi: location.origin };`,
    initData: {
      'babyrecord.v1': {
        events: [
          { id: 'fam_local_dup', title: '取干洗衣服', category: 'other', date: TODAY, time: '16:00', reminders: [], done: false, createdAt: 1, updatedAt: 1 },
        ],
        photos: [], growth: [], meds: [], care: [], snoozes: [], fired: {},
        settings: { memberRole: '爸爸' },
      },
      'babyrecord.sync': { enabled: true, key: syncKey },
      'babyrecord.cloudAgenda.auth': cloud.auth,
    },
    routeHandler: async (route, req, url) => {
      if (url.pathname.startsWith('/v1/cloud-agenda/')) {
        const res = await routeCloudAgenda(
          new Request(req.url(), { method: req.method(), headers: req.headers(), body: req.postData() ?? undefined }),
          cloud.env
        );
        await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
        return true;
      }
      if (url.pathname === '/v1/sync') {
        const body = req.postData();
        const res = await syncWorker.fetch(
          new Request(req.url(), { method: 'POST', headers: req.headers(), body }),
          { DB: syncMem.DB, ALLOWED_ORIGINS: BASE }
        );
        const txt = await res.text();
        syncPostedEvents = syncMem.db.prepare('SELECT COUNT(*) AS c FROM records').get().c;
        await route.fulfill({ status: res.status, contentType: 'application/json', body: txt });
        return true;
      }
      return false;
    },
  });
  t.after(() => ctx.close());

  await page.locator('#remindCard').waitFor();
  // PR-17 启动时 app.js 的 initCloudAgenda() 会自动触发一次增量同步，等待 4 条事件落盘（避免与在途请求竞争）。
  await page.waitForFunction(async (spaceId) => {
    const cStore = await import('/js/cloud-agenda-store.js');
    return Object.keys(cStore.getCloudCache(spaceId).events).length === 4;
  }, cloud.auth.spaceId);
  const syncRes = await page.evaluate(async () => {
    const client = await import('/js/cloud-agenda-client.js');
    return client.syncCloudAgenda({ force: true });
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.applied, 0);

  const plans = await page.evaluate(async ({ spaceId, id }) => {
    const cache = (await import('/js/cloud-agenda-store.js')).getCloudCache(spaceId);
    const merged = (await import('/js/agenda-merged.js')).getMergedEvent(id);
    return [cache.events[id].pushPlan, merged.pushPlan, JSON.stringify(cache).includes('123456789')];
  }, { spaceId: cloud.auth.spaceId, id: idOverdue });
  assert.deepEqual(plans, [snooze, snooze, false]);

  // 重新渲染首页并核对近期提醒、A3 逾期原约日、明日预告、重复提示及 PR-17 可写/无旧闹钟
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('rerender')));
  const remindText = await page.locator('#remindCard').innerText();
  assert.match(remindText, /寄快递/);
  assert.match(remindText, /原约12月29日/);
  assert.match(remindText, /逾期待确认/);
  assert.match(remindText, /整理书架/);
  assert.match(remindText, /买水果/);
  assert.match(remindText, /☁️ 云端日程/);
  assert.match(remindText, /可能与本地重复/);

  // PR-17：admin 设备支持完成/编辑/改期，但仍隐藏旧「设为闹钟提醒」按钮
  assert.equal(await page.locator(`#remindCard [data-id="${idToday}"] [data-done]`).count(), 1);
  await page.locator(`#remindCard [data-id="${idToday}"]`).click();
  await page.locator('#sheet .ev-detail').waitFor();
  const detailText = await page.locator('#sheet .ev-detail').innerText();
  assert.match(detailText, /☁️ 云端日程/);
  assert.equal(await page.locator('#evdDone').count(), 1);
  assert.equal(await page.locator('#evdEdit').count(), 1);
  assert.equal(await page.locator('#evdAlarm').count(), 0);
  assert.equal(await page.locator('#evdIcs').count(), 1);
  await page.locator('#evdClose').click();

  // 月列表核对 PR-17 按钮策略：admin 可完成/改期/编辑，无旧闹钟按钮
  const card = page.locator(`#dayCard .item[data-id="${idToday}"]`);
  assert.match(await card.innerText(), /☁️ 云端日程/);
  assert.equal(await card.locator('[data-act="done"], [data-act="plan"], [data-act="edit"]').count(), 3);
  assert.equal(await card.locator('[data-act="alarm"]').count(), 0);

  // 点日历今日查看当天简介小框
  await page.locator(`.day[data-date="${TODAY}"]`).click();
  const dpText = await page.locator('#dayPanel').innerText();
  assert.match(dpText, /整理书架/);
  assert.match(dpText, /☁️ 云端日程/);

  // 切换照护页核对今日事项与已安排（明日预告 + 逾期原约日）及 PR-17 写按钮
  await page.goto(BASE + '/#/care');
  await page.locator('.care-medicine').waitFor();
  const careText = await page.locator('.care-medicine').innerText();
  assert.match(careText, /整理书架/);
  assert.match(careText, /买水果/);
  assert.match(careText, /寄快递/);
  assert.match(careText, /原约12月29日 · 待确认/);
  assert.match(careText, /☁️ 云端日程/);
  assert.equal(await page.locator(`[data-plan-id="${idToday}"][data-source="cloud"] [data-plan-action="toggle"]`).count(), 1);
  assert.equal(await page.locator(`[data-plan-id="${idOverdue}"][data-source="cloud"] [data-plan-action="confirm"]`).count(), 1);
  assert.equal(await page.locator(`[data-plan-id="${idOverdue}"][data-source="cloud"] [data-plan-action="move"]`).count(), 1);

  // 编程式调用 completeEvent(cloudId) 绝不写入 babyrecord.v1
  await page.evaluate(async (id) => {
    const home = await import('/js/views/home.js');
    home.completeEvent(id);
  }, idToday);
  await page.waitForFunction(async (id) => {
    const cStore = await import('/js/cloud-agenda-store.js');
    const auth = cStore.getCloudAuth();
    return auth && cStore.getCloudCache(auth.spaceId).events[id]?.status === 'done';
  }, idToday);

  // 断言 babyrecord.v1 仍只含 1 条本地事件、0 条云端事件
  const v1Events = await page.evaluate(() => JSON.parse(localStorage.getItem('babyrecord.v1')).events);
  assert.deepEqual(v1Events.map((e) => e.id), ['fam_local_dup']);

  // 执行原家庭 E2EE 同步，确认服务端 D1 绝不含任何云端事件（仅含 1 条本地记录）
  const syncOut = await page.evaluate(async () => {
    const s = await import('/js/sync.js');
    await s.syncNow('manual');
    return s.syncStatus().lastError;
  });
  assert.equal(syncOut, '');
  assert.equal(syncPostedEvents, 1);
  assert.ok(idDup && idTomorrow && idOverdue && idToday);
  assert.deepEqual(errors, []);
});

test('C11 & C13：离线 outbox、游标过期重建保留队列、409 冲突、401 暂停、切换家庭/resetAll 清理', async (t) => {
  const browser = await chromium.launch();
  const cloud = await setupCloudBackend(t);
  t.after(() => browser.close());

  const r1 = await cloud.send('events', {
    token: cloud.auth.token,
    body: { requestId: 'req_init_ev_01', title: '交水电费', date: TODAY, time: '11:00' },
  });
  const evId = r1.json.eventIds[0];

  let mode = 'normal'; // 'normal' | 'offline' | 'expired_snapshot' | 'expired_hard' | 'expired_stream' | 'unauthorized'
  let cloudCalls = 0;

  const { ctx, page, errors } = await openApp(browser, {
    configJs: `window.BABY_CONFIG = { syncApi: location.origin, cloudAgendaEnabled: true, cloudAgendaApi: location.origin };`,
    initData: {
      'babyrecord.v1': { events: [], photos: [], growth: [], meds: [], care: [], snoozes: [], fired: {}, settings: { memberRole: '爸爸' } },
      'babyrecord.cloudAgenda.auth': cloud.auth,
    },
    routeHandler: async (route, req, url) => {
      if (!url.pathname.startsWith('/v1/cloud-agenda/')) return false;
      cloudCalls++;
      if (mode === 'offline') { await route.abort('internetdisconnected'); return true; }
      if (mode === 'unauthorized') {
        await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'unauthorized' }) });
        return true;
      }
      if (url.pathname === '/v1/cloud-agenda/sync') {
        const body = JSON.parse(req.postData() || '{}');
        if (mode === 'expired_snapshot') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              cursor: 10,
              more: false,
              cursorExpired: true,
              changes: [],
              events: [{
                id: evId, title: '交水电费', date: TODAY, time: '11:00', category: 'other',
                note: '快照重建后', reminders: [], status: 'active', revision: 1, updatedAt: NOW, deletedAt: null,
              }],
              serverTime: NOW,
            }),
          });
          return true;
        }
        if (mode === 'expired_hard') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ cursor: body.since || 0, more: false, cursorExpired: true, changes: [], serverTime: NOW }),
          });
          return true;
        }
        if (mode === 'expired_stream') {
          if (body.since > 0) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ cursor: body.since, more: false, cursorExpired: true, changes: [], serverTime: NOW }),
            });
            return true;
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              cursor: 12,
              more: false,
              cursorExpired: false,
              changes: [{
                seq: 12, changeType: 'upsert', entityId: evId, revision: 1,
                event: {
                  id: evId, title: '交水电费', date: TODAY, time: '11:00', category: 'other',
                  note: '全量流重建后', reminders: [], status: 'active', revision: 1, updatedAt: NOW, deletedAt: null,
                },
              }],
              serverTime: NOW,
            }),
          });
          return true;
        }
      }
      const res = await routeCloudAgenda(
        new Request(req.url(), { method: req.method(), headers: req.headers(), body: req.postData() ?? undefined }),
        cloud.env
      );
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
      return true;
    },
  });
  t.after(() => ctx.close());

  await page.locator('#remindCard').waitFor();
  assert.equal((await page.evaluate(async () => (await import('/js/cloud-agenda-client.js')).syncCloudAgenda({ force: true }))).ok, true);

  // 1) 离线加入 outbox：新增一条 + 修改一条，UI 必须显示「⏳ 待同步」且不伪装已同步
  mode = 'offline';
  const offlineRes = await page.evaluate(async ({ evId, TODAY }) => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    const q1 = client.enqueueCloudOp({ op: 'create', requestId: 'crq_offline_create_1', payload: { title: '离线待发日程', date: TODAY, time: '20:00' } });
    const q2 = client.enqueueCloudOp({ op: 'update', requestId: 'crq_offline_update_1', eventId: evId, expectedVersion: 1, payload: { title: '交水电费改', date: TODAY, time: '12:00' } });
    const flushed = await client.flushCloudOutbox({ force: true });
    return { q1, q2, flushed, outboxLen: cStore.getCloudOutbox(cStore.getCloudAuth().spaceId).items.length };
  }, { evId, TODAY });
  assert.equal(offlineRes.q1.queued, true);
  assert.equal(offlineRes.q2.queued, true);
  assert.equal(offlineRes.flushed.networkError, true);
  assert.equal(offlineRes.outboxLen, 2);

  await page.evaluate(() => window.dispatchEvent(new CustomEvent('rerender')));
  const pendingUi = await page.locator('#remindCard').innerText();
  assert.match(pendingUi, /离线待发日程/);
  assert.match(pendingUi, /⏳ 待同步/);

  // 2) 游标过期（hard 无快照端点）：保护旧缓存与 outbox 不丢，返回 rebuildRequired
  mode = 'expired_hard';
  const hardRes = await page.evaluate(async () => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    const r = await client.syncCloudAgenda({ force: true, flush: false });
    const sid = cStore.getCloudAuth().spaceId;
    return { r, cursor: cStore.getCloudCache(sid).cursor, outboxLen: cStore.getCloudOutbox(sid).items.length };
  });
  assert.equal(hardRes.r.ok, false);
  assert.equal(hardRes.r.rebuildRequired, true);
  assert.equal(hardRes.outboxLen, 2);
  assert.equal(hardRes.cursor, 1);

  // 3) 游标过期（快照重建）：重建缓存成功，同时 outbox 完整保留
  mode = 'expired_snapshot';
  const snapRes = await page.evaluate(async ({ evId }) => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    const r = await client.syncCloudAgenda({ force: true, flush: false });
    const sid = cStore.getCloudAuth().spaceId;
    return {
      r,
      cursor: cStore.getCloudCache(sid).cursor,
      note: cStore.getCloudCache(sid).events[evId]?.note,
      outboxLen: cStore.getCloudOutbox(sid).items.length,
    };
  }, { evId });
  assert.equal(snapRes.r.ok, true);
  assert.equal(snapRes.r.rebuilt, true);
  assert.equal(snapRes.cursor, 10);
  assert.equal(snapRes.note, '快照重建后');
  assert.equal(snapRes.outboxLen, 2);

  // 4) 游标过期（since=0 全量流重建）：重建缓存成功，outbox 仍完整保留
  mode = 'expired_stream';
  const streamRes = await page.evaluate(async ({ evId }) => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    const r = await client.syncCloudAgenda({ force: true, flush: false });
    const sid = cStore.getCloudAuth().spaceId;
    return {
      r,
      cursor: cStore.getCloudCache(sid).cursor,
      note: cStore.getCloudCache(sid).events[evId]?.note,
      outboxLen: cStore.getCloudOutbox(sid).items.length,
    };
  }, { evId });
  assert.equal(streamRes.r.ok, true);
  assert.equal(streamRes.cursor, 12);
  assert.equal(streamRes.note, '全量流重建后');
  assert.equal(streamRes.outboxLen, 2);

  // 5) 401 设备被撤销：暂停冲刷，保留 outbox，再次无 force 调用 0 请求不轰炸
  mode = 'unauthorized';
  const callsBefore401 = cloudCalls;
  const authRes = await page.evaluate(async () => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    const r1 = await client.flushCloudOutbox({ force: true });
    const r2 = await client.flushCloudOutbox(); // 应直接暂停返回，不发请求
    return { r1, r2, outboxLen: cStore.getCloudOutbox(cStore.getCloudAuth().spaceId).items.length };
  });
  assert.equal(authRes.r1.unauthorized, true);
  assert.equal(authRes.r1.paused, true);
  assert.equal(authRes.r2.paused, true);
  assert.equal(authRes.outboxLen, 2);
  assert.equal(cloudCalls - callsBefore401, 1);

  // 6) 模拟服务端已将 evId 更新到 revision 2，再恢复在线冲刷：
  //    create 应 applied 被移出队列；update(expectedVersion=1) 命中 409 标「⚠️ 同步冲突」且不覆盖服务端新值
  const srvUpd = await cloud.send(`events/${evId}/update`, {
    token: cloud.auth.token,
    body: { requestId: 'req_server_upd_2', expectedVersion: 1, title: '服务端新标题', date: TODAY, time: '14:00' },
  });
  assert.equal(srvUpd.status, 200);
  mode = 'normal';
  const flushRes = await page.evaluate(async ({ evId }) => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    client.resetCloudAgendaClientState();
    const f = await client.flushCloudOutbox({ force: true });
    const sid = cStore.getCloudAuth().spaceId;
    return { f, items: cStore.getCloudOutbox(sid).items, evId };
  }, { evId });
  assert.equal(flushRes.f.flushed, 1);
  assert.equal(flushRes.f.conflicts, 1);
  assert.equal(flushRes.items.length, 1);
  assert.equal(flushRes.items[0].status, 'sync_conflict');
  assert.equal(flushRes.items[0].currentVersion, 2);

  // 刷新缓存并核对 UI：显示「⚠️ 同步冲突」且服务端标题未被动覆盖
  const serverEv = await cloud.send('sync', { token: cloud.auth.token, body: { since: 1 } });
  const latestTitle = serverEv.json.changes.find((c) => c.entityId === evId && c.revision === 2)?.event?.title;
  assert.equal(latestTitle, '服务端新标题');

  await page.evaluate(async () => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    cStore.replaceCacheFromSync(cStore.getCloudAuth().spaceId, [], 0, Date.now());
    await client.syncCloudAgenda({ force: true, flush: false });
    window.dispatchEvent(new CustomEvent('rerender'));
  });
  const conflictUi = await page.locator('#remindCard').innerText();
  assert.match(conflictUi, /⚠️ 同步冲突/);
  assert.match(conflictUi, /服务端新标题/);

  // 7) resetAll() / 切换家庭彻底清空全部 babyrecord.cloudAgenda.* 键及内存态
  const afterReset = await page.evaluate(async () => {
    const { store } = await import('/js/store.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    store.resetAll();
    return {
      cloudKeys: Object.keys(localStorage).filter((k) => k.startsWith('babyrecord.cloudAgenda.')),
      auth: cStore.getCloudAuth(),
    };
  });
  assert.deepEqual(afterReset.cloudKeys, []);
  assert.equal(afterReset.auth, null);
  assert.deepEqual(errors, []);
});

test('损坏/配额保护（QuotaExceededError 不破坏旧缓存与 cursor）、viewer 与特殊事项拦截', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const spaceId = 'sp_protect_1';
  const auth = { spaceId, deviceId: 'dev_1', role: 'editor', token: 'cdev1_' + 'a'.repeat(43) };
  const viewerAuth = { spaceId, deviceId: 'dev_v', role: 'viewer', token: 'cdev1_' + 'v'.repeat(43) };
  const seedCache = {
    version: 1,
    spaceId,
    cursor: 5,
    serverTime: NOW,
    syncedAt: NOW,
    events: {
      ce_old: {
        id: 'ce_old', title: '既有云端事项', date: TODAY, time: '09:00',
        category: 'other', note: '', reminders: [], status: 'active',
        revision: 1, updatedAt: NOW, deletedAt: null,
      },
    },
  };

  const { ctx, page, errors } = await openApp(browser, {
    configJs: `window.BABY_CONFIG = { cloudAgendaEnabled: true, cloudAgendaApi: location.origin };`,
    initData: {
      'babyrecord.v1': { events: [], photos: [], growth: [], meds: [], care: [], snoozes: [], fired: {}, settings: { memberRole: '爸爸' } },
      'babyrecord.cloudAgenda.auth': auth,
      [`babyrecord.cloudAgenda.cache.${spaceId}`]: seedCache,
    },
    routeHandler: async (route, req, url) => {
      // PR-17 启动时 app.js 的 initCloudAgenda() 会自动请求 /v1/cloud-agenda/sync；返回空增量保持测试种子缓存稳定。
      if (url.pathname === '/v1/cloud-agenda/sync') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ cursor: 5, more: false, cursorExpired: false, changes: [], serverTime: NOW }),
        });
        return true;
      }
      return false;
    },
  });
  t.after(() => ctx.close());
  await page.locator('#remindCard').waitFor();

  const res = await page.evaluate(async ({ spaceId, viewerAuth }) => {
    const cStore = await import('/js/cloud-agenda-store.js');
    const client = await import('/js/cloud-agenda-client.js');

    // 1) 模拟 QuotaExceededError：applySyncPage 与 replaceCacheFromSync 均不得修改旧缓存和 cursor
    const origSet = Storage.prototype.setItem;
    let quotaErr1 = '', quotaErr2 = '';
    Storage.prototype.setItem = function (k, v) {
      if (k.startsWith('babyrecord.cloudAgenda.cache.')) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return origSet.call(this, k, v);
    };
    try {
      cStore.applySyncPage(spaceId, {
        cursor: 9,
        changes: [{ seq: 9, changeType: 'delete', entityId: 'ce_old', revision: 2, event: null }],
      });
    } catch (e) { quotaErr1 = e.name; }
    try {
      cStore.replaceCacheFromSync(spaceId, [], 12, Date.now());
    } catch (e) { quotaErr2 = e.name; }
    Storage.prototype.setItem = origSet;

    const afterQuota = cStore.getCloudCache(spaceId);

    // 2) 损坏 cache 原文：applySyncPage 拒绝覆写，磁盘原文原样保留
    const cacheKey = `babyrecord.cloudAgenda.cache.${spaceId}`;
    const savedRaw = localStorage.getItem(cacheKey);
    localStorage.setItem(cacheKey, '{broken-json');
    let corruptErr = '';
    try {
      cStore.applySyncPage(spaceId, { cursor: 20, changes: [] });
    } catch (e) { corruptErr = e.message; }
    const corruptRawKept = localStorage.getItem(cacheKey) === '{broken-json';
    localStorage.setItem(cacheKey, savedRaw);

    // 3) 损坏 outbox 原文：enqueueCloudOp 拒绝覆写
    const outboxKey = `babyrecord.cloudAgenda.outbox.${spaceId}`;
    localStorage.setItem(outboxKey, 'not-json');
    let outboxCorruptErr = '';
    try {
      client.enqueueCloudOp({ op: 'create', payload: { title: '普通事项', date: '2026-12-30', time: '' } });
    } catch (e) { outboxCorruptErr = e.message; }
    const outboxRawKept = localStorage.getItem(outboxKey) === 'not-json';
    localStorage.removeItem(outboxKey);

    // 4) 特殊事项拦截（领域规则复用）
    let dangerErr = '';
    try {
      client.enqueueCloudOp({ op: 'create', payload: { title: '维生素K1', date: '2026-12-30', time: '09:00' } });
    } catch (e) { dangerErr = e.code || e.message; }

    // 5) viewer 角色拒写且 0 写入
    cStore.setCloudAuth(viewerAuth);
    const viewerRes = client.enqueueCloudOp({ op: 'create', payload: { title: '普通事项', date: '2026-12-30', time: '' } });
    const viewerOutbox = localStorage.getItem(outboxKey);

    return {
      quotaErr1, quotaErr2,
      cursor: afterQuota.cursor,
      hasOld: Boolean(afterQuota.events.ce_old),
      corruptErr, corruptRawKept,
      outboxCorruptErr, outboxRawKept,
      dangerErr, viewerRes, viewerOutbox,
    };
  }, { spaceId, viewerAuth });

  assert.equal(res.quotaErr1, 'QuotaExceededError');
  assert.equal(res.quotaErr2, 'QuotaExceededError');
  assert.equal(res.cursor, 5);
  assert.equal(res.hasOld, true);
  assert.match(res.corruptErr, /损坏/);
  assert.equal(res.corruptRawKept, true);
  assert.match(res.outboxCorruptErr, /损坏/);
  assert.equal(res.outboxRawKept, true);
  assert.equal(res.dangerErr, 'forbidden_category');
  assert.equal(res.viewerRes.forbidden, true);
  assert.equal(res.viewerOutbox, null);
  assert.deepEqual(errors, []);
});

test('盲审一轮回归：B-1 XSS 与日期时间校验、B-2 终态 4xx 不重复冲刷、B-3 冲突优先级、B-4 cursorExpired 断网退避', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const spaceId = 'sp_review_r1';
  const auth = { spaceId, deviceId: 'dev_r1', role: 'editor', token: 'cdev1_' + 'r'.repeat(43) };
  let routeMode = 'normal';
  const reqCounts = { c403: 0, c403follow: 0, c400: 0, c404: 0, c429: 0, sync: 0 };

  const { ctx, page, errors } = await openApp(browser, {
    configJs: `window.BABY_CONFIG = { cloudAgendaEnabled: true, cloudAgendaApi: location.origin };`,
    initData: {
      'babyrecord.v1': {
        events: [
          {
            id: 'fam_xss_probe',
            title: '<img src=x onerror="window.__xssHits.push(\'title\')">',
            category: 'other',
            date: TODAY,
            time: '<img src=x onerror="window.__xssHits.push(\'time\')">',
            note: '<img src=x onerror="window.__xssHits.push(\'note\')">',
            reminders: [],
            done: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        photos: [], growth: [], meds: [], care: [], snoozes: [], fired: {},
        settings: { memberRole: '爸爸' },
      },
      'babyrecord.cloudAgenda.auth': auth,
      [`babyrecord.cloudAgenda.cache.${spaceId}`]: {
        version: 1,
        spaceId,
        cursor: 3,
        serverTime: NOW,
        syncedAt: NOW,
        events: {
          ce_srv: {
            id: 'ce_srv', title: '服务端原题', date: TODAY, time: '10:00',
            category: 'other', note: '<img src=x onerror="window.__xssHits.push(\'cnote\')">',
            reminders: [], status: 'active', revision: 2, updatedAt: NOW, deletedAt: null,
          },
          ce_403: {
            id: 'ce_403', title: '受限事项', date: TODAY, time: '11:00',
            category: 'other', note: '', reminders: [], status: 'active',
            revision: 1, updatedAt: NOW, deletedAt: null,
          },
          ce_429: {
            id: 'ce_429', title: '限流事项', date: TODAY, time: '12:00',
            category: 'other', note: '', reminders: [], status: 'active',
            revision: 1, updatedAt: NOW, deletedAt: null,
          },
        },
      },
    },
    routeHandler: async (route, req, url) => {
      if (!url.pathname.startsWith('/v1/cloud-agenda/')) return false;
      if (url.pathname === '/v1/cloud-agenda/events/ce_403/update') {
        const body = JSON.parse(req.postData() || '{}');
        if (body.requestId === 'crq_403_follow_1') reqCounts.c403follow++;
        else reqCounts.c403++;
        await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'forbidden' }) });
        return true;
      }
      if (url.pathname === '/v1/cloud-agenda/events/ce_400/update') {
        reqCounts.c400++;
        await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ code: 'invalid_title' }) });
        return true;
      }
      if (url.pathname === '/v1/cloud-agenda/events/ce_404/update') {
        reqCounts.c404++;
        await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'not_found' }) });
        return true;
      }
      if (url.pathname === '/v1/cloud-agenda/events/ce_429/update') {
        reqCounts.c429++;
        await route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ code: 'rate_limited' }) });
        return true;
      }
      if (url.pathname === '/v1/cloud-agenda/sync' && routeMode === 'expired_then_offline') {
        reqCounts.sync++;
        const body = JSON.parse(req.postData() || '{}');
        if (body.since > 0) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ cursor: body.since, more: false, cursorExpired: true, changes: [], serverTime: NOW }),
          });
          return true;
        }
        await route.abort('internetdisconnected');
        return true;
      }
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'not_found' }) });
      return true;
    },
  });
  t.after(() => ctx.close());

  await page.evaluate(() => { window.__xssHits = []; });
  await page.locator('#remindCard').waitFor();
  // 点击当日格展开 dayPanel，触发 dayPanel + itemCard 全量渲染路径
  await page.locator(`.day[data-date="${TODAY}"]`).click();
  await page.locator('#dayPanel').waitFor();
  await page.locator('#dayCard .item[data-id="fam_xss_probe"]').waitFor();
  const dpHtml = await page.locator('#dayPanel').innerHTML();
  assert.match(dpHtml, /&lt;img src=x/);
  const xssAfterDom = await page.evaluate(() => window.__xssHits.length);
  assert.equal(xssAfterDom, 0);

  // B-1：cloud-agenda-store 严格拒绝非法 date / time（含缓存写入、损坏缓存与 tampered outbox）
  const b1 = await page.evaluate(async ({ spaceId, TODAY }) => {
    const cStore = await import('/js/cloud-agenda-store.js');
    const errs = [];
    for (const [label, ev] of [
      ['badDate', { id: 'ce_bad_d', title: '坏日期', date: '2026-13-45', time: '09:00', status: 'active', revision: 1, updatedAt: 1 }],
      ['badTime', { id: 'ce_bad_t', title: '坏时间', date: TODAY, time: '<img src=x onerror="window.__xssHits.push(\'ctime\')">', status: 'active', revision: 1, updatedAt: 1 }],
    ]) {
      try {
        cStore.applySyncPage(spaceId, { cursor: 99, changes: [{ seq: 99, changeType: 'upsert', entityId: ev.id, revision: 1, event: ev }] });
      } catch (e) { errs.push(label + ':page'); }
      try {
        cStore.replaceCacheFromSync(spaceId, [ev], 99, Date.now());
      } catch (e) { errs.push(label + ':replace'); }
    }
    const cacheAfterBad = cStore.getCloudCache(spaceId);
    const key = `babyrecord.cloudAgenda.cache.${spaceId}`;
    const goodRaw = localStorage.getItem(key);
    const badRaw = JSON.stringify({
      version: 1, spaceId, cursor: 4, serverTime: 0, syncedAt: 0,
      events: { ce_bad: { id: 'ce_bad', title: '坏', date: TODAY, time: '<img src=x onerror=1>', status: 'active', revision: 1, updatedAt: 1 } },
    });
    localStorage.setItem(key, badRaw);
    const corruptFlag = (cStore.getCloudCache(spaceId), cStore.isCacheCorrupt(spaceId));
    const badRawKept = localStorage.getItem(key) === badRaw;
    localStorage.setItem(key, goodRaw);

    const outboxKey = `babyrecord.cloudAgenda.outbox.${spaceId}`;
    const badOutboxRaw = JSON.stringify({
      version: 1, spaceId,
      items: [{ requestId: 'crq_bad_outbox_1', op: 'create', payload: { title: 't', date: TODAY, time: '<img src=x onerror=1>' }, status: 'pending_sync', attempts: 0, createdAt: 1, updatedAt: 1 }],
    });
    localStorage.setItem(outboxKey, badOutboxRaw);
    let outboxRejected = false;
    try {
      cStore.appendOutboxItem(spaceId, { requestId: 'crq_valid_1234', op: 'create', payload: { title: 'ok', date: TODAY, time: '' }, status: 'pending_sync', attempts: 0, createdAt: 1, updatedAt: 1 });
    } catch { outboxRejected = true; }
    const badOutboxKept = localStorage.getItem(outboxKey) === badOutboxRaw;
    localStorage.removeItem(outboxKey);

    return { errs, cursor: cacheAfterBad.cursor, corruptFlag, badRawKept, outboxRejected, badOutboxKept, xssHits: window.__xssHits.length };
  }, { spaceId, TODAY });

  assert.deepEqual(b1.errs, ['badDate:page', 'badDate:replace', 'badTime:page', 'badTime:replace']);
  assert.equal(b1.cursor, 3);
  assert.equal(b1.corruptFlag, true);
  assert.equal(b1.badRawKept, true);
  assert.equal(b1.outboxRejected, true);
  assert.equal(b1.badOutboxKept, true);
  assert.equal(b1.xssHits, 0);

  // B-2：400/403/404 为终态 sync_failed（自动冲刷不重发、阻断同 eventId 后续项，force 可重试）；429 走指数退避
  const b2 = await page.evaluate(async ({ spaceId, TODAY }) => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    client.resetCloudAgendaClientState();
    client.enqueueCloudOp({ op: 'update', requestId: 'crq_403_item_1', eventId: 'ce_403', expectedVersion: 1, payload: { title: '受限改', date: TODAY, time: '11:00' } });
    client.enqueueCloudOp({ op: 'update', requestId: 'crq_403_follow_1', eventId: 'ce_403', expectedVersion: 2, payload: { title: '受限二次', date: TODAY, time: '11:30' } });
    client.enqueueCloudOp({ op: 'update', requestId: 'crq_400_item_1', eventId: 'ce_400', expectedVersion: 1, payload: { title: '坏参数', date: TODAY, time: '' } });
    client.enqueueCloudOp({ op: 'update', requestId: 'crq_404_item_1', eventId: 'ce_404', expectedVersion: 1, payload: { title: '已删项', date: TODAY, time: '' } });
    await client.flushCloudOutbox();
    await client.flushCloudOutbox(); // 自动冲刷绝不应重发 400/403/404 或同事件 follow-up
    const afterAuto = cStore.getCloudOutbox(spaceId).items;
    const item403 = afterAuto.find((i) => i.requestId === 'crq_403_item_1');
    const item400 = afterAuto.find((i) => i.requestId === 'crq_400_item_1');
    const item404 = afterAuto.find((i) => i.requestId === 'crq_404_item_1');
    // 显式 force: true 才允许重试
    await client.flushCloudOutbox({ force: true });
    // 再单独验证 429 走指数退避
    localStorage.removeItem(`babyrecord.cloudAgenda.outbox.${spaceId}`);
    cStore.clearCloudAgendaMemory();
    client.resetCloudAgendaClientState();
    client.enqueueCloudOp({ op: 'update', requestId: 'crq_429_item_1', eventId: 'ce_429', expectedVersion: 1, payload: { title: '限流改', date: TODAY, time: '12:00' } });
    await client.flushCloudOutbox();
    const item429 = cStore.getCloudOutbox(spaceId).items.find((i) => i.requestId === 'crq_429_item_1');
    const st429 = client.getCloudClientStatus();
    await client.flushCloudOutbox(); // 退避期内不应再打 429
    return { item403, item400, item404, item429, st429 };
  }, { spaceId, TODAY });

  assert.equal(b2.item403.status, 'sync_failed');
  assert.equal(b2.item403.terminal, true);
  assert.equal(b2.item403.nextRetryAt, undefined);
  assert.equal(b2.item400.terminal, true);
  assert.equal(b2.item404.terminal, true);
  assert.equal(reqCounts.c403follow, 0);
  assert.equal(reqCounts.c403, 2); // 1 次自动 + 1 次显式 force
  assert.equal(reqCounts.c400, 2);
  assert.equal(reqCounts.c404, 2);
  assert.equal(b2.item429.status, 'sync_failed');
  assert.equal(b2.item429.terminal, false);
  assert.ok(b2.item429.nextRetryAt > 0);
  assert.ok(b2.st429.consecutiveFailures >= 1);
  assert.equal(reqCounts.c429, 1);

  // B-3：同 eventId 存在 sync_conflict 或 sync_failed 时，后续 pending_sync 绝不能掩盖告警或覆盖服务端真值
  const b3 = await page.evaluate(async ({ spaceId, TODAY }) => {
    const cStore = await import('/js/cloud-agenda-store.js');
    const merged = await import('/js/agenda-merged.js');
    const setOutbox = (items) => {
      localStorage.setItem(`babyrecord.cloudAgenda.outbox.${spaceId}`, JSON.stringify({ version: 1, spaceId, items }));
      cStore.clearCloudAgendaMemory();
    };
    // 顺序1：sync_conflict 在前，pending_sync 在后
    setOutbox([
      { requestId: 'crq_c1', op: 'update', eventId: 'ce_srv', expectedVersion: 1, payload: { title: '冲突草稿1', date: TODAY, time: '10:00' }, status: 'sync_conflict', currentVersion: 2, attempts: 1, createdAt: 1, updatedAt: 1 },
      { requestId: 'crq_p2', op: 'update', eventId: 'ce_srv', expectedVersion: 2, payload: { title: '本地二次修改2', date: TODAY, time: '15:00' }, status: 'pending_sync', attempts: 0, createdAt: 2, updatedAt: 2 },
    ]);
    const ev1 = merged.getMergedEvent('ce_srv');

    // 顺序2：sync_failed 在前，pending_sync 在后
    setOutbox([
      { requestId: 'crq_f1', op: 'update', eventId: 'ce_srv', expectedVersion: 2, payload: { title: '失败草稿1', date: TODAY, time: '10:00' }, status: 'sync_failed', terminal: true, errorCode: 'forbidden', attempts: 1, createdAt: 1, updatedAt: 1 },
      { requestId: 'crq_p3', op: 'update', eventId: 'ce_srv', expectedVersion: 2, payload: { title: '本地二次修改3', date: TODAY, time: '16:00' }, status: 'pending_sync', attempts: 0, createdAt: 2, updatedAt: 2 },
    ]);
    const ev2 = merged.getMergedEvent('ce_srv');

    // 顺序3：pending_sync 在前，sync_conflict 在后
    setOutbox([
      { requestId: 'crq_p4', op: 'update', eventId: 'ce_srv', expectedVersion: 1, payload: { title: '早草稿', date: TODAY, time: '19:00' }, status: 'pending_sync', attempts: 0, createdAt: 1, updatedAt: 1 },
      { requestId: 'crq_c2', op: 'update', eventId: 'ce_srv', expectedVersion: 1, payload: { title: '晚冲突草稿', date: TODAY, time: '20:00' }, status: 'sync_conflict', currentVersion: 2, attempts: 1, createdAt: 2, updatedAt: 2 },
    ]);
    const ev3 = merged.getMergedEvent('ce_srv');
    return {
      ev1: { title: ev1.title, time: ev1.time, syncState: ev1._syncState },
      ev2: { title: ev2.title, time: ev2.time, syncState: ev2._syncState },
      ev3: { title: ev3.title, time: ev3.time, syncState: ev3._syncState },
    };
  }, { spaceId, TODAY });

  assert.deepEqual(b3.ev1, { title: '服务端原题', time: '10:00', syncState: 'sync_conflict' });
  assert.deepEqual(b3.ev2, { title: '服务端原题', time: '10:00', syncState: 'sync_failed' });
  assert.deepEqual(b3.ev3, { title: '服务端原题', time: '10:00', syncState: 'sync_conflict' });

  // B-4：cursorExpired 后 since=0 重建断网，必须捕获异常、触发退避、释放锁且保留 outbox 与缓存
  routeMode = 'expired_then_offline';
  const b4 = await page.evaluate(async ({ spaceId }) => {
    const client = await import('/js/cloud-agenda-client.js');
    const cStore = await import('/js/cloud-agenda-store.js');
    client.resetCloudAgendaClientState();
    const res = await client.syncCloudAgenda({ force: true, flush: false });
    const st = client.getCloudClientStatus();
    return {
      res,
      st,
      cursor: cStore.getCloudCache(spaceId).cursor,
      outboxLen: cStore.getCloudOutbox(spaceId).items.length,
    };
  }, { spaceId });

  assert.equal(b4.res.ok, false);
  assert.equal(b4.res.networkError, true);
  assert.equal(b4.res.cursorExpired, true);
  assert.equal(b4.res.preservedOutbox, 2);
  assert.equal(b4.st.syncInFlight, false);
  assert.ok(b4.st.consecutiveFailures >= 1);
  assert.ok(b4.st.nextRetryAt > 0);
  assert.equal(b4.cursor, 3);
  assert.equal(b4.outboxLen, 2);
  assert.deepEqual(errors, []);
});
