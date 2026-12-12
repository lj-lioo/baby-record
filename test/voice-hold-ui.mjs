import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mobileVoice } from './support/voice-harness.mjs';

test('日程的网页麦克风可连续听写、撤销，权限受限时切换到键盘', async (t) => {
  const { page, state } = await mobileVoice(t);
  const events = (await state()).events;
  const readings = async () => (await state()).care.filter((r) => !r.deleted);
  await page.locator('#tabbar [data-tab=home]').tap();
  await page.locator('#calCard .days').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.visualViewport.width + 1));
  await page.locator('#btnVoice').tap();
  const mic = page.locator('#care-voice-mic');
  for (let i = 0; i < 5; i++) {
    if (i) await mic.tap();
    await page.locator('#care-voice-status').filter({ hasText: '正在听写' }).waitFor();
    await page.evaluate((text) => {
      const rec = window.recognizer;
      rec.onresult({ results: [Object.assign([{ transcript: text }], { isFinal: true })] });
      rec.onend();
    }, '早上8点' + (i + 1) + '分瓶喂了三十毫升');
    assert.equal((await readings()).length, i + 1);
  }
  await page.locator('#care-voice-undo').tap();
  assert.equal((await readings()).length, 4);
  await mic.tap();
  await page.evaluate(() => window.recognizer.onerror({ error: 'not-allowed' }));
  assert.match(await page.locator('#care-voice-notice').innerText(), /麦克风权限受限/);
  assert.ok(await page.locator('#care-voice-text').isVisible());
  await page.locator('#care-voice-web').tap();
  await page.locator('#care-voice-close').tap();
  await page.locator('#care-voice-thread').waitFor({ state: 'detached' });
  assert.ok(await page.evaluate(() => window.recognizer.aborted));
  assert.equal((await readings()).length, 4);
  assert.deepEqual((await state()).events, events);
});
