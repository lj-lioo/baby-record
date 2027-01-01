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
  appVersion: '1.24.0',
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

async function checkFamilyPanel(page, roleLabel) {
  const text = await page.innerText('#sheet');
  assert.doesNotMatch(text + await page.innerText('#cloudAgendaEntry'), /方案 C|MCP|OAuth|独立服务器数据库|cag1_|admin|editor|viewer/);
  assert.match(text, /普通日程会以明文保存在云端.*家人和已授权的 AI 按权限查看和管理/);
  assert.match(text, /医疗、用药、疫苗、体检、喂养、洗澡、K1、AD 等照护记录默认只保存在本机。开启家庭同步后，会先在本机加密再同步/);
  assert.match(text, /相册原图和视频会以普通文件另存到照片服务，即使没开家庭同步也能上传/);
  assert.match(text, /照护记录和相册都不会进入云端普通日程/);
  assert.doesNotMatch(text, /相册[^。\n]*只保存在本机/);
  if (roleLabel) assert.ok(text.includes(roleLabel));
  assert.equal(await page.locator('#ca-grants-card').count(), 0);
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
  assert.equal(await phoneA.page.innerText('#appVer'), '宝宝记录 v1.24.0');
  assert.equal(await phoneA.page.getAttribute('#ca-boot-label', 'placeholder'), '例如：我的手机');
  assert.equal(await phoneA.page.getAttribute('#ca-join-label', 'placeholder'), '例如：家人的手机');
  await checkFamilyPanel(phoneA.page);
  await phoneA.page.fill('#ca-boot-code', bootCode);
  await phoneA.page.fill('#ca-space-name', '朝朝E2E空间');
  await phoneA.page.fill('#ca-boot-label', '妈妈手机A');
  await phoneA.page.click('#ca-boot-submit');
  await phoneA.page.waitForSelector('#ca-grants-card');

  // 签发 Gemini 写入授权（验证一次性弹窗与列表不含明文和 token_hash）
  await phoneA.page.fill('#ca-agent-name', 'Gemini');
  assert.deepEqual(await phoneA.page.locator('#ca-agent-scope input').evaluateAll(inputs =>
    inputs.map(i => [i.dataset.caPermission, i.checked])), [
    ['read', true], ['create', true], ['update', true], ['delete', false],
  ]);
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
  await checkFamilyPanel(phoneB.page, '可编辑');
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

  await phoneC.page.goto(BASE + '/#/settings');
  await phoneC.page.click('#cloudAgendaEntry');
  await phoneC.page.waitForSelector('#ca-sync-now');
  await checkFamilyPanel(phoneC.page, '仅查看');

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

  // 未同步记录不可再次完成，保留原有冲突告警。
  assert.equal(await phone.page.locator('.item[data-source="cloud"] [data-act="done"]').count(), 0);
  await phone.page.evaluate(async () => {
    const { completeEvent } = await import('/js/views/home.js');
    completeEvent(document.querySelector('.item[data-source="cloud"]').dataset.id);
  });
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

test('四项权限独立签发、原地调整、原 OAuth 删除并从日志撤销恢复', { timeout: 20000 }, async t => {
  const backend = await setupBackend(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: await backend.issueBootstrap(), spaceName: '权限测试', deviceLabel: 'A' },
  })).json;
  const { page, cloudRequests, errors } = await openContext(browser, backend, {
    routePath: '/#/settings',
    initData: { 'babyrecord.cloudAgenda.auth': { ...admin, label: 'A' } },
  });
  await page.click('#cloudAgendaEntry');
  const form = page.locator('#ca-agent-scope');
  const option = (scope, key) => scope.locator(`[data-ca-permission="${key}"]`);
  const posts = () => cloudRequests.filter(r => r.method === 'POST' && r.path.includes('/grants'));
  assert.deepEqual(await page.locator('#ca-grants-card h5').allTextContents(), ['签发新授权', '已授权智能体']);
  assert.equal(await page.inputValue('#ca-agent-name'), '');
  assert.equal(await page.getAttribute('#ca-agent-name', 'placeholder'), '例如：Gemini / GPT / 豆包');
  await page.click('#ca-grant-btn');
  await waitToastContains(page, '请填写智能体名称');
  assert.equal(posts().length, 0);
  await page.fill('#ca-agent-name', '千问');
  await option(form, 'read').uncheck();
  assert.match(await form.innerText(), /未勾选查询时，智能体只能凭已知编号操作/);
  await option(form, 'update').uncheck();
  assert.equal(await form.locator('[data-ca-no-read]').isVisible(), false);
  await option(form, 'create').uncheck();
  await page.click('#ca-grant-btn');
  await waitToastContains(page, '至少选择一项权限');
  assert.equal(posts().length, 0);
  await option(form, 'create').check();
  await page.click('#ca-grant-btn');
  const oauth = await backend.consentOAuth(await page.inputValue('#ca-grant-token-once'));
  assert.match(await page.innerText('#sheet'), /千问（新增）/);
  await page.click('#ca-grant-once-done');
  const row = page.locator('[data-ca-grant]', { hasText: '千问' });
  assert.equal(await row.locator('.ca-permission-badge').innerText(), '新增');
  const created = mcpJson((await backend.callMcp(oauth, 'create', {
    requestId: 'granular_new', title: '取快递', date: TODAY, time: '15:00',
  })).json);
  const [id] = created.eventIds;
  await row.getByRole('button', { name: '调整权限' }).click();
  await option(row, 'create').uncheck();
  await row.getByRole('button', { name: '保存权限' }).click();
  assert.equal(await row.locator('[data-ca-empty]').isVisible(), true);
  assert.equal(posts().length, 1);
  await option(row, 'delete').check();
  assert.match(await row.innerText(), /开启后智能体可删除其创建或共享的日程.*允许一次/);
  assert.equal(await row.locator('[data-ca-no-read]').isVisible(), true);
  await option(row, 'read').check();
  assert.equal(await row.locator('[data-ca-no-read]').isVisible(), false);
  await row.getByRole('button', { name: '保存权限' }).click();
  await page.locator('#ca-audit-list').getByText('调整智能体权限').waitFor();
  await row.locator('.ca-permission-badge', { hasText: '查询 / 删除' }).waitFor();
  assert.deepEqual(JSON.parse(posts()[1].body).permissions, { read: true, create: false, update: false, delete: true });
  assert.equal(await row.locator('[data-ca-editor]').isVisible(), false);
  assert.equal(await page.locator('#ca-grant-token-once').count(), 0);
  const deleted = await backend.callMcp(oauth, 'delete', { id, version: 1, requestId: 'granular_del' });
  assert.equal(mcpJson(deleted.json).versions[id], 2);
  await page.click('#ca-sync-now');
  await page.locator('[data-ca-audit]', { hasText: '删除日程' }).locator('[data-ca-undo]').click();
  await page.click('[data-a="yes"]');
  await page.locator('#ca-audit-list').getByText('撤销操作').waitFor();
  assert.deepEqual(mcpJson((await backend.callMcp(oauth, 'list')).json).events,
    [{ id, title: '取快递', date: TODAY, time: '15:00', version: 3 }]);
  assert.deepEqual(errors, []);
});

