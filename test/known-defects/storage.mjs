import assert from 'node:assert/strict';
import { event, knownDefects, now, syncNow } from '../support/defect-lab.mjs';

// reproCommand: node test/known-defects/storage.mjs
const defect = knownDefects(import.meta.url);
const deleted = (db, id) => db.prepare('SELECT deleted FROM records WHERE id = ?').get(id)?.deleted;
const rid = 'ev:' + event.id;

async function seed(page, db) {
  await page.evaluate(async () => {
    store.upsertEvent(fixture);
    await sync.enableSync();
  });
  assert.equal(deleted(db, rid), 0);
  assert.equal(await page.evaluate(id => meta().acked[id], rid), now);
}

// P0-02 · importJSON 覆盖日程和生长但合并照护，应统一缺项保护。
await defect({
  id: 'P0-02',
  source: 'site/js/store.js importJSON → site/js/sync.js collectChanges',
  currentDefect: '旧备份缺项导致日程与生长记录同步删除，原照护记录却保留。',
  expectedSafeBehavior: '缺项默认不代表删除，破坏性替换需先明确告知范围并确认。',
}, async ({ device, db, requests }) => {
  const page = await device();
  const careId = await page.evaluate(() => {
    store.upsertGrowth({ id: 'height', date: fixture.date, height: 60 });
    return store.addCare([{ kind: 'face', date: fixture.date, time: '09:00' }])[0].id;
  });
  await seed(page, db);
  const ids = [rid, 'gr:height', 'care:' + careId];
  assert.deepEqual(ids.map(id => deleted(db, id)), [0, 0, 0]);
  const local = await page.evaluate(() => {
    store.importJSON(JSON.stringify({ data: { events: [] } }));
    return [store.events().length, store.growth().length, store.care().map(r => r.id)];
  });
  assert.deepEqual(local, [0, 0, [careId]]);
  await syncNow(page);
  assert.deepEqual(requests.at(-1).changes.filter(c => c.deleted).map(c => c.id).sort(), ids.slice(0, 2));
  const flags = ids.map(id => deleted(db, id));
  assert.deepEqual(flags, [1, 1, 0]);
  return { deleted: { event: flags[0], growth: flags[1], care: flags[2] } };
});

// P0-04 · 两个页面分别 load 后 persist 整库，后写覆盖前写，应保留两条。
await defect({
  id: 'P0-04',
  source: 'site/js/store.js load / upsertEvent / persist',
  currentDefect: '同源两页各新增一条，后保存的旧快照覆盖先保存的记录。',
  expectedSafeBehavior: '并发新增后两条均可恢复，或在覆盖前阻止并提示冲突。',
}, async ({ device }) => {
  const first = await device(), second = await device(first.context());
  await first.evaluate(() => store.upsertEvent({ ...fixture, id: 'first' }));
  const before = await second.evaluate(() => [store.events().length, disk().events.map(e => e.id)]);
  assert.deepEqual(before, [0, ['first']]);
  await second.evaluate(() => store.upsertEvent({ ...fixture, id: 'second', title: '整理衣柜' }));
  const persisted = await first.evaluate(() => disk().events.map(e => e.id));
  assert.deepEqual(persisted, ['second']);
  return { before: before[1], persisted };
});

// P1-07 · upsertEvents 只清理跨日稍后提醒，同日改时也应使旧实例失效。
await defect({
  id: 'P1-07',
  source: 'site/js/store.js addSnooze / upsertEvents → site/js/reminders.js allReminderInstances',
  currentDefect: '同日只改时间后旧稍后提醒仍落盘且仍在待响铃实例中。',
  expectedSafeBehavior: '时间变化后清理对应旧稍后提醒，不再按旧时间响铃。',
}, async ({ device }) => {
  const page = await device();
  const observed = await page.evaluate(async () => {
    const { allReminderInstances } = await import('/js/reminders.js');
    const original = store.upsertEvent(fixture);
    store.addSnooze({ id: 'old', eventId: original.id, fireAt: Date.now() + 600000 });
    const updated = store.upsertEvent({ ...original, time: '16:00' });
    return { date: updated.date, time: updated.time, stored: disk().snoozes.map(s => s.id),
      fireAt: allReminderInstances().find(r => r.rid === 'old')?.fireAt };
  });
  assert.deepEqual(observed, { date: event.date, time: '16:00', stored: ['old'], fireAt: now + 600000 });
  return observed;
});
