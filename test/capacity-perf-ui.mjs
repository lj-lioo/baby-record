import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import worker from '../sync/worker/src/index.js';
import { memoryD1 } from './support/memory-d1.mjs';
import { event, isolated, now, syncNow } from './support/defect-lab.mjs';

const rid = 'ev:' + event.id;
const scenario = (name, fn) => test(name, { timeout: 30000 }, () => isolated(fn));

function fillSpace(db, targetCount, excludeId = rid) {
  const row = db.prepare('SELECT space, MAX(seq) maxSeq FROM records WHERE id=?').get(excludeId);
  const current = db.prepare('SELECT COUNT(*) n FROM records WHERE space=?').get(row.space).n;
  const need = targetCount - current;
  if (need <= 0) return row.space;
  db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<${need})
    INSERT INTO records(space,id,updated_at,deleted,data,seq)
    SELECT '${row.space}','ev:fill-'||i,1,0,'fixture',${row.maxSeq}+i FROM n`);
  return row.space;
}

function makePost(send, token) {
  return (changes, since = 0) => send(new Request('https://fixture.test/v1/sync', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ since, changes }),
  }));
}

await scenario('P1-06 满额 20000 条仍可更新、软删除、复活已有记录，新增与新墓碑返回 507，且空间隔离', async ({ db, send }) => {
  const token = randomBytes(32).toString('base64url');
  const otherToken = randomBytes(32).toString('base64url');
  const post = makePost(send, token);
  const otherPost = makePost(send, otherToken);

  const init = await post([
    { id: rid, updatedAt: 1, deleted: false, data: 'fixture' },
    { id: 'ev:del', updatedAt: 1, deleted: false, data: 'to-delete' },
  ]);
  assert.equal(init.status, 200);
  const space = fillSpace(db, 20000);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM records WHERE space=?').get(space).n, 20000);

  // 更新已有记录
  const update = await post([{ id: rid, updatedAt: 2, deleted: false, data: 'changed' }]);
  assert.equal(update.status, 200);
  const updateBody = await update.json();
  assert.deepEqual(updateBody.accepted, [rid]);
  assert.equal(updateBody.rejected, undefined);
  assert.deepEqual(
    { ...db.prepare('SELECT updated_at, deleted, data FROM records WHERE space=? AND id=?').get(space, rid) },
    { updated_at: 2, deleted: 0, data: 'changed' },
  );

  // 软删除已有记录
  const remove = await post([{ id: 'ev:del', updatedAt: 3, deleted: true, data: null }]);
  assert.equal(remove.status, 200);
  const removeBody = await remove.json();
  assert.deepEqual(removeBody.accepted, ['ev:del']);
  assert.deepEqual(
    { ...db.prepare('SELECT updated_at, deleted, data FROM records WHERE space=? AND id=?').get(space, 'ev:del') },
    { updated_at: 3, deleted: 1, data: null },
  );

  // 满额时更新已软删除的既有 id 仍被允许
  const revive = await post([{ id: 'ev:del', updatedAt: 4, deleted: false, data: 'revived' }]);
  assert.equal(revive.status, 200);
  assert.deepEqual((await revive.json()).accepted, ['ev:del']);

  // 纯新增与全新墓碑均按原机制返回 507 quota_exceeded
  for (const extra of [
    { id: 'ev:overflow', updatedAt: 5, deleted: false, data: 'nope' },
    { id: 'ev:overflow-del', updatedAt: 5, deleted: true, data: null },
  ]) {
    const res = await post([extra]);
    assert.equal(res.status, 507);
    assert.equal((await res.json()).error, 'quota_exceeded');
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM records WHERE space=?').get(space).n, 20000);

  // 另一个家庭空间不受满额影响
  const otherRes = await otherPost([{ id: 'ev:other', updatedAt: 1, deleted: false, data: 'ok' }]);
  assert.equal(otherRes.status, 200);
  assert.deepEqual((await otherRes.json()).accepted, ['ev:other']);
});

await scenario('P1-06 19999 条混合批次（无论顺序）更新、删除、首个新增成功，第二个新增被拒绝', async ({ db, send }) => {
  const token = randomBytes(32).toString('base64url');
  const post = makePost(send, token);
  const init = await post([
    { id: 'ev:u', updatedAt: 1, deleted: false, data: 'old' },
    { id: 'ev:d', updatedAt: 1, deleted: false, data: 'old' },
  ]);
  assert.equal(init.status, 200);
  const space = fillSpace(db, 19999, 'ev:u');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM records WHERE space=?').get(space).n, 19999);

  // 故意把 new1 放前面，验证先查全部已存在 id 再分配剩余新增名额
  const mixed = await post([
    { id: 'ev:new1', updatedAt: 2, deleted: false, data: 'n1' },
    { id: 'ev:u', updatedAt: 2, deleted: false, data: 'updated' },
    { id: 'ev:d', updatedAt: 2, deleted: true, data: null },
    { id: 'ev:new2', updatedAt: 2, deleted: false, data: 'n2' },
  ]);
  assert.equal(mixed.status, 200);
  const body = await mixed.json();
  assert.deepEqual(body.accepted.sort(), ['ev:d', 'ev:new1', 'ev:u']);
  assert.deepEqual(body.conflicts, []);
  assert.deepEqual(body.rejected, ['ev:new2']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM records WHERE space=?').get(space).n, 20000);
  assert.equal(db.prepare('SELECT data FROM records WHERE space=? AND id=?').get(space, 'ev:u').data, 'updated');
  assert.equal(db.prepare('SELECT deleted FROM records WHERE space=? AND id=?').get(space, 'ev:d').deleted, 1);
  assert.equal(db.prepare('SELECT data FROM records WHERE space=? AND id=?').get(space, 'ev:new1').data, 'n1');
  assert.equal(db.prepare('SELECT id FROM records WHERE space=? AND id=?').get(space, 'ev:new2'), undefined);
});

await scenario('P1-06 满额与 P0-06 同时间戳幂等/冲突共存', async ({ db, send }) => {
  const token = randomBytes(32).toString('base64url');
  const post = makePost(send, token);
  const init = await post([
    { id: 'ev:same', updatedAt: 10, deleted: false, data: 'v1' },
    { id: 'ev:diff', updatedAt: 10, deleted: false, data: 'v1' },
    { id: 'ev:samedel', updatedAt: 10, deleted: true, data: null },
    { id: 'ev:ok', updatedAt: 10, deleted: false, data: 'v1' },
  ]);
  assert.equal(init.status, 200);
  const space = fillSpace(db, 20000, 'ev:same');
  const beforeMaxSeq = db.prepare('SELECT MAX(seq) s FROM records WHERE space=?').get(space).s;

  const res = await post([
    { id: 'ev:same', updatedAt: 10, deleted: false, data: 'v1' },
    { id: 'ev:diff', updatedAt: 10, deleted: false, data: 'v2' },
    { id: 'ev:samedel', updatedAt: 10, deleted: true, data: null },
    { id: 'ev:ok', updatedAt: 11, deleted: false, data: 'v2' },
    { id: 'ev:new', updatedAt: 11, deleted: false, data: 'blocked' },
  ], beforeMaxSeq);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.accepted.sort(), ['ev:ok', 'ev:same', 'ev:samedel']);
  assert.equal(body.conflicts.length, 1);
  assert.equal(body.conflicts[0].id, 'ev:diff');
  assert.equal(body.conflicts[0].data, 'v1');
  assert.deepEqual(body.rejected, ['ev:new']);
  // 只有 ev:ok 增加了 1 个 seq，其余重传/冲突/拒绝均未分配新 seq
  assert.equal(db.prepare('SELECT MAX(seq) s FROM records WHERE space=?').get(space).s, beforeMaxSeq + 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM records WHERE space=?').get(space).n, 20000);
});

await test('P1-06 临近上限并发插入受原子守卫保护，绝不突破 20000', { timeout: 15000 }, async () => {
  const { db, DB } = await memoryD1();
  try {
    const token = randomBytes(32).toString('base64url');
    const post = (changes, targetDb = DB) => worker.fetch(new Request('https://fixture.test/v1/sync', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token },
      body: JSON.stringify({ since: 0, changes }),
    }), { DB: targetDb });

    assert.equal((await post([{ id: 'ev:u', updatedAt: 1, deleted: false, data: 'v1' }])).status, 200);
    const space = fillSpace(db, 19999, 'ev:u');

    // 在 COUNT(*) 之后、db.batch() 之前模拟另一台设备抢占第 20000 个名额
    let raced = false;
    const racingDB = {
      prepare: (...args) => DB.prepare(...args),
      batch(stmts) {
        if (!raced) {
          raced = true;
          db.prepare('INSERT INTO records(space,id,updated_at,deleted,data,seq) VALUES(?,?,?,?,?,?)')
            .run(space, 'ev:racer', 1, 0, 'first', 20000);
        }
        return DB.batch(stmts);
      },
    };
    // 混合批次：ev:u 更新成功，ev:late 被守卫拒绝
    const mixed = await post([
      { id: 'ev:u', updatedAt: 2, deleted: false, data: 'v2' },
      { id: 'ev:late', updatedAt: 2, deleted: false, data: 'nope' },
    ], racingDB);
    assert.equal(mixed.status, 200);
    const mixedBody = await mixed.json();
    assert.deepEqual(mixedBody.accepted, ['ev:u']);
    assert.deepEqual(mixedBody.rejected, ['ev:late']);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM records WHERE space=?').get(space).n, 20000);

    // 单独新增被并发抢占时直接返回 507
    db.prepare('DELETE FROM records WHERE space=? AND id=?').run(space, 'ev:racer');
    raced = false;
    const solo = await post([{ id: 'ev:late2', updatedAt: 2, deleted: false, data: 'nope' }], racingDB);
    assert.equal(solo.status, 507);
    assert.equal((await solo.json()).error, 'quota_exceeded');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM records WHERE space=?').get(space).n, 20000);
  } finally {
    db.close();
  }
});

await scenario('P1-06 客户端在 19999 条混合批次下同步更新/删除/首个新增，并提示未上传新增', async ({ device, db }) => {
  const a = await device();
  await a.evaluate(async () => {
    store.upsertEvent({ ...fixture, id: 'u', title: '原内容' });
    store.upsertEvent({ ...fixture, id: 'd', title: '待删除' });
    await sync.enableSync();
  });
  fillSpace(db, 19999, 'ev:u');

  await a.clock.setFixedTime(now + 1000);
  await a.evaluate(() => {
    store.upsertEvent({ ...store.getEvent('u'), title: '满额后更新' });
    store.deleteEvent('d');
    store.upsertEvent({ ...fixture, id: 'n1', title: '第 1 条新增' });
    store.upsertEvent({ ...fixture, id: 'n2', title: '第 2 条新增' });
  });
  const status = await a.evaluate(async () => {
    await sync.syncNow('manual');
    return sync.syncStatus();
  });
  assert.match(status.lastError, /同步空间已满.*1 条/);
  const acked = await a.evaluate(() => meta().acked);
  assert.ok(acked['ev:u'] === now + 1000);
  assert.ok(acked['ev:d'] === now + 1000);
  assert.ok(acked['ev:n1'] === now + 1000);
  assert.equal(acked['ev:n2'], undefined);
  assert.equal(db.prepare('SELECT deleted FROM records WHERE id=?').get('ev:d').deleted, 1);
  assert.equal(db.prepare('SELECT id FROM records WHERE id=?').get('ev:n2'), undefined);
});

for (const n of [600, 1200]) {
  await scenario(`P1-11 ${n} 条未上传记录分批上传仅序列化和加密 1 次/条（O(N)）`, async ({ device, requests }) => {
    const a = await device();
    const result = await a.evaluate(async ({ n, now }) => {
      const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      const origStringify = JSON.stringify;
      let encrypts = 0;
      let recordStringifies = 0;
      crypto.subtle.encrypt = (...args) => { encrypts++; return origEncrypt(...args); };
      JSON.stringify = (val, ...rest) => {
        if (val && typeof val === 'object' && val.type === 'event' && val.event) recordStringifies++;
        return origStringify(val, ...rest);
      };
      try {
        const events = Array.from({ length: n }, (_, i) => ({
          id: 'perf-' + i, date: '2027-01-15', time: '09:00', category: 'other',
          title: '合成事件' + i, createdAt: now + i, updatedAt: now + i,
        }));
        localStorage.setItem('babyrecord.v1', JSON.stringify({ version: 1, events, settings: {} }));
        store.refresh();
        await sync.enableSync();
        return {
          encrypts,
          recordStringifies,
          ackedCount: Object.keys(meta().acked).filter(k => k.startsWith('ev:')).length,
          lastError: sync.syncStatus().lastError,
          key: meta().key,
        };
      } finally {
        crypto.subtle.encrypt = origEncrypt;
        JSON.stringify = origStringify;
      }
    }, { n, now });

    assert.equal(result.lastError, '');
    assert.equal(result.ackedCount, n);
    const uploadRounds = requests.length;
    assert.equal(uploadRounds, Math.ceil(n / 300));
    assert.equal(result.encrypts, n, `期望 encrypts=${n}（修改前 600→900，1200→3000），实际=${result.encrypts}`);
    assert.equal(result.recordStringifies, n, `期望 recordStringifies=${n}，实际=${result.recordStringifies}`);

    // 另一台设备完整拉取并核对内容一致
    const b = await device();
    const pulled = await b.evaluate(async key => {
      await sync.enableSync(key);
      return { count: store.events().length, first: store.getEvent('perf-0')?.title, last: store.getEvent('perf-' + (store.events().length - 1))?.title };
    }, result.key);
    assert.deepEqual(pulled, { count: n, first: '合成事件0', last: '合成事件' + (n - 1) });
    console.log(`PERF n=${n} uploadRounds=${uploadRounds} totalRequests=${requests.length} encrypts=${result.encrypts} recordStringifies=${result.recordStringifies}`);
  });
}

await scenario('P1-11 按字节分批（含照片、超限条目、生长、用药、照护）每条最多加密 1 次且结果一致', async ({ device, requests }) => {
  const a = await device();
  await a.evaluate(() => sync.enableSync());
  const startReqs = requests.length;
  const result = await a.evaluate(async ({ now }) => {
    const rnd = (len) => {
      let s = '';
      while (s.length < len) s += 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      return s.slice(0, len);
    };
    const photos = Array.from({ length: 80 }, (_, i) => ({
      id: 'p' + i, takenAt: now - i * 1000, createdAt: now, updatedAt: now + i,
      kind: 'photo', thumbData: 'data:image/jpeg;base64,' + rnd(i < 2 ? 40000 : 16000),
    }));
    const growth = Array.from({ length: 20 }, (_, i) => ({
      id: 'g' + i, date: '2027-01-15', weight: 3 + i / 100, updatedAt: now + i,
    }));
    const meds = Array.from({ length: 5 }, (_, i) => ({
      id: 'm' + i, name: '药' + i, start: '2027-01-15', updatedAt: now + i,
    }));
    const care = Array.from({ length: 10 }, (_, i) => ({
      id: 'c' + i, kind: 'face', date: '2027-01-15', time: '09:0' + (i % 10), updatedAt: now + i, deleted: false,
    }));
    localStorage.setItem('babyrecord.v1', JSON.stringify({
      version: 1, events: [], photos, growth, meds, care,
      settings: { babyName: '合成', profileUpdatedAt: now },
    }));
    store.refresh();

    const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let encrypts = 0;
    crypto.subtle.encrypt = (...args) => { encrypts++; return origEncrypt(...args); };
    try {
      await sync.syncNow('manual');
      const acked = Object.keys(meta().acked);
      return {
        encrypts,
        ph: acked.filter(k => k.startsWith('ph:')).length,
        gr: acked.filter(k => k.startsWith('gr:')).length,
        md: acked.filter(k => k.startsWith('md:')).length,
        care: acked.filter(k => k.startsWith('care:')).length,
        profile: acked.includes('profile'),
        lastError: sync.syncStatus().lastError,
        key: meta().key,
      };
    } finally {
      crypto.subtle.encrypt = origEncrypt;
    }
  }, { now });

  const totalItems = 80 + 20 + 5 + 10 + 1;
  const uploadRounds = requests.length - startReqs;
  assert.ok(uploadRounds >= 2, '应触发按字节多批上传');
  assert.equal(result.encrypts, totalItems, `包括超限照片与字节边界条目，每条也仅加密 1 次（${result.encrypts} vs ${totalItems}）`);
  assert.deepEqual([result.ph, result.gr, result.md, result.care, result.profile], [78, 20, 5, 10, true]);
  assert.match(result.lastError, /2 条数据太大未上传/);

  const b = await device();
  const pulled = await b.evaluate(async key => {
    await sync.enableSync(key);
    return [store.photos().length, store.growth().length, store.meds().length, store.care().length, store.state.settings.babyName];
  }, result.key);
  assert.deepEqual(pulled, [78, 20, 5, 10, '合成']);
  console.log(`PERF mixed uploadRounds=${uploadRounds} encrypts=${result.encrypts}/${totalItems}`);
});