async function manageGrants(t, initial, setup) {
  const backend = await setupBackend(t);
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: await backend.issueBootstrap(), spaceName: '管理测试', deviceLabel: 'A' },
  })).json;
  const grants = [];
  for (const [agentName, permissions] of Object.entries(initial)) {
    grants.push((await backend.callDeviceApi('grants', { token: admin.token, body: { agentName, permissions } })).json);
  }
  await setup?.(backend, grants);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const phone = await openContext(browser, backend, {
    routePath: '/#/settings', initData: { 'babyrecord.cloudAgenda.auth': { ...admin, label: 'A' } },
  });
  await phone.page.click('#cloudAgendaEntry');
  const rows = grants.map(g => phone.page.locator(`[data-ca-grant="${g.grantId}"]`));
  await rows[0].waitFor();
  return { ...phone, backend, admin, grants, rows };
}

test('调权 409 刷新基准并重新勾选，旧草稿不会恢复已收回的删除权限', { timeout: 15000 }, async t => {
  const { backend, admin, page, grants: [g], rows: [row], cloudRequests, errors } =
    await manageGrants(t, { Gemini: { read: true, delete: true } });
  await row.locator('[data-ca-edit-grant]').click();
  const add = row.locator('[data-ca-permission="create"]');
  const remove = row.locator('[data-ca-permission="delete"]');
  assert.equal(await remove.isChecked(), true);
  const path = 'grants/' + g.grantId + '/permissions';
  const other = await backend.callDeviceApi(path, {
    token: admin.token, body: { permissions: { read: true }, expectedPermissions: g.permissions },
  });
  assert.equal(other.status, 200);
  await add.check();
  const response = page.waitForResponse(r => r.url().endsWith(path));
  await row.locator('[data-ca-save-grant]').click();
  assert.equal((await response).status(), 409);
  await waitToastContains(page, '该智能体权限已被其他设备修改，已刷新，请确认后再保存');
  assert.equal(await row.locator('.ca-permission-badge').innerText(), '查询');
  assert.equal(await add.isVisible(), true);
  assert.equal(await add.isChecked(), false);
  assert.equal(await remove.isChecked(), false);
  await remove.check();
  assert.equal(await row.locator('[data-ca-delete-hint]').isVisible(), true);
  await remove.uncheck();
  await add.check();
  await row.locator('[data-ca-save-grant]').click();
  await row.locator('.ca-permission-badge', { hasText: '查询 / 新增' }).waitFor();
  const posts = cloudRequests.filter(r => r.path.endsWith(path));
  assert.deepEqual(posts.map(r => JSON.parse(r.body).expectedPermissions), [g.permissions, other.json.permissions]);
  assert.equal(backend.db.prepare('SELECT can_delete FROM grants').get().can_delete, 0);
  assert.deepEqual(errors, []);
});

