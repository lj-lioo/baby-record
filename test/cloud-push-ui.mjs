import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { formatPushMessage } from '../agenda/cloud/push-time.mjs';
import { DANGER_TITLE_RE } from '../agenda/cloud/domain.mjs';

const authKey = 'babyrecord.cloudAgenda.auth';
const pushKey = 'babyrecord.cloudAgenda.push';
const key = Buffer.from([4, ...Array(64).fill(7)]).toString('base64url');
const challenge = 'x'.repeat(43);
const generation = 'gen_' + 'a'.repeat(22);
const verify = { type: 'cloud_agenda_push_verify', title: '家有朝朝', body: '点此确认开启日程提醒', confirmToken: challenge, generation };
const normal = { type: 'cloud_agenda_reminder', title: '家有朝朝', body: '取快递 · 2027-01-15 15:00', tag: 'ca-' + 'A'.repeat(22), url: './' };
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png' };
const timeout = 45000;
const start = '开启锁屏提醒';

async function phone(t, { role = 'editor', legacy = false, capability = true, flag = true,
  slots = false, permission = 'default', standalone = true, old = false, previousSW = false } = {}) {
  const requests = [], errors = [], effects = [];
  const state = { pushEnabled: true, state: 'disabled', enabled: false, prefRev: 0, generation: null, vapidPublicKey: key };
  const env = { capability, old, conflict: false, reject: false };
  let base;
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/v1/cloud-agenda/')) {
      const route = pathname.slice('/v1/cloud-agenda/'.length);
      let raw = '';
      for await (const data of req) raw += data;
      const body = raw && JSON.parse(raw);
      const reply = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      if (req.headers.authorization !== 'Bearer cdev1_synthetic') return reply({}, 401);
      if (route === 'me') return reply({ role, spaceId: 'family', deviceId: 'phone',
        capabilities: { pushClickLookup: slots && !env.disabled } });
      if (route === 'sync') return reply({ changes: env.event ? [{ changeType: 'upsert', entityId: env.event.id, event: env.event }] : [], cursor: 0, more: false, serverTime: Date.now(),
        ...(env.capability !== null && { capabilities: { cloudPush: env.capability } }) });
      if (!route.startsWith('push/')) return reply({ audit: [], items: [], devices: [], grants: [] });
      requests.push({ route, body });
      effects.push(route);
      if (route === 'push/click-lookup') {
        if (env.pause) await env.pause;
        return reply(env.lookup || { status: 'unavailable' }, env.lookupStatus || 200);
      }
      if (route === 'push/subscribe') {
        Object.assign(state, { state: 'verifying', generation, challengeUntil: Date.now() + 60000, prefRev: 1 });
        if (env.failVerification) {
          state.state = 'disabled';
          return reply({ code: 'verification_send_failed' }, 502);
        }
        if (env.pause) await env.pause;
      }
      if (route === 'push/confirm') {
        if (body.generation !== state.generation || body.challenge !== challenge || state.state !== 'verifying') return reply({}, 401);
        Object.assign(state, { state: 'active', enabled: true, prefRev: 2, lastSuccessAt: Date.now() });
      }
      if (route === 'push/settings') {
        if (env.conflict) { state.prefRev++; env.conflict = false; return reply({}, 409); }
        if (body.prefRev !== state.prefRev) return reply({}, 409);
        state.enabled = body.enabled;
        state.prefRev++;
      }
      if (route === 'push/unsubscribe') {
        if (env.reject || body.generation !== state.generation) return reply({}, 409);
        Object.assign(state, { state: 'disabled', enabled: false });
      }
      return reply(state);
    }
    if (!pathname.startsWith('/app/')) return res.writeHead(404).end();
    const file = pathname.slice(5) || 'index.html';
    try {
      // 常规 CI 无需 Git 历史。另可在合入前指定真实旧树做升级检查。
      let data = env.old && process.env.CHECK_OLD_PUSH === '1'
        ? execFileSync('git', ['show', 'a5a3927d:site/' + file], { timeout: 5000 })
        : await readFile(new URL('../site/' + file, import.meta.url));
      if (previousSW && file === 'sw.js') {
        data = execFileSync('git', ['show', '674cecba03a19c6a4c2391c732af293935cbd156:site/sw.js'], { timeout: 5000 });
      }
      if (file === 'config.js') data = 'window.BABY_CONFIG=' + JSON.stringify({
        appVersion: env.old ? '1.22.0' : '1.24.0', cloudAgendaEnabled: true, cloudAgendaApi: new URL(base).origin, cloudPushEnabled: flag, cloudPushSlotsEnabled: slots,
      });
      if (env.old && !process.env.CHECK_OLD_PUSH && ['sw.js', 'js/views/settings.js'].includes(file))
        data = data.toString().replaceAll('1.24.0', '1.22.0');
      res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'text/plain', 'Cache-Control': 'max-age=0, must-revalidate' }).end(data);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/app/';
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { server.closeAllConnections(); server.close(); }
    assert.deepEqual(errors, []);
  });
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148' });
  context.setDefaultTimeout(7000);
  await context.exposeFunction('effect', item => { effects.push(item); });
  await context.addInitScript(({ role, legacy, permission, standalone, authKey }) => {
    if (!localStorage.getItem('seeded')) {
      localStorage.setItem('seeded', '1');
      localStorage.setItem('babyrecord.v1', JSON.stringify({ settings: { memberRole: role === 'editor' ? '妈妈' : '爸爸', sound: false } }));
      if (role) localStorage.setItem(authKey, JSON.stringify({ role, token: 'cdev1_synthetic', deviceId: 'phone', spaceId: 'family' }));
      if (legacy) localStorage.setItem('fakeSub', 'old');
    }
    Object.defineProperty(navigator, 'standalone', { value: standalone });
    Object.defineProperty(Notification, 'permission', { get: () => localStorage.getItem('permission') || permission });
    Notification.requestPermission = async () => {
      await effect('permission');
      localStorage.setItem('permission', 'granted');
      return 'granted';
    };
    function subscription(type) {
      const endpoint = 'https://web.push.apple.com/' + type;
      return { endpoint, options: { applicationServerKey: Uint8Array.from([4, ...Array(64).fill(type === 'old' ? 8 : 7)]).buffer },
        toJSON() { localStorage.setItem('serialized-' + type, 'yes'); return { endpoint, expirationTime: null, keys: { auth: 'synthetic', p256dh: 'public' } }; },
        async unsubscribe() { await effect('unsubscribe-' + type); localStorage.removeItem('fakeSub'); return true; } };
    }
    PushManager.prototype.getSubscription = async () => localStorage.fakeSub ? subscription(localStorage.fakeSub) : null;
    PushManager.prototype.subscribe = async opts => {
      if (!opts.userVisibleOnly || opts.applicationServerKey?.length !== 65 || opts.applicationServerKey[1] !== 7) throw Error();
      await effect('subscribe');
      localStorage.setItem('fakeSub', 'new');
      return subscription('new');
    };
  }, { role, legacy, permission, standalone, authKey });
  const page = await context.newPage();
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(base + '#/settings');
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  const sw = context.serviceWorkers().find(w => w.url() === base + 'sw.js');
  const card = page.locator('#ca-push');
  const status = text => card.getByText(text, { exact: true }).waitFor();
  const click = name => card.getByRole('button', { name, exact: true }).click();
  const open = () => page.click('#cloudAgendaEntry');
  if (!old) await open();
  return { page, context, sw, card, status, click, open, requests, state, env, effects, base };
}

