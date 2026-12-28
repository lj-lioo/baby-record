import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { event, knownDefects, now, paired, syncNow } from '../support/defect-lab.mjs';

// reproCommand: node test/known-defects/sync.mjs
const defect = knownDefects(import.meta.url);
const rid = 'ev:' + event.id;

// 用新设备从对应家庭读取并解密，独立于写入设备的内存、游标和已确认版本。
async function readFromEmpty(device, key) {
  const reader = await device();
  return reader.evaluate(async key => {
    await sync.enableSync(key);
    return store.getEvent(fixture.id);
  }, key);
}

// P0-03 · enableSync 换密钥未隔离本机 Store，应阻止旧家庭记录自动上传。
await defect({
  id: 'P0-03',
  source: 'site/js/sync.js enableSync / collectChanges',
  currentDefect: '切换家庭仅重置同步元数据，A 的日程自动进入 B，B 的新设备可读。',
  expectedSafeBehavior: '切换家庭隔离数据和同步状态，未经明确迁移不得跨家庭上传。',
}, async ({ device, db, requests }) => {
  const page = await device();
  const a = await page.evaluate(async () => {
    store.upsertEvent(fixture);
    return (await sync.enableSync()).key;
  });
  const spaces = () => db.prepare('SELECT COUNT(DISTINCT space) n FROM records WHERE id=? AND deleted=0').get(rid).n;
  assert.equal(spaces(), 1);
  const b = await page.evaluate(async () => {
    const { newSyncKey } = await import('/js/sync-core.js');
    return (await sync.enableSync(newSyncKey())).key;
  });
  assert.ok(a !== b);
  assert.equal(requests.at(-1).since, 0);
  assert.deepEqual(requests.at(-1).response.accepted, [rid]);
  assert.equal(spaces(), 2);
  const original = await readFromEmpty(device, a);
  assert.equal(original.title, event.title);
  assert.deepEqual(await readFromEmpty(device, b), original);
  return { spaces: spaces(), readableInB: original.title };
});

// P0-06 · applyRemote 把同版本冲突当成已确认，应收敛或显式提示。
await defect({
  id: 'P0-06',
  source: 'site/js/sync.js applyRemote / syncNow → sync/worker/src/index.js handleSync',
  currentDefect: '同 ID、同 updatedAt 的两个标题收到冲突后仍报告成功，后续不再上传，内容分叉。',
  expectedSafeBehavior: '识别同版本内容差异并解决或显式报告冲突，不静默确认。',
}, async ({ device, requests }) => {
  const a = await device(), b = await device();
  const key = await a.evaluate(async () => {
    store.upsertEvent({ ...fixture, title: '标题 A' });
    return (await sync.enableSync()).key;
  });
  await b.evaluate(async key => {
    store.upsertEvent({ ...fixture, title: '标题 B' });
    await sync.enableSync(key);
  }, key);
  const conflict = requests.at(-1);
  assert.equal(conflict.changes[0].id, rid);
  assert.equal(conflict.changes[0].updatedAt, now);
  assert.equal(conflict.response.conflicts[0].id, rid);
  assert.equal(conflict.response.conflicts[0].updatedAt, now);
  assert.deepEqual(await b.evaluate(id => [meta().acked[id], sync.syncStatus().lastError], rid), [now, '']);
  const start = requests.length;
  for (const delta of [1000, 86400000]) {
    await b.clock.setFixedTime(now + delta);
    await syncNow(b);
  }
  const uploads = requests.slice(start).map(r => r.changes.length);
  assert.deepEqual(uploads, [0, 0]);
  assert.deepEqual(await b.evaluate(() => syncErrors), []);
  assert.equal(await b.locator('#toast').isVisible(), false);
  const local = await b.evaluate(() => disk().events[0].title);
  const remote = (await readFromEmpty(device, key)).title;
  assert.deepEqual([local, remote], ['标题 B', '标题 A']);
  return { local, remote, uploads, conflicts: conflict.response.conflicts.length };
});

// P1-02 · collectChanges 恢复联网才给离线删除定时，应保留删除发生时的版本依据。
await defect({
  id: 'P1-02',
  source: 'site/js/store.js deleteEvent → site/js/sync.js collectChanges → sync/worker/src/index.js handleSync',
  currentDefect: '离线删除直到重连才生成时间戳，覆盖期间另一设备已同步的较新修改。',
  expectedSafeBehavior: '删除时保留操作版本，旧删除不能静默覆盖后续修改。',
}, async ({ device, db, requests }) => {
  const [a, b] = await paired(device);
  const row = () => db.prepare('SELECT updated_at, deleted FROM records WHERE id=?').get(rid);
  const deleteAt = now + 1000, editAt = now + 2000, reconnectAt = now + 3000;
  await a.context().setOffline(true);
  await a.clock.setFixedTime(deleteAt);
  const offline = await a.evaluate(id => {
    store.deleteEvent(fixture.id);
    return [navigator.onLine, disk().events.length, Object.hasOwn(meta().dels, id)];
  }, rid);
  assert.deepEqual(offline, [false, 0, false]);
  await b.clock.setFixedTime(editAt);
  await b.evaluate(() => store.upsertEvent({ ...store.getEvent(fixture.id), title: '另一设备新标题' }));
  await syncNow(b);
  assert.deepEqual({ ...row() }, { updated_at: editAt, deleted: 0 });
  await a.clock.setFixedTime(reconnectAt);
  await a.context().setOffline(false);
  await syncNow(a);
  const tombstone = requests.at(-1).changes.find(c => c.id === rid);
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.updatedAt, reconnectAt);
  assert.deepEqual({ ...row() }, { updated_at: reconnectAt, deleted: 1 });
  await syncNow(b);
  assert.equal(await b.evaluate(() => store.events().length), 0);
  return { deleteAt, editAt, tombstoneAt: tombstone.updatedAt, deleted: row().deleted };
});

// P1-06 · handleSync 将更新、删除也计作新增，满额应允许操作原记录。
await defect({
  id: 'P1-06',
  source: 'sync/worker/src/index.js handleSync / MAX_RECORDS',
  currentDefect: '空间达到 20000 条后，修改、删除已有记录均返回 HTTP 507。',
  expectedSafeBehavior: '按净新增记录检查容量，满额仍可更新或删除已有记录。',
}, async ({ db, send }) => {
  const token = randomBytes(32).toString('base64url');
  const post = change => send(new Request('https://fixture.test/v1/sync', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ changes: [change] }),
  }));
  const first = await post({ id: rid, updatedAt: 1, deleted: false, data: 'fixture' });
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json()).accepted, [rid]);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES (2) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO records(space,id,updated_at,deleted,data,seq)
    SELECT space,'ev:fill-'||i,1,0,'fixture',i FROM n CROSS JOIN (SELECT space FROM records LIMIT 1)`);
  const count = db.prepare('SELECT COUNT(*) n FROM records WHERE space=(SELECT space FROM records WHERE id=?)').get(rid).n;
  assert.equal(count, 20000);
  const update = await post({ id: rid, updatedAt: 2, deleted: false, data: 'changed' });
  const remove = await post({ id: rid, updatedAt: 3, deleted: true, data: null });
  for (const response of [update, remove]) {
    assert.equal(response.status, 507);
    assert.equal((await response.json()).error, 'quota_exceeded');
  }
  assert.equal(db.prepare('SELECT updated_at FROM records WHERE id=?').get(rid).updated_at, 1);
  return { count, update: update.status, delete: remove.status };
});