test('授权列表慢响应不能覆盖新徽标，其他编辑行保留未提交勾选和原基准', { timeout: 18000 }, async t => {
  const { page, backend, rows: [a, b, c], grants, admin, errors } = await manageGrants(t, {
    Gemini: { read: true }, GPT: { read: true }, DeepSeek: { read: true, delete: true },
  });
  for (const row of [a, b, c]) await row.locator('[data-ca-edit-grant]').click();
  await a.locator('[data-ca-permission="create"]').check();
  await c.locator('[data-ca-permission="update"]').check();
  const frozen = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fetch = backend.fetchWorker;
  let held = false;
  backend.fetchWorker = async (path, init) => {
    const res = await fetch(path, init);
    if (!held && path.endsWith('/grants') && init.method === 'GET') {
      held = true;
      frozen.resolve();
      await release.promise;
      res.headers.set('X-Delayed', 'yes');
    }
    return res;
  };
  await a.locator('[data-ca-save-grant]').click();
  await frozen.promise;
  const path = 'grants/' + grants[2].grantId + '/permissions';
  assert.equal((await backend.callDeviceApi(path, {
    token: admin.token, body: { permissions: { read: true }, expectedPermissions: grants[2].permissions },
  })).status, 200);
  await b.locator('[data-ca-permission="delete"]').check();
  await b.locator('[data-ca-save-grant]').click();
  await b.locator('.ca-permission-badge', { hasText: '查询 / 删除' }).waitFor();
  const delayed = page.waitForResponse(r => r.headers()['x-delayed'] === 'yes');
  release.resolve();
  await (await delayed).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await b.locator('.ca-permission-badge').innerText(), '查询 / 删除');
  assert.equal(await a.locator('.ca-permission-badge').innerText(), '查询 / 新增');
  assert.equal(await c.locator('[data-ca-editor]').isVisible(), true);
  assert.equal(await c.locator('[data-ca-permission="update"]').isChecked(), true);
  assert.equal(await c.locator('[data-ca-permission="delete"]').isChecked(), true);
  const conflict = page.waitForResponse(r => r.url().endsWith(path));
  await c.locator('[data-ca-save-grant]').click();
  assert.equal((await conflict).status(), 409);
  await waitToastContains(page, '权限已被其他设备修改');
  assert.equal(await c.locator('[data-ca-permission="delete"]').isChecked(), false);
  // 保存完成，但刷新网络中断时，提示重试并保留其他编辑行。
  await a.locator('[data-ca-edit-grant]').click();
  await a.locator('[data-ca-permission="update"]').check();
  await c.locator('[data-ca-permission="create"]').check();
  await page.route('**/v1/cloud-agenda/grants', route => route.abort('failed'), { times: 1 });
  await c.locator('[data-ca-save-grant]').click();
  await page.getByRole('button', { name: '重新加载授权列表' }).click();
  await c.locator('.ca-permission-badge', { hasText: '查询 / 新增' }).waitFor();
  assert.equal(await a.locator('[data-ca-permission="update"]').isChecked(), true);
  assert.deepEqual(errors, []);
});