// 保留真实注册、页面与 SW 消息传输。替换系统展示和聚焦，合成事件捕获 waitUntil。
async function deliver(sw, payload, click = true, cold = false) {
  return sw.evaluate(async ({ payload, click, cold }) => {
    let shown, focused = 0, opened = [], pending;
    self.registration.showNotification = async (title, options) => { shown = { title, ...options }; };
    const push = new PushEvent('push', { data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
    push.waitUntil = p => { pending = p; };
    self.dispatchEvent(push);
    if (!shown || !pending) throw Error('未立即展示');
    await pending;
    if (click) {
      const list = await Clients.prototype.matchAll.call(self.clients, { type: 'window', includeUncontrolled: true });
      const app = list.find(c => c.url.startsWith(self.registration.scope));
      let listening = !cold;
      const client = { url: app.url, focus: async () => { focused++; }, postMessage: (...args) => {
        // 冷开时丢掉第一条，模拟入口模块还未挂监听。
        if (!listening && args[1]?.length) { listening = true; return; }
        app.postMessage(...args);
      } };
      self.clients.matchAll = async () => [{ url: 'invalid URL' }, { url: 'https://evil.example/' }, ...(cold ? [] : [client])];
      self.clients.openWindow = async url => { opened.push(url); return client; };
      const ev = new Event('notificationclick');
      ev.notification = { close() {}, tag: shown.tag, data: { url: 'https://evil.example', ...shown.data } };
      ev.waitUntil = p => { pending = p; };
      self.dispatchEvent(ev);
      await pending;
    }
    return { shown, focused, opened };
  }, { payload, click, cold });
}

test('缺省、关闭及只读均无推送副作用，保留快捷指令', { timeout }, async t => {
  for (const opts of [{ capability: null }, { capability: false }, { flag: false }, { role: 'viewer' }, { role: null }]) {
    const { page, status, requests, effects } = await phone(t, opts);
    if (!('role' in opts)) await status('服务端尚未开启');
    assert.equal(await page.getByText(start, { exact: true }).count(), 0);
    assert.ok(await page.locator('#btnTestAlarm').isVisible());
    assert.equal(await page.evaluate(k => localStorage.getItem(k), pushKey), null);
    assert.deepEqual(requests, []);
    assert.deepEqual(effects, []);
  }
});

test('主屏幕指引、系统拒绝和旧提醒显式确认', { timeout }, async t => {
  const home = await phone(t, { standalone: false });
  await home.card.getByText(/分享 → 添加到主屏幕/).waitFor();
  assert.deepEqual(home.effects, []);
  const denied = await phone(t, { permission: 'denied' });
  await denied.card.getByText(/系统通知已关闭/).waitFor();
  assert.equal(await denied.card.getByText(start, { exact: true }).count(), 0);
  const { page, click, effects, status } = await phone(t, { legacy: true });
  await status('检测到本机旧提醒');
  page.once('dialog', dialog => dialog.dismiss());
  await click('停用旧提醒并重新开启');
  await status('检测到本机旧提醒');
  assert.deepEqual(effects.filter(x => x !== 'push/me'), []);
  page.once('dialog', dialog => dialog.accept());
  await click('停用旧提醒并重新开启');
  await status('未开启');
  await click(start);
  await status('待点击确认通知');
  assert.deepEqual(effects.filter(x => x !== 'push/me'), ['unsubscribe-old', 'permission', 'subscribe', 'push/subscribe']);
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('serialized-old'), localStorage.getItem('serialized-new')]), [null, 'yes']);
});

