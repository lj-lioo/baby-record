import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { normalizeCare, sleepOnDay, summarizeCare, validateCare } from '../site/js/care.js';
import { feedingAnalysis } from '../site/js/views/care-analysis.js';
import { addDays, todayStr } from '../site/js/dates.js';
import { newSyncKey } from '../site/js/sync-core.js';
import worker from '../sync/worker/src/index.js';

test('健康评估按周五零点换周，按中国标准对照已有数据且保留未知量', () => {
  const bottle = (date, ml, time = '09:00') => ({ kind: 'bottle', date, time, ml, milk: 'formula' });
  const records = [
    bottle('2026-11-26', 80), bottle('2026-11-27', 90), bottle('2026-12-03', 110, '23:59'),
    bottle('2026-12-04', 400, '00:00'),
    { kind: 'nursing', date: '2026-12-03', time: '12:00', ml: null },
    ...Array.from({ length: 6 }, () => ({ kind: 'urine', date: '2026-12-01', time: '16:00' })),
    { kind: 'stool', date: '2026-12-01', time: '16:00', stool: 'soft' },
    { kind: 'stool', date: '2026-12-02', time: '16:00', stool: 'loose' },
    { kind: 'dose', date: '2026-12-02', time: '08:00', name: '维生素AD' },
    { kind: 'dose', date: '2026-12-02', time: '19:00', name: '维生素D3' },
    { kind: 'dose', date: '2026-12-03', time: '19:00', name: '益生菌', deleted: true },
    { ...bottle('2026-12-02', 800), deleted: true },
  ];
  const growth = [
    { date: '2026-12-05', weight: 20, updatedAt: 10 },
    { date: '2026-12-01', weight: 5.53, updatedAt: 8 },
    { date: '2026-12-01', weight: 5.50, updatedAt: 7 },
    { date: '2026-11-17', weight: 5.13, height: 57.2, updatedAt: 5 },
  ];
  const profile = { babyBirthday: '2026-09-17', babySex: 'female' };
  const legacy = [{ date: '2026-12-03', title: '维生素K1' }, { date: '2026-12-04', title: '维生素K1' }];
  assert.equal(feedingAnalysis(records, growth, profile, '2026-12-03').last, '2026-11-26');
  const report = feedingAnalysis(records, growth, profile, '2026-12-04', legacy);
  assert.equal(report.start, '2026-11-27');
  assert.equal(report.last, '2026-12-03');
  assert.equal(report.next, '2026-12-11');
  assert.equal(report.age, '2个月17天');
  assert.equal(report.sex, '女宝');
  const [milk, diapers, measurements, supplements] = report.sections;
  assert.equal(milk.result, '总摄入量暂无法判断');
  assert.match(milk.observations.join(''), /瓶喂日均 100 mL\/天（2 天），平均每瓶 100 mL/);
  assert.match(milk.observations.join(''), /500–750 mL.*120 mL|120 mL.*500–750 mL/);
  assert.match(diapers.observations[0], /1 天记到至少 6 次/);
  assert.match(diapers.observations[1], /软便或成形 1 条、偏硬 0 条、稀便 1 条/);
  assert.equal(report.weight.value, 5.53);
  assert.equal(report.weight.days, 14);
  assert.deepEqual(report.weight.range, [4.3, 6.7]);
  assert.deepEqual(report.height.range, [53.5, 61.9]);
  assert.match(measurements.observations.join(''), /11月17日同次实测.*4.4–5.6 kg/);
  assert.deepEqual(feedingAnalysis(records, growth, { ...profile, babySex: 'male' }, '2026-12-04').weight.range, [4.6, 7.2]);
  assert.equal(feedingAnalysis(records, growth, {}, '2026-12-04').weight.range, null);
  assert.equal(supplements.result, '优先核对 AD 和 D 的重复成分');
  assert.match(supplements.observations[0], /维生素K1（旧用药或日程完成 1 条）/);
  assert.doesNotMatch(supplements.observations[0], /益生菌/);
  const later = feedingAnalysis(records, growth, profile, '2026-12-10', legacy);
  assert.equal(later.last, report.last);
  assert.deepEqual(later.sections.slice(1), report.sections.slice(1));
  assert.match(later.sections[0].observations.join(''), /瓶喂日均 255 mL\/天/);
  assert.match(feedingAnalysis(records, growth, profile, '2026-12-11').sections[0].observations[0], /400 mL/);
});

