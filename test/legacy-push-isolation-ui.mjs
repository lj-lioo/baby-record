import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { chromium } from 'playwright';

const source = await readFile(new URL('../site/sw.js', import.meta.url), 'utf8');
const config = {};
runInNewContext(await readFile(new URL('../site/config.js', import.meta.url), 'utf8'), { window: config }, { timeout: 1000 });
const scope = 'https://app.example/baby-record/';
const retired = 'https://dod-reno-routers-button.trycloudflare.com';
const evil = 'https://evil.example/phish';
const gone = { ok: false, error: 'legacy_push_disabled' };

// 只在内存中使用真实域名，沙箱不提供网络。
function worker(windows = []) {
  const events = {}, shown = [], opened = [];
  const self = {
    registration: { scope, showNotification: async (title, options) => { shown.push({ title, ...options }); } },
    clients: { matchAll: async () => windows, openWindow: async url => { opened.push(url); } },
    addEventListener(type, handle) { events[type] = handle; },
  };
  runInNewContext(source, { self, location: new URL(scope), URL, Response,
    caches: { match: async key => new Response(key) } }, { timeout: 1000 });
  return { events, shown, opened };
}

test('所有推送立即显示同一条无敏感通知，不广播闹钟', async () => {
  const messages = [];
  const { events, shown } = worker([{ postMessage: data => messages.push(data) }]);
  for (const raw of [null, '未解析的私密内容', '{"type":"unknown","title":"外来文本"}',
    JSON.stringify({ id: 'old', eventId: 'item', title: '私密标题', body: '备注', url: evil })]) {
    const pending = [];
    const data = raw === null ? null : { json: () => JSON.parse(raw), text: () => raw };
    events.push({ data, waitUntil: p => pending.push(p) });
    assert.equal(pending.length, 1);
    assert.equal(shown.length, 1);
    await pending[0];
    assert.deepEqual(shown.pop(), { title: '家有朝朝', body: '你有一条提醒，点开查看',
      icon: './icons/icon-192.png', badge: './icons/badge-72.png' });
    assert.deepEqual(messages, []);
  }
});

test('旧通知点击仅聚焦应用窗口或打开作用域首页，忽略外链和闹钟深链', async () => {
  const focused = [], messages = [];
  const client = url => ({ url, focus: async () => { focused.push(url); },
    postMessage: data => messages.push(structuredClone(data)) });
  const windows = [evil, scope + 'alarm-callback.html', 'https://app.example/baby-record-copy/'].map(client);
  const { events, opened } = worker(windows);
  async function click(url) {
    let closed = false, pending;
    events.notificationclick({ notification: { data: { url }, close() { closed = true; } },
      waitUntil(p) { pending = p; } });
    assert.ok(closed && pending);
    await pending;
  }
  await click(evil);
  assert.deepEqual(opened, [scope]);
  assert.deepEqual(focused, []);
  windows.push(client(scope + 'index.html?entry=start#/settings'));
  await click(evil);
  await click(scope + '#/alarm?rid=old&e=item');
  assert.deepEqual(opened, [scope]);
  assert.deepEqual(focused, [windows.at(-1).url, windows.at(-1).url]);
  assert.deepEqual(messages, [{ type: 'notification-focus' }, { type: 'notification-focus' }]);
});

test('410 仅适用于旧隧道推送路径，其他域名、静态缓存及正常服务保持原行为', async () => {
  assert.ok(!config.BABY_CONFIG.pushApi && !config.BABY_CONFIG.pushServer);
  const { events } = worker();
  const request = (url, method = 'GET') => {
    let response;
    events.fetch({ request: { url, method }, respondWith(r) { response = r; } });
    return response;
  };
  for (const route of ['health', 'vapid-public-key', 'subscribe', 'unsubscribe', 'sync', 'test']) {
    const response = await request(retired + '/api/' + route + '?v=old', ['health', 'vapid-public-key'].includes(route) ? 'GET' : 'POST');
    assert.equal(response.status, 410);
    assert.deepEqual(await response.json(), gone);
  }
  for (const origin of ['https://sync.jiayouzhaozhao.cn', 'https://agenda.jiayouzhaozhao.cn',
    'https://photo.jiayouzhaozhao.cn', retired + '.example', 'https://other.trycloudflare.com']) {
    assert.equal(request(origin + '/api/sync', 'POST'), undefined);
    assert.equal(request(origin + '/api/health'), undefined);
  }
  assert.equal(request(retired + '/api/sync-other', 'POST'), undefined);
  assert.equal(await (await request(scope + 'config.js')).text(), scope + 'config.js');
});