async function deletionHistory(t) {
  let firstId, oauth;
  const phone = await manageGrants(t, {
    Gemini: { read: true, create: true, delete: true },
  }, async (api, [g]) => {
    oauth = await api.consentOAuth(g.token);
    const created = mcpJson((await api.callMcp(oauth, 'create', {
      requestId: 'history_new', title: '收拾书架', date: TODAY, time: '10:00', repeat: 'daily', count: 31,
    })).json);
    [firstId] = created.eventIds;
    for (const [i, id] of created.eventIds.entries()) {
      const result = await api.callMcp(oauth, 'delete', { id, version: 1, requestId: 'history_del_' + i });
      assert.equal(mcpJson(result.json).status, 'applied');
    }
    // 固定日志先后顺序，避免同毫秒按随机 audit_id 排序。
    api.db.exec("UPDATE audit SET created_at=1 WHERE action!='event_delete'; UPDATE audit SET created_at=2 WHERE request_id='history_del_0'");
  });
  const { page, backend } = phone;
  const audit = page.locator('#ca-audit-list [data-ca-audit]');
  const more = page.getByRole('button', { name: '加载更早记录' });
  const firstAudit = backend.db.prepare("SELECT audit_id FROM audit WHERE request_id='history_del_0'").get().audit_id;
  const target = page.locator(`[data-ca-audit="${firstAudit}"]`);
  await audit.first().waitFor();
  return { ...phone, firstId, oauth, audit, more, target };
}

test('连续软删除 31 条后加载更早记录并撤销第 31 条，刷新后仍可继续翻页', { timeout: 20000 }, async t => {
  const { page, backend, errors, cloudRequests, firstId, oauth, audit, more, target } = await deletionHistory(t);
  assert.equal(await audit.count(), 30);
  assert.equal(await target.count(), 0);
  const countGets = () => cloudRequests.filter(r => r.path.endsWith('/audit')).length;
  const before = countGets();
  await more.evaluate(btn => { btn.click(); btn.click(); });
  await target.waitFor();
  assert.equal(countGets(), before + 1);
  assert.equal(await audit.count(), 34);
  await target.locator('[data-ca-undo]').click();
  await page.click('[data-a="yes"]');
  await page.locator('#ca-audit-list').getByText('撤销操作').waitFor();
  assert.deepEqual(mcpJson((await backend.callMcp(oauth, 'list')).json).events.map(e => [e.id, e.version]), [[firstId, 3]]);
  await more.click();
  await target.waitFor();
  assert.equal(await audit.count(), 35);
  assert.equal(await more.isVisible(), false);
  assert.deepEqual(errors, []);
});

