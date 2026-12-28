import assert from 'node:assert/strict';
import { event, knownDefects, now, paired, syncNow } from '../support/defect-lab.mjs';

// reproCommand: node test/known-defects/ui.mjs
const defect = knownDefects(import.meta.url);

// P0-07 · showAlarm 直接 setDone 绕过 canEditEvents，A2 要求长辈只读。
await defect({
  id: 'P0-07',
  source: 'site/js/roles.js canEditEvents → site/js/views/alarm.js showAlarm → site/js/store.js setDone',
  currentDefect: '长辈在首页没有编辑和完成按钮，却能在全屏提醒把体检标为完成。',
  expectedSafeBehavior: 'A2：长辈在全屏提醒也不能修改日程完成状态。',
}, async ({ device }) => {
  const page = await device();
  const initial = await page.evaluate(async () => {
    const roles = await import('/js/roles.js');
    const { renderHome } = await import('/js/views/home.js');
    roles.setRole('奶奶');
    store.updateSettings({ sound: false });
    const item = store.upsertEvent({ ...fixture, title: '合成体检', category: 'checkup',
      reminders: [{ id: 'due', kind: 'preset', preset: 'm0' }] });
    renderHome(document.querySelector('#view'));
    return [roles.getRole(), roles.canEditEvents(), item.done];
  });
  assert.deepEqual(initial, ['奶奶', false, false]);
  assert.match(await page.locator('#dayCard').innerText(), /合成体检/);
  assert.equal(await page.locator('#dayCard [data-act="edit"], #dayCard [data-act="done"], #remindCard [data-done]').count(), 0);
  await page.evaluate(async () => {
    const { checkDueAlarms } = await import('/js/views/alarm.js');
    const original = store.setDone;
    window.doneCalls = [];
    store.setDone = function (...args) {
      doneCalls.push(args);
      return original.apply(this, args);
    };
    checkDueAlarms();
  });
  assert.equal(await page.locator('#alarm .a-title').innerText(), '合成体检');
  await page.locator('#aDone').click();
  const result = await page.evaluate(() => ({
    calls: doneCalls, persisted: disk().events.find(e => e.id === fixture.id).done,
    fired: disk().fired[fixture.id + ':due:' + Date.now()],
  }));
  assert.deepEqual(result, { calls: [[event.id, true, event.id + ':due:' + now]], persisted: true, fired: now });
  return { role: initial[0], ...result };
});

// P1-01 · openEditor 保存陈旧副本覆盖改期，应校验版本或保留未编辑的远端字段。
await defect({
  id: 'P1-01',
  source: 'site/js/views/editor.js openEditor / saveEvent → site/js/store.js upsertEvent',
  currentDefect: '编辑窗打开后另一设备改期，旧窗口只改标题保存仍把日期改回原值并同步。',
  expectedSafeBehavior: '保存时检查打开时的版本，保留较新改期或提示冲突并阻止覆盖。',
}, async ({ device }) => {
  const [editor, remote] = await paired(device);
  await editor.evaluate(async () => {
    const { openEditor } = await import('/js/views/editor.js');
    openEditor({ id: fixture.id });
  });
  assert.equal(await editor.locator('#f-date').inputValue(), event.date);
  const moved = '2027-01-22';
  await remote.clock.setFixedTime(now + 1000);
  await remote.evaluate(date => store.upsertEvent({ ...store.getEvent(fixture.id), date }), moved);
  await syncNow(remote);
  await editor.clock.setFixedTime(now + 2000);
  await syncNow(editor);
  const read = page => page.evaluate(() => {
    const { date, title, updatedAt } = store.getEvent(fixture.id);
    return { date, title, updatedAt };
  });
  const before = await read(editor);
  assert.deepEqual(before, { date: moved, title: event.title, updatedAt: now + 1000 });
  assert.equal(await editor.locator('#f-date').inputValue(), event.date);
  await editor.locator('#f-title').fill('整理新书架');
  await editor.locator('#f-save').click();
  assert.equal(await editor.locator('#toast').textContent(), '已保存修改');
  const saved = await read(editor);
  assert.deepEqual(saved, { date: event.date, title: '整理新书架', updatedAt: now + 2000 });
  await syncNow(editor);
  await syncNow(remote);
  assert.deepEqual(await read(remote), saved);
  return { remoteDate: before.date, savedDate: saved.date, syncedBack: true };
});

// P1-09 · renderReminderCard 和 careSchedule 漏掉普通逾期，A3 还要求照护预告明日。
await defect({
  id: 'P1-09',
  source: 'site/js/views/home.js renderReminderCard / site/js/views/care-schedule.js careSchedule',
  currentDefect: '首页近期提醒只列今天和明天，照护今日事项只列今天，两处都缺昨天的待确认项。',
  expectedSafeBehavior: 'A3：两处预告明日普通日程，逾期未完成项持续显示原约日期并待确认。',
}, async ({ device }) => {
  const page = await device();
  const entries = await page.evaluate(async () => {
    const { renderHome } = await import('/js/views/home.js');
    const { addDays, todayStr } = await import('/js/dates.js');
    const entries = ['昨天整理', '今天整理', '明天整理'].map((title, i) =>
      store.upsertEvent({ ...fixture, id: 'day-' + i, title, date: addDays(todayStr(), i - 1) }));
    renderHome(document.querySelector('#view'));
    return entries.map(e => [e.date, e.category, e.done]);
  });
  assert.deepEqual(entries, ['2027-01-14', event.date, '2027-01-16'].map(day => [day, 'other', false]));
  const home = await page.locator('#remindCard .rtitle').allInnerTexts();
  assert.deepEqual(home, ['今天整理', '明天整理']);
  assert.doesNotMatch(await page.locator('#remindCard').innerText(), /昨天整理/);
  await page.evaluate(async () => {
    const { renderCare } = await import('/js/views/care.js');
    renderCare(document.querySelector('#view'));
  });
  const card = page.locator('.care-medicine');
  assert.match(await card.innerText(), /今日事项/);
  const care = await card.locator('.care-plan-copy strong').allInnerTexts();
  assert.deepEqual(care, ['今天整理']);
  assert.doesNotMatch(await card.innerText(), /昨天整理|明天整理/);
  assert.equal(await page.evaluate(() => store.events().filter(e => !e.done).length), 3);
  return { home, care };
});
