import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { cloudAgendaD1 } from './support/cloud-agenda-d1.mjs';

// 根 CI 未安装 agenda/ 的 OAuth 依赖。只替代第三方提供方，走真实 Worker、同意表单和路由。
class OAuthProvider {
  constructor(options) { this.options = options; }
  fetch(req, env, ctx) {
    const { apiRoute, apiHandler, defaultHandler } = this.options;
    if (new URL(req.url).pathname !== apiRoute) return defaultHandler.fetch(req, env, ctx);
    const props = env.access.get(req.headers.get('Authorization'));
    if (!props) return new Response(null, { status: 401 });
    return apiHandler.fetch(req, env, { ...ctx, props });
  }
}
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== '@cloudflare/workers-oauth-provider') return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export ' + OAuthProvider) };
  },
});
const { default: worker } = await import('../agenda/worker.mjs').finally(() => hook.deregister());

const BASE = 'https://family-e2e.test';
const ADMIN_SECRET = 'e2e-admin-secret-pr17-987654321';
const NOW = Date.parse('2026-12-30T10:00:00+08:00');
const TODAY = '2026-12-30';
const YESTERDAY = '2026-12-29';
const TOMORROW = '2026-12-31';

const enabledConfigJs = `window.BABY_CONFIG = {
  pushApi: '',
  appVersion: '1.20.0',
  syncApi: '',
  photoApi: '',
  cloudAgendaEnabled: true,
  cloudAgendaApi: '${BASE}',
};`;

const mcpTool = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const mcpJson = (reply) => JSON.parse(reply.result.content[0].text);

async function setupBackend(t) {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  const access = new Map();
  const authReq = {
    clientId: 'gemini-e2e',
    redirectUri: 'https://client.example/callback',
    scope: ['agenda'],
    codeChallenge: 'synthetic',
    codeChallengeMethod: 'S256',
  };
  const env = {
    CLOUD_AGENDA_ENABLED: 'true',
    AGENDA_DB: DB,
    CLOUD_AGENDA_ADMIN_SECRET: ADMIN_SECRET,
    ALLOWED_ORIGINS: BASE,
    SYNC_API_BASE: 'https://sync.disabled.test',
    access,
    OAUTH_PROVIDER: {
      parseAuthRequest: () => authReq,
      beginConsent: () => ({ headers: new Headers(), handle: 'session' }),
      approveConsent: () => ({ request: authReq, headers: new Headers() }),
      completeAuthorization({ props }) {
        const tok = 'tok_' + crypto.randomUUID();
        access.set('Bearer ' + tok, props);
        return { redirectTo: authReq.redirectUri };
      },
    },
  };
  const fetchWorker = (path, init = {}) => worker.fetch(new Request(BASE + path, init), env, {});
  const issueBootstrap = async () => {
    const res = await fetchWorker('/v1/cloud-agenda/admin/bootstrap-code', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 200);
    return (await res.json()).bootstrapCode;
  };
  const consentOAuth = async (secret) => {
    const res = await fetchWorker('/authorize', {
      method: 'POST',
      headers: { Origin: BASE },
      body: new URLSearchParams({ handle: 'session', decision: 'approve', secret }),
    });
    assert.equal(res.status, 303);
    const key = [...access.keys()].at(-1);
    return key.slice(7);
  };
  const callMcp = async (oauthToken, name, args = {}) => {
    const res = await fetchWorker('/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + oauthToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(mcpTool(name, args)),
    });
    return { status: res.status, json: res.status === 200 ? await res.json() : null };
  };
  const callDeviceApi = async (path, { method = 'POST', token, body } = {}) => {
    const headers = { Origin: BASE };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchWorker('/v1/cloud-agenda/' + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json };
  };
  return { db, DB, env, fetchWorker, issueBootstrap, consentOAuth, callMcp, callDeviceApi };
}

async function openContext(browser, backend, { role = '爸爸', configJs = enabledConfigJs, initData = {}, routePath = '/#/', isOffline = () => false } = {}) {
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
  page.setDefaultTimeout(6000);

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== BASE) return route.abort();
    if (url.pathname === '/config.js') {
      return route.fulfill({ contentType: 'text/javascript', body: configJs });
    }
    if (url.pathname.startsWith('/v1/cloud-agenda/')) {
      cloudRequests.push({ method: req.method(), path: url.pathname, body: req.postData() });
      if (isOffline()) return route.abort('failed');
      const headers = { ...req.headers() };
      delete headers['host'];
      delete headers['content-length'];
      const res = await backend.fetchWorker(url.pathname + url.search, {
        method: req.method(),
        headers,
        body: req.method() === 'POST' ? req.postData() : undefined,
      });
      const text = await res.text();
      return route.fulfill({
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: text,
      });
    }
    const file = url.pathname === '/' ? '/index.html' : url.pathname;
    return route.fulfill({ path: fileURLToPath(new URL('../site' + file, import.meta.url)) });
  });

  const baseV1 = {
    events: [], photos: [], growth: [], meds: [], care: [], snoozes: [], fired: {},
    settings: { memberRole: role },
  };
  await page.addInitScript(({ data }) => {
    for (const [k, v] of Object.entries(data)) {
      if (localStorage.getItem(k) === null) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }, { data: { 'babyrecord.v1': JSON.stringify(baseV1), ...initData } });

  await page.clock.setFixedTime(NOW);
  await page.goto(BASE + routePath);
  return { ctx, page, errors, cloudRequests };
}