test('二轮：旧撤销回包不得重建重开的管理面板、清除调权草稿或重置 35 条日志', { timeout: 20000 }, async t => {
  const { page, backend, errors, cloudRequests, audit, more, target, rows: [row] } = await deletionHistory(t);
  await more.click();
  await target.waitFor();
  const sent = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fetch = backend.fetchWorker;
  backend.fetchWorker = async (path, init) => {
    const res = await fetch(path, init);
    if (path.endsWith('/undo') && init.method === 'POST') {
      sent.resolve(res.status);
      await release.promise;
    }
    return res;
  };
  await target.locator('[data-ca-undo]').click();
  await page.click('[data-a="yes"]');
  assert.equal(await sent.promise, 200);
  await page.waitForSelector('#sheet', { state: 'hidden' });
  await page.click('#cloudAgendaEntry');
  await row.locator('[data-ca-edit-grant]').click();
  const draft = row.locator('[data-ca-permission="update"]');
  await draft.check();
  await more.click();
  await target.waitFor();
  assert.equal(await audit.count(), 35);
  const before = cloudRequests.length;
  const response = page.waitForResponse(r => r.url().endsWith('/undo'));
  release.resolve();
  await (await response).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await audit.count(), 35);
  assert.equal(await draft.isVisible(), true);
  assert.equal(await draft.isChecked(), true);
  assert.equal(cloudRequests.length, before, '旧回包不得触发同步或重新加载列表');
  assert.deepEqual(errors, []);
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
  assert.equal(await phone.page.locator(`[data-ca-grant="${gGem.grantId}"] [data-ca-edit-grant]`).count(), 0);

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

async function reminderFamily(t) {
  const backend = await setupBackend(t);
  Object.assign(backend.env, {
    CLOUD_PUSH_ENABLED: 'true', CLOUD_PUSH_SEND: 'true', CLOUD_PUSH_SLOTS_ENABLED: 'true',
    CLOUD_PUSH_SLOTS_SEND: 'true', CLOUD_PUSH_SLOTS_SEND_FROM: '1700000000000',
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const admin = (await backend.callDeviceApi('bootstrap', {
    body: { bootstrapCode: await backend.issueBootstrap(), spaceName: '提醒家庭', deviceLabel: '爸爸' },
  })).json;
  const invite = (await backend.callDeviceApi('devices/invite', { token: admin.token, body: { role: 'editor' } })).json;
  const editor = (await backend.callDeviceApi('devices/join', { body: { inviteCode: invite.inviteCode, label: '妈妈' } })).json;
  async function phone(auth, enabled = true) {
    const context = await openContext(browser, backend, {
      role: auth === admin ? '爸爸' : '妈妈',
      configJs: enabledConfigJs + 'Object.assign(window.BABY_CONFIG, {cloudPushEnabled:true, cloudPushSlotsEnabled:' + enabled + '});',
      initData: { 'babyrecord.cloudAgenda.auth': auth },
    });
    await context.page.waitForFunction(async () => {
      const client = await import('/js/cloud-agenda-client.js');
      return !client.getCloudClientStatus().syncInFlight;
    });
    return context;
  }
  const create = async (fields = {}) => {
    const result = await backend.callDeviceApi('events', { token: admin.token, body: {
      requestId: crypto.randomUUID(), date: YESTERDAY, time: '17:21', title: '取包裹',
      reminders: [{ kind: 'preset', preset: 'm0' }], ...fields,
    } });
    assert.equal(result.status, 200);
    return result.json.eventIds[0];
  };
  return { backend, phone, create, admin, editor };
}

test('阶段 5 编辑器本机与云端默认、手动清空、三次与间隔、追提醒、旧规则与单次平移', { timeout: 30000 }, async t => {
  const { backend, phone, create, admin } = await reminderFamily(t);
  const id = await create({ reminders: [{ kind: 'abs', at: YESTERDAY + 'T09:30' }] });
  const { page, cloudRequests, errors } = await phone(admin);
  const selected = () => page.locator('#f-presets .on').evaluateAll(nodes => nodes.map(n => n.dataset.p));
  async function start(title) {
    await page.click('#addHere');
    await page.click('[data-cat="other"]');
    await page.fill('#f-title', title);
  }
  async function save() {
    await page.click('#f-save');
    await page.waitForSelector('#f-save', { state: 'detached' });
    return JSON.parse(cloudRequests.filter(r => /\/events(\/[^/]+\/update)?$/.test(r.path)).at(-1).body);
  }
  await start('买书');
  assert.deepEqual(await selected(), ['eve20']);
  await page.fill('#f-time', '17:21');
  assert.deepEqual(await selected(), ['eve20', 'h1']);
  await page.check('#f-cloud-save');
  assert.deepEqual(await selected(), ['m0']);
  assert.equal(await page.inputValue('#f-follow'), 'none');
  await page.selectOption('#f-follow', 'follow10_30');
  await page.click('[data-p=m15]');
  await page.click('[data-p=h1]');
  assert.match(await page.innerText('#f-preview'), /北京时间/);
  assert.match(await page.innerText('#f-preview'), /17:06/);
  await page.click('[data-p=d1]');
  await page.click('#f-save');
  assert.match(await page.innerText('#f-conflict'), /最多三个/);
  await page.click('[data-p=d1]');
  await page.click('[data-p=h1]');
  await page.click('#f-addcustom');
  await page.fill('#f-customs input', TODAY + 'T17:19');
  await page.click('#f-save');
  assert.match(await page.innerText('#f-conflict'), /间隔至少十/);
  await page.click('#f-customs button');
  const body = await save();
  assert.deepEqual(body.pushPlan, { mode: 'slots', follow: 'follow10_30' });
  assert.deepEqual(body.reminders.map(r => r.preset), ['m0', 'm15']);
  await start('全天取书');
  await page.check('#f-cloud-save');
  assert.equal(await page.locator('#f-follow').count(), 0);
  assert.equal((await save()).reminders[0].preset, 'morning8');
  await start('不提醒');
  await page.check('#f-cloud-save');
  await page.fill('#f-time', '13:00');
  assert.deepEqual(await selected(), ['m0']);
  await page.click('[data-p=m0]');
  assert.deepEqual((await save()).reminders, []);
  await page.click('.ritem[data-id="' + id + '"] .rtitle');
  await page.click('#evdEdit');
  assert.equal(await page.isChecked('#f-reset-plan'), false);
  await page.fill('#f-date', TODAY);
  await page.fill('#f-date', TOMORROW);
  const moved = await save();
  assert.equal(moved.pushPlan, undefined);
  assert.equal(moved.reminders[0].at, TOMORROW + 'T09:30');
  assert.equal(backend.db.prepare('SELECT push_plan_json FROM events WHERE event_id=?').get(id).push_plan_json, null);
  await page.click('.ritem[data-id="' + id + '"] .rtitle');
  await page.click('#evdEdit');
  await page.check('#f-reset-plan');
  await page.click('[data-p=m0]');
  await page.selectOption('#f-follow', 'follow10');
  await page.fill('#f-customs input', TOMORROW + 'T10:00');
  await page.fill('#f-date', '2027-01-01');
  const explicit = await save();
  assert.deepEqual(explicit.pushPlan, { mode: 'slots', follow: 'follow10' });
  assert.equal(explicit.reminders[0].at, TOMORROW + 'T10:00');
  assert.deepEqual(errors, []);
});

test('阶段 5 双机稍后与停止、A3 原约、丢包同号重试、回退仍能停止', { timeout: 30000 }, async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { backend, phone, create, admin, editor } = await reminderFamily(t);
  const id = await create();
  const original = () => backend.db.prepare('SELECT date,time,status,reminders_json FROM events WHERE event_id=?').get(id);
  const before = original();
  const a = await phone(admin);
  const b = await phone(editor);
  const page = a.page;
  const path = '**/events/' + id + '/reminder';
  const calls = [];
  await page.route(path, async route => {
    calls.push(route.request().postDataJSON());
    if (calls.length === 1) return route.abort();
    if (calls.length === 2) {
      const response = await backend.callDeviceApi('events/' + id + '/reminder', { token: admin.token, body: calls[1] });
      assert.equal(response.status, 200);
      return route.abort();
    }
    return route.fallback();
  });
  await page.click('.ritem [data-reminder=snooze]');
  assert.match(await page.innerText('#sheet'), /爸爸和妈妈都会生效，只再响一次，原约时间不变/);
  assert.match(await page.innerText('#sheet'), /2026-12-31 08:00/);
  for (let i = 1; i <= 2; i++) {
    await page.locator('[data-choice=tomorrow8]').evaluate(btn => { btn.click(); btn.click(); });
    await page.waitForFunction(() => !document.querySelector('[data-choice=tomorrow8]').disabled);
    assert.match(await page.innerText('#sheet'), /云端尚未确认，仍可能收到提醒/);
    assert.equal(calls.length, i);
  }
  await page.click('[data-choice=tomorrow8]');
  await waitToastContains(page, '再提醒一次');
  assert.deepEqual(calls, [calls[0], calls[0], calls[0]]);
  assert.deepEqual(original(), before);
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some(k => k.includes('outbox'))), false);
  await b.page.click('#cloudSyncBtn');
  await b.page.getByText('明早 8 点再提醒', { exact: false }).first().waitFor();
  for (const p of [page, b.page]) {
    const text = await p.innerText('.ritem[data-source=cloud]');
    for (const re of [/原约12月29日/, /17:21/, /逾期待确认/, /明早 8 点再提醒/]) assert.match(text, re);
  }
  await page.goto(BASE + '/#/care');
  const text = await page.innerText('.care-plan[data-source=cloud]');
  for (const re of [/原约12月29日/, /17:21/, /待确认/, /明早 8 点再提醒/]) assert.match(text, re);
  const off = await phone(admin, false);
  assert.equal(await off.page.locator('[data-reminder=snooze]').count(), 0);
  assert.equal(await off.page.locator('[data-reminder=stop]').count(), 1);
  backend.env.CLOUD_PUSH_SLOTS_ENABLED = 'false';
  await b.page.reload();
  await b.page.waitForSelector('.ritem [data-reminder=stop]');
  assert.equal(await b.page.locator('[data-reminder=snooze]').count(), 0);
  await b.page.click('.ritem [data-reminder=stop]');
  await b.page.click('[data-choice]');
  await waitToastContains(b.page, '已停止本条剩余提醒');
  await off.page.click('#cloudSyncBtn');
  await off.page.getByText('已停止本条剩余提醒').first().waitFor();
  assert.deepEqual(original(), before);
  assert.deepEqual([...a.errors, ...b.errors, ...off.errors], []);
});

