import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const nursingReminder = (page) => page.getByRole('dialog', { name: '记得抹乳头膏哦！', exact: true });
const diaperReminder = (page) => page.getByRole('dialog', { name: '该换尿布了', exact: true });
const acknowledgeDiaper = (page) => diaperReminder(page).getByRole('button', { name: '现在就去换', exact: true }).click();
const tileBackground = (tile) => tile.evaluate((button) => getComputedStyle(button).backgroundColor);
async function acknowledgeNursing(page) {
  const reminder = nursingReminder(page);
  await reminder.getByRole('button', { name: '现在去抹！', exact: true }).click();
  await reminder.waitFor({ state: 'hidden' });
}

test('手机喂养页支持喂奶切换、分别补记大小便、快捷用药，以及语音、统计和离线重开', async (t) => {
  const site = fileURLToPath(new URL('../site/', import.meta.url));
  const version = /appVersion: '([^']+)'/.exec(fs.readFileSync(path.join(site, 'config.js'), 'utf8'))[1];
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/config.js') {
      res.writeHead(200, { 'Content-Type': mime['.js'] });
      return res.end(`window.BABY_CONFIG = {appVersion: ${JSON.stringify(version)}, syncApi: '', photoApi: '', pushApi: ''};`);
    }
    const file = path.resolve(site, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(site) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await new Promise((resolve) => server.close(resolve)); }
  });
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
  });
  await context.addInitScript(() => {
    if (!localStorage.getItem('babyrecord.v1')) {
      localStorage.setItem('babyrecord.v1', JSON.stringify({
        events: [], meds: [{ id: 'old', name: '演示旧用药', start: '2024-03-01', end: '2024-03-01' }],
        care: [
          { id: 'old-bottle', kind: 'bottle', date: '2024-02-29', time: '08:15', ml: 65, milk: 'breast', updatedAt: 1 },
          { id: 'old-nursing', kind: 'nursing', date: '2024-02-28', time: '07:30', ml: 42, minutes: 9, updatedAt: 1 },
          { id: 'old-dose', kind: 'dose', date: '2024-03-01', time: '08:40', name: '示例旧补充剂', dose: '2 滴', updatedAt: 1 },
          { id: 'old-probiotics', kind: 'dose', date: '2024-03-01', time: '08:50', name: '益生菌', dose: '1', updatedAt: 1 },
        ],
        settings: { memberRole: '爸爸', babyName: '演示宝宝' },
      }));
    }
    window.SpeechRecognition = class {
      start() { window.careRecognizer = this; }
      stop() { this.stopped = true; }
      abort() { this.aborted = true; }
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.clock.setFixedTime(new Date('2024-03-01T01:10:00Z'));
  await page.goto(base + '/#/care');
  await page.getByRole('heading', { name: '演示宝宝', exact: true }).waitFor();
  assert.deepEqual(await page.locator('#tabbar a').evaluateAll((links) => links.slice(0, 2).map((link) => link.dataset.tab)), ['care', 'home']);
  const timeline = page.locator('.care-timeline');
  const quick = (kind) => page.locator(`.care-quick-grid [data-care-kind="${kind}"]`);
  const save = () => page.locator('#care-form').getByRole('button', { name: '保存' }).click();
  const confirmToilet = () => page.getByRole('button', { name: '确认记录' }).click();
  const feed = (label) => page.getByRole('group', { name: '喂奶方式' }).getByLabel(label, { exact: true });
  const elapsed = (kind) => quick(kind).locator('.care-quick-elapsed');
  const medicines = page.locator('.care-medicine');
  const summary = page.locator('.care-day-totals');
  assert.deepEqual(await summary.locator(':scope > button > span').allTextContents(), ['母乳', '瓶喂', '大便', '小便', '用药']);

  assert.deepEqual(await page.locator('.care-page > section.card > .care-heading h2').allTextContents(),
    ['今天汇总', '快捷记录', '今日事项', '记录明细']);
  assert.equal(await page.locator('#care-voice, #btnVoice, .care-voice-button').count(), 0);
  assert.deepEqual(await page.locator('.care-quick-grid [data-care-kind]').evaluateAll((buttons) =>
    buttons.map((button) => [button.dataset.careKind, button.getAttribute('aria-label')])),
  [['feed', '喂奶'], ['stool', '大便'], ['urine', '小便']]);
  assert.equal(await page.locator('.care-quick-grid .care-add-dot').count(), 0);
  assert.equal(await quick('feed').locator('.care-quick-elapsed').innerText(), '1 天');
  assert.equal(await elapsed('stool').innerText(), '—');
  assert.equal(await elapsed('urine').innerText(), '—');
  await quick('feed').click();
  assert.equal(await page.locator('#care-date').inputValue(), '2024-03-01');
  assert.equal(await page.locator('#care-time').inputValue(), '09:10');
  assert.equal(await feed('母乳').isChecked(), false);
  assert.equal(await feed('瓶喂').isChecked(), false);
  assert.equal(await page.locator('#care-ml').isHidden(), true);
  assert.equal(await page.locator('#care-minutes').isHidden(), true);
  await save();
  await page.getByRole('alert').filter({ hasText: '至少选择母乳或瓶喂' }).waitFor();
  assert.equal(await page.locator('#care-milk').count(), 0);
  await feed('瓶喂').check();
  await page.locator('#care-ml').fill('200');
  await feed('母乳').check();
  assert.equal(await page.locator('#care-ml').isVisible(), true);
  assert.equal(await page.locator('#care-minutes').isHidden(), true);
  await feed('瓶喂').uncheck();
  assert.equal(await page.locator('#care-ml').isHidden(), true);
  await page.locator('#care-minutes').fill('13');
  await save();
  const reminder = nursingReminder(page);
  assert.equal(await reminder.getByRole('button').count(), 1);
  const placement = await reminder.evaluate(async (panel) => {
    const style = getComputedStyle(panel);
    const animation = style.animationName;
    const easing = style.animationTimingFunction;
    await Promise.all(panel.getAnimations().map((motion) => motion.finished));
    const box = panel.getBoundingClientRect();
    return { animation, easing, left: box.left, right: innerWidth - box.right, top: box.top, bottom: innerHeight - box.bottom };
  });
  assert.equal(placement.animation, 'care-nursing-pop');
  assert.match(placement.easing, /^cubic-bezier\(/);
  assert.ok(placement.left >= 24 && placement.right >= 24);
  assert.ok(Math.abs(placement.left - placement.right) < 1 && Math.abs(placement.top - placement.bottom) < 1);
  await page.locator('#sheetBackdrop').click({ position: { x: 12, y: 12 } });
  assert.equal(await reminder.isVisible(), true);
  await reminder.evaluate((panel) => {
    const touch = (clientY) => new Touch({ identifier: 1, target: panel, clientY });
    panel.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(1)] }));
    panel.dispatchEvent(new TouchEvent('touchend', { changedTouches: [touch(120)] }));
  });
  assert.equal(await reminder.isVisible(), true);
  await acknowledgeNursing(page);
  assert.match(await timeline.innerText(), /13 分钟/);
  assert.equal(await quick('feed').locator('.care-quick-elapsed').innerText(), '0 分');
  assert.doesNotMatch(await timeline.innerText(), /200 mL/);

  await quick('feed').click();
  await feed('瓶喂').check();
  await page.locator('#care-ml').fill('0');
  await save();
  await page.getByRole('alert').filter({ hasText: '请填写有效的奶量' }).waitFor();
  await page.locator('#care-ml').fill('90.5');
  await save();
  assert.equal(await page.locator('#sheet').isHidden(), true);
  assert.match(await timeline.innerText(), /瓶喂\s+90.5 mL/);

  await quick('feed').click();
  await page.locator('#care-time').fill('09:09');
  await feed('母乳').check();
  await feed('瓶喂').check();
  assert.equal(await page.locator('#care-minutes').isHidden(), true);
  await save();
  await page.getByRole('alert').filter({ hasText: '请填写有效的奶量' }).waitFor();
  assert.equal(await reminder.isVisible(), false);
  assert.equal(await timeline.getByRole('button', { name: /09:09/ }).count(), 0);
  await page.locator('#care-ml').fill('45');
  await save();
  await timeline.getByRole('button', { name: /09:09.*母乳亲喂/ }).waitFor();
  await timeline.getByRole('button', { name: /09:09.*瓶喂.*45 mL/ }).waitFor();
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 740 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.ok(await reminder.evaluate((panel) => {
    const box = panel.getBoundingClientRect();
    return getComputedStyle(panel).animationName === 'none' && box.left >= 24 && innerWidth - box.right >= 24;
  }));
  await acknowledgeNursing(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize(viewport);
  await page.getByRole('button', { name: '撤销刚才记录' }).click();
  assert.equal(await timeline.getByRole('button', { name: /09:09/ }).count(), 0);

  await quick('stool').click();
  await page.getByRole('heading', { name: '记录大便', exact: true }).waitFor();
  assert.equal(await page.locator('#care-time').inputValue(), '09:10');
  await page.locator('#care-time').fill('09:00');
  await page.locator('#care-stool').selectOption('soft');
  await confirmToilet();
  assert.equal(await timeline.getByRole('button', { name: /09:00.*大便/ }).count(), 1);
  assert.match(await timeline.innerText(), /软便/);
  assert.equal(await elapsed('stool').innerText(), '10 分');
  assert.equal(await elapsed('urine').innerText(), '—');

  await quick('urine').click();
  await page.getByRole('heading', { name: '记录小便', exact: true }).waitFor();
  assert.equal(await page.locator('#care-time').inputValue(), '09:10');
  assert.equal(await page.locator('#care-stool').count(), 0);
  await confirmToilet();
  assert.equal(await timeline.getByRole('button', { name: /09:10.*小便/ }).count(), 1);
  assert.equal(await elapsed('stool').innerText(), '10 分');
  assert.equal(await elapsed('urine').innerText(), '0 分');
  await page.getByRole('button', { name: '撤销刚才记录' }).click();
  assert.equal(await timeline.getByRole('button', { name: /大便/ }).count(), 1);
  assert.equal(await timeline.getByRole('button', { name: /小便/ }).count(), 0);
  assert.equal(await elapsed('urine').innerText(), '—');

  await quick('urine').click();
  await page.locator('#care-date').fill('2024-02-29');
  await page.locator('#care-time').fill('08:40');
  await confirmToilet();
  assert.equal(await page.locator('#care-day').inputValue(), '2024-02-29');
  assert.equal(await timeline.getByRole('button', { name: /08:40.*小便/ }).count(), 1);
  assert.equal(await timeline.getByRole('button', { name: /大便/ }).count(), 0);
  assert.equal(await diaperReminder(page).isVisible(), false);
  await page.getByRole('button', { name: '回到今天', exact: true }).click();
  await acknowledgeDiaper(page);

  const readStore = () => page.evaluate(() => JSON.parse(localStorage.getItem('babyrecord.v1')));
  assert.equal(await medicines.getByRole('heading', { name: '今日事项', exact: true }).isVisible(), true);
  assert.deepEqual(await medicines.getByRole('button').evaluateAll((list) => list.map((button) => button.getAttribute('aria-label'))),
    ['维生素AD', '朝朝擦脸', '朝朝洗澡']);
  const ad = medicines.getByRole('button', { name: '维生素AD' });
  const face = medicines.getByRole('button', { name: '朝朝擦脸', exact: true });
  const bath = medicines.getByRole('button', { name: '朝朝洗澡' });
  assert.match(await face.innerText(), /还剩 4 次/);
  for (const remaining of [3, 2, 1]) {
    await face.click();
    assert.ok((await face.innerText()).includes('还剩 ' + remaining + ' 次'));
  }
  await face.click();
  assert.match(await face.innerText(), /已完成 4 次/);
  assert.equal(await face.isDisabled(), true);
  assert.equal(await tileBackground(face), 'rgb(228, 244, 235)');
  assert.equal(await timeline.getByText('朝朝擦脸').count(), 0);
  const undoFace = medicines.getByRole('button', { name: '撤销上一次擦脸' });
  for (let i = 0; i < 4; i++) await undoFace.click();
  assert.match(await face.innerText(), /还剩 4 次/);
  assert.equal(await undoFace.count(), 0);
  assert.equal(await bath.isDisabled(), true);
  assert.notEqual(await tileBackground(bath), await tileBackground(face));
  assert.match(await bath.innerText(), /无洗澡安排/);
  assert.match(await ad.innerText(), /未完成/);
  assert.equal(await tileBackground(ad), 'rgb(255, 243, 205)');
  await ad.click();
  await page.getByRole('heading', { name: '记录维生素AD', exact: true }).waitFor();
  assert.equal(await page.locator('#care-name, #care-dose, [data-dose-name]').count(), 0);
  assert.equal(await page.locator('#care-date').inputValue(), '2024-03-01');
  assert.equal(await page.locator('#care-time').inputValue(), '09:10');
  await page.locator('#care-note').fill('示例备注');
  await save();
  const adEntries = (await readStore()).care.filter((record) => record.kind === 'dose' && record.name === '维生素AD');
  assert.equal(adEntries.length, 1);
  assert.equal(adEntries[0].dose, '1');
  assert.equal(adEntries[0].note, '示例备注');
  assert.equal(await ad.locator('.care-med-check.is-filled').count(), 1);
  assert.match(await ad.innerText(), /已完成 09:10/);
  assert.equal(await tileBackground(ad), 'rgb(228, 244, 235)');
  assert.equal(await timeline.getByRole('button', { name: /08:50.*益生菌/ }).count(), 1);
  const oldDose = timeline.getByRole('button', { name: /示例旧补充剂/ });
  await oldDose.click();
  assert.equal(await page.locator('#care-dose').inputValue(), '2 滴');
  await page.locator('#care-time').fill('08:45');
  await save();
  assert.match(await oldDose.innerText(), /08:45[\s\S]*2 滴/);
  assert.match(await timeline.innerText(), /演示旧用药\s+原用药记录/);

  await page.getByRole('button', { name: '前一天' }).click();
  assert.equal(await page.locator('#care-day').inputValue(), '2024-02-29');
  await timeline.getByRole('button', { name: /08:15.*瓶喂/ }).click();
  assert.equal(await feed('瓶喂').isChecked(), true);
  assert.equal(await page.locator('#care-ml').inputValue(), '65');
  await save();
  assert.match(await timeline.innerText(), /65 mL\s+母乳/);
  assert.equal(await timeline.getByRole('button', { name: /07:30.*母乳亲喂/ }).count(), 0);
  await page.getByRole('button', { name: '前一天' }).click();
  await timeline.getByRole('button', { name: /07:30.*母乳亲喂/ }).click();
  assert.equal(await page.locator('#care-date').inputValue(), '2024-02-28');
  assert.equal(await page.locator('#care-ml').isHidden(), true);
  await page.locator('#care-minutes').fill('10');
  await save();
  await acknowledgeNursing(page);
  assert.match(await timeline.innerText(), /10 分钟 · 实测 42 mL/);
  await page.getByRole('button', { name: '后一天' }).click();
  await quick('feed').click();
  await feed('瓶喂').check();
  assert.equal(await page.locator('#care-time').inputValue(), '');
  await page.locator('#care-time').fill('08:30');
  await page.locator('#care-ml').fill('40');
  await save();
  await page.getByRole('button', { name: '回到今天', exact: true }).click();
  await page.getByRole('button', { name: '统计', exact: true }).click();
  const stats = page.locator('.care-stats').first();
  const metricNames = ['母乳', '奶粉', '大便', '小便', '睡眠', '用药'];
  assert.deepEqual(await page.locator('.care-trend-pills button').allTextContents(), metricNames);
  const chart = page.locator('.care-chart');
  const slider = chart.getByRole('slider');
  const readout = page.locator('#care-chart-readout');
  assert.equal(await page.locator('#care-day').inputValue(), '2024-02-29');
  assert.equal(await page.getByRole('button', { name: '后一天' }).isDisabled(), true);
  for (const days of [7, 30, 90]) {
    await page.getByRole('button', { name: `${days}天` }).click();
    assert.match(await stats.innerText(), /各项日均只计该项大于 0 的日期/);
    assert.equal(await stats.getByRole('heading', { name: new RegExp(`近 ${days} 天日均`) }).isVisible(), true);
    assert.deepEqual(await stats.locator('.care-stat-tile .care-tile-label').allTextContents(), metricNames);
    assert.deepEqual(await stats.locator('.care-tiles strong').allTextContents(),
      ['1 次/天', '105 mL/天', '—', '1 次/天', '—', '—']);
    assert.equal(await stats.locator('.care-tiles small, .care-average').count(), 0);
    assert.equal(await slider.getAttribute('max'), String(days - 1));
  }
  await page.getByRole('button', { name: '母乳', exact: true }).click();
  assert.match(await chart.locator('.care-chart-line').getAttribute('d'), /M[^C]*C/);
  assert.equal(await readout.innerText(), '2月29日 · 0 次');
  await slider.press('ArrowLeft');
  assert.equal(await slider.getAttribute('aria-valuetext'), '2月28日 · 1 次');
  await chart.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  const bounds = await chart.boundingBox();
  const at = (index) => ({
    x: Math.round(bounds.x + bounds.width * (0.02 + index / 89 * 0.96)),
    y: Math.round(bounds.y + bounds.height / 2),
  });
  const blank = at(0);
  await page.mouse.move(blank.x, blank.y);
  assert.match(await readout.innerText(), /无记录$/);
  assert.equal(await chart.locator('.care-chart-active').isHidden(), true);
  const beforeLeapDay = at(88);
  const leapDay = at(89);
  await page.touchscreen.tap(beforeLeapDay.x, beforeLeapDay.y);
  assert.equal(await readout.innerText(), '2月28日 · 1 次');
  const touch = await context.newCDPSession(page);
  const dispatchTouch = (type, touchPoints) => touch.send('Input.dispatchTouchEvent', { type, touchPoints });
  await dispatchTouch('touchStart', [blank]);
  await dispatchTouch('touchMove', [leapDay]);
  await dispatchTouch('touchEnd', []);
  assert.equal(await readout.innerText(), '2月29日 · 0 次');
  await page.locator('.care-breakdown summary').click();
  assert.equal(await page.locator('.care-breakdown tbody tr').count(), 90);
  const breakdown = page.locator('.care-breakdown');
  assert.deepEqual(await breakdown.locator('thead th').allTextContents(), ['日期', ...metricNames]);
  assert.match(await breakdown.innerText(), /母乳 65 mL\/天 · 未标注 40 mL\/天/);
  assert.match(await breakdown.innerText(), /亲喂实测日均 42 mL\/天 · 1 次测量\/天/);

  await page.locator('#care-day').fill('2023-01-01');
  assert.match(await stats.innerText(), /这段时间还没有记录/);
  assert.deepEqual(await stats.locator('.care-tiles strong').allTextContents(), ['—', '—', '—', '—', '—', '—']);
  assert.equal(await chart.locator('.care-chart-line').getAttribute('d'), '');
  await page.getByRole('button', { name: '返回最新', exact: true }).click();
  assert.equal(await page.locator('#care-day').inputValue(), '2024-02-29');

  await page.getByRole('button', { name: '记录', exact: true }).click();
  const savedCare = async (kind) => (await readStore()).care.filter((r) => !r.deleted && r.kind === kind);
  const calendarBefore = (await readStore()).events;
  await page.locator('#tabbar [data-tab=home]').click();
  const voice = page.getByRole('button', { name: /语音听写/ });
  await voice.waitFor();
  assert.equal(await page.locator('#remindCard + #btnVoice + #calCard').count(), 1);
  assert.equal(await page.getByText(/说一句话记事/).count(), 0);
  await voice.click();
  const conversation = page.getByRole('log', { name: '喂养记录对话' });
  const mic = page.locator('#care-voice-mic');
  const dictation = page.locator('#care-voice-text');
  const status = page.locator('#care-voice-status');
  const notice = page.locator('#care-voice-notice');
  const webMic = page.getByRole('button', { name: '网页麦克风' });
  const processText = page.getByRole('button', { name: '处理文字' });
  const startCapture = () => page.evaluate(() => window.careRecognizer.onaudiostart());
  const emitSpeech = (text, final, end = false) => page.evaluate(({ text, final, end }) => {
    const recognizer = window.careRecognizer;
    recognizer.onresult({ results: [Object.assign([{ transcript: text }], { isFinal: final })] });
    if (end) recognizer.onend();
  }, { text, final, end });
  await status.filter({ hasText: '正在打开麦克风' }).waitFor();
  await startCapture();
  await status.filter({ hasText: '正在听写' }).waitFor();
  await emitSpeech('刚才瓶喂了八十毫升', false);
  assert.equal(await page.locator('#care-voice-draft').innerText(), '刚才瓶喂了八十毫升');
  assert.equal(await conversation.getByText(/已记录/).count(), 0);
  await page.evaluate(() => window.careRecognizer.onspeechend?.());
  assert.equal(await page.evaluate(() => !!window.careRecognizer.stopped), false);
  await emitSpeech('早上8:00为了奶', true, true);
  await conversation.getByText(/母乳亲喂，还是用奶瓶喂/).waitFor();
  assert.equal(await page.evaluate(() => !!window.careRecognizer.aborted), false);
  await mic.click();
  await emitSpeech('用瓶子味的喝了30毫升', true);
  await conversation.getByText(/已记录 1 条.*08:00.*瓶喂.*30 mL/s).waitFor();
  assert.equal(await conversation.getByText(/母乳亲喂，还是用奶瓶喂/).count(), 1);
  assert.equal((await savedCare('bottle')).filter((r) => r.ml === 30).length, 1);
  await page.getByRole('button', { name: '撤销本次记录' }).click();
  assert.equal((await savedCare('bottle')).filter((r) => r.ml === 30).length, 0);
  await mic.click();
  await emitSpeech('上午八点瓶喂了一百毫升', true);
  await page.getByRole('button', { name: '取消听写' }).click();
  assert.equal(await page.evaluate(() => window.careRecognizer.aborted), true);
  assert.equal((await savedCare('bottle')).filter((r) => r.ml === 100).length, 0);

  await mic.click();
  await startCapture();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await page.waitForFunction(() => window.careRecognizer.aborted);
  await voice.click();
  await status.filter({ hasText: '正在打开麦克风' }).waitFor();
  await startCapture();
  await emitSpeech('早上8:00为了奶', true, true);
  await conversation.getByText(/母乳亲喂，还是用奶瓶喂/).waitFor();
  await page.clock.install({ time: new Date('2024-03-01T01:10:00Z') });
  await mic.click();
  await startCapture();
  await page.clock.fastForward(8100);
  await notice.filter({ hasText: '识别服务没有返回文字' }).waitFor();
  assert.equal(await dictation.isVisible(), true);
  assert.equal(await status.isVisible(), false);
  assert.equal(await page.evaluate(() => window.careRecognizer.aborted), true);
  await dictation.fill('母乳');
  await conversation.getByText(/已记录 1 条.*08:00.*母乳亲喂/s).waitFor();
  await page.getByRole('button', { name: '撤销本次记录' }).click();

  await webMic.click();
  await page.clock.fastForward(20100);
  await notice.filter({ hasText: '麦克风未开始收音' }).waitFor();
  assert.equal(await dictation.isVisible(), true);

  for (const [error, feedback] of [
    ['no-speech', '没听清'],
    ['not-allowed', '麦克风权限受限'],
    ['network', '语音识别连接失败'],
    ['audio-capture', '无法录音'],
    ['service-not-allowed', '当前打开方式无法使用语音识别服务'],
  ]) {
    await webMic.click();
    await page.evaluate((error) => window.careRecognizer.onerror({ error }), error);
    await notice.filter({ hasText: feedback }).waitFor();
    assert.equal(await dictation.isVisible(), true);
  }
  await page.evaluate(() => {
    const start = window.SpeechRecognition.prototype.start;
    window.SpeechRecognition.prototype.start = function () {
      window.SpeechRecognition.prototype.start = start;
      throw new DOMException('Denied', 'NotAllowedError');
    };
  });
  await webMic.click();
  await notice.filter({ hasText: '麦克风权限受限' }).waitFor();
  assert.equal(await dictation.isVisible(), true);
  await page.getByRole('button', { name: '打开系统键盘' }).click();
  assert.equal(await dictation.evaluate((input) => input === document.activeElement), true);
  assert.equal(await processText.isVisible(), true);
  await dictation.fill('早上八点亲喂了十二分钟');
  await dictation.fill('早上八点亲喂了十二分钟，然后刚刚拉了一次软便');
  await conversation.getByText(/已记录 2 条/).waitFor();
  assert.equal((await savedCare('nursing')).filter((r) => r.minutes === 12).length, 1);

  await page.getByRole('button', { name: '打字' }).click();
  await dictation.fill('晚点喂70毫升配方奶');
  await page.getByRole('button', { name: '发送' }).click();
  await conversation.getByText(/疑问、否定或计划/).waitFor();
  assert.equal((await savedCare('bottle')).filter((r) => r.ml === 70).length, 0);
  await page.getByRole('button', { name: '完成', exact: true }).click();

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5 });
    window.previousCareRecognizer = window.careRecognizer;
  });
  await voice.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await voice.tap();
  await page.getByRole('heading', { name: '喂养语音记录' }).waitFor({ timeout: 4000 });
  assert.equal(await page.evaluate(() => window.careRecognizer === window.previousCareRecognizer), true);
  assert.equal(await mic.isVisible(), false);
  assert.equal(await dictation.evaluate((input) => input === document.activeElement), true);
  await processText.tap();
  await notice.filter({ hasText: '还没有文字' }).waitFor();
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: window.innerHeight - 250 });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  assert.ok(await page.locator('#sheet').evaluate((sheet) => parseInt(getComputedStyle(sheet).bottom, 10) > 0));
  // Some keyboards can leave visible text without delivering an input event.
  await dictation.evaluate((input) => { input.value = '早上8:00为了三瓶奶'; });
  await processText.tap();
  await conversation.getByText(/实际喝下了多少毫升/).waitFor();
  await dictation.fill('实际喝了三十');
  await conversation.getByText(/已记录 1 条.*08:00.*30 mL/s).waitFor();
  await page.getByRole('button', { name: '撤销本次记录' }).click();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  assert.equal(await page.locator('#sheet').evaluate((sheet) => sheet.style.getPropertyValue('--care-keyboard-inset')), '');

  await page.evaluate(() => {
    window.SpeechRecognition = undefined;
    window.webkitSpeechRecognition = undefined;
  });
  await voice.click();
  assert.equal(await webMic.isVisible(), false);
  assert.equal(await dictation.isVisible(), true);
  assert.equal(await processText.isVisible(), true);
  await dictation.fill('刚才小便了');
  await conversation.getByText(/已记录 1 条.*小便/s).waitFor();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  assert.deepEqual((await readStore()).events, calendarBefore);
  await page.locator('#tabbar [data-tab=care]').click();
  await timeline.waitFor();
  assert.equal(await timeline.getByRole('button', { name: /09:10.*小便/ }).count(), 1);
  assert.equal(await timeline.getByText('12 分钟', { exact: true }).count(), 1);
  assert.equal(await voice.count(), 0);

  const importButton = page.getByRole('button', { name: '批量补录', exact: true });
  const importFile = page.locator('#care-import-file');
  const careFile = (value) => ({
    name: 'care.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)),
  });
  const importedDate = '2024-02-29';
  const records = [
    { id: 'fixture-bottle', date: importedDate, time: '08:15', kind: 'bottle', ml: 65, paper: true },
    { id: 'fixture-stool', date: importedDate, time: '12:00', kind: 'stool', paper: true },
    { id: 'fixture-dose-1', date: importedDate, time: '', kind: 'dose', name: '示例补充剂', paper: true },
    { id: 'fixture-dose-2', date: importedDate, time: '', kind: 'dose', name: '示例补充剂', paper: true },
    { id: 'fixture-night', date: '2024-03-01', time: '02:00', kind: 'bottle', ml: 55, paper: true },
  ];
  const data = { format: 'baby-record-care-v1', records };
  const before = await readStore();
  await importButton.click();
  await importFile.setInputFiles(careFile({ ...data, records: [...records, { ...records[0], id: 'bad', ml: -1 }] }));
  await page.getByRole('alert').filter({ hasText: '第 6 条' }).waitFor();
  assert.deepEqual(await readStore(), before);
  await importFile.setInputFiles(careFile(data));
  await page.getByRole('heading', { name: '核对补录记录' }).waitFor();
  assert.equal(await page.getByRole('checkbox', { name: /瓶喂.*可能重复/ }).isChecked(), false);
  await page.getByText('已选 4 / 5 条记录').waitFor();
  await page.getByText(/2024-03-01 · 02:00 · 瓶喂/).waitFor();
  assert.deepEqual(await readStore(), before);
  await page.getByRole('button', { name: '确认补录' }).click();
  assert.equal(await page.locator('#care-day').inputValue(), importedDate);
  assert.equal(await timeline.locator('details.care-paper-page').count(), 1);
  await timeline.locator('details.care-paper-page > summary').click();
  assert.equal(await timeline.getByRole('button', { name: /02:00.*55 mL/ }).count(), 0);
  await timeline.getByRole('button', { name: /时间未记.*示例补充剂/ }).first().waitFor();
  assert.equal(await timeline.getByRole('button', { name: /时间未记.*示例补充剂/ }).count(), 2);
  const after = await readStore();
  const { care: prevCare, _local: prevLocal, ...prevOther } = before;
  const { care: nextCare, _local: nextLocal, ...nextOther } = after;
  assert.deepEqual(nextOther, prevOther);
  assert.equal(nextLocal.scope, prevLocal.scope);
  assert.equal(nextLocal.parent, prevLocal.rev);
  assert.deepEqual(nextCare.slice(0, prevCare.length), prevCare);
  assert.equal(nextCare.length, prevCare.length + 4);

  await importButton.click();
  await importFile.setInputFiles(careFile(data));
  await page.getByText('已处理的 4 条已跳过。').waitFor();
  assert.equal(await page.getByRole('button', { name: '确认补录' }).isDisabled(), true);
  assert.deepEqual(await readStore(), after);
  await page.getByRole('button', { name: '取消' }).click();
  await page.locator('#care-today').click();
  assert.equal(await timeline.locator('details.care-paper-page').count(), 1);
  await timeline.locator('details.care-paper-page > summary').click();
  await timeline.getByRole('button', { name: /02:00.*55 mL/ }).waitFor();

  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.reload();
  assert.equal(await page.locator('#care-day').inputValue(), '2024-03-01');
  await timeline.getByText('维生素AD', { exact: true }).waitFor();
  await page.evaluate(async () => (await import('/js/store.js')).store.updateSettings({ memberRole: '奶奶' }));
  assert.equal(await quick('feed').count(), 0);
  assert.equal(await medicines.count(), 0);
  assert.equal(await importButton.count(), 0);
  assert.equal(await timeline.getByRole('button').count(), 0);
  await page.setViewportSize({ width: 320, height: 700 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await page.locator('#tabbar [data-tab=home]').click();
  await page.locator('#calCard').waitFor();
  assert.equal(await voice.count(), 0);
  assert.deepEqual(errors, []);

  await t.test('整张睡眠卡可点击，状态标签切换，时间可在记录明细编辑', async () => {
    const sleepContext = await browser.newContext({ timezoneId: 'Asia/Shanghai' });
    try {
      await sleepContext.addInitScript(() => {
        if (!localStorage.getItem('babyrecord.v1')) {
          localStorage.setItem('babyrecord.v1', JSON.stringify({ settings: { memberRole: '爸爸' } }));
        }
      });
      const sleepPage = await sleepContext.newPage();
      await sleepPage.clock.install({ time: new Date('2026-01-31T23:29:00+08:00') });
      await sleepPage.clock.pauseAt(new Date('2026-01-31T23:30:00+08:00'));
      await sleepPage.goto(base + '/#/care');
      const sleepCard = sleepPage.locator('.care-sleep');
      const sleepTile = sleepPage.locator('button.care-sleep');
      const sleepStatus = sleepCard.locator('.care-sleep-status');
      assert.equal(await sleepCard.locator('.care-tile-label').innerText(), '睡眠');
      assert.equal(await sleepTile.locator('button').count(), 0);
      assert.equal(await sleepStatus.innerText(), '活跃中');
      assert.equal(await sleepCard.locator('.care-sleep-elapsed').innerText(), '—');
      const saveSleep = () => sleepPage.locator('#care-form').getByRole('button', { name: '保存' }).click();
      assert.equal(await sleepTile.isEnabled(), true);
      await sleepTile.click();
      assert.equal(await sleepPage.locator('#care-form input').count(), 2);
      assert.equal(await sleepPage.locator('#care-date').inputValue(), '2026-01-31');
      assert.equal(await sleepPage.locator('#care-time').inputValue(), '23:30');
      await sleepPage.locator('#care-time').fill('23:25');
      await saveSleep();
      assert.equal(await sleepStatus.innerText(), '睡眠中');
      assert.equal(await sleepCard.locator('.care-tile-label').innerText(), '睡眠');
      assert.equal(await sleepCard.locator('.care-sleep-elapsed').innerText(), '5 分');
      assert.match(await sleepCard.innerText(), /今日累计睡眠 5分/);
      await sleepPage.clock.fastForward(60_000);
      assert.equal(await sleepCard.locator('.care-sleep-elapsed').innerText(), '6 分');
      await sleepPage.clock.fastForward(59 * 60 * 1000);
      await sleepPage.reload();
      assert.equal(await sleepStatus.innerText(), '睡眠中');
      await sleepTile.click();
      assert.equal(await sleepPage.locator('#care-form input').count(), 2);
      assert.equal(await sleepPage.locator('#care-time').count(), 0);
      assert.equal(await sleepPage.locator('#care-endDate').inputValue(), '2026-02-01');
      assert.equal(await sleepPage.locator('#care-endTime').inputValue(), '00:30');
      await sleepPage.locator('#care-endTime').fill('00:31');
      await saveSleep();
      await sleepPage.getByRole('alert').filter({ hasText: '醒来时间不能在未来' }).waitFor();
      await sleepPage.locator('#care-endTime').fill('00:25');
      await saveSleep();
      assert.equal(await sleepTile.isEnabled(), true);
      assert.equal(await sleepStatus.innerText(), '活跃中');
      assert.equal(await sleepCard.locator('.care-sleep-elapsed').innerText(), '5 分');
      assert.match(await sleepCard.innerText(), /今日累计睡眠 25分/);

      const row = sleepPage.locator('.care-timeline').getByRole('button', { name: /续睡.*睡眠.*00:25/ });
      await row.click();
      await sleepPage.locator('#care-time').fill('23:20');
      await sleepPage.locator('#care-endTime').fill('00:20');
      await saveSleep();
      assert.equal(await sleepPage.locator('#care-day').inputValue(), '2026-01-31');
      assert.equal(await sleepCard.locator('.care-sleep-total').innerText(), '40 分');
      assert.match(await sleepCard.innerText(), /当日累计睡眠/);

      assert.equal(await sleepTile.count(), 0);
      assert.equal(await sleepStatus.count(), 0);
      assert.equal(await sleepCard.locator('.care-sleep-elapsed').count(), 0);
      assert.equal(await sleepPage.getByRole('button', { name: '补记睡眠', exact: true }).count(), 0);
      await sleepPage.getByRole('button', { name: '后一天' }).click();
      assert.match(await sleepCard.innerText(), /今日累计睡眠 20分/);
      assert.equal(await sleepCard.locator('.care-sleep-elapsed').innerText(), '10 分');
      await sleepTile.click();
      assert.equal(await sleepPage.locator('#care-time').inputValue(), '00:30');
      await sleepPage.locator('#care-time').fill('00:26');
      await saveSleep();
      await sleepTile.click();
      assert.equal(await sleepPage.locator('#care-time').count(), 0);
      assert.equal(await sleepPage.locator('#care-endTime').inputValue(), '00:30');
      await saveSleep();
      assert.match(await sleepCard.innerText(), /今日累计睡眠 24分/);

      await sleepPage.setViewportSize({ width: 320, height: 700 });
      await sleepPage.evaluate(async () => {
        const { store } = await import('/js/store.js');
        store.addCare(['nursing', 'stool', 'urine'].map((kind) => ({ kind, date: '2026-01-31', time: '00:31' })));
      });
      await acknowledgeDiaper(sleepPage);
      const labels = sleepPage.locator('.care-quick-elapsed');
      assert.deepEqual(await labels.allTextContents(), ['23 小时 59 分', '23 小时 59 分', '23 小时 59 分']);
      assert.ok(await labels.evaluateAll((nodes) => nodes.every((node) =>
        getComputedStyle(node).whiteSpace === 'nowrap' && node.scrollWidth <= node.clientWidth)));
      assert.ok(await sleepTile.locator('.care-tile-top').evaluate((node) => node.scrollWidth <= node.clientWidth));
      const medicineButtons = sleepPage.locator('.care-medicine-actions .care-med-tile');
      assert.equal(await medicineButtons.count(), 3);
      assert.ok(await medicineButtons.evaluateAll((buttons) => buttons.every((button) => {
        const style = getComputedStyle(button);
        return button.getBoundingClientRect().top === buttons[0].getBoundingClientRect().top && style.whiteSpace === 'nowrap'
          && button.scrollWidth <= button.clientWidth;
      })));
      assert.equal(await sleepPage.evaluate(() => document.documentElement.scrollWidth), 320);

      await sleepPage.getByRole('button', { name: '统计', exact: true }).click();
      const averageCards = sleepPage.locator('.care-stat-tile');
      assert.equal(await averageCards.filter({ hasText: '睡眠' }).locator('strong').innerText(), '40 分');
      const gridPositions = await averageCards.evaluateAll((cards) =>
        cards.map((card) => ({ x: card.offsetLeft, y: card.offsetTop })));
      for (let i = 0; i < 6; i += 2) {
        assert.equal(gridPositions[i].y, gridPositions[i + 1].y);
        assert.ok(gridPositions[i].x < gridPositions[i + 1].x);
        if (i > 0) assert.ok(gridPositions[i].y > gridPositions[i - 2].y);
      }
      await sleepPage.getByRole('button', { name: '睡眠', exact: true }).click();
      assert.match(await sleepPage.locator('#care-chart-readout').innerText(), /1月31日 · 40 分钟/);
    } finally {
      await sleepContext.close();
    }
  });

  await t.test('K1 批量改到周四，K1 和洗澡按日程启用并只完成对应事项', async () => {
    const k1Context = await browser.newContext({ timezoneId: 'Asia/Shanghai', viewport: { width: 390, height: 844 } });
    try {
      await k1Context.addInitScript(() => {
        localStorage.setItem('babyrecord.appearance.v1', JSON.stringify({ mode: 'light', start: '20:00', end: '07:00' }));
        if (localStorage.getItem('babyrecord.v1')) return;
        const dose = (id, date, n, extra = {}) => ({
          id, date, time: '09:30', title: '维生素K1 第' + n + '次', category: 'other', scheduleId: 'vitk:' + n,
          createdAt: 1, updatedAt: 1, ...extra,
        });
        const nextAlarm = {
          alarmAdded: true, alarmTagged: true,
          alarmSig: Date.parse('2026-12-08T09:30:00+08:00') + '|维生素K1 第9次',
          reminders: [{ id: 'r9', kind: 'abs', at: '2026-12-08T09:30' }],
        };
        localStorage.setItem('babyrecord.v1', JSON.stringify({
          events: [
            dose('overdue7', '2026-11-17', 6),
            dose('done7', '2026-11-24', 7, { done: true }),
            dose('k1week8', '2026-12-01', 8),
            dose('k1week9', '2026-12-08', 9, nextAlarm),
            { id: 'buy', date: '2026-12-03', time: '09:30', title: '购买维生素K1', category: 'other', updatedAt: 1 },
            { id: 'bath', date: '2026-12-02', time: '21:00', title: '朝朝洗澡', category: 'other', updatedAt: 1 },
          ],
          meds: [{ id: 'k1course', name: '维生素K1', series: 'vitk', updatedAt: 1 }],
          settings: { memberRole: '爸爸' },
        }));
      });
      const k1Page = await k1Context.newPage();
      await k1Page.clock.setFixedTime(new Date('2026-12-02T09:10:00+08:00'));
      await k1Page.goto(base + '/#/care');
      const k1Tile = k1Page.locator('.care-medicine').getByRole('button', { name: '维生素K1', exact: true });
      const bathTile = k1Page.locator('.care-medicine').getByRole('button', { name: '朝朝洗澡', exact: true });
      assert.equal(await k1Tile.count(), 0);
      assert.equal(await bathTile.isDisabled(), true);
      await k1Page.locator('#care-k1-thursday').click();
      assert.match(await k1Page.locator('#sheet').innerText(), /12月1日 周二\s+→\s+12月3日 周四/);
      assert.match(await k1Page.locator('#sheet').innerText(), /12月8日 周二\s+→\s+12月10日 周四/);
      await k1Page.locator('#care-k1-confirm').click();
      assert.match(await k1Page.locator('#sheet').innerText(), /2026-12-08 周二 09:30/);
      assert.match(await k1Page.locator('#sheet').innerText(), /2026-12-10 周四 09:30/);
      await k1Page.locator('#al-close').click();
      const read = () => k1Page.evaluate(() => JSON.parse(localStorage.getItem('babyrecord.v1')));
      const current = (state, id) => state.events.find((event) => event.id === id);
      const shifted = await read();
      assert.equal(current(shifted, 'overdue7').date, '2026-11-17');
      assert.equal(current(shifted, 'done7').date, '2026-11-24');
      assert.equal(current(shifted, 'k1week8').date, '2026-12-03');
      assert.equal(current(shifted, 'k1week9').date, '2026-12-10');
      assert.equal(current(shifted, 'k1week9').scheduleId, 'vitk:9');
      assert.deepEqual(current(shifted, 'k1week9').reminders, [{ id: 'r9', kind: 'abs', at: '2026-12-10T09:30' }]);
      assert.equal(current(shifted, 'k1week9').alarmTagged, true);
      assert.equal(shifted.care.length, 0);
      assert.equal(await k1Page.locator('#care-k1-thursday').count(), 0);
      await k1Page.getByRole('button', { name: '前一天' }).click();
      assert.equal(await k1Tile.count(), 0);

      await k1Page.clock.setFixedTime(new Date('2026-12-03T06:30:00+08:00'));
      await k1Page.reload();
      assert.equal(await k1Page.locator('#care-day').inputValue(), '2026-12-03');
      assert.equal(await k1Tile.isEnabled(), true);
      assert.equal(await tileBackground(k1Tile), 'rgb(255, 243, 205)');
      assert.equal(await tileBackground(bathTile), await tileBackground(k1Tile));
      assert.match(await bathTile.innerText(), /21:00/);
      await k1Page.evaluate(async () => {
        const { store } = await import('/js/store.js');
        store.upsertEvent({ ...store.getEvent('bath'), time: '20:30' });
      });
      assert.match(await bathTile.innerText(), /20:30/);
      await bathTile.click();
      assert.match(await k1Page.locator('#toast').innerText(), /下次 12月6日/);
      assert.equal(current(await read(), 'bath').done, true);
      assert.match(await bathTile.innerText(), /已完成/);
      assert.equal(await tileBackground(bathTile), 'rgb(228, 244, 235)');
      await k1Tile.click();
      assert.equal(await k1Page.locator('#care-date').inputValue(), '2026-12-03');
      assert.equal(await k1Page.locator('#care-date').getAttribute('readonly'), '');
      assert.equal(await k1Page.locator('#care-time').inputValue(), '06:30');
      const save = () => k1Page.locator('#care-form').getByRole('button', { name: '保存', exact: true }).click();
      await k1Page.evaluate(() => {
        const setItem = Storage.prototype.setItem;
        window.restoreStorage = () => { Storage.prototype.setItem = setItem; };
        Storage.prototype.setItem = function (key, value) {
          if (key === 'babyrecord.v1') throw new Error('测试写入失败');
          return setItem.call(this, key, value);
        };
      });
      await save();
      await k1Page.getByRole('alert').filter({ hasText: '本机保存失败' }).waitFor();
      assert.equal(current(await read(), 'k1week8').done, false);
      assert.equal((await read()).care.length, 0);
      await k1Page.evaluate(() => window.restoreStorage());
      await save();
      await k1Page.locator('#care-form').waitFor({ state: 'detached' });
      const saved = await read();
      assert.equal(current(saved, 'k1week8').done, true);
      assert.equal(current(saved, 'k1week9').done, false);
      assert.equal(current(saved, 'buy').done, false);
      assert.equal(saved.care.length, 1);
      assert.equal(saved.care[0].doseEventId, 'k1week8');
      assert.equal(saved.care[0].date, '2026-12-03');
      assert.equal(saved.care[0].time, '06:30');
      assert.match(await k1Tile.innerText(), /06:30 已服/);
      assert.equal(await k1Tile.isEnabled(), true);
      await k1Tile.click();
      assert.equal(await k1Page.locator('#care-time').inputValue(), '06:30');
      assert.equal(await k1Page.locator('#care-delete').isVisible(), true);
      await k1Page.locator('#care-cancel').click();
      assert.equal(await tileBackground(k1Tile), 'rgb(228, 244, 235)');
      assert.equal(await k1Page.locator('.care-timeline li').filter({ hasText: '维生素K1' }).count(), 1);
      await k1Page.locator('#tabbar [data-tab="home"]').click();
      await k1Page.locator('#doneFold').click();
      assert.equal(await k1Page.locator('#doneFoldBody [data-id="k1week8"]').isVisible(), true);
      assert.equal(await k1Page.locator('#doneFoldBody [data-id="k1week9"]').count(), 0);
      await k1Page.locator('#tabbar [data-tab="care"]').click();
      await k1Page.locator('#care-undo').click();
      const undone = await read();
      assert.equal(undone.care[0].deleted, true);
      assert.equal(current(undone, 'k1week8').done, false);
      assert.equal(await k1Tile.isEnabled(), true);

      await k1Tile.click();
      await k1Page.evaluate(async () => {
        const { store } = await import('/js/store.js');
        store.upsertEvent({ ...store.getEvent('k1week8'), date: '2026-12-04' });
      });
      await save();
      await k1Page.getByRole('alert').filter({ hasText: '维生素K1的日程或记录已更新' }).waitFor();
      assert.equal(current(await read(), 'k1week8').done, false);
      assert.equal((await read()).care.every((record) => record.deleted), true);
      await k1Page.locator('#care-cancel').click();
      assert.equal(await k1Tile.count(), 0);
      assert.match(await k1Page.locator('[data-plan-id="k1week8"]').innerText(), /明天/);
      await k1Page.evaluate(async () => {
        const { store } = await import('/js/store.js');
        store.upsertEvent({ ...store.getEvent('bath'), date: '2026-12-04' });
      });
      assert.equal(await bathTile.isDisabled(), true);
      assert.equal(await tileBackground(bathTile), 'rgb(242, 244, 243)');
    } finally {
      await k1Context.close();
    }
  });

  await t.test('报告奶量与近 7 天统计一致，其余评估周五零点换周且离线可用', async () => {
    const weeklyContext = await browser.newContext({
      viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true, timezoneId: 'Asia/Shanghai',
    });
    try {
      await weeklyContext.addInitScript(() => {
        if (localStorage.getItem('babyrecord.v1')) return;
        localStorage.setItem('babyrecord.v1', JSON.stringify({
          settings: { memberRole: '爸爸', babyName: '示例宝宝', babyBirthday: '2026-09-17', babySex: 'female' },
          growth: [{ id: 'g-1', date: '2026-12-01', weight: 5.53, height: 57.2, updatedAt: 1 }],
          care: [
            { id: 'old-week', kind: 'bottle', date: '2026-11-26', time: '09:00', ml: 260, updatedAt: 1 },
            { id: 'recent-bottle', kind: 'bottle', date: '2026-12-02', time: '09:00', ml: 360, updatedAt: 1 },
            { id: 'night-bottle', kind: 'bottle', date: '2026-12-03', time: '23:58', ml: 110, updatedAt: 1 },
            { id: 'new-week', kind: 'bottle', date: '2026-12-04', time: '00:00', ml: 400, updatedAt: 1 },
          ],
        }));
      });
      const weekly = await weeklyContext.newPage();
      await weekly.clock.install({ time: new Date('2026-12-03T23:57:00+08:00') });
      await weekly.clock.pauseAt(new Date('2026-12-03T23:59:00+08:00'));
      await weekly.goto(base + '/#/care');
      await weekly.getByRole('button', { name: '统计', exact: true }).click();
      const analysis = weekly.locator('.care-trend-card + .care-analysis');
      const milk = analysis.locator('.care-assessment').first();
      const statsMilk = weekly.locator('.care-average-tiles [data-care-metric="bottleMl"] .care-tile-value');
      assert.match(await analysis.innerText(), /11月26日 · 下次 12月4日 00:00/);
      assert.equal(await statsMilk.innerText(), '310 mL/天');
      assert.match(await milk.innerText(), /近 7 天 · 2026年11月26日—12月2日/);
      assert.match(await milk.innerText(), /瓶喂日均 310 mL\/天（2 天）/);
      await weekly.clock.fastForward(60_000);
      const text = await analysis.innerText();
      assert.match(text, /12月3日 · 下次 12月11日 00:00/);
      assert.equal(await statsMilk.innerText(), '235 mL/天');
      assert.match(text, /瓶喂日均 235 mL\/天（2 天）/);
      assert.match(text, /健康评估报告/);
      assert.match(text, /120 mL\/次/);
      assert.doesNotMatch(text, /400 mL/);
      assert.match(text, /57\.2 cm.*实测/);
      assert.match(text, /女宝/);
      assert.match(text, /4.3–6.7 kg/);
      assert.equal(await analysis.locator('.care-assessment').count(), 4);
      const sources = analysis.locator('.care-assessment-sources').nth(2);
      await sources.locator('summary').click();
      await sources.getByRole('link', { name: /7岁以下儿童生长标准/ }).waitFor();
      await sources.locator('summary').click();
      await weekly.getByRole('button', { name: '前一天' }).click();
      assert.equal(await statsMilk.innerText(), '310 mL/天');
      const historicalAssessment = await analysis.innerText();
      assert.match(historicalAssessment, /瓶喂日均 310 mL\/天（2 天）/);
      assert.match(historicalAssessment, /12月3日 · 下次 12月11日 00:00/);
      await weekly.getByRole('button', { name: '30天' }).click();
      assert.equal(await analysis.innerText(), historicalAssessment);
      assert.equal(await weekly.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await weekly.evaluate(async () => { await navigator.serviceWorker.ready; });
      await weekly.waitForFunction(() => !!navigator.serviceWorker.controller);
      await weeklyContext.setOffline(true);
      await weekly.reload();
      await weekly.getByRole('button', { name: '统计', exact: true }).click();
      assert.equal(await analysis.innerText(), text);
    } finally {
      await weeklyContext.close();
    }
  });

  await t.test('小便满三小时提醒，确认后半小时再提醒，重新记录则重置', async () => {
    const diaperContext = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, timezoneId: 'Asia/Shanghai',
    });
    try {
      await diaperContext.addInitScript(() => {
        if (localStorage.getItem('babyrecord.v1')) return;
        localStorage.setItem('babyrecord.v1', JSON.stringify({
          settings: { memberRole: '爸爸' },
          care: [{ id: 'first-urine', kind: 'urine', date: '2026-12-07', time: '09:00', updatedAt: 1 }],
        }));
      });
      const diaper = await diaperContext.newPage();
      await diaper.clock.install({ time: new Date('2026-12-07T11:58:00+08:00') });
      await diaper.clock.pauseAt(new Date('2026-12-07T11:59:59+08:00'));
      await diaper.goto(base + '/#/care');
      const reminder = diaperReminder(diaper);
      assert.equal(await reminder.isVisible(), false);
      await diaper.getByRole('button', { name: '统计', exact: true }).click();
      await diaper.clock.runFor(1000);
      assert.equal(await reminder.isVisible(), false);
      await diaper.getByRole('button', { name: '记录', exact: true }).click();
      await reminder.waitFor();
      assert.equal(await reminder.evaluate((panel) => getComputedStyle(panel).animationName), 'care-nursing-pop');
      await acknowledgeDiaper(diaper);

      await diaper.clock.fastForward(30 * 60 * 1000 - 1000);
      assert.equal(await reminder.isVisible(), false);
      await diaper.reload();
      await diaper.locator('.care-quick-grid').waitFor();
      assert.equal(await reminder.isVisible(), false);
      await diaper.clock.runFor(1000);
      await acknowledgeDiaper(diaper);

      await diaper.getByRole('button', { name: '大便', exact: true }).click();
      await diaper.clock.fastForward(30 * 60 * 1000);
      assert.equal(await reminder.isVisible(), false);
      assert.equal(await diaper.locator('#care-form').isVisible(), true);
      await diaper.locator('#care-cancel').click();
      await diaper.clock.runFor(1000);
      await acknowledgeDiaper(diaper);
      await diaper.getByRole('button', { name: '小便', exact: true }).click();
      await diaper.getByRole('button', { name: '确认记录', exact: true }).click();
      assert.equal(await diaper.locator('[data-care-kind="urine"] .care-quick-elapsed').innerText(), '0 分');
      await diaper.clock.fastForward((3 * 60 * 60 - 2) * 1000);
      assert.equal(await reminder.isVisible(), false);
      await diaper.clock.runFor(1000);
      await reminder.waitFor();
      await diaper.evaluate(async () => {
        const { store } = await import('/js/store.js');
        store.addCare([{ kind: 'urine', date: '2026-12-07', time: '16:00' }]);
      });
      await reminder.waitFor({ state: 'hidden' });
    } finally {
      await diaperContext.close();
    }
  });

  await t.test('自然日统计、同一顿混合喂养、快捷奶量和夜间模式', async () => {
    const nightContext = await browser.newContext({ timezoneId: 'Asia/Shanghai' });
    try {
      await nightContext.addInitScript(() => {
        if (localStorage.getItem('babyrecord.v1')) return;
        const care = [
          ['nursing', '00:40'], ['bottle', '02:15', 45], ['nursing', '04:25'],
          ['nursing', '05:50'], ['bottle', '05:50', 65],
        ].map(([kind, time, ml], i) => ({ id: 'night-' + i, date: '2026-02-01', kind, time, ml, updatedAt: i + 1 }));
        care.push(
          { id: 'night-stool', kind: 'stool', date: '2026-02-01', time: '03:00', updatedAt: 6 },
          { id: 'night-urine', kind: 'urine', date: '2026-02-01', time: '03:00', updatedAt: 7 },
          { id: 'night-dose', kind: 'dose', date: '2026-02-01', time: '03:00', name: '示例补充剂', updatedAt: 8 },
        );
        localStorage.setItem('babyrecord.v1', JSON.stringify({ settings: { memberRole: '爸爸' }, care }));
      });
      const night = await nightContext.newPage();
      await night.clock.install({ time: new Date('2026-02-01T06:10:00+08:00') });
      await night.clock.pauseAt(new Date('2026-02-01T06:11:00+08:00'));
      await night.goto(base + '/#/care');
      const nightDay = night.locator('#care-day');
      const nightLog = night.locator('.care-timeline');
      await night.getByRole('heading', { name: '今天汇总', exact: true }).waitFor();
      await acknowledgeDiaper(night);
      assert.equal(await nightDay.inputValue(), '2026-02-01');
      assert.equal(await nightDay.getAttribute('max'), '2026-02-01');
      assert.equal(await night.getByRole('button', { name: '后一天' }).isDisabled(), true);
      assert.match(await night.locator('.care-tiles').innerText(), /3 次\s+母乳.*110 mL/s);
      assert.doesNotMatch(await night.locator('.care-tiles').innerText(), /瓶喂\s+2 次/);
      assert.deepEqual(await night.locator('.care-day-totals strong').allTextContents(), ['3 次', '110 mL', '1 次', '1 次', '1 次']);
      assert.equal(await nightLog.getByRole('button', { name: /次日/ }).count(), 0);
      assert.match(await night.locator('[data-care-kind="feed"]').innerText(), /05:50 · 亲喂＋瓶喂65mL/);
      for (const [kind, count] of Object.entries({ nursing: 3, bottle: 2, stool: 1, urine: 1, dose: 1 })) {
        const filter = night.locator('[data-care-filter="' + kind + '"]');
        await filter.click();
        assert.equal(await nightLog.locator('[data-care-id]').count(), count);
        await filter.click();
        assert.equal(await nightLog.locator('[data-care-id]').count(), 8);
      }
      const appearance = () => night.locator('html').getAttribute('data-theme');
      assert.equal(await appearance(), 'dark');
      await night.locator('[data-theme-toggle]').click();
      assert.equal(await appearance(), 'light');
      await night.locator('[data-theme-toggle]').click();
      assert.equal(await appearance(), 'dark');

      await night.locator('[data-care-kind="feed"]').click();
      assert.equal(await night.locator('#care-date').inputValue(), '2026-02-01');
      assert.equal(await night.locator('#care-time').inputValue(), '06:11');
      await night.getByRole('checkbox', { name: '母乳', exact: true }).check();
      await night.getByRole('button', { name: '保存', exact: true }).click();
      assert.equal(await nightDay.inputValue(), '2026-02-01');
      await nightLog.getByRole('button', { name: /06:11.*母乳亲喂/ }).waitFor();
      await acknowledgeNursing(night);
      await night.getByRole('button', { name: '撤销刚才记录' }).click();

      await night.getByRole('button', { name: '统计', exact: true }).click();
      assert.equal(await nightDay.inputValue(), '2026-01-31');
      await night.clock.fastForward(109 * 60 * 1000);
      assert.equal(await appearance(), 'light');
      assert.equal(await nightDay.inputValue(), '2026-01-31');
      assert.equal(await nightDay.getAttribute('max'), '2026-01-31');

      await night.getByRole('button', { name: '记录', exact: true }).click();
      await acknowledgeDiaper(night);
      assert.equal(await nightDay.inputValue(), '2026-02-01');
      assert.equal(await nightLog.getByRole('button', { name: /次日/ }).count(), 0);

      await night.locator('[data-care-kind="feed"]').click();
      await night.getByRole('checkbox', { name: '瓶喂', exact: true }).check();
      for (const ml of [30,60,70,90]) {
        await night.locator('[data-care-ml="' + ml + '"]').click();
        assert.equal(await night.locator('#care-ml').inputValue(), String(ml));
      }
      await night.getByRole('checkbox', { name: '瓶喂', exact: true }).uncheck();
      assert.equal(await night.locator('#care-time').inputValue(), '08:00');
      await night.getByRole('checkbox', { name: '母乳', exact: true }).check();
      await night.getByRole('button', { name: '保存', exact: true }).click();
      assert.equal(await nightDay.inputValue(), '2026-02-01');
      await nightLog.getByRole('button', { name: /08:00.*母乳亲喂/ }).waitFor();
      await acknowledgeNursing(night);
      const saved = await night.evaluate(() => localStorage.getItem('babyrecord.v1'));
      assert.deepEqual(await night.locator('.care-day-totals strong').allTextContents(), ['4 次', '110 mL', '1 次', '1 次', '1 次']);
      await night.getByRole('button', { name: '前一天' }).click();
      assert.equal(await nightDay.inputValue(), '2026-01-31');
      const historyTiles = night.locator('.care-quick-grid [data-care-kind] .care-tile-value');
      assert.deepEqual(await historyTiles.allTextContents(), ['—', '—', '—']);
      assert.equal(await night.locator('.care-quick-grid').getByText('当天无记录').count(), 3);
      await night.getByRole('button', { name: '回到今天', exact: true }).click();
      assert.equal(await night.locator('[data-care-kind="feed"] .care-quick-elapsed').innerText(), '0 分');
      assert.equal(await night.evaluate(() => localStorage.getItem('babyrecord.v1')), saved);

      await night.locator('[data-care-kind="feed"]').click();
      await night.locator('#care-time').fill('03:00');
      assert.equal(await night.locator('#care-date').inputValue(), '2026-02-01');
      assert.equal(await night.locator('#care-cycle-preview').isHidden(), true);
      await night.getByRole('checkbox', { name: '母乳', exact: true }).check();
      await night.getByRole('button', { name: '保存', exact: true }).click();
      assert.equal(await nightDay.inputValue(), '2026-02-01');
      await nightLog.getByRole('button', { name: /03:00.*母乳亲喂/ }).waitFor();
      await acknowledgeNursing(night);

      await night.getByRole('button', { name: '前一天' }).click();
      await night.locator('[data-care-kind="feed"]').click();
      assert.equal(await night.locator('#care-date').inputValue(), '2026-01-31');
      await night.locator('#care-time').fill('03:15');
      assert.equal(await night.locator('#care-date').inputValue(), '2026-01-31');
      await night.getByRole('checkbox', { name: '母乳', exact: true }).check();
      await night.getByRole('button', { name: '保存', exact: true }).click();
      await nightLog.getByRole('button', { name: /03:15.*母乳亲喂/ }).waitFor();
      await acknowledgeNursing(night);

      await night.getByRole('button', { name: '统计', exact: true }).click();
      assert.equal(await nightDay.inputValue(), '2026-01-31');
      assert.equal(await night.getByRole('rowheader', { name: '2月1日', exact: true }).count(), 0);
      await night.clock.fastForward(24 * 60 * 60 * 1000);
      assert.equal(await nightDay.inputValue(), '2026-02-01');
      await night.locator('.care-breakdown summary').click();
      const nextCycle = night.getByRole('row').filter({ has: night.getByRole('rowheader', { name: '2月1日', exact: true }) });
      assert.deepEqual(await nextCycle.getByRole('cell').allTextContents(), ['5', '110 mL', '1', '1', '—', '1']);
    } finally {
      await nightContext.close();
    }
  });
});