async function waitToastContains(page, text) {
  await page.waitForFunction((t) => {
    const el = document.getElementById('toast');
    return el && !el.hidden && el.textContent.includes(t);
  }, text);
}

test('黄金闭环（C01 + C02）：手机 A 离线后 AI 直写 -> 手机 B 同步改期 -> AI 立即读到 v2 且 babyrecord.v1 零污染', { timeout: 15000 }, async (t) => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const bootCode = await backend.issueBootstrap();

  // 1) 手机 A（Context A）引导绑定管理员 + 签发 Gemini 授权 + 生成手机 B 邀请码
  const phoneA = await openContext(browser, backend, { routePath: '/#/settings' });
  await phoneA.page.click('#cloudAgendaEntry');
  await phoneA.page.fill('#ca-boot-code', bootCode);
  await phoneA.page.fill('#ca-space-name', '朝朝E2E空间');
  await phoneA.page.fill('#ca-boot-label', '妈妈手机A');
  await phoneA.page.click('#ca-boot-submit');
  await phoneA.page.waitForSelector('#ca-grants-card');

  // 签发 Gemini 写入授权（验证一次性弹窗与列表不含明文和 token_hash）
  await phoneA.page.fill('#ca-agent-name', 'Gemini');
  await phoneA.page.selectOption('#ca-agent-scope', 'write');
  await phoneA.page.click('#ca-grant-btn');
  await phoneA.page.waitForSelector('#ca-grant-token-once');
  const geminiToken = await phoneA.page.inputValue('#ca-grant-token-once');
  assert.match(geminiToken, /^cag1_[A-Za-z0-9_-]{43}$/);
  await phoneA.page.click('#ca-grant-once-done');
  await phoneA.page.waitForSelector('[data-ca-grant]');
  const grantsHtml = await phoneA.page.innerHTML('#ca-grants-list');
  assert.ok(!grantsHtml.includes(geminiToken), '关闭一次性弹窗后绝不能再展示明文令牌');
  assert.ok(!grantsHtml.includes('token_hash'), '绝不能展示 token_hash');

  // 邀请手机 B（editor）
  await phoneA.page.selectOption('#ca-invite-role', 'editor');
  await phoneA.page.click('#ca-invite-btn');
  await phoneA.page.waitForSelector('#ca-invite-once');
  const inviteCodeB = await phoneA.page.inputValue('#ca-invite-once');
  assert.ok(inviteCodeB.length >= 43);

  // 2) 彻底关闭手机 A
  assert.deepEqual(phoneA.errors, []);
  await phoneA.ctx.close();

  // 3) AI 通过 OAuth + /mcp 创建 2027-01-15 15:00 整理书架，并立即 list/status
  const geminiOAuth = await backend.consentOAuth(geminiToken);
  const created = await backend.callMcp(geminiOAuth, 'create', {
    requestId: 'e2e_bookshelf_01',
    title: '整理书架',
    date: '2027-01-15',
    time: '15:00',
  });
  assert.equal(created.status, 200);
  const createdBody = mcpJson(created.json);
  assert.equal(createdBody.status, 'applied');
  assert.equal(createdBody.mode, 'cloud');
  assert.equal(createdBody.eventIds.length, 1);

  const stRes = await backend.callMcp(geminiOAuth, 'status', { requestId: 'e2e_bookshelf_01' });
  assert.equal(mcpJson(stRes.json).status, 'applied');
  assert.equal(mcpJson(stRes.json).mode, 'cloud');

  const list1 = mcpJson((await backend.callMcp(geminiOAuth, 'list', {})).json);
  assert.equal(list1.events.length, 1);
  assert.equal(list1.events[0].time, '15:00');
  assert.equal(list1.events[0].version, 1);

  // 4) 手机 B（Context B）加入并同步，切换至 2027-01，通过 editor.js 改为 16:00
  const phoneB = await openContext(browser, backend, { routePath: '/#/settings' });
  t.after(() => phoneB.ctx.close());
  await phoneB.page.click('#cloudAgendaEntry');
  await phoneB.page.fill('#ca-join-code', inviteCodeB);
  await phoneB.page.fill('#ca-join-label', '爸爸手机B');
  await phoneB.page.click('#ca-join-submit');
  await phoneB.page.waitForSelector('#ca-sync-now');
  await phoneB.page.click('#ca-close');

  // 回到首页点击同步按钮并切到 2027年1月
  await phoneB.page.goto(BASE + '/#/');
  await phoneB.page.waitForSelector('#cloudSyncBtn');
  await phoneB.page.click('#cloudSyncBtn');
  await phoneB.page.click('#nextM');
  await phoneB.page.waitForSelector('.item[data-source="cloud"]');
  const itemText = await phoneB.page.textContent('.item[data-source="cloud"]');
  assert.match(itemText, /整理书架/);
  assert.match(itemText, /☁️ 云端日程/);

  // 确认详情无旧「设为闹钟提醒」，保留「苹果日历」
  await phoneB.page.click('.item[data-source="cloud"] [data-act="details"]');
  assert.equal(await phoneB.page.locator('.item[data-source="cloud"] [data-act="alarm"]').count(), 0);
  assert.equal(await phoneB.page.locator('.item[data-source="cloud"] [data-act="ics"]').count(), 1);
  await phoneB.page.click('.item[data-source="cloud"] [data-act="edit"]');
  await phoneB.page.waitForSelector('#f-time');
  assert.equal(await phoneB.page.locator('#f-sc').count(), 0);
  assert.equal(await phoneB.page.locator('#f-ics').count(), 1);

  await phoneB.page.fill('#f-time', '16:00');
  await phoneB.page.click('#f-save');
  await waitToastContains(phoneB.page, '已保存云端修改');

  // 5) AI 立即 list 查到 16:00 与 version: 2
  const list2 = mcpJson((await backend.callMcp(geminiOAuth, 'list', {})).json);
  assert.equal(list2.events.length, 1);
  assert.equal(list2.events[0].time, '16:00');
  assert.equal(list2.events[0].version, 2);

  // 6) babyrecord.v1 events[] 始终 0 条云端事件
  const v1 = await phoneB.page.evaluate(() => JSON.parse(localStorage.getItem('babyrecord.v1') || '{}'));
  assert.equal(v1.events.length, 0);
  assert.deepEqual(phoneB.errors, []);
});

