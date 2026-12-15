import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atLocal, todayStr } from '../site/js/dates.js';
import { faceProgress } from '../site/js/care.js';
import { careDay, feedDescription, liveSleepMinutes, sleepOnDay, summarizeCare } from '../site/js/care.js';
import { interpretCareSpeech } from '../site/js/care-voice.js';

const memory = new Map();
globalThis.localStorage = {
  getItem: (key) => memory.get(key) || null,
  setItem: (key, value) => memory.set(key, value),
  removeItem: (key) => memory.delete(key),
};
const { store } = await import('../site/js/store.js');
const { growthBand, chartSvg } = await import('../site/js/growth.js');

const day = '2026-12-03';
const prev = '2026-12-02';
const at = (time) => atLocal(day, time).getTime();
const row = (kind, time, data = {}) => ({ kind, date: day, time, ...data });

test('擦脸逐次计数，满四次停止，撤销和换日独立，不改变喂养汇总', () => {
  store.resetAll();
  const today = todayStr();
  const oldDay = '2020-01-02';
  store.addCare([{kind:'face', date:oldDay, time:'23:59'}]);
  const progress = () => faceProgress(store.careForSync(), today);
  assert.equal(progress().remaining, 4);
  assert.equal(store.recordFaceWipe(oldDay), null);
  const before = summarizeCare(store.care(), [], today, 1);
  for (const n of [3, 2, 1, 0]) {
    assert.ok(store.recordFaceWipe(today));
    assert.equal(progress().remaining, n);
  }
  assert.equal(store.recordFaceWipe(today), null);
  assert.equal(progress().count, 4);
  assert.deepEqual(summarizeCare(store.care(), [], today, 1), before);
  store.deleteCare(progress().last.id);
  assert.equal(progress().remaining, 1);
  assert.equal(faceProgress(store.care(), oldDay).count, 1);
  assert.ok(store.recordFaceWipe(today));
  assert.equal(progress().remaining, 0);
  assert.equal(store.events().length, 0);
});

test('零点只改变汇总，不改纸本、无时间用药或原始时间戳', () => {
  const rows = [row('bottle', '23:59', { date: prev, ml: 30 }), row('bottle', '00:00', { ml: 60, paper: true }),
    row('dose', '', { name: '维生素AD' }), row('urine', '07:59'), row('stool', '08:00')];
  const before = JSON.stringify(rows);
  const report = summarizeCare(rows, [], day, 2);
  assert.deepEqual(report.daily.map((d) => [d.bottleMl, d.dose, d.urine, d.stool]), [[30, 0, 0, 0], [60, 1, 1, 1]]);
  assert.equal(JSON.stringify(rows), before);
  assert.equal(careDay(rows[1]), day);
});

test('亲喂和补奶在同一时刻合并展示，分开统计，忽略不同日和已撤销的奶量', () => {
  const meal = [row('nursing', '06:20'), row('bottle', '06:20', { ml: 60 }), row('bottle', '06:21', { ml: 90 }),
    row('bottle', '06:20', { date: prev, ml: 70 }), row('bottle', '06:20', { ml: 30, deleted: true })];
  assert.equal(feedDescription(meal, meal[0]), '亲喂＋瓶喂60mL');
  assert.equal(feedDescription([...meal].reverse(), meal[1]), '亲喂＋瓶喂60mL');
  assert.equal(feedDescription(meal, meal[2]), '瓶喂90mL');
  const { totals } = summarizeCare(meal, [], day, 1);
  assert.deepEqual([totals.nursing, totals.bottleMl], [1, 150]);
});