test('已绑定本机点击通知激活一次，总开关冲突刷新，离线停用可补偿', { timeout }, async t => {
  const { page, context, click, status, card, sw, requests, env, effects, base } = await phone(t);
  await status('未开启');
  await deliver(sw, verify);
  await click(start);
  await status('待点击确认通知');
  assert.equal(requests.filter(r => r.route === 'push/confirm').length, 0);
  assert.deepEqual(requests.find(r => r.route === 'push/subscribe').body, {
    subscription: { endpoint: 'https://web.push.apple.com/new', keys: { auth: 'synthetic', p256dh: 'public' } },
  });
  const result = await deliver(sw, verify);
  assert.equal(result.shown.title, '确认开启锁屏提醒');
  assert.deepEqual(result.shown.data, { confirmToken: challenge, generation });
  assert.equal(result.focused, 1);
  assert.deepEqual(result.opened, []);
  await status('已开启');
  assert.equal(page.url(), base + '#/settings');
  assert.doesNotMatch(await page.evaluate(k => localStorage.getItem(k), pushKey), /web\.push|cdev1|synthetic|xxx/);
  assert.match(await card.innerText(), /通知服务最近接收/);
  assert.doesNotMatch(await page.locator('#sheet').innerText(), /VAPID|Cron|WebCrypto|cdev1_|RFC|方案 C|generation|免打扰/i);
  await deliver(sw, verify);
  const toggle = card.getByRole('switch');
  await toggle.click();
  await status('已暂停');
  env.conflict = true;
  await toggle.click();
  await page.locator('#toast').getByText(/请重新选择/).waitFor();
  await toggle.click();
  await status('已开启');
  assert.deepEqual(requests.filter(r => r.route === 'push/settings').map(r => r.body),
    [{ enabled: false, prefRev: 2 }, { enabled: true, prefRev: 3 }, { enabled: true, prefRev: 4 }]);
  assert.deepEqual(requests.filter(r => r.route === 'push/confirm').map(r => r.body), [{ challenge, generation }]);
  await context.setOffline(true);
  await click('停用提醒');
  await page.locator('#toast').getByText(/本机已停用，云端尚未确认/).waitFor();
  assert.ok(effects.includes('unsubscribe-new'));
  assert.ok(await page.evaluate(k => JSON.parse(localStorage.getItem(k)).stopping, pushKey));
  await context.setOffline(false);
  await status('停用尚未完成，请再试一次');
  await click('停用提醒');
  await status('未开启');
  assert.equal(await page.evaluate(k => localStorage.getItem(k), pushKey), null);
});

test('正式提醒、非法消息兜底、冷开首页传递挑战与断开清理', { timeout }, async t => {
  const { page, sw, base, status, click, effects, open } = await phone(t, { role: 'admin' });
  await status('未开启');
  const { shown, focused, opened } = await deliver(sw, normal);
  assert.equal(shown.body, normal.body);
  assert.equal(shown.tag, normal.tag);
  assert.equal(shown.data, undefined);
  assert.equal(focused, 1);
  assert.deepEqual(opened, []);
  for (const input of ['bad json', { type: 'alarm' }, { ...normal, tag: undefined }, { ...normal, url: 'https://evil.example' },
    { ...normal, body: 'https://evil.example' }, { ...verify, confirmToken: 'short' }, { ...verify, title: '' }]) {
    const r = await deliver(sw, input, false);
    assert.equal(r.shown.title, '家有朝朝');
    assert.equal(r.shown.body, '你有一条提醒，点开查看');
    assert.equal(r.shown.data, undefined);
  }
  assert.ok(await page.isHidden('#alarm'));
  await click(start);
  await status('待点击确认通知');
  await page.reload();
  const result = await deliver(sw, verify, true, true);
  assert.deepEqual(result.opened, [base]);
  await page.getByText('锁屏提醒已开启', { exact: true }).waitFor();
  await open();
  await status('已开启');
  await page.click('#ca-disconnect');
  await page.click('[data-a=yes]');
  await page.waitForFunction(k => !localStorage.getItem(k), authKey);
  assert.deepEqual(effects.slice(-2), ['push/unsubscribe', 'unsubscribe-new']);
  assert.equal(await page.evaluate(k => localStorage.getItem(k), pushKey), null);
});