test('A1 默认本地 + 勾选入云 + 特殊事项前后端双重拒绝', { timeout: 15000 }, async (t) => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const bootCode = await backend.issueBootstrap();
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: bootCode, spaceName: 'A1空间', deviceLabel: 'A' },
  })).json;

  const phone = await openContext(browser, backend, {
    routePath: '/#/',
    initData: {
      'babyrecord.cloudAgenda.auth': { spaceId: admin.spaceId, deviceId: admin.deviceId, role: admin.role, label: 'A', token: admin.token },
    },
  });
  t.after(() => phone.ctx.close());

  // 默认类别为 vaccine 时，不显示云端复选框
  await phone.page.click('#addHere');
  await phone.page.waitForSelector('#f-cat');
  assert.equal(await phone.page.locator('#f-cloud-wrap').isVisible(), false);

  // 切换到 other：显示且默认未勾选
  await phone.page.click('#f-cat [data-cat="other"]');
  assert.equal(await phone.page.locator('#f-cloud-wrap').isVisible(), true);
  assert.equal(await phone.page.isChecked('#f-cloud-save'), false);

  // 不勾选保存 -> 仅进 babyrecord.v1
  await phone.page.fill('#f-title', '本地买纸巾');
  await phone.page.click('#f-save');
  await waitToastContains(phone.page, '已添加到');

  // 勾选入云保存普通日程 -> 仅进云端 D1
  await phone.page.click('#addHere');
  await phone.page.click('#f-cat [data-cat="other"]');
  await phone.page.check('#f-cloud-save');
  await phone.page.fill('#f-title', '云端买灯泡');
  await phone.page.click('#f-save');
  await waitToastContains(phone.page, '已添加到云端');

  // 勾选入云输入特殊事项「维生素K1」「洗澡」-> 前端拦截拒绝
  for (const badTitle of ['维生素K1', '洗澡']) {
    await phone.page.click('#addHere');
    await phone.page.click('#f-cat [data-cat="other"]');
    await phone.page.check('#f-cloud-save');
    await phone.page.fill('#f-title', badTitle);
    await phone.page.click('#f-save');
    await phone.page.waitForSelector('#f-conflict:not([hidden])');
    assert.match(await phone.page.textContent('#f-conflict'), /仅支持普通日程/);
    await phone.page.click('#f-cancel');
  }

  // 验证存储域隔离
  const v1Titles = await phone.page.evaluate(() => JSON.parse(localStorage.getItem('babyrecord.v1')).events.map((e) => e.title));
  assert.deepEqual(v1Titles, ['本地买纸巾']);
  const d1Rows = backend.db.prepare('SELECT title FROM events WHERE space_id = ?').all(admin.spaceId).map((r) => r.title);
  assert.deepEqual(d1Rows, ['云端买灯泡']);

  // 服务端直调同样拒绝「维生素K1」「洗澡」
  for (const badTitle of ['维生素K1', '洗澡']) {
    const r = await backend.callDeviceApi('events', {
      token: admin.token,
      body: { requestId: 'bad_req_' + Math.random().toString(36).slice(2, 10), title: badTitle, date: TODAY, time: '09:00' },
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'forbidden_category');
  }
  assert.deepEqual(phone.errors, []);
});