test('跨夜睡眠实时显示，醒来才结算，午夜边界不重复', () => {
  const ongoing = row('sleep', '23:30', { date: prev });
  const segment = row('sleep', '00:10', { endDate: day, endTime: '00:20' });
  assert.ok(sleepOnDay(ongoing, day, day));
  assert.equal(liveSleepMinutes([segment, ongoing], day, at('01:20')), 80);
  assert.equal(summarizeCare([ongoing], [], day, 2).totals.sleepMinutes, 0);
  const closed = { ...ongoing, endDate: day, endTime: '01:20' };
  assert.deepEqual(summarizeCare([closed, segment], [], day, 2).daily.map((r) => r.sleepMinutes), [30, 80]);
  assert.equal(sleepOnDay({ ...closed, endTime: '00:00' }, day), false);
});

test('语音和手动同日关联、重复保护、撤销及整批失败时的回滚', async () => {
  store.resetAll();
  const plan = (id, title) => store.upsertEvent({ id, title, category: 'other', date: day, time: '09:30' });
  const k = plan('k', '维生素K1 第3次');
  const ad = plan('ad', '维生素AD');
  plan('buy', '购买维生素K1');
  const spoken = interpretCareSpeech('刚刚吃了维生素K1，然后刚刚小便了', { now: at('06:30') });
  const batch = await store.recordCare(spoken.records);
  const [manual] = await store.recordCare([row('dose', '06:31', { name: '维生素AD' })], { plan: ad });
  assert.equal(batch[0].time, '06:30');
  assert.equal(batch[0].doseEventId, k.id);
  assert.equal(manual.doseEventId, ad.id);
  assert.deepEqual(store.events().map((e) => e.done), [true, true, false]);
  const before = JSON.stringify(store.state);
  let conflict;
  try { await store.recordCare([row('stool', '06:33'), ...spoken.records]); }
  catch (error) { conflict = error; }
  assert.ok(conflict?.careConflict);
  assert.equal(JSON.stringify(store.state), before);
  store.deleteCareBatch(batch.map((r) => r.id));
  assert.deepEqual(store.events().map((e) => e.done), [false, true, false]);
  const persist = localStorage.setItem;
  const snapshot = JSON.stringify(store.state);
  let failed = false;
  try {
    localStorage.setItem = () => { throw new Error('storage full'); };
    await store.recordCare(spoken.records);
  } catch { failed = true; }
  finally { localStorage.setItem = persist; }
  assert.ok(failed);
  assert.equal(JSON.stringify(store.state), snapshot);
});

test('三项生长参考带按性别和月龄生成，资料缺失、超龄时保留实测点', () => {
  const birth = '2026-09-17';
  const points = [{ date: birth, value: 34 }, { date: '2026-10-17', value: 37 }];
  for (const metric of ['height', 'weight', 'head']) {
    for (const sex of ['male', 'female']) {
      const band = growthBand(points, metric, birth, sex);
      assert.equal(band.length, 2);
      assert.ok(band.every((r) => r.low < r.high));
      assert.match(chartSvg(points, { band }), /gr-ref-band/);
    }
  }
  assert.deepEqual(growthBand(points, 'head', birth, 'male').map((p) => p.low), [31.7, 34.6]);
  assert.deepEqual(growthBand(points, 'head', birth, 'female').map((p) => p.high), [36.5, 38.6]);
  assert.deepEqual(growthBand(points, 'head', birth, ''), []);
  assert.deepEqual(growthBand(points, 'weight', '2023-01-01', 'male'), []);
  assert.match(chartSvg(points), /gr-chart-point/);
});

test('旧版同日用药只影响显示与提醒，不改原日程，不匹配购物或歧义安排', () => {
  store.resetAll();
  const plan = (id, title) => store.upsertEvent({ id, title, category: 'other', date: day, time: '09:30' });
  plan('ad', '维生素AD');
  plan('buy', '购买维生素AD');
  const before = JSON.stringify(store.events());
  store.addCare([row('dose', '06:30', { name: '维生素AD', paper: true })]);
  assert.deepEqual(store.displayEvents().map((e) => e.done), [true, false]);
  assert.equal(JSON.stringify(store.events()), before);
  plan('ad-2', '维生素AD');
  assert.deepEqual(store.displayEvents().map((e) => e.done), [false, false, false]);
});