test('重置、换家庭与离线清理，代次冲突不误退', { timeout }, async t => {
  for (const offline of [false, true]) {
    const { page, status, click, context, effects, env } = await phone(t);
    await click(start);
    await status('待点击确认通知');
    if (!offline) {
      env.reject = true;
      await click('停用提醒');
      await page.getByText(/操作未完成/).waitFor();
      assert.ok(!effects.includes('unsubscribe-new'));
      env.reject = false;
    } else {
      await context.setOffline(true);
    }
    let dialog = '';
    page.on('dialog', d => { dialog = d.message(); return d.accept(); });
    await page.evaluate(async offline => {
      const { store } = await import('./js/store.js');
      await store.resetAll(offline ? {} : { key: 'synthetic' });
    }, offline);
    if (offline) assert.match(dialog, /云端尚未确认/);
    else assert.deepEqual(effects.slice(-2), ['push/unsubscribe', 'unsubscribe-new']);
    assert.deepEqual(await page.evaluate(keys => keys.map(k => localStorage.getItem(k)), [authKey, pushKey, 'fakeSub']), [null, null, null]);
  }
});

test('过期、被撤销或错设备不能确认，本地恢复先解除推送', { timeout }, async t => {
  const { page, sw, status, click, open, requests, state, effects } = await phone(t);
  await click(start);
  await status('待点击确认通知');
  await page.click('#ca-close');
  const saved = await page.evaluate(k => JSON.parse(localStorage.getItem(k)), pushKey);
  for (const change of [{ until: 1 }, { deviceId: 'other' }, { fingerprint: 'other' }]) {
    await page.evaluate(([k, m]) => localStorage.setItem(k, JSON.stringify(m)), [pushKey, { ...saved, ...change }]);
    await deliver(sw, verify);
  }
  await page.evaluate(([k, m]) => localStorage.setItem(k, JSON.stringify(m)), [pushKey, saved]);
  state.challengeUntil = 1;
  await open();
  await status('需重新开启');
  await page.click('#ca-close');
  state.state = 'revoked';
  await open();
  await status('已撤销');
  assert.ok(!requests.some(r => r.route === 'push/confirm'));
  await page.evaluate(async () => {
    const { store } = await import('./js/store.js');
    await store.importJSON(store.exportJSON(), { mode: 'local' });
  });
  assert.deepEqual(effects.slice(-2), ['push/unsubscribe', 'unsubscribe-new']);
  assert.equal(await page.evaluate(k => localStorage.getItem(k), pushKey), null);
});

test('P1-1 创建与加入互斥，已换面板、家庭或已绑定时丢弃迟到结果', { timeout }, async t => {
  const { page, open, click, status, sw } = await phone(t, { role: null });
  await page.evaluate(() => {
    const original = window.fetch;
    window.sent = [];
    window.fetch = async (url, opts) => {
      if (!/\/(devices\/join|bootstrap)$/.test(url)) return original(url, opts);
      window.sent.push(url);
      await new Promise(resolve => { window.finishBind = resolve; });
      return Response.json({ role: 'admin', token: 'cdev1_late', spaceId: 'late', deviceId: 'B' });
    };
  });
  const begin = async (boot = false) => {
    await page.evaluate(boot => {
      window.finishBind = null;
      for (const input of document.querySelectorAll('#sheet input')) input.value = 'synthetic';
      window.binding = document.querySelector(boot ? '#ca-boot-submit' : '#ca-join-submit').onclick();
    }, boot);
    await page.waitForFunction(() => !!window.finishBind);
  };
  const finish = () => page.evaluate(async k => {
    window.finishBind();
    await window.binding;
    return JSON.parse(localStorage.getItem(k));
  }, authKey);
  await begin();
  assert.ok(await page.isDisabled('#ca-boot-submit'));
  await page.evaluate(() => document.querySelector('#ca-boot-submit').click());
  await page.click('#ca-close');
  await open();
  await page.fill('#ca-space-name', '保留草稿');
  assert.equal(await finish(), null);
  assert.equal(await page.inputValue('#ca-space-name'), '保留草稿');
  assert.equal(await page.evaluate(() => sent.length), 1);
  await begin(true);
  assert.ok(await page.isDisabled('#ca-join-submit'));
  await page.evaluate(() => localStorage.setItem('babyrecord.sync', JSON.stringify({ key: 'other-family' })));
  assert.equal(await finish(), null);
  await page.evaluate(() => localStorage.removeItem('babyrecord.sync'));
  await page.click('#ca-close');
  await open();
  await begin();
  const valid = { spaceId: 'family', deviceId: 'A', role: 'admin', token: 'cdev1_synthetic' };
  await page.evaluate(([k, a]) => localStorage.setItem(k, JSON.stringify(a)), [authKey, valid]);
  assert.deepEqual(await finish(), valid);
  await page.evaluate(k => localStorage.removeItem(k), authKey);
  await begin();
  await page.click('#ca-close');
  await page.evaluate(async ([k, a]) => {
    localStorage.setItem(k, JSON.stringify(a));
    await (await import('./js/cloud-agenda-client.js')).syncCloudAgenda({ force: true });
  }, [authKey, valid]);
  await open();
  await click(start);
  await status('待点击确认通知');
  await deliver(sw, verify);
  await status('已开启');
  assert.deepEqual(await finish(), valid);
  await page.click('#ca-disconnect');
  await page.click('[data-a=yes]');
  await page.waitForFunction(k => !localStorage.getItem(k), authKey);
});