test('A2 双层只读（viewer 设备 + 服务端 403）与本地只读角色无写入口', { timeout: 15000 }, async (t) => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const bootCode = await backend.issueBootstrap();
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: bootCode, spaceName: 'A2空间', deviceLabel: 'A' },
  })).json;
  await backend.callDeviceApi('events', {
    token: admin.token,
    body: { requestId: 'a2_seed_event_01', title: '只读核对事项', date: TODAY, time: '14:00' },
  });
  const inv = (await backend.callDeviceApi('devices/invite', { token: admin.token, body: { role: 'viewer' } })).json;
  const viewer = (await backend.callDeviceApi('devices/join', { body: { inviteCode: inv.inviteCode, label: '手机C' } })).json;

  // viewer 设备（即使本地角色是爸爸）
  const phoneC = await openContext(browser, backend, {
    role: '爸爸',
    routePath: '/#/',
    initData: {
      'babyrecord.cloudAgenda.auth': { spaceId: viewer.spaceId, deviceId: viewer.deviceId, role: 'viewer', label: '手机C', token: viewer.token },
    },
  });
  t.after(() => phoneC.ctx.close());
  await phoneC.page.click('#cloudSyncBtn');
  await phoneC.page.waitForSelector('.ritem[data-source="cloud"]');
  assert.equal(await phoneC.page.locator('.ritem[data-source="cloud"] [data-done]').count(), 0);
  await phoneC.page.click('.item[data-source="cloud"] [data-act="details"]');
  assert.equal(await phoneC.page.locator('.item[data-source="cloud"] [data-act="edit"]').count(), 0);
  assert.equal(await phoneC.page.locator('.item[data-source="cloud"] [data-act="plan"]').count(), 0);
  assert.equal(await phoneC.page.locator('.item[data-source="cloud"] [data-act="done"]').count(), 0);

  // 照护页同样无写入口
  await phoneC.page.goto(BASE + '/#/care');
  await phoneC.page.waitForSelector('.care-plan[data-source="cloud"]');
  assert.equal(await phoneC.page.locator('.care-plan[data-source="cloud"] [data-plan-action]').count(), 0);

  // 页面内直调写 API 被服务端 403 拒绝
  const writeStatus = await phoneC.page.evaluate(async ({ base, token, today }) => {
    const res = await fetch(base + '/v1/cloud-agenda/events', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: 'viewer_hack_01', title: '越权测试', date: today, time: '10:00' }),
    });
    return res.status;
  }, { base: BASE, token: viewer.token, today: TODAY });
  assert.equal(writeStatus, 403);
  assert.deepEqual(phoneC.errors, []);
});