test('旧服务器默认在读取数据和监听前拒绝启动', async () => {
  // 只运行源码副本，禁用文件读写，不继承环境开关。
  const input = await readFile(new URL('../server/server.js', import.meta.url), 'utf8');
  const result = spawnSync(process.execPath, ['--permission', '--input-type=module'], {
    input, env: {}, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /旧临时推送服务已停用/);
});

test('旧标签升级、设置与日程变更零上传，保留系统闹钟，忽略外部导航', { timeout: 45000 }, async t => {
  const basePath = '/baby-record/';
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
  const errors = [], requests = [];
  let legacy = true;
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.includes('/api/')) requests.push(pathname);
    if (!pathname.startsWith(basePath)) return res.writeHead(404).end();
    const file = pathname.slice(basePath.length) || 'index.html';
    try {
      let body;
      if (file === 'stale.html') body = '<!doctype html><title>旧标签</title>';
      else if (file === 'sw.js') {
        body = legacy ? `self.addEventListener('activate', e => e.waitUntil((async () => {
          await caches.open('baby-record-v1.21.0-old');
          await self.clients.claim();
        })()));` : source.replace(retired, 'https://retired.example').replace("const REVISION = '';", "const REVISION = 'isolated';");
      } else if (file === 'config.js') body = "window.BABY_CONFIG = { pushApi: 'https://old.example' };";
      else body = await readFile(new URL('../site/' + file, import.meta.url));
      res.writeHead(200, { 'Content-Type': types[extname(file)], 'Cache-Control': 'max-age=0, must-revalidate' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const base = origin + basePath;
  let browser;
  t.after(async () => {
    try { await browser?.close(); } finally { server.closeAllConnections(); server.close(); }
  });
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ timezoneId: 'Asia/Shanghai' });
  context.setDefaultTimeout(7000);
  context.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== origin) requests.push(url.href);
  });
  const stale = await context.newPage();
  await stale.goto(base + 'stale.html');
  await stale.evaluate(async () => {
    await navigator.serviceWorker.register('./sw.js');
    await navigator.serviceWorker.ready;
    window.oldUpload = () => fetch('https://retired.example/api/sync', { method: 'POST', body: '{}' });
  });
  await stale.waitForFunction(() => !!navigator.serviceWorker.controller);
  assert.deepEqual(await stale.evaluate(() => caches.keys()), ['baby-record-v1.21.0-old']);
  legacy = false;
  await stale.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    window.previous = navigator.serviceWorker.controller;
    await reg.update();
  });
  await stale.waitForFunction(() => navigator.serviceWorker.controller !== previous &&
    navigator.serviceWorker.controller?.state === 'activated');
  assert.deepEqual(await stale.evaluate(async () => {
    const r = await oldUpload();
    return [r.status, await r.json(), await caches.keys()];
  }), [410, gone, ['baby-record-v' + config.BABY_CONFIG.appVersion + '-isolated']]);

  // 旧标签主动发起的唯一探针在 SW 内终止。后续页面不应发起任何跨域请求。
  assert.deepEqual(requests.splice(0), ['https://retired.example/api/sync']);
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(new Date('2027-01-15T12:00:00+08:00'));
  await page.addInitScript(() => {
    localStorage.setItem('babyrecord.v1', JSON.stringify({ settings: {
      memberRole: '爸爸', sound: false, pushApi: 'https://override.example',
    } }));
    window.effects = [];
    window.sub = { endpoint: 'https://old.example/device', unsubscribe: async () => { effects.push('unsubscribe'); return true; },
      toJSON: () => { effects.push('serialize'); return {}; } };
    PushManager.prototype.getSubscription = async () => window.sub;
    PushManager.prototype.subscribe = async () => { effects.push('subscribe'); };
    Notification.requestPermission = async () => { effects.push('permission'); return 'granted'; };
  });
  await page.goto(base + '#/settings');
  await page.locator('#legacySubscription').waitFor();
  assert.match(await page.locator('#view').innerText(), /旧的临时提醒通道已停用，不再自动上传日程或订阅信息；本机系统闹钟和苹果提醒事项不受影响，新版锁屏提醒正在准备中/);
  assert.match(await page.locator('#legacySubscription').innerText(), /检测到本机旧提醒订阅，新版启用前会提醒你重新开通/);
  assert.equal(await page.locator('#pushApi,#btnEnable,#btnDisable,#btnTest,#btnTest60').count(), 0);
  for (const id of ['scName', 'btnTestAlarm', 'btnTestAlarmCallback']) assert.ok(await page.locator('#' + id).isVisible());
  await page.selectOption('#familyRole', '妈妈');
  assert.equal(await page.locator('#familyRole').inputValue(), '妈妈');
  const result = await page.evaluate(async () => {
    const { store } = await import('./js/store.js');
    const { openAlarmSheet } = await import('./js/views/actions.js');
    const { alarmUrl } = await import('./js/shortcuts.js');
    const ev = store.upsertEvent({ id: 'item', date: '2027-01-16', time: '12:00', title: '合成日程',
      category: 'other', reminders: [{ id: 'r', kind: 'preset', preset: 'm0' }] });
    const edited = store.upsertEvent({ ...ev, title: '合成改名' });
    openAlarmSheet(edited);
    return decodeURIComponent(alarmUrl(edited));
  });
  assert.match(result, /^shortcuts:\/\/run-shortcut\?name=宝宝闹钟仅创建.*合成改名/);
  await page.locator('#al-go').waitFor();
  await page.click('#al-close');
  await page.evaluate(async () => {
    const { showAlarm } = await import('./js/views/alarm.js');
    const { allReminderInstances } = await import('./js/reminders.js');
    showAlarm(allReminderInstances().find(r => r.eventId === 'item'));
  });
  await page.click('#aSnooze');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('babyrecord.v1')).snoozes[0].eventId), 'item');
  const compat = await page.evaluate(async evil => {
    const push = await import('./js/push.js');
    for (const data of [{ url: evil }, { type: 'open-url', url: evil }, { type: 'alarm', eventId: 'item', rid: 'old' },
      { type: 'open-url', url: location.origin + '/other/' }]) {
      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data, source: navigator.serviceWorker.controller }));
      window.postMessage(data, location.origin);
    }
    const attempts = await Promise.allSettled([push.enablePush(), push.disablePush(), push.sendTestPush(), push.sendTestPush(60)]);
    return [push.apiBase(), push.deviceId(), await push.refreshOnLaunch(), await push.syncReminders(true),
      ...attempts.map(r => r.reason?.message)];
  }, evil);
  assert.deepEqual(compat, ['', '', false, false, ...Array(4).fill('旧的临时提醒通道已停用')]);
  await page.waitForTimeout(1000); // 跨过旧版自动同步的 800 ms 延迟。
  assert.equal(page.url(), base + '#/settings');
  assert.ok(await page.isHidden('#alarm'));
  assert.deepEqual(await page.evaluate(() => [effects, localStorage.getItem('babyrecord.device')]), [[], null]);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);

  // 迁移辅助函数无页面入口。单独模拟取消、跨页换订阅和用户确认。
  assert.deepEqual(await page.evaluate(async () => {
    const { disableLegacySubscription } = await import('./js/push.js');
    window.confirm = () => false;
    const cancel = await disableLegacySubscription(sub);
    window.confirm = () => true;
    const changed = await disableLegacySubscription({ endpoint: 'https://old.example/previous' });
    const confirmed = await disableLegacySubscription(sub);
    return [cancel, changed, confirmed, effects];
  }), [false, false, true, ['unsubscribe']]);
  assert.deepEqual(requests, []);
});