test('P1-2 旧通知和缺少代次的确认消息不带新凭据请求确认', { timeout }, async t => {
  const { page, sw, click, status, requests } = await phone(t);
  await click(start);
  await status('待点击确认通知');
  const old = { ...verify, generation: 'gen_' + 'b'.repeat(22), confirmToken: 'z'.repeat(43) };
  await deliver(sw, old);
  await page.evaluate(token => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
    data: { type: 'cloud-push-confirm', confirmToken: token }, origin: location.origin, source: navigator.serviceWorker.controller,
  })), challenge);
  await deliver(sw, verify);
  await status('已开启');
  assert.deepEqual(requests.filter(r => r.route === 'push/confirm').map(r => r.body), [{ challenge, generation }]);
});

test('P1-3 验证发送失败返回 502，云端保留代次也能清理并重开', { timeout }, async t => {
  const { page, env, click, status, effects, state } = await phone(t);
  for (const terminal of ['disabled', 'expired', 'revoked']) {
    env.failVerification = true;
    await click(start);
    await status('需重新开启');
    assert.equal(state.generation, generation);
    assert.equal(await page.evaluate(k => JSON.parse(localStorage.getItem(k)).generation, pushKey), '');
    state.state = terminal;
    await page.click('#ca-close');
    await page.click('#cloudAgendaEntry');
    await click('停用提醒');
    await page.waitForFunction(k => !localStorage.getItem(k) && !localStorage.fakeSub, pushKey);
  }
  assert.equal(effects.filter(item => item === 'unsubscribe-new').length, 3);
  env.failVerification = false;
  await click(start);
  await status('待点击确认通知');
});

test('P2-1 登记中重开管理面板，操作完成只刷新当前提醒卡片', { timeout }, async t => {
  const { page, env, open, click, status, requests } = await phone(t, { role: 'admin' });
  let resume;
  env.pause = new Promise(resolve => { resume = resolve; });
  const sending = page.waitForRequest(r => r.url().endsWith('/push/subscribe'));
  await click(start);
  await sending;
  await page.click('#ca-close');
  await open();
  await page.fill('#ca-agent-name', '不要覆盖草稿');
  await page.locator('#ca-push strong').waitFor();
  const count = requests.filter(r => r.route === 'push/me').length;
  resume();
  await status('待点击确认通知');
  assert.ok(requests.filter(r => r.route === 'push/me').length > count);
  assert.equal(await page.inputValue('#ca-agent-name'), '不要覆盖草稿');
});

test('P2-2 离线且本机订阅读取异常，明确提示未知并允许重试', { timeout }, async t => {
  const { page, context, click, status, card } = await phone(t);
  await click(start);
  await status('待点击确认通知');
  await page.evaluate(() => {
    window.restoreSubscription = PushManager.prototype.getSubscription;
    PushManager.prototype.getSubscription = async () => { throw Error('synthetic'); };
  });
  await context.setOffline(true);
  await click('停用提醒');
  await page.getByText('云端尚未确认，本机提醒状态未知，请联网后重试', { exact: true }).waitFor();
  assert.ok(await page.evaluate(k => JSON.parse(localStorage.getItem(k)).stopping && !!localStorage.fakeSub, pushKey));
  await card.getByRole('button', { name: '停用提醒' }).waitFor();
  await context.setOffline(false);
  await page.evaluate(() => { PushManager.prototype.getSubscription = window.restoreSubscription; });
  await click('停用提醒');
  await status('未开启');
});

