import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atLocal, todayStr } from '../site/js/dates.js';
import { isBath } from '../site/js/bath.js';

const memory = new Map();
globalThis.localStorage = {
  getItem: (key) => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, value),
  removeItem: (key) => memory.delete(key),
};
globalThis.window = { addEventListener() {} };
const { store } = await import('../site/js/store.js');
const { allReminderInstances } = await import('../site/js/reminders.js');
const { careSchedule } = await import('../site/js/views/care-schedule.js');
const { renderCare } = await import('../site/js/views/care.js');

const bath = (id, date, patch = {}) => ({
  id, date, title: '朝朝洗澡', category: 'other', time: '21:00', updatedAt: 1,
  reminders: [{ id: 'm', kind: 'preset', preset: 'm0' }, { id: 'a', kind: 'abs', at: date + 'T19:45' }],
  ...patch,
});
const pending = (s = store) => s.displayEvents().filter((e) => isBath(e) && !e.done);
const setDay = (t, day, time = '12:00') => t.mock.timers.setTime(atLocal(day, time).getTime());

test('预排只顺延首次，未勾跨日保留，实际完成三天后重新可勾选', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: atLocal('2026-12-21').getTime() });
  store.resetAll();
  store.applyRemote({ upserts: [
    bath('past', '2026-12-16', { done: true }), bath('stale', '2026-12-18'),
    bath('due', '2026-12-21', { alarmAdded: true, alarmSig: 'old' }),
    bath('later', '2026-12-24'), bath('another', '2026-12-27'),
    { id: 'other', date: todayStr(), title: '剪头发', category: 'other' },
  ] });
  const raw = JSON.stringify(store.events());
  assert.deepEqual(pending().map((e) => e.date), ['2026-12-22']);
  assert.equal(store.getEvent('later'), undefined);
  assert.equal(store.getEvent('past').date, '2026-12-16');
  assert.equal(store.getEvent('other').date, todayStr());
  assert.equal(store.setDone('due', true), false);
  assert.equal(JSON.stringify(store.events()), raw);
  assert.deepEqual(allReminderInstances().map((x) => x.fireAt), ['19:45','21:00'].map((hm) => atLocal('2026-12-22', hm).getTime()));

  const tile = { dataset: { careKind: 'bath', careEventId: 'due' } };
  globalThis.document = { getElementById() {}, querySelector: () => ({}) };
  const root = {
    querySelectorAll: (s) => s === '[data-care-kind]' ? [tile] : [],
    querySelector: (s) => ['#care-day', '#care-back', '#care-next'].includes(s) ? {} : null,
  };
  const render = () => {
    renderCare(root);
    return root.innerHTML.match(/<button[^>]*data-care-kind="bath"[\s\S]*?<\/button>/)[0];
  };
  assert.match(render(), /下次 12月22日/);
  setDay(t, '2026-12-22', '00:00');
  assert.match(render(), /is-scheduled/);
  setDay(t, '2026-12-30', '23:59');
  assert.match(render(), /原约12月22日 · 待完成/);
  assert.equal(careSchedule(store.displayEvents(), '2026-12-22', false).events.filter(isBath).length, 0);
  tile.onclick();
  assert.match(render(), /已完成 23:59/);
  assert.equal(store.getEvent('due').date, '2026-12-30');
  assert.equal(store.setDone('due', true), false);
  assert.deepEqual(pending().map((e) => e.date), ['2027-01-02']);
  const [next] = pending();
  assert.equal(next.alarmAdded, false);
  assert.equal(next.reminders[1].at, '2027-01-02T19:45');
  assert.equal(allReminderInstances().length, 2);
  const { store: reload } = await import('../site/js/store.js?reload');
  assert.deepEqual(pending(reload), [next]);
  for (const day of ['2026-12-31','2027-01-01']) {
    setDay(t, day);
    assert.match(render(), /disabled[\s\S]*下次 1月2日/);
    assert.match(root.innerHTML, /已完成 0 \/ 2 项/);
    assert.equal(store.setDone(next.id, true), false);
  }
  setDay(t, '2027-01-02', '00:00');
  assert.match(render(), /is-scheduled/);
  assert.equal(store.setDone(next.id, true), true);
  assert.deepEqual(pending().map((e) => e.date), ['2027-01-05']);
  assert.equal(store.setDone('due', false), false);
  assert.equal(store.setDone(next.id, false), true);
  assert.deepEqual(pending().map((e) => e.date), ['2027-01-02']);
  assert.equal(store.setDone('due', false), true);
  assert.deepEqual(pending().map((e) => e.date), ['2026-12-22']);
  assert.equal(store.getEvent('due').reminders[1].at, '2026-12-22T19:45');
});

test('修改提醒不重复顺延，保存失败不丢失原排期，手工指定日期不再顺延', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: atLocal('2026-12-25').getTime() });
  store.resetAll();
  store.applyRemote({ upserts: [bath('due','2026-12-24')] });
  store.setAlarmAdded('due', true, 'test');
  assert.equal(store.getEvent('due').date, '2026-12-25');
  const before = JSON.stringify(store.events());
  t.mock.method(localStorage, 'setItem', () => { throw Error('quota'); }, { times: 1 });
  assert.throws(() => store.setDone('due', true), /quota/);
  assert.equal(JSON.stringify(store.events()), before);
  store.upsertEvent({ ...store.getEvent('due'), date: '2026-12-29' });
  assert.equal(store.getEvent('due').date, '2026-12-29');
  assert.equal(store.setDone('due', true), false);
});