test('A3 展示窗口 + 改期平移 abs 提醒 + 完成退出待确认', { timeout: 15000 }, async (t) => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const bootCode = await backend.issueBootstrap();
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: bootCode, spaceName: 'A3空间', deviceLabel: 'A' },
  })).json;
  const grant = (await backend.callDeviceApi('grants', {
    token: admin.token,
    body: { agentName: 'Gemini', canWrite: true },
  })).json;
  const oauth = await backend.consentOAuth(grant.token);

  // AI 创建明天与昨天两项云端普通日程
  await backend.callMcp(oauth, 'create', { requestId: 'a3_tomorrow_01', title: '明日取快递', date: TOMORROW, time: '10:00' });
  await backend.callMcp(oauth, 'create', { requestId: 'a3_yesterday_01', title: '昨日缴水费', date: YESTERDAY, time: '09:00' });
  // 再创建一个带自定义 abs 提醒的逾期云端日程用于验证 planned.js 平移提醒
  const absCreated = await backend.callDeviceApi('events', {
    token: admin.token,
    body: {
      requestId: 'a3_abs_event_01',
      title: '逾期改期测试',
      date: YESTERDAY,
      time: '11:00',
      reminders: [{ id: 'abs1', kind: 'abs', at: `${YESTERDAY}T09:30` }],
    },
  });
  const absEventId = absCreated.json.eventIds[0];

  const phone = await openContext(browser, backend, {
    routePath: '/#/',
    initData: {
      'babyrecord.cloudAgenda.auth': { spaceId: admin.spaceId, deviceId: admin.deviceId, role: admin.role, label: 'A', token: admin.token },
    },
  });
  t.after(() => phone.ctx.close());

  await phone.page.click('#cloudSyncBtn');
  await phone.page.waitForSelector('.ritem[data-source="cloud"]');
  const remindText = await phone.page.textContent('#remindCard');
  assert.match(remindText, /明日取快递/);
  assert.match(remindText, /昨日缴水费/);
  assert.match(remindText, /逾期待确认/);

  // 照护页检查「明天」与「原约… · 待确认」
  await phone.page.goto(BASE + '/#/care');
  await phone.page.waitForSelector('.care-plan[data-source="cloud"]');
  const careText = await phone.page.textContent('#care-view, .care-medicine, body');
  assert.match(careText, /明日取快递/);
  assert.match(careText, /昨日缴水费/);
  assert.match(careText, /原约.*待确认/);

  // 在照护页改期「逾期改期测试」至 2027-01-02（+4天）并核对 abs 提醒平移
  const moveBtn = phone.page.locator(`.care-plan[data-plan-id="${absEventId}"] [data-plan-action="move"]`);
  await moveBtn.click();
  await phone.page.waitForSelector('#pd-date');
  await phone.page.fill('#pd-date', '2027-01-02');
  await phone.page.click('#pd-save');
  await waitToastContains(phone.page, '云端计划日已改为');

  const movedRow = backend.db.prepare('SELECT date, reminders_json FROM events WHERE event_id = ?').get(absEventId);
  assert.equal(movedRow.date, '2027-01-02');
  assert.equal(JSON.parse(movedRow.reminders_json)[0].at, '2027-01-02T09:30');

  // 完成「昨日缴水费」后退出待确认
  await phone.page.goto(BASE + '/#/');
  await phone.page.waitForSelector('.ritem[data-source="cloud"]');
  await phone.page.locator('.ritem[data-source="cloud"]', { hasText: '昨日缴水费' }).locator('[data-done]').click();
  await waitToastContains(phone.page, '已完成云端日程');
  await phone.page.waitForFunction(() => !document.getElementById('remindCard').textContent.includes('昨日缴水费'));
  assert.deepEqual(phone.errors, []);
});

test('C13 离线队列不假报成功 + 恢复联网 409 同步冲突且不覆盖 AI 新值', { timeout: 15000 }, async (t) => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const bootCode = await backend.issueBootstrap();
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: bootCode, spaceName: 'C13空间', deviceLabel: 'A' },
  })).json;
  const grant = (await backend.callDeviceApi('grants', {
    token: admin.token,
    body: { agentName: 'Gemini', canWrite: true },
  })).json;
  const oauth = await backend.consentOAuth(grant.token);
  const cRes = await backend.callMcp(oauth, 'create', {
    requestId: 'c13_seed_event_1',
    title: '周末买菜',
    date: TODAY,
    time: '15:00',
  });
  const eventId = mcpJson(cRes.json).eventIds[0];

  let offline = false;
  const phone = await openContext(browser, backend, {
    routePath: '/#/',
    isOffline: () => offline,
    initData: {
      'babyrecord.cloudAgenda.auth': { spaceId: admin.spaceId, deviceId: admin.deviceId, role: admin.role, label: 'A', token: admin.token },
    },
  });
  t.after(() => phone.ctx.close());

  await phone.page.click('#cloudSyncBtn');
  await phone.page.waitForSelector('.item[data-source="cloud"]');

  // 断网并修改为 17:00
  offline = true;
  await phone.page.click('.item[data-source="cloud"] [data-act="details"]');
  await phone.page.click('.item[data-source="cloud"] [data-act="edit"]');
  await phone.page.fill('#f-time', '17:00');
  await phone.page.click('#f-save');
  await waitToastContains(phone.page, '待同步');
  await phone.page.waitForFunction(() => document.querySelector('.item[data-source="cloud"]').textContent.includes('⏳ 待同步'));

  // 期间 AI 更新同一日程为 18:00（version 1 -> 2）
  const aiUpd = await backend.callMcp(oauth, 'update', {
    requestId: 'c13_ai_upd_0001',
    id: eventId,
    version: 1,
    title: '周末买菜',
    date: TODAY,
    time: '18:00',
  });
  assert.equal(mcpJson(aiUpd.json).status, 'applied');

  // 恢复联网冲刷 outbox -> 409 冲突，保留 AI 的 18:00 不覆盖
  offline = false;
  await phone.page.click('#cloudSyncBtn');
  await phone.page.waitForFunction(() => document.querySelector('.item[data-source="cloud"]').textContent.includes('⚠️ 同步冲突'));
  const cardText = await phone.page.textContent('.item[data-source="cloud"]');
  assert.match(cardText, /18:00/);
  const dbRow = backend.db.prepare('SELECT time, revision FROM events WHERE event_id = ?').get(eventId);
  assert.equal(dbRow.time, '18:00');
  assert.equal(dbRow.revision, 2);

  // 管理面板可见冲突条目及放弃按钮（N-3：冲突态点击完成不得误报「当前离线」）
  await phone.page.locator('.item[data-source="cloud"] [data-act="done"]').click();
  await waitToastContains(phone.page, '同步冲突');
  const conflictToast = await phone.page.textContent('#toast');
  assert.doesNotMatch(conflictToast, /当前离线/);

  await phone.page.goto(BASE + '/#/settings');
  await phone.page.click('#cloudAgendaEntry');
  await phone.page.waitForSelector('#ca-outbox-card');
  const outboxText = await phone.page.textContent('#ca-outbox-card');
  assert.match(outboxText, /⚠️ 同步冲突/);
  assert.equal(await phone.page.locator('[data-ca-drop-req]').count(), 1);
  // B-2：放弃 outbox 条目确认后应回到管理面板并刷新队列为空，而非意外关闭
  await phone.page.click('[data-ca-drop-req]');
  await phone.page.click('[data-a="yes"]');
  await waitToastContains(phone.page, '已放弃该条队列操作');
  await phone.page.waitForSelector('#ca-outbox-card');
  assert.equal(await phone.page.locator('[data-ca-drop-req]').count(), 0);
  assert.equal(await phone.page.locator('#sheet').isVisible(), true);

  // N-3：在线打开 editor.js 后服务端被 AI 升版本，保存撞 409 必须保留用户输入且不关闭表单
  await phone.page.goto(BASE + '/#/');
  await phone.page.waitForSelector('.item[data-source="cloud"]');
  if (!(await phone.page.locator('.item[data-source="cloud"] [data-act="edit"]').isVisible())) {
    await phone.page.click('.item[data-source="cloud"] [data-act="details"]');
  }
  await phone.page.click('.item[data-source="cloud"] [data-act="edit"]');
  await phone.page.waitForSelector('#f-time');
  const aiUpd2 = await backend.callMcp(oauth, 'update', {
    requestId: 'c13_ai_upd_0002',
    id: eventId,
    version: 2,
    title: '周末买菜',
    date: TODAY,
    time: '19:30',
  });
  assert.equal(mcpJson(aiUpd2.json).status, 'applied');
  await phone.page.fill('#f-time', '19:00');
  await phone.page.click('#f-save');
  await phone.page.waitForSelector('#f-conflict:not([hidden])');
  assert.equal(await phone.page.inputValue('#f-time'), '19:00');
  assert.equal(await phone.page.locator('#sheet').isVisible(), true);
  assert.equal(backend.db.prepare('SELECT time FROM events WHERE event_id = ?').get(eventId).time, '19:30');
  assert.deepEqual(phone.errors, []);
});