test('实测奶量和用药分开统计，日期范围两端都包含', () => {
  const base = { kind: 'bottle', date: '2024-02-29', time: '15:30', ml: 80.5 };
  assert.equal(validateCare(base), '');
  assert.ok(validateCare({ ...base, date: '2025-02-29' }));
  assert.ok(validateCare({ ...base, time: '24:00' }));
  assert.ok(validateCare({ ...base, ml: '' }));
  assert.ok(validateCare(base, '2024-02-29T15:29'));
  assert.equal(validateCare({ ...base, kind: 'nursing', ml: '', minutes: '' }), '');
  assert.ok(validateCare({ ...base, kind: 'nursing', minutes: '0.5' }));
  assert.ok(validateCare({ ...base, kind: 'dose', name: '' }));
  assert.equal(validateCare({ ...base, kind: 'dose', name: '示例补充剂', time: '' }), '');
  assert.ok(validateCare({ ...base, kind: 'dose', name: '示例补充剂', time: '' }, '2024-02-28T23:59'));
  const report = summarizeCare([
    base, { ...base, ml: 0.1, date: '2024-02-24' },
    { ...base, kind: 'nursing' }, { ...base, kind: 'stool', date: '2024-03-01' },
    { ...base, kind: 'urine', date: '2024-03-01' }, { ...base, kind: 'urine', date: '2024-02-28' },
    { ...base, kind: 'dose', date: '2024-03-01', name: '示例补充剂' },
    { ...base, ml: 900, date: '2024-02-23' }, { ...base, ml: 900, deleted: true },
  ], [{ date: '2024-02-29' }], '2024-03-01', 7);
  assert.equal(report.daily[0].date, '2024-02-24');
  assert.equal(report.recordedDays, 4);
  assert.equal(report.totals.bottleMl, 80.6);
  assert.equal(report.totals.nursing, 1);
  assert.equal(report.totals.nursingMl, 80.5);
  assert.equal(report.totals.nursingMeasured, 1);
  assert.equal(report.totals.stool, 1);
  assert.equal(report.totals.urine, 2);
  assert.equal(report.totals.dose, 1);
  assert.equal(report.totals.legacyDose, 1);
  assert.deepEqual(report.milkByType, [['未标注', 80.6, 2]]);
  assert.deepEqual(report.dosesByName, [['示例补充剂', 1, 1]]);
});

test('日均按每项大于零的日期计数，按奶类和用药分别计数', () => {
  const bottles = Array.from({ length: 6 }, (_, i) => ({
    kind: 'bottle', date: '2026-04-' + (17 + i), time: '09:00', ml: 100, milk: 'formula',
  }));
  bottles[0].ml = 60;
  bottles.push({ ...bottles[0], time: '10:00', ml: 40, milk: 'breast' });
  const doses = [
    { kind: 'dose', date: '2026-04-22', time: '09:00', name: '示例甲' },
    { kind: 'dose', date: '2026-04-22', time: '18:00', name: '示例甲' },
    { kind: 'dose', date: '2026-04-23', time: '09:00', name: '示例乙' },
  ];
  const missingDay = summarizeCare(bottles, [], '2026-04-23', 7);
  assert.equal(missingDay.recordedDays, 6);
  assert.equal(missingDay.daysWithValues.bottleMl, 6);
  assert.equal(missingDay.totals.bottleMl / missingDay.daysWithValues.bottleMl, 100);
  const partiallyRecordedDay = summarizeCare([...bottles, ...doses], [], '2026-04-23', 7);
  assert.equal(partiallyRecordedDay.recordedDays, 7);
  assert.equal(partiallyRecordedDay.daysWithValues.bottleMl, 6);
  assert.equal(partiallyRecordedDay.daysWithValues.dose, 2);
  assert.equal(partiallyRecordedDay.daysWithValues.nursing, 0);
  assert.deepEqual(partiallyRecordedDay.milkByType, [['母乳', 40, 1], ['配方奶', 560, 6]]);
  assert.deepEqual(partiallyRecordedDay.dosesByName, [['示例甲', 2, 1], ['示例乙', 1, 1]]);
});

