import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import worker from '../../sync/worker/src/index.js';
import { memoryD1 } from './memory-d1.mjs';

const origin = 'https://fixture.test';
export const now = Date.parse('2027-01-15T12:00:00+08:00');
export const event = { id: 'fixture', date: '2027-01-15', time: '12:00', category: 'other', title: '整理书架' };

// 只加载被测模块，避免 app.js 的定时同步、自动响铃和初始化写入影响操作顺序。
// 同一用例的设备共享内存 Worker，各自拥有独立浏览器上下文。只有显式传入 context 才共享存储。
export async function isolated(run) {
  const { db, DB } = await memoryD1();
  const requests = [], errors = [];
  let browser;
  const send = request => worker.fetch(request, { DB });
  async function device(context, beforeLoad) {
    browser ??= await chromium.launch();
    if (!context) {
      context = await browser.newContext({
        serviceWorkers: 'block', timezoneId: 'Asia/Shanghai', locale: 'zh-CN',
        viewport: { width: 390, height: 844 },
      });
      await context.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        try {
          if (url.origin !== origin) throw Error('禁止访问外部地址');
          if (url.pathname === '/') return await route.fulfill({
            contentType: 'text/html',
            body: '<main id="view"></main><div id="alarm" hidden></div><div id="sheetBackdrop" hidden></div>' +
              '<section id="sheet" hidden></section><div id="toast" hidden></div>',
          });
          if (/^\/js\/[\w/-]+\.js$/.test(url.pathname)) {
            const path = fileURLToPath(new URL('../../site' + url.pathname, import.meta.url));
            return await route.fulfill({ path, contentType: 'text/javascript' });
          }
          if (url.pathname === '/icons/icon-192.png') {
            return await route.fulfill({ path: fileURLToPath(new URL('../../site/icons/icon-192.png', import.meta.url)) });
          }
          if (url.pathname === '/v1/sync' && req.method() === 'POST') {
            const response = await send(new Request(url, {
              method: 'POST', headers: req.headers(), body: req.postData(),
            }));
            const body = await response.text();
            requests.push({ ...req.postDataJSON(), response: JSON.parse(body) });
            return await route.fulfill({ status: response.status, contentType: 'application/json', body });
          }
          throw Error('未配置的本地路径 ' + url.pathname);
        } catch (error) {
          errors.push(error.message);
          await route.abort();
        }
      });
    }
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(now);
    await page.goto(origin);
    if (beforeLoad) await page.evaluate(beforeLoad);
    await page.evaluate(async fixture => {
      window.BABY_CONFIG = { syncApi: location.origin };
      window.fixture = fixture;
      window.disk = () => JSON.parse(localStorage.getItem('babyrecord.v1'));
      window.meta = () => JSON.parse(localStorage.getItem('babyrecord.sync'));
      window.syncErrors = [];
      window.addEventListener('sync-status', ({ detail }) => {
        if (detail.lastError) syncErrors.push(detail.lastError);
      });
      window.store = (await import('/js/store.js')).store;
      window.sync = await import('/js/sync.js');
    }, event);
    return page;
  }
  let evidence;
  try {
    evidence = await run({ db, send, device, requests });
  } finally {
    try { await browser?.close(); } finally { db.close(); }
  }
  assert.deepEqual(errors, []);
  return evidence;
}

// 成功仅表示观察到缺陷。逐条输出 JSON，单独执行文件也能看到完整结果和失败原因。
export function knownDefects(url) {
  const reproCommand = 'node test/known-defects/' + basename(fileURLToPath(url));
  return async (metadata, run) => {
    const result = { ...metadata, reproCommand };
    try {
      result.evidence = await isolated(run);
      result.status = 'reproduced';
    } catch (error) {
      result.status = 'unconfirmed';
      result.reason = error.message;
      console.error(error.stack);
      process.exitCode = 1;
    }
    console.log(JSON.stringify(result));
    process.send?.({ id: result.id, status: result.status });
  };
}

export async function syncNow(page) {
  const status = await page.evaluate(async () => {
    await sync.syncNow();
    const { enabled, lastSyncAt, lastError } = sync.syncStatus();
    return { enabled, lastSyncAt, lastError, time: Date.now() };
  });
  assert.equal(status.enabled, true);
  assert.equal(status.lastError, '');
  assert.equal(status.lastSyncAt, status.time);
  return status;
}

// 两台合成设备使用同一临时家庭，第二台设备从空库拉取首条日程。
export async function paired(device) {
  const first = await device(), second = await device();
  const key = await first.evaluate(async () => {
    store.upsertEvent(fixture);
    return (await sync.enableSync()).key;
  });
  const title = await second.evaluate(async key => {
    await sync.enableSync(key);
    return store.getEvent(fixture.id).title;
  }, key);
  assert.equal(title, event.title);
  return [first, second];
}

// 仅让指定键写入失败，保留其余持久化路径。返回命中次数以区分故障和无关异常。
export async function failWrites(page, prefix) {
  await page.evaluate(prefix => {
    const original = Storage.prototype.setItem;
    let hits = 0;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key.startsWith(prefix)) {
        hits++;
        throw new DOMException('fixture quota', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    };
    window.restoreWrites = () => { Storage.prototype.setItem = original; return hits; };
  }, prefix);
  return () => page.evaluate(() => restoreWrites());
}
