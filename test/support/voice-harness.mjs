import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export async function mobileVoice(t, { iphone = false } = {}) {
  const browser = await chromium.launch();
  const errors = [];
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []); });
  const page = await browser.newPage({
    viewport: { width: iphone ? 390 : 320, height: 844 },
    isMobile: true, hasTouch: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block',
    ...(iphone ? { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1' } : {}),
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(6500);
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://care.test') return route.abort();
    if (url.pathname === '/config.js') return route.fulfill({ body: 'window.BABY_CONFIG={}', contentType: 'text/javascript' });
    const path = fileURLToPath(new URL('../../site' + (url.pathname === '/' ? '/index.html' : url.pathname), import.meta.url));
    return route.fulfill({ path });
  });
  await page.addInitScript(() => {
    localStorage.setItem('babyrecord.v1', JSON.stringify({ settings: { memberRole: '爸爸', babyName: '测试' }, events: [] }));
    window.SpeechRecognition = class {
      start() { window.recognizer = this; this.onaudiostart(); }
      abort() { this.aborted = true; }
      stop() { this.onend?.(); }
    };
  });
  await page.clock.setFixedTime(new Date('2026-12-12T11:00:00+08:00'));
  await page.goto('https://care.test/#/care');
  await page.locator('#care-day').waitFor({ state: 'attached' });
  const state = () => page.evaluate(() => JSON.parse(localStorage.getItem('babyrecord.v1')));
  return { page, state };
}