test('管理员从操作日志撤销修改，提示成功、刷新面板并恢复首页日程', { timeout: 15000 }, async (t) => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: await backend.issueBootstrap(), spaceName: '撤销测试空间', deviceLabel: 'A' },
  })).json;
  const created = await backend.callDeviceApi('events', {
    token: admin.token,
    body: { requestId: 'undo_seed_01', title: '取快递', date: TODAY, time: '15:00' },
  });
  const eventId = created.json.eventIds[0];
  const phone = await openContext(browser, backend, {
    initData: {
      'babyrecord.cloudAgenda.auth': { spaceId: admin.spaceId, deviceId: admin.deviceId, role: admin.role, label: 'A', token: admin.token },
    },
  });
  t.after(() => phone.ctx.close());
  const { page } = phone;
  const card = page.locator(`.item[data-source="cloud"][data-id="${eventId}"]`);
  await card.locator('[data-act="details"]').click();
  await card.locator('[data-act="edit"]').click();
  await page.fill('#f-time', '16:00');
  await page.click('#f-save');
  await waitToastContains(page, '已保存云端修改');
  assert.match(await card.innerText(), /16:00/);

  await page.goto(BASE + '/#/settings');
  assert.equal(await page.textContent('#agents'), 'AI 日程管理（旧·手机中转）　›');
  await page.evaluate(() => window.dispatchEvent(new Event('agent-grants-changed')));
  assert.equal(await page.textContent('#agents'), 'AI 日程管理（旧·手机中转）　›');
  await page.click('#cloudAgendaEntry');
  await page.locator('[data-ca-audit]', { hasText: '修改日程' }).locator('[data-ca-undo]').click();
  await page.click('[data-a="yes"]');
  await page.locator('#ca-audit-list [data-ca-audit]', { hasText: '撤销操作' }).waitFor();
  assert.equal(await page.locator('#toast').isVisible(), true);
  assert.equal(await page.textContent('#toast'), '已撤销该操作');

  // 返回首页前就应已刷新本地缓存，避免后续同步掩盖撤销后漏刷。
  const cached = await page.evaluate(({ spaceId, eventId }) => {
    const cache = JSON.parse(localStorage.getItem(`babyrecord.cloudAgenda.cache.${spaceId}`));
    return cache.events[eventId];
  }, { spaceId: admin.spaceId, eventId });
  assert.equal(cached.revision, 3);
  assert.equal(cached.time, '15:00');
  await page.click('#ca-close');
  await page.goto(BASE + '/#/');
  const restored = await card.innerText();
  assert.match(restored, /15:00/);
  assert.doesNotMatch(restored, /16:00/);
  assert.deepEqual(phone.errors, []);
});