test('P2-3 普通通知混入验证字段、URL、令牌或控制字符一律回退', { timeout }, async t => {
  const { sw } = await phone(t);
  const unsafe = ['sms:5550100', 'geo:0,0', 'facetime:5550100', 'ｓｍｓ：5550100', 'custom+app.v2-test:open',
    '取\u061c件', '取\u202e件', '取\u2069件', 'cde\u061cv1_synthetic', 'cde\u00adv1_synthetic',
    'abcdefghijkl\u061cmnopqrstuvwx', 'abcdefghijkl\u2063mnopqrstuvwx', 's\u0080ms:5550100', 'ｇｅ\u{e0001}ｏ：0,0', 'app\t2:open'];
  for (const title of unsafe) {
    // 分别检查直接到达 SW 的异常字段和经过实际发送端格式化的文案。
    for (const field of ['title', 'body']) {
      const { shown } = await deliver(sw, { ...normal, [field]: title }, false);
      assert.deepEqual([shown.title, shown.body, shown.tag], ['家有朝朝', '你有一条提醒，点开查看', undefined]);
    }
    const message = formatPushMessage({ title, date: '2027-01-01', time: '09:30' });
    const { shown } = await deliver(sw, { ...normal, ...message }, false);
    assert.equal(shown.body, '北京时间 09:30 日程提醒（点开查看）');
  }
  for (const title of ['取快递', '提醒：取快递', '15:00', '09:30', '2027-01-01 15:00', 'Meeting 15:00']) {
    const message = formatPushMessage({ title, date: '2027-01-01', time: '15:00' });
    const { shown } = await deliver(sw, { ...normal, ...message }, false);
    assert.equal(shown.body, title + ' · 2027-01-01 15:00');
    assert.equal(shown.tag, normal.tag);
  }
  for (const extra of [{ confirmToken: challenge }, { generation }, { note: 'extra' }, { title: 'evil.example/path' },
    { body: 'ｍａｉｌｔｏ:abc' }, { body: 'cde\u200bv1_secret' }, { title: 'a'.repeat(32) },
    { body: 'a\u0000b' }, { body: 'javascript:alert(1)' }]) {
    const { shown } = await deliver(sw, { ...normal, ...extra }, false);
    assert.deepEqual([shown.title, shown.body, shown.data, shown.tag], ['家有朝朝', '你有一条提醒，点开查看', undefined, undefined]);
  }
  const limit = await deliver(sw, { ...normal, title: '📦'.repeat(40), body: '📦'.repeat(100) }, false);
  assert.equal(limit.shown.title, '📦'.repeat(40));
  assert.equal(limit.shown.body, '📦'.repeat(100));
  assert.equal(limit.shown.tag, normal.tag);
  for (const extra of [{ title: '长'.repeat(41) }, { body: '文'.repeat(101) }, { title: false }, { body: {} },
    { title: '取\u0000件' }, { body: '取\u200b件' }, { body: '取\u2028件' }, { tag: null }, { tag: [normal.tag] },
    { tag: 'ca-short' }, { tag: normal.tag + 'a' }, { tag: normal.tag.slice(0, -1) + '/' }]) {
    const { shown } = await deliver(sw, { ...normal, ...extra }, false);
    assert.deepEqual([shown.title, shown.body], ['家有朝朝', '你有一条提醒，点开查看']);
    assert.ok(!Object.hasOwn(shown, 'tag') && !Object.hasOwn(shown, 'data'));
  }
  const fixed = await deliver(sw, { ...verify, title: '外来标题', body: '外来正文' }, false);
  assert.deepEqual([fixed.shown.title, fixed.shown.body], ['确认开启锁屏提醒', '点此完成开启']);
  const invalid = await deliver(sw, { ...verify, generation: undefined }, false);
  assert.equal(invalid.shown.data, undefined);
  assert.equal(invalid.shown.body, '你有一条提醒，点开查看');
});

test('阶段 5 双端一致性矩阵，直接输入、旧版正文和醒目标题逐一核对', { timeout }, async t => {
  const { sw } = await phone(t);
  assert.equal(await sw.evaluate(() => DANGER_TITLE_RE.toString()), DANGER_TITLE_RE.toString());
  const safe = ['取快递', '预约：下午取包裹', 'contact', '联系contact取件', '2027-01-01 17:21',
    '9:00', 'Book 9:00', 'Meet 8:30', '取快递。回家', 'Cafe\u0301 9:00', 'Café',
    'Meeting 15:00', '买苹果/香蕉', '📦整理书架'];
  const unsafe = ['验血', '血 糖', '抽血', '化验', '做CT检查', 'ＣＴ scan', 'Book MRI', 'Ｍ Ｒ Ｉ',
    'A'.repeat(24) + '\u0301', '验\u0301血', '验\u0301 血', 'MRI\u0301', 'Book MRÍ', 'g\u0301 en_x',
    'a。co/1', 'a．co/1', 'a｡co/1', '例子.cn/x', '例子.中国/取件', 'cafe\u0301.fr/x', 'café.fr/x',
    'sms:9:00', 'http:9:00', 'sms:5550100', 'facetime:5550100', 'http://a',
    '预约Ｂ超', '维生素Ｋ１', '疫 苗', '洗澡', '门诊', 'gen_x', 'ＧＥＮ＿１', 'g e n _x',
    'cdev1_x', 'cag1_x', 'brs1_x', 'agenda1_x', 'abcdefghijklmnopqrstuvwx', 'abcd+efgh/ijklmnopqrstu=',
    'example.org', 'example.org/pickup?code=1234', 'ｅｘａｍｐｌｅ．ｏｒｇ', 'example . org/path',
    'http:go', 'https:go', 'mailto:a', 'sms:1', 'tel:1', 'geo:0,0', 'facetime:1', 'javascript:go',
    'data:text', 'custom+app.v2-test:open', 's m s:1', '_tel:1', '验\u200b血', '验\ufe0f血', 'g\u034fen_x',
    '取\u061c件', '取\u202e件', '取\u2069件'];
  for (const title of [...safe, ...unsafe]) {
    const allowed = safe.includes(title);
    // 直接向 SW 投递，避免仅验证发送端已经回退的文案。
    for (const field of ['title', 'body']) {
      const { shown } = await deliver(sw, { ...normal, [field]: title }, false);
      assert.equal(shown.tag, allowed ? normal.tag : undefined, title);
      if (allowed) assert.equal(shown[field], title);
      else assert.deepEqual([shown.title, shown.body], ['家有朝朝', '你有一条提醒，点开查看'], title);
    }
    for (const headlineTitle of [false, true]) {
      const message = formatPushMessage({ title, date: '2027-01-01', time: '17:21' }, { headlineTitle });
      const expected = !allowed ? ['家有朝朝', '北京时间 17:21 日程提醒（点开查看）']
        : headlineTitle ? ['⏰ ' + title, '2027-01-01 17:21（北京时间）'] : ['家有朝朝', title + ' · 2027-01-01 17:21'];
      assert.deepEqual([message.title, message.body], expected, title);
      const { shown } = await deliver(sw, { ...normal, ...message }, false);
      assert.deepEqual([shown.title, shown.body, shown.tag], [...expected, normal.tag], title);
    }
  }
});