test('纸本和电子记录按实际日期统计，早上八点不换日', () => {
  const base = { kind: 'bottle', date: '2024-03-01', ml: 50 };
  const report = summarizeCare([
    { ...base, time: '07:59', paper: true },
    { ...base, time: '08:00', paper: true },
    { ...base, time: '01:30' },
    { ...base, time: '08:00', ml: 30 },
    { ...base, time: '07:59', kind: 'nursing', ml: null },
    { ...base, time: '07:59', kind: 'urine' },
    { ...base, time: '07:59', kind: 'stool', paper: true },
    { ...base, time: '03:00', kind: 'dose', name: '示例补充剂' },
    { ...base, time: '08:00', kind: 'urine' },
    { kind: 'dose', date: '2024-03-01', time: '', name: '示例补充剂', paper: true },
  ], [{ date: '2024-03-01' }], '2024-03-01', 2);
  assert.deepEqual(report.daily.map((day) => [day.nursing, day.bottle, day.bottleMl, day.stool, day.urine, day.dose, day.legacyDose]),
    [[0, 0, 0, 0, 0, 0, 0], [1, 4, 180, 1, 2, 2, 1]]);
});

test('睡眠跨 00:00 分段统计，重叠记录只计一次', () => {
  const overnight = { id: 'test-sleep', updatedAt: 1, kind: 'sleep', date: '2024-02-29', time: '22:00',
    endDate: '2024-03-01', endTime: '08:30' };
  assert.equal(validateCare(overnight), '');
  assert.match(validateCare({ ...overnight, endDate: '', endTime: '08:30' }), /日期和时间/);
  assert.match(validateCare({ ...overnight, endDate: '2024-02-29', endTime: '21:59' }), /早于/);
  assert.match(validateCare(overnight, '2024-03-01T08:29'), /未来/);
  assert.equal(normalizeCare(overnight).endTime, '08:30');
  const report = summarizeCare([
    overnight,
    { ...overnight, date: '2024-03-01', time: '07:00', endTime: '08:10' },
    { ...overnight, date: '2024-03-01', time: '13:00', endTime: '14:00' },
    { ...overnight, date: '2024-03-01', time: '16:00', endDate: '', endTime: '' },
    { ...overnight, date: '2024-03-01', time: '18:00', endTime: '20:00', deleted: true },
  ], [], '2024-03-01', 3);
  assert.deepEqual(report.daily.map((day) => day.sleepMinutes), [0, 120, 570]);
  assert.equal(report.totals.sleepMinutes, 690);
  assert.equal(report.daysWithValues.sleepMinutes, 2);
  assert.equal(report.recordedDays, 2);
  assert.ok(sleepOnDay(overnight, '2024-03-01'));
  assert.ok(!sleepOnDay({ ...overnight, endTime: '00:00' }, '2024-03-01'));
});