test('C06 独立撤权 + C12 显式关闭零副作用', { timeout: 15000 }, async (t) => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  // --- C06：撤销 Gemini 不影响 Dot 且保留已建日程；并验证 B-2 取消/确认均回到并刷新面板 ---
  const bootCode = await backend.issueBootstrap();
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: bootCode, spaceName: 'C06空间', deviceLabel: 'A' },
  })).json;
  const invB = (await backend.callDeviceApi('devices/invite', { token: admin.token, body: { role: 'editor' } })).json;
  const devB = (await backend.callDeviceApi('devices/join', { body: { inviteCode: invB.inviteCode, label: '设备B' } })).json;
  const gGem = (await backend.callDeviceApi('grants', { token: admin.token, body: { agentName: 'Gemini', canWrite: true } })).json;
  const gDot = (await backend.callDeviceApi('grants', { token: admin.token, body: { agentName: 'Dot', canWrite: true } })).json;
  const gemOAuth = await backend.consentOAuth(gGem.token);
  const dotOAuth = await backend.consentOAuth(gDot.token);

  await backend.callMcp(gemOAuth, 'create', { requestId: 'c06_gem_event_1', title: 'Gemini创建', date: TOMORROW, time: '10:00' });

  const phone = await openContext(browser, backend, {
    routePath: '/#/settings',
    initData: {
      'babyrecord.cloudAgenda.auth': { spaceId: admin.spaceId, deviceId: admin.deviceId, role: admin.role, label: 'A', token: admin.token },
    },
  });
  await phone.page.click('#cloudAgendaEntry');
  await phone.page.waitForSelector(`[data-ca-revoke-grant="${gGem.grantId}"]`);
  // B-2：点击撤销授权后点「取消」，必须回到管理面板且保持有效
  await phone.page.click(`[data-ca-revoke-grant="${gGem.grantId}"]`);
  await phone.page.click('[data-a="no"]');
  await phone.page.waitForSelector(`[data-ca-revoke-grant="${gGem.grantId}"]`);
  assert.equal(await phone.page.locator('#sheet').isVisible(), true);

  // B-2：确认撤销授权后必须回到管理面板并刷新为「已撤销」
  await phone.page.click(`[data-ca-revoke-grant="${gGem.grantId}"]`);
  await phone.page.click('[data-a="yes"]');
  await waitToastContains(phone.page, '授权已撤销');
  await phone.page.waitForSelector(`[data-ca-grant="${gGem.grantId}"]`);
  assert.equal(await phone.page.locator('#sheet').isVisible(), true);
  assert.match(await phone.page.textContent(`[data-ca-grant="${gGem.grantId}"]`), /已撤销/);
  assert.equal(await phone.page.locator(`[data-ca-revoke-grant="${gGem.grantId}"]`).count(), 0);

  // B-2：撤销设备点「取消」再点「确认」，均须回到并刷新设备列表
  await phone.page.waitForSelector(`[data-ca-revoke-device="${devB.deviceId}"]`);
  await phone.page.click(`[data-ca-revoke-device="${devB.deviceId}"]`);
  await phone.page.click('[data-a="no"]');
  await phone.page.waitForSelector(`[data-ca-revoke-device="${devB.deviceId}"]`);
  await phone.page.click(`[data-ca-revoke-device="${devB.deviceId}"]`);
  await phone.page.click('[data-a="yes"]');
  await waitToastContains(phone.page, '设备已撤销');
  await phone.page.waitForSelector(`[data-ca-device="${devB.deviceId}"]`);
  assert.equal(await phone.page.locator('#sheet').isVisible(), true);
  assert.match(await phone.page.textContent(`[data-ca-device="${devB.deviceId}"]`), /已撤销/);

  // Gemini 立即 401；Dot 照常工作；已建日程保留
  assert.equal((await backend.callMcp(gemOAuth, 'list', {})).status, 401);
  assert.equal((await backend.callMcp(dotOAuth, 'list', {})).status, 200);
  const kept = backend.db.prepare('SELECT title, deleted_at FROM events WHERE space_id = ?').all(admin.spaceId);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].title, 'Gemini创建');
  assert.equal(kept[0].deleted_at, null);
  assert.deepEqual(phone.errors, []);
  await phone.ctx.close();

  // --- C12：即使配置有效 API 地址，关闭开关也必须零入口、零请求、零存储写入 ---
  const offPhone = await openContext(browser, backend, {
    configJs: `window.BABY_CONFIG = { cloudAgendaEnabled: false, cloudAgendaApi: location.origin };`,
    routePath: '/#/settings',
  });
  t.after(() => offPhone.ctx.close());
  await offPhone.page.waitForSelector('#agents');
  assert.equal(await offPhone.page.evaluate(() => window.BABY_CONFIG.cloudAgendaEnabled), false);
  assert.equal(await offPhone.page.textContent('#agents'), 'AI 日程管理　›');
  assert.equal(await offPhone.page.locator('#cloudAgendaEntry').count(), 0);
  await offPhone.page.goto(BASE + '/#/');
  await offPhone.page.waitForSelector('#remindCard');
  assert.equal(await offPhone.page.locator('#cloudSyncBtn').count(), 0);
  assert.equal(offPhone.cloudRequests.length, 0);
  const cloudKeys = await offPhone.page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.startsWith('babyrecord.cloudAgenda.'))
  );
  assert.deepEqual(cloudKeys, []);
  assert.deepEqual(offPhone.errors, []);
});

