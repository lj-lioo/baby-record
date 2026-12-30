import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { event, knownDefects } from '../support/defect-lab.mjs';

// reproCommand: node test/known-defects/sync.mjs
const defect = knownDefects(import.meta.url);
const rid = 'ev:' + event.id;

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