test('阶段 5 新旧载荷兼容，完整历史可复验 v1.23.0 原版 SW', { timeout }, async t => {
  const { sw } = await phone(t);
  const old = await deliver(sw, normal, false);
  assert.deepEqual([old.shown.title, old.shown.body, old.shown.tag], [normal.title, normal.body, normal.tag]);
  // 浅克隆使用新版 SW 校验兼容字段，另可按升级用例的开关加载真实旧版。
  const receiver = process.env.CHECK_OLD_PUSH === '1' ? (await phone(t, { previousSW: true })).sw : sw;
  for (const time of ['17:21', '']) {
    for (const title of ['取快递', '📦'.repeat(45), '验血']) {
      const message = formatPushMessage({ title, date: '2027-01-01', time }, { headlineTitle: true });
      const { shown } = await deliver(receiver, { ...normal, ...message }, false);
      assert.deepEqual([shown.title, shown.body, shown.tag], [message.title, message.body, normal.tag]);
    }
  }
});

test('v1.22.0 → v1.24.0 更新后离线重启仅用新版缓存', { timeout }, async t => {
  const { env, page, context } = await phone(t, { old: true, flag: false });
  assert.match(await page.innerText('#appVer'), /v1\.22\.0/);
  assert.deepEqual(await page.evaluate(() => caches.keys()), ['baby-record-v1.22.0']);
  await page.click('#cloudAgendaEntry'); // 保持面板打开，避免接管时自动刷新抢先销毁测试上下文。
  await page.locator('#ca-close').waitFor();
  env.old = false;
  await page.evaluate(async () => {
    window.previous = navigator.serviceWorker.controller;
    await (await navigator.serviceWorker.getRegistration()).update();
  });
  await page.waitForFunction(() => window.previous !== navigator.serviceWorker.controller && navigator.serviceWorker.controller?.state === 'activated');
  assert.deepEqual(await page.evaluate(() => caches.keys()), ['baby-record-v1.24.0']);
  assert.ok(await page.evaluate(async () => !!await caches.match('./js/cloud-push.js')));
  await context.setOffline(true);
  await page.reload();
  assert.equal(await page.innerText('#appVer'), '宝宝记录 v1.24.0');
});

test('阶段 5 点击仅用本机查询，热聚焦与冷开回详情，失效、断网、撤权与换家庭安全回首页', { timeout }, async t => {
  const { page, context, sw, env, requests, base } = await phone(t, { slots: true });
  env.event = { id: 'evt_synthetic', title: '领包裹', date: '2027-01-02', time: '17:21',
    status: 'active', revision: 2, category: 'other', reminders: [] };
  env.lookup = { status: 'found', eventId: env.event.id, revision: 2 };
  await page.click('#ca-close');
  const clicks = () => requests.filter(r => r.route === 'push/click-lookup');
  for (const cold of [false, true]) {
    const result = await deliver(sw, normal, true, cold);
    assert.equal(result.focused, cold ? 0 : 1);
    assert.deepEqual(result.opened, cold ? [base] : []);
    await page.waitForSelector('.ev-detail');
    assert.match(await page.innerText('.ev-detail'), /领包裹/);
    assert.equal(page.url(), base + '#/home');
    assert.deepEqual(clicks().at(-1).body, { tag: normal.tag });
    await page.click('#evdClose');
  }
  async function fallback(payload = normal) {
    await page.goto(base + '#/settings');
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await deliver(sw, payload);
    await page.waitForFunction(() => location.hash === '#/home' && document.querySelector('#toast').textContent.includes('找不到'));
    assert.equal(await page.locator('.ev-detail').count(), 0);
  }
  await fallback({ ...normal, tag: 'evil' });
  env.disabled = true;
  await fallback();
  assert.equal(clicks().length, 2);
  env.disabled = false;
  env.lookup.revision = 1;
  await fallback();
  env.lookup = { status: 'unavailable' };
  await fallback();
  env.lookupStatus = 403;
  await fallback();
  env.lookupStatus = 200;
  await context.setOffline(true);
  await fallback();
  await context.setOffline(false);
  env.lookup = { status: 'found', eventId: env.event.id, revision: 2 };
  let release;
  env.pause = new Promise(resolve => { release = resolve; });
  const count = clicks().length;
  const pending = fallback();
  try {
    await page.waitForRequest(req => req.url().endsWith('/push/click-lookup'));
    await page.evaluate(async () => (await import('./js/cloud-agenda-store.js')).clearCloudAuth());
  } finally { release(); }
  await pending;
  assert.equal(clicks().length, count + 1);
});