test('盲审一轮回归：B-1 reminders[].id 存储型 XSS 零执行不泄密 + N-2 只读角色禁显放弃队列按钮', { timeout: 15000 }, async (t) => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const bootCode = await backend.issueBootstrap();
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: bootCode, spaceName: 'XSS回归空间', deviceLabel: '管理员手机' },
  })).json;
  const invEd = (await backend.callDeviceApi('devices/invite', { token: admin.token, body: { role: 'editor' } })).json;
  const editorDev = (await backend.callDeviceApi('devices/join', { body: { inviteCode: invEd.inviteCode, label: '编辑手机' } })).json;

  // editor 设备写入含恶意 reminders[].id 的云端日程
  const xssId = '"><img src=x onerror="window.__xssHits=(window.__xssHits||0)+1;window.__xssStolen=localStorage.getItem(\'babyrecord.cloudAgenda.auth\')">';
  const createRes = await backend.callDeviceApi('events', {
    token: editorDev.token,
    body: {
      requestId: 'xss_rem_id_0001',
      title: 'XSS回归测试',
      date: TODAY,
      time: '14:00',
      reminders: [{ id: xssId, kind: 'abs', at: `${TODAY}T13:30` }],
    },
  });
  assert.equal(createRes.status, 200);

  const adminPhone = await openContext(browser, backend, {
    routePath: '/#/',
    initData: {
      'babyrecord.cloudAgenda.auth': { spaceId: admin.spaceId, deviceId: admin.deviceId, role: admin.role, label: '管理员手机', token: admin.token },
    },
  });
  t.after(() => adminPhone.ctx.close());

  await adminPhone.page.waitForSelector('.item[data-source="cloud"]');
  await adminPhone.page.click('.item[data-source="cloud"] [data-act="details"]');
  await adminPhone.page.click('.item[data-source="cloud"] [data-act="edit"]');
  await adminPhone.page.waitForSelector('#f-customs .custom-row');

  const xssResult = await adminPhone.page.evaluate(() => ({
    hits: window.__xssHits || 0,
    stolen: window.__xssStolen || null,
    dataId: document.querySelector('#f-customs .custom-row')?.getAttribute('data-id') || '',
    injectedImg: document.querySelectorAll('#f-customs img').length,
  }));
  assert.equal(xssResult.hits, 0);
  assert.equal(xssResult.stolen, null);
  assert.equal(xssResult.injectedImg, 0);
  assert.equal(xssResult.dataId, xssId);
  assert.deepEqual(adminPhone.errors, []);

  // N-2：长辈/只读角色打开云端管理面板不应看到「放弃此条」或「手动重试」按钮
  const elderPhone = await openContext(browser, backend, {
    role: '爷爷',
    routePath: '/#/settings',
    initData: {
      'babyrecord.cloudAgenda.auth': { spaceId: admin.spaceId, deviceId: admin.deviceId, role: admin.role, label: '管理员手机', token: admin.token },
      [`babyrecord.cloudAgenda.outbox.${admin.spaceId}`]: {
        version: 1,
        spaceId: admin.spaceId,
        items: [{
          requestId: 'crq_elder_readonly_1',
          op: 'create',
          payload: { title: '待同步测试', date: TODAY, time: '10:00' },
          status: 'pending_sync',
          attempts: 0,
          createdAt: NOW,
          updatedAt: NOW,
        }],
      },
    },
  });
  t.after(() => elderPhone.ctx.close());
  await elderPhone.page.click('#cloudAgendaEntry');
  await elderPhone.page.waitForSelector('#ca-outbox-card');
  assert.equal(await elderPhone.page.locator('[data-ca-drop-req]').count(), 0);
  assert.equal(await elderPhone.page.locator('[data-ca-retry-req]').count(), 0);
  assert.deepEqual(elderPhone.errors, []);
});