test('阶段 5 双机冲突、完成取消拒稍后、事项六次及设备十二轮提示', { timeout: 25000 }, async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { backend, phone, create, admin, editor } = await reminderFamily(t);
  const ids = [];
  for (const title of ['完成测试', '取消测试', '修改测试', '满额测试', '本机上限']) ids.push(await create({ title }));
  const a = await phone(admin);
  const b = await phone(editor);
  const row = (p, i) => p.locator('.ritem[data-id="' + ids[i] + '"]');
  const open = async i => row(b.page, i).locator('[data-reminder=snooze]').click();
  const refuse = async re => {
    await b.page.click('[data-choice="10m"]');
    await b.page.getByText(/云端尚未确认，仍可能收到提醒/).waitFor();
    assert.match(await b.page.innerText('#sheet'), re);
    await b.page.click('[data-close]');
  };
  await open(0);
  await row(a.page, 0).locator('[data-done]').click();
  await waitToastContains(a.page, '已完成云端日程');
  await refuse(/已完成或取消/);
  await open(1);
  await row(a.page, 1).locator('.rtitle').click();
  await a.page.click('#evdCancel');
  await a.page.click('[data-a=yes]');
  await waitToastContains(a.page, '已取消云端日程');
  await refuse(/已完成或取消/);
  await open(2);
  await row(a.page, 2).locator('[data-reminder=stop]').click();
  await a.page.click('[data-choice]');
  await waitToastContains(a.page, '已停止本条剩余提醒');
  await refuse(/日程有变化/);
  backend.db.prepare("UPDATE events SET push_used_json='[1,2,3,4,5,6]' WHERE event_id=?").run(ids[3]);
  await open(3);
  await refuse(/6 次提醒已用完，待办仍保留/);
  // 直接在隔离 SQLite 填入本机今天已尝试的 12 轮，让 Worker 自行判断每日上限。
  backend.db.prepare(`INSERT INTO push_subscriptions(space_id,device_id,generation,state,updated_at)
    VALUES(?,?,'test','disabled',?)`).run(admin.spaceId, editor.deviceId, NOW);
  const attempted = backend.db.prepare(`INSERT INTO push_deliveries
    (space_id,event_id,trigger_at,device_id,event_revision,generation,state,next_at,updated_at,budget_at)
    VALUES(?,?,?,?,1,'test','sent',?,?,?)`);
  for (let i = 1; i <= 12; i++) {
    const at = NOW - i * 600000;
    attempted.run(admin.spaceId, ids[i % 3], at, editor.deviceId, at, at, at);
  }
  await open(4);
  await b.page.click('[data-choice="30m"]');
  await waitToastContains(b.page, '12 轮提醒上限');
  assert.equal(await row(b.page, 4).count(), 1);
  backend.env.CLOUD_PUSH_SLOTS_SEND = 'false';
  await a.page.reload();
  await a.page.waitForFunction(async () => !(await import('/js/cloud-agenda-client.js')).getCloudClientStatus().syncInFlight);
  assert.equal(await a.page.locator('[data-reminder=snooze]').count(), 0);
  await a.page.click('#addHere');
  await a.page.click('[data-cat=other]');
  await a.page.check('#f-cloud-save');
  await a.page.fill('#f-time', '12:00');
  assert.equal(await a.page.locator('#f-follow, [data-p=m15]').count(), 0);
  assert.deepEqual([...a.errors, ...b.errors], []);
});