test('原 Worker 可用原配对协议同步照护记录，重复拉取和旧备份保留历史', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'care-sync-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.exec(fs.readFileSync(new URL('../sync/worker/migrations/0001_init.sql', import.meta.url), 'utf8'));
  const DB = {
    prepare(query) {
      const statement = db.prepare(query);
      return { bind: (...args) => ({
        first: () => statement.get(...args),
        all: () => ({ results: statement.all(...args) }),
        run: () => ({ meta: { changes: statement.run(...args).changes } }),
      }) };
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  const key = newSyncKey();
  const history = {
    events: [{ id: 'history-event', title: '旧事项', date: '2024-02-29', category: 'other', done: true, updatedAt: 100 }],
    growth: [{ id: 'history-growth', date: '2024-02-29', height: 55, updatedAt: 101 }],
    meds: [{ id: 'history-med', name: '旧用药', start: '2024-02-29', updatedAt: 102 }],
    settings: { memberRole: '爸爸' },
  };
  const api = 'https://care.test';
  globalThis.window = { BABY_CONFIG: { syncApi: api }, dispatchEvent() {} };
  let beforeDelivery = null;
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, options) => {
    assert.equal(url, api + '/v1/sync');
    assert.notEqual(options.headers.Authorization, 'Bearer ' + key);
    if (beforeDelivery) beforeDelivery(JSON.parse(options.body));
    return worker.fetch(new Request(url, options), { DB });
  };
  async function phone(name, initialData) {
    const source = path.join(dir, name);
    fs.cpSync(new URL('../site/js/', import.meta.url), source, { recursive: true });
    fs.writeFileSync(path.join(source, 'package.json'), '{"type":"module"}');
    const data = new Map([
      ['babyrecord.v1', JSON.stringify(initialData)],
      ['babyrecord.sync', JSON.stringify({ enabled: true, key, cursor: 0, acked: {}, dels: {} })],
    ]);
    const storage = {
      getItem: (id) => data.get(id) ?? null,
      setItem: (id, value) => data.set(id, value),
    };
    globalThis.localStorage = storage;
    const { store } = await import(pathToFileURL(path.join(source, 'store.js')).href);
    const sync = await import(pathToFileURL(path.join(source, 'sync.js')).href);
    return {
      store,
      async run() {
        globalThis.localStorage = storage;
        await sync.syncNow('care-test');
        assert.equal(sync.syncStatus().lastError, '');
      },
      sync,
    };
  }
  const a = await phone('a', history);
  a.store.updateSettings({ babyName: '演示宝宝', babyBirthday: '2024-02-29', babyBirthTime: '13:42', babySex: 'female' });
  const first = a.store.upsertCare({ date: '2024-03-01', time: '09:30', kind: 'bottle', ml: 92.5, milk: 'breast', note: '示例备注' });
  const removedDuringUpload = a.store.upsertCare({ date: '2024-03-01', time: '10:00', kind: 'stool' });
  beforeDelivery = ({ changes }) => {
    if (!changes.some((record) => record.id === 'care:' + removedDuringUpload.id)) return;
    beforeDelivery = null;
    a.store.deleteCare(removedDuringUpload.id);
  };
  await a.run();
  assert.equal(a.store.getCare(removedDuringUpload.id), undefined);
  await a.run();
  const b = await phone('b', { events: [] });
  await b.run();
  assert.equal(b.store.state.settings.babyBirthTime, '13:42');
  assert.equal(b.store.state.settings.babySex, 'female');
  b.store.applyRemote({ profile: { babyName: '演示宝宝', babyBirthday: '2024-02-29', updatedAt: Date.now() } });
  assert.equal(b.store.state.settings.babyBirthTime, '13:42');
  assert.equal(b.store.state.settings.babySex, 'female');
  const originalBackup = JSON.parse(a.store.exportJSON()).data;
  assert.equal(b.store.events()[0].id, 'history-event');
  assert.equal(b.store.events()[0].done, true);
  assert.equal(b.store.growth()[0].id, 'history-growth');
  assert.equal(b.store.meds()[0].id, 'history-med');
  assert.deepEqual(b.store.getCare(first.id), first);
  assert.deepEqual(b.store.care().map((record) => record.id), [first.id]);
  const cloud = db.prepare("SELECT id, data, deleted FROM records WHERE id LIKE 'care:%' ORDER BY seq").all();
  assert.match(cloud[0].data, /^v1\./);
  assert.ok(!cloud[0].data.includes(first.note));
  assert.equal(cloud[1].deleted, 1);

  const dose = { id: 'import-dose-test', date: first.date, time: '', kind: 'dose', name: '示例补充剂', paper: true };
  const [second] = b.store.appendImportedCare([dose]);
  assert.deepEqual(b.store.appendImportedCare([{ ...dose, name: '重复导入不应修改记录' }]), []);
  const toilet = b.store.addCare(['stool', 'urine'].map((kind) => ({ date: first.date, time: first.time, kind })));
  b.store.deleteCare(first.id);
  await b.run();
  await a.run();
  assert.equal(a.store.getCare(first.id), undefined);
  assert.deepEqual(a.store.getCare(second.id), second);
  assert.equal(a.store.getCare(second.id).time, '');
  for (const record of toilet) assert.deepEqual(a.store.getCare(record.id), record);
  a.store.deleteCareBatch(toilet.map((record) => record.id));
  await a.run();
  await b.run();
  for (const record of toilet) assert.equal(b.store.getCare(record.id), undefined);
  b.store.deleteCare(second.id);
  assert.deepEqual(b.store.appendImportedCare([dose]), []);
  // 已删除的记录不能被迟到的旧响应或旧备份复活。
  a.store.applyRemoteCare([first]);
  a.store.importJSON(JSON.stringify(originalBackup));
  assert.equal(a.store.getCare(first.id), undefined);
  const current = a.store.upsertCare({ date: '2024-03-01', time: '12:10', kind: 'nursing' });
  a.store.importJSON(JSON.stringify(history));
  assert.equal(a.store.getCare(current.id).ml, null);
  assert.equal(a.store.events()[0].id, 'history-event');
  assert.equal(a.store.meds()[0].id, 'history-med');
  assert.equal(a.sync.syncStatus().key, key);

  const sleep = a.store.startSleep('2024-03-01', '23:30');
  assert.equal(a.store.startSleep('2024-03-01', '23:31'), null);
  await a.run();
  await b.run();
  assert.deepEqual(b.store.getCare(sleep.id), sleep);
  const [complete] = b.store.finishSleep('2024-03-02', '08:20');
  assert.deepEqual(b.store.finishSleep('2024-03-02', '08:21'), []);
  await b.run();
  await a.run();
  assert.deepEqual(a.store.getCare(sleep.id), complete);
  assert.equal(complete.time, '23:30');
  assert.equal(complete.endTime, '08:20');

  // 两台家庭设备各点一次，按记录合并。撤销后不会被旧响应恢复。
  const wipe = { kind: 'face', date: '2024-03-02', time: '09:00' };
  const [wipeA] = a.store.addCare([wipe]);
  const [wipeB] = b.store.addCare([wipe]);
  await a.run();
  await b.run();
  await a.run();
  assert.deepEqual(a.store.getCare(wipeB.id), wipeB);
  assert.deepEqual(b.store.getCare(wipeA.id), wipeA);
  a.store.deleteCare(wipeA.id);
  await a.run();
  await b.run();
  b.store.applyRemoteCare([wipeA]);
  assert.equal(b.store.getCare(wipeA.id), undefined);
  assert.deepEqual(b.store.getCare(wipeB.id), wipeB);

  // 同一轮洗澡在两台手机离线勾选，合并后只有一次完成、一次待办。
  const day = todayStr();
  a.store.upsertEvent({ id: 'bath', date: addDays(day, -2), category: 'other', title: '朝朝洗澡' });
  await a.run();
  await b.run();
  assert.ok(a.store.setDone('bath', true));
  assert.ok(b.store.setDone('bath', true));
  await a.run();
  await b.run();
  await a.run();
  for (const phone of [a,b]) {
    assert.deepEqual(phone.store.events().filter((e) => e.title === '朝朝洗澡').map((e) => e.date),
      [day, addDays(day, 3)]);
  }
  assert.ok(b.store.setDone('bath', false));
  await b.run();
  await a.run();
  assert.deepEqual(a.store.events().filter((e) => e.title === '朝朝洗澡').map((e) => e.date), [addDays(day, -2)]);
});