for (const found of [true, false]) {
  test('PR4 首轮盲审：通知迟到不覆盖' + (found ? '未保存编辑' : '一次性授权弹窗'), { timeout }, async t => {
    const { page, sw, env } = await phone(t, { slots: true });
    await page.click('#ca-close');
    env.event = { id: 'evt_held', title: '取包裹', date: '2027-01-02', time: '17:21',
      status: 'active', revision: 1, category: 'other', reminders: [] };
    if (found) env.lookup = { status: 'found', eventId: env.event.id, revision: 1 };
    let release;
    env.pause = new Promise(resolve => { release = resolve; });
    const requested = page.waitForRequest(req => req.url().endsWith('/push/click-lookup'));
    try {
      await deliver(sw, normal);
      await requested;
      await page.evaluate(async edit => {
        if (edit) {
          (await import('./js/views/editor.js')).openEditor({ date: '2027-01-03' });
          document.querySelector('#f-title').value = '还没保存';
        } else {
          (await import('./js/ui.js')).openSheet('<input id="ca-grant-token-once" value="synthetic" readonly>',
            s => { s.dataset.kind = 'cloud-agenda-token'; }, undefined, { dismissible: false });
        }
      }, found);
    } finally { release(); }
    await page.waitForFunction(() => location.hash === '#/home' || document.querySelector('#toast').textContent.includes('当前'));
    assert.equal(await page.evaluate(() => document.querySelector('#f-title, #ca-grant-token-once')?.value),
      found ? '还没保存' : 'synthetic');
    assert.equal(new URL(page.url()).hash, '#/settings');
    await page.evaluate(async () => (await import('./js/ui.js')).closeSheet());
    await page.waitForFunction(() => location.hash === '#/home', null, { timeout: 2500 });
    assert.equal(await page.locator('.ev-detail').count(), found ? 1 : 0);
    if (!found) assert.match(await page.innerText('#toast'), /找不到/);
  });
}

test('PR4 二轮复审：弹层和闹钟均退出后只处理最新一次点击', { timeout }, async t => {
  const { page, sw, env, requests, base } = await phone(t, { slots: true });
  env.event = { id: 'evt_last', title: '收快递', date: '2027-01-02', time: '17:21',
    status: 'active', revision: 2, category: 'other', reminders: [] };
  env.lookup = { status: 'found', eventId: env.event.id, revision: 2 };
  const last = { ...normal, tag: 'ca-' + 'B'.repeat(22) };
  await deliver(sw, normal);
  await deliver(sw, last);
  await deliver(sw, last);
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('当前'));
  await page.evaluate(async () => {
    const { showAlarm } = await import('./js/views/alarm.js');
    showAlarm({ rid: 'local', eventId: 'local', ev: { id: 'local', date: '2027-01-02', category: 'other', title: '本机提醒' } });
    (await import('./js/ui.js')).closeSheet();
  });
  assert.equal(page.url(), base + '#/settings');
  assert.equal(await page.locator('#alarm').isVisible(), true);
  await page.click('#aOk');
  await page.waitForSelector('.ev-detail', { timeout: 2500 });
  assert.match(await page.innerText('.ev-detail'), /收快递/);
  assert.equal(page.url(), base + '#/home');
  await page.click('#evdClose');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.ev-detail').count(), 0);
  assert.deepEqual(requests.filter(r => r.route === 'push/click-lookup').map(r => r.body), [{ tag: last.tag }]);
});

for (const change of ['解绑', '换家庭', '撤权', '改期', '已完成']) {
  test('PR4 二轮复审：等关层期间' + change + '，只回首页提示', { timeout }, async t => {
    const { page, sw, env, requests, base } = await phone(t, { slots: true });
    env.event = { id: 'evt_same', title: '等关层', date: '2027-01-02', time: '17:21',
      status: 'active', revision: 1, category: 'other', reminders: [] };
    env.lookup = { status: 'found', eventId: env.event.id, revision: 1 };
    await deliver(sw, normal);
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('当前'));
    if (change === '撤权') env.lookupStatus = 403;
    if (change === '改期') env.event.revision++;
    if (change === '已完成') env.event.status = 'done';
    await page.evaluate(async change => {
      const { clearCloudAuth, getCloudAuth, setCloudAuth } = await import('./js/cloud-agenda-store.js');
      if (change === '解绑') clearCloudAuth();
      if (change === '换家庭') setCloudAuth({ ...getCloudAuth(), spaceId: 'newfamily', deviceId: 'other' });
      (await import('./js/ui.js')).closeSheet();
    }, change);
    await page.waitForFunction(() => location.hash === '#/home', null, { timeout: 2500 });
    assert.equal(page.url(), base + '#/home');
    assert.match(await page.innerText('#toast'), /找不到/);
    assert.equal(await page.locator('.ev-detail').count(), 0);
    if (change === '解绑' || change === '换家庭') assert.equal(requests.some(r => r.route === 'push/click-lookup'), false);
  });
}