const pullReminderChanges = page => page.evaluate(async () =>
  (await import('/js/cloud-agenda-client.js')).syncCloudAgenda({ force: true, flush: false }));

test('PR4 首轮盲审：旧详情不能完成另一台改期后的新约', async t => {
  const { backend, phone, create, admin, editor } = await reminderFamily(t);
  const id = await create();
  const { page, cloudRequests } = await phone(admin);
  await page.click('.ritem .rtitle');
  const edited = await backend.callDeviceApi('events/' + id + '/update', { token: editor.token, body: {
    requestId: crypto.randomUUID(), expectedVersion: 1, title: '取包裹', date: TOMORROW, time: '14:00',
  } });
  assert.equal(edited.status, 200);
  assert.equal((await pullReminderChanges(page)).ok, true);
  assert.match(await page.innerText('.ev-detail'), /17:21/);
  await page.click('#evdDone');
  await page.waitForFunction(() => !document.querySelector('#toast').hidden);
  assert.match(await page.innerText('#toast'), /这条日程刚有更新，请刷新后再核对/);
  assert.equal(cloudRequests.filter(r => r.path.endsWith('/update')).length, 0);
  assert.equal(backend.db.prepare('SELECT status FROM events WHERE event_id=?').get(id).status, 'active');
});

for (const initial of [true, false]) {
  test('PR4 首轮盲审：编辑器不能静默切换提醒次数，初始开关 ' + initial, async t => {
    const { backend, phone, admin } = await reminderFamily(t);
    backend.env.CLOUD_PUSH_SLOTS_ENABLED = String(initial);
    const { page, cloudRequests } = await phone(admin);
    await page.click('#addHere');
    await page.click('[data-cat=other]');
    await page.check('#f-cloud-save');
    await page.fill('#f-title', '寄信');
    await page.fill('#f-time', '17:21');
    await page.click('[data-p=h1]');
    assert.match(await page.innerText('#f-preview'), initial ? /最多 3 个/ : /最多提醒一次/);
    backend.env.CLOUD_PUSH_SLOTS_ENABLED = String(!initial);
    assert.equal((await pullReminderChanges(page)).ok, true);
    await page.click('#f-save');
    await page.waitForFunction(() => !document.querySelector('#f-conflict')?.hidden);
    assert.equal(cloudRequests.filter(r => r.path.endsWith('/events')).length, 0);
    assert.match(await page.innerText('#f-conflict'), /核对/);
    assert.match(await page.innerText('#f-preview'), initial ? /最多提醒一次/ : /最多 3 个/);
    await page.click('#f-save');
    await waitToastContains(page, '已添加到云端');
    const body = JSON.parse(cloudRequests.find(r => r.path.endsWith('/events')).body);
    assert.equal(!!body.pushPlan, !initial);
    assert.deepEqual(body.reminders.map(r => r.preset), ['m0', 'h1']);
  });
}

test('PR4 首轮盲审：无法识别的旧提醒保留到明确清空重选', async t => {
  const { phone, create, admin } = await reminderFamily(t);
  const old = [{ kind: 'preset', preset: 'other' }];
  await create({ reminders: old });
  const { page, cloudRequests } = await phone(admin);
  const edit = async () => { await page.click('.ritem .rtitle'); await page.click('#evdEdit'); };
  await edit();
  await page.fill('#f-note', '备注');
  await page.click('#f-save');
  await waitToastContains(page, '已保存云端修改');
  const last = () => JSON.parse(cloudRequests.filter(r => r.path.endsWith('/update')).at(-1).body);
  assert.deepEqual(last().reminders, old);
  assert.equal(last().pushPlan, undefined);
  await edit();
  await page.check('#f-reset-plan');
  assert.match(await page.innerText('#sheet'), /无法识别/);
  await page.getByRole('button', { name: '清空重选' }).click();
  await page.click('[data-p=m0]');
  await page.click('#f-save');
  await page.waitForSelector('#f-save', { state: 'detached' });
  assert.deepEqual(last().reminders.map(r => r.preset), ['m0']);
  assert.equal(last().pushPlan.mode, 'slots');
});

test('PR4 首轮盲审：同步中收到稍后回执，保留设备上限提示，旧按钮不死重试', async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { backend, phone, create, admin } = await reminderFamily(t);
  const id = await create();
  const { page } = await phone(admin);
  await page.click('[data-reminder=snooze]');
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route('**/sync', async route => { await hold; await route.fallback(); }, { times: 1 });
  const waiting = page.waitForRequest(req => req.url().endsWith('/sync'));
  const sync = pullReminderChanges(page);
  await waiting;
  let posts = 0;
  await page.route('**/reminder', async route => {
    posts++;
    const response = await backend.callDeviceApi('events/' + id + '/reminder',
      { token: admin.token, body: route.request().postDataJSON() });
    await route.fulfill({ json: { ...response.json, warning: 'device_daily_limit' } });
  });
  try {
    const response = page.waitForResponse(r => r.url().endsWith('/reminder'));
    await page.click('[data-choice="10m"]');
    await (await response).finished();
    await page.waitForTimeout(150);
  } finally { release(); }
  await sync;
  await page.waitForFunction(() => !document.querySelector('[data-choice]') ||
    document.querySelector('#sheet').textContent.includes('云端尚未确认'));
  assert.match(await page.textContent('#toast'), /12 轮提醒上限/);
  assert.equal(posts, 1);
  await page.click('[data-reminder=snooze]');
  await backend.callDeviceApi('events/' + id + '/reminder', { token: admin.token, body: {
    action: 'stop', expectedVersion: 2, requestId: crypto.randomUUID(),
  } });
  await pullReminderChanges(page);
  await page.click('[data-choice="10m"]');
  assert.match(await page.innerText('#sheet'), /刷新/);
  assert.equal(await page.isDisabled('[data-choice="10m"]'), true);
  assert.equal(posts, 1);
});
