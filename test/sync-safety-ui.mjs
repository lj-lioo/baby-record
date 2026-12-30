import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { event, failWrites, isolated, now, paired, syncNow } from './support/defect-lab.mjs';

const rid = 'ev:' + event.id;
const scenario = (name, fn) => test(name, { timeout: 15000 }, () => isolated(fn));
const settings = page => page.evaluate(async () => {
  const { renderSettings } = await import('/js/views/settings.js');
  renderSettings(document.querySelector('#view'));
});
const read = page => page.evaluate(() => store.getEvent(fixture.id));
const conflictCount = page => page.evaluate(() => sync.syncStatus().conflictCount);

await scenario('P0-06 旧协议原密文与删除重传均幂等，同时间不同密文或删除状态拒绝且返回当前记录', async ({ send }) => {
  const token = randomBytes(32).toString('base64url');
  async function post(change) {
    const res = await send(new Request('https://fixture.test/v1/sync', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token },
      body: JSON.stringify({ since: 2, changes: [change] }),
    }));
    assert.equal(res.status, 200);
    return res.json();
  }
  const live = { id: rid, updatedAt: now, deleted: false, data: 'fixture' };
  const del = { ...live, deleted: true, data: null };
  for (const winner of [live, { ...del, updatedAt: now + 1 }]) {
    for (let i = 0; i < 2; i++) {
      const res = await post(winner);
      assert.deepEqual([res.accepted, res.conflicts, res.changes], [[rid], [], []]);
    }
    for (const loser of winner.deleted ? [live] : [del, { ...live, data: 'other' }]) {
      const res = await post({ ...loser, updatedAt: winner.updatedAt });
      assert.deepEqual(res.accepted, []);
      assert.deepEqual(res.conflicts, [{ ...winner, seq: winner.deleted ? 2 : 1 }]);
    }
  }
});

await scenario('P0-06 同家庭旧格式重连，同一时刻不同标题收敛，设置提示可见，旧错误确认升级后也能恢复', async ({ device, requests }) => {
  const a = await device(), b = await device();
  const key = await a.evaluate(async () => {
    store.upsertEvent({ ...fixture, title: '标题 A' });
    return (await sync.enableSync()).key;
  });
  await b.evaluate(async key => {
    localStorage.setItem('babyrecord.sync', JSON.stringify({ key, enabled: false }));
    store.upsertEvent({ ...fixture, title: '标题 B' });
    await sync.enableSync(key);
  }, key);
  const { changes, response } = requests.at(-1);
  assert.deepEqual(changes.map(c => [c.id, c.updatedAt]), [[rid, now]]);
  assert.deepEqual(response.conflicts.map(c => [c.id, c.updatedAt]), [[rid, now]]);
  assert.equal(await conflictCount(b), 1);
  await settings(b);
  assert.match(await b.innerText('#syncState'), /同时修改.*云端/);
  assert.deepEqual(await read(b), await read(a));
  await b.evaluate(() => sync.syncNow('interval'));
  assert.equal(await conflictCount(b), 1);
  await b.evaluate(() => sync.syncNow('manual'));
  assert.equal(await conflictCount(b), 0);
  // 重建升级前已推进游标、已确认相同时间但内容分叉的磁盘状态。
  await b.evaluate(() => {
    const { key, cursor, acked, dels } = meta(), d = disk();
    d.events[0].title = '历史分叉';
    localStorage.setItem('babyrecord.v1', JSON.stringify(d));
    localStorage.setItem('babyrecord.sync', JSON.stringify({ key, enabled: true, cursor, acked, dels }));
  });
  const legacy = await device(b.context());
  await syncNow(legacy);
  assert.equal(requests.at(-1).since, 0);
  assert.equal(await conflictCount(legacy), 1);
  assert.deepEqual(await read(legacy), await read(a));
  for (const page of [a, legacy]) {
    await syncNow(page);
    assert.deepEqual(requests.at(-1).changes, []);
    assert.equal(requests.at(-1).since, 1);
  }
  const reader = await device();
  await reader.evaluate(k => sync.enableSync(k), key);
  assert.deepEqual(await read(reader), await read(a));
});

await scenario('P0-06 随机 IV 重加密相同内容，无误报或新序号，兼容仅返回 conflicts 的旧响应', async ({ device, requests }) => {
  const [a, b] = await paired(device);
  await b.evaluate(() => {
    const m = meta();
    m.acked = {};
    localStorage.setItem('babyrecord.sync', JSON.stringify(m));
  });
  await syncNow(b);
  const { changes, response } = requests.at(-1);
  assert.notEqual(changes[0].data, response.conflicts[0].data);
  assert.deepEqual([response.changes, response.cursor], [[], 1]);
  assert.equal(await conflictCount(b), 0);
  assert.deepEqual(await read(b), await read(a));
  await syncNow(b);
  assert.deepEqual(requests.at(-1).changes, []);
});

for (const deleteFirst of [false, true]) {
  await scenario('P0-06 同时间编辑与删除冲突，云端先保存' + (deleteFirst ? '删除' : '编辑'), async ({ device, requests }) => {
    const [a, b] = await paired(device);
    for (const page of [a, b]) await page.clock.setFixedTime(now + 1000);
    await a.evaluate(() => store.deleteEvent(fixture.id));
    await b.evaluate(() => store.upsertEvent({ ...fixture, title: '保留的编辑' }));
    const [first, second] = deleteFirst ? [a, b] : [b, a];
    await syncNow(first);
    await syncNow(second);
    assert.equal(requests.at(-1).response.conflicts[0].deleted, deleteFirst);
    assert.equal(await conflictCount(second), 1);
    assert.deepEqual(await read(a), await read(b));
    assert.equal((await read(a))?.title, deleteFirst ? undefined : '保留的编辑');
    for (const page of [a, b]) {
      await syncNow(page);
      assert.deepEqual(requests.at(-1).changes, []);
    }
  });
}

await scenario('P0-06 同时修改照护、资料、相册、生长和用药，旧 Worker 冲突格式亦可收敛', async ({ device }) => {
  const [a, b] = await paired(device);
  const id = await a.evaluate(() => store.addCare([{ kind: 'face', date: fixture.date, time: '09:00' }])[0].id);
  await syncNow(a);
  await syncNow(b);
  for (const [page, name] of [[a, '甲'], [b, '乙']]) {
    await page.clock.setFixedTime(now + 1000);
    await page.evaluate(({ id, name }) => {
      store.upsertCare({ ...store.getCare(id), note: name });
      store.updateSettings({ babyName: name });
      store.upsertPhoto({ id: 'photo', note: name });
      store.upsertGrowth({ id: 'growth', date: fixture.date, height: 60, note: name });
      store.upsertMed({ id: 'med', name, start: fixture.date });
    }, { id, name });
    await syncNow(page);
  }
  assert.equal(await conflictCount(b), 5);
  const snapshot = page => page.evaluate(() => {
    const { care, photos, growth, meds, settings } = disk();
    return [care, photos, growth, meds, settings.babyName];
  });
  assert.deepEqual(await snapshot(b), await snapshot(a));
});

await scenario('P1-02 离线删除重载后使用原时间，保留另一端后续完整编辑，兼顾四类硬删除', async ({ device, requests, db }) => {
  const [a, b] = await paired(device);
  await a.evaluate(() => {
    store.upsertPhoto({ id: 'p', note: '合成' });
    store.upsertGrowth({ id: 'g', date: fixture.date, height: 60 });
    store.upsertMed({ id: 'm', name: '合成', start: fixture.date });
  });
  await syncNow(a);
  await syncNow(b);
  const ids = [rid, 'ph:p', 'gr:g', 'md:m'];
  const t1 = now + 1000, t2 = now + 2000, t3 = now + 3000;
  await a.context().setOffline(true);
  await a.clock.setFixedTime(t1);
  const offline = await a.evaluate(() => {
    store.deleteEvent(fixture.id);
    store.deletePhoto('p');
    store.deleteGrowth('g');
    store.deleteMed('m');
    return [navigator.onLine, disk()._local.dels, JSON.parse(store.exportJSON()).data._local];
  });
  assert.deepEqual(offline, [false, Object.fromEntries(ids.map(id => [id, t1])), undefined]);
  await b.clock.setFixedTime(t2);
  const edited = await b.evaluate(() => store.upsertEvent({ ...store.getEvent(fixture.id), title: '较新', note: '完整保留', done: true }));
  await syncNow(b);
  const ctx = a.context();
  await a.close();
  await ctx.setOffline(false);
  const restored = await device(ctx);
  await restored.clock.setFixedTime(t3);
  await syncNow(restored);
  assert.deepEqual(requests.at(-1).changes.map(c => [c.id, c.updatedAt, c.deleted]), ids.map(id => [id, t1, true]));
  assert.deepEqual({ ...db.prepare('SELECT updated_at, deleted FROM records WHERE id=?').get(rid) }, { updated_at: t2, deleted: 0 });
  assert.deepEqual(await read(restored), edited);
  assert.equal(await restored.evaluate(id => disk()._local.dels?.[id], rid), undefined);
  await syncNow(b);
  assert.deepEqual(await read(b), edited);
  assert.deepEqual(await b.evaluate(() => [store.photos(), store.growth(), store.meds()]), [[], [], []]);
});

await scenario('P1-02 删除写失败回滚，合并更新清掉旧意图，再删用新时间，旧库无意图仍可同步', async ({ device, requests }) => {
  const [a] = await paired(device);
  const restore = await failWrites(a, 'babyrecord.v1');
  await assert.rejects(a.evaluate(() => store.deleteEvent(fixture.id)), /fixture quota/);
  assert.equal(await restore(), 1);
  assert.equal(await a.evaluate(() => disk()._local.dels), undefined);
  await syncNow(a);
  assert.deepEqual(requests.at(-1).changes, []);
  await a.clock.setFixedTime(now + 1000);
  await a.evaluate(() => {
    store.deleteEvent(fixture.id);
    store.importJSON(JSON.stringify({ events: [{ ...fixture, title: '更新', updatedAt: Date.now() + 100 }] }));
  });
  assert.equal(await a.evaluate(() => disk()._local.dels), undefined);
  await syncNow(a);
  await a.clock.setFixedTime(now + 2000);
  await a.evaluate(() => store.deleteEvent(fixture.id));
  await a.clock.setFixedTime(now + 3000);
  await syncNow(a);
  assert.equal(requests.at(-1).changes[0].updatedAt, now + 2000);
  await a.evaluate(() => store.upsertEvent({ ...fixture, id: 'legacy' }));
  await syncNow(a);
  await a.evaluate(() => {
    const d = disk();
    d.events = [];
    delete d._local.dels;
    localStorage.setItem('babyrecord.v1', JSON.stringify(d));
  });
  await syncNow(a);
  assert.deepEqual(requests.at(-1).changes.map(c => [c.id, c.deleted]), [['ev:legacy', true]]);
});

await scenario('P1-02 仅恢复本机和换家庭丢弃旧意图，不发送删除或采信备份内伪造的 _local', async ({ device, requests }) => {
  const [a, b] = await paired(device);
  const other = await device();
  const key = await other.evaluate(async () => { store.upsertEvent(fixture); return (await sync.enableSync()).key; });
  const start = requests.length;
  await a.evaluate(async () => {
    store.deleteEvent(fixture.id);
    store.importJSON(JSON.stringify({ events: [], _local: disk()._local }), { mode: 'local' });
    await sync.enableSync();
  });
  await b.evaluate(async key => {
    store.deleteEvent(fixture.id);
    await sync.enableSync(key, { confirmSwitch: () => true });
  }, key);
  for (const p of [a, b]) {
    assert.equal(await p.evaluate(() => disk()._local.dels), undefined);
    await syncNow(p);
    assert.equal((await read(p)).title, event.title);
  }
  assert.deepEqual(requests.slice(start).flatMap(r => r.changes), []);
});

await scenario('P0-06 同一毫秒删除并重建与再次编辑不能沿用上次确认', async ({ device, requests }) => {
  const [a, b] = await paired(device);
  await a.evaluate(() => {
    store.deleteEvent(fixture.id);
    store.upsertEvent({ ...fixture, title: '立即重建' });
    store.upsertGrowth({ id: 'g', date: fixture.date, height: 50 });
  });
  await syncNow(a);
  assert.ok(requests.at(-1).changes.find(c => c.id === rid).updatedAt > now);
  await a.evaluate(() => store.upsertGrowth({ ...store.getGrowth('g'), height: 60 }));
  await syncNow(a);
  await syncNow(b);
  assert.equal((await read(b)).title, '立即重建');
  assert.equal(await b.evaluate(() => store.getGrowth('g').height), 60);
});

await scenario('P1-04 坏密文、错类型与结构错误逐条隔离，健康同页和后页落盘，点立即同步从安全游标恢复', async ({ device, send }) => {
  const [a, b] = await paired(device);
  const start = await b.evaluate(() => meta().cursor);
  await settings(b);
  await a.clock.setFixedTime(now + 1000);
  await a.evaluate(() => {
    store.upsertEvent({ ...fixture, title: '恢复可见' });
    for (const id of ['type', 'shape', 'good', 'later']) store.upsertEvent({ ...fixture, id });
  });
  await syncNow(a);
  const [wrong, shape] = await a.evaluate(async () => {
    const core = await import('/js/sync-core.js');
    const { enc } = await core.deriveKeys(meta().key);
    return Promise.all([
      core.seal(enc, 'ev:type', Date.now(), { type: 'photo', photo: {} }),
      core.seal(enc, 'ev:shape', Date.now(), { type: 'event', event: { ...fixture, id: 'shape', reminders: [null] } }),
    ]);
  });
  const cursors = [];
  let corrupt = true;
  await b.route('**/v1/sync', async route => {
    const req = route.request();
    cursors.push(req.postDataJSON().since);
    const res = await send(new Request(req.url(), { method: 'POST', headers: req.headers(), body: req.postData() }));
    const body = await res.json();
    if (corrupt && body.changes.length === 5) {
      body.changes[0].data = 'broken';
      body.changes[1].data = wrong;
      body.changes[2].data = shape;
      body.changes.pop();
      body.cursor = body.changes.at(-1).seq;
      body.more = true;
    }
    await route.fulfill({ json: body });
  });
  await b.clock.setFixedTime(now + 2000);
  await b.evaluate(() => sync.syncNow());
  assert.deepEqual(cursors, [start, start + 4]);
  assert.deepEqual(await b.evaluate(() => [
    meta().cursor, meta().lastSyncAt, sync.syncStatus().failedCount, sync.syncStatus().running,
    disk().events.map(e => e.id), meta().acked['ev:type'], meta().acked['ev:fixture'],
  ]), [start, now, 3, false, ['fixture', 'good', 'later'], undefined, now]);
  assert.equal((await read(b)).title, event.title);
  assert.match(await b.innerText('#syncState'), /同步未完成.*3 条.*立即同步/);
  corrupt = false;
  await b.click('#btnSyncNow');
  await b.waitForFunction(() => !sync.syncStatus().running && !sync.syncStatus().lastError);
  assert.equal(cursors.at(-1), start);
  assert.deepEqual(await b.evaluate(() => [meta().cursor, meta().failedCount, disk().events.map(e => e.id).sort()]),
    [start + 5, 0, ['fixture', 'good', 'later', 'shape', 'type']]);
  assert.equal((await read(b)).title, '恢复可见');
  assert.match(await b.innerText('#syncState'), /上次同步/);
});

await scenario('P1-04 同时修改的冲突密文损坏不确认，重试后再裁决；切换家庭遇坏密文保留原库', async ({ device, db }) => {
  const [a, b] = await paired(device);
  await a.evaluate(() => store.upsertEvent({ ...fixture, title: '云端先写' }));
  await syncNow(a);
  await b.evaluate(() => store.upsertEvent({ ...fixture, title: '本机未确认' }));
  const data = db.prepare('SELECT data FROM records WHERE id=?').get(rid).data;
  const change = db.prepare('UPDATE records SET data=? WHERE id=?');
  change.run('broken', rid);
  await b.evaluate(() => sync.syncNow());
  assert.deepEqual(await b.evaluate(id => [meta().acked[id], sync.syncStatus().failedCount], rid), [now, 1]);
  assert.equal((await read(b)).title, '本机未确认');
  const other = await device();
  await other.evaluate(async () => { store.upsertEvent(fixture); await sync.enableSync(); });
  const snapshot = page => page.evaluate(() => [localStorage.getItem('babyrecord.v1'), localStorage.getItem('babyrecord.sync')]);
  const before = await snapshot(other);
  await assert.rejects(other.evaluate(k => sync.enableSync(k, { confirmSwitch: () => true }), await a.evaluate(() => meta().key)), /保留原家庭/);
  assert.deepEqual(await snapshot(other), before);
  change.run(data, rid);
  await syncNow(b);
  assert.equal(await conflictCount(b), 1);
  assert.deepEqual(await read(b), await read(a));
});

await scenario('P1-05 分页保存、完成保存与错误回写失败均退出同步中，自动触发和手动重试可恢复', async ({ device }) => {
  const [a] = await paired(device);
  await settings(a);
  for (const failAt of [1, 2]) {
    await a.clock.setFixedTime(now + failAt * 1000);
    const status = await a.evaluate(async failAt => {
      const original = Storage.prototype.setItem;
      let hits = 0;
      const states = [];
      const listener = e => states.push(e.detail.running);
      addEventListener('sync-status', listener);
      Storage.prototype.setItem = function (key, value) {
        if (key === 'babyrecord.sync' && ++hits >= failAt) throw new DOMException('fixture quota', 'QuotaExceededError');
        return original.call(this, key, value);
      };
      try {
        await Promise.all([sync.syncNow('online'), sync.syncNow('manual')]);
        const { running, lastError } = sync.syncStatus();
        return { running, lastError, states, hits };
      } finally {
        Storage.prototype.setItem = original;
        removeEventListener('sync-status', listener);
      }
    }, failAt);
    assert.equal(status.hits, failAt + 1);
    assert.deepEqual(status.states, [true, false]);
    assert.equal(status.running, false);
    assert.match(status.lastError, /同步信息保存失败.*重试/);
    assert.match(await a.innerText('#syncState'), /保存失败/);
    await syncNow(a);
    assert.match(await a.innerText('#syncState'), /上次同步/);
  }
  const restore = await failWrites(a, 'babyrecord.sync');
  await assert.rejects(a.evaluate(() => sync.disableSync()), /保存失败/);
  assert.equal(await restore(), 1);
  assert.equal(await a.evaluate(() => sync.syncStatus().running), false);
  await syncNow(a);
});

await scenario('P1-05 远端删除落盘后元数据失败，重载重试不把新编辑覆盖成更晚的删除', async ({ device, requests }) => {
  const [a, b] = await paired(device);
  await a.clock.setFixedTime(now + 1000);
  await a.evaluate(() => store.deleteEvent(fixture.id));
  await syncNow(a);
  await b.clock.setFixedTime(now + 3000);
  const restore = await failWrites(b, 'babyrecord.sync');
  await b.evaluate(() => sync.syncNow());
  assert.ok(await restore() > 0);
  assert.equal(await read(b), undefined);
  assert.equal(await b.evaluate(id => disk()._local.dels[id], rid), now + 1000);
  await a.clock.setFixedTime(now + 2000);
  await a.evaluate(() => store.upsertEvent({ ...fixture, title: '重新编辑' }));
  await syncNow(a);
  const retry = await device(b.context());
  await retry.clock.setFixedTime(now + 4000);
  await syncNow(retry);
  assert.equal(requests.at(-1).changes[0].updatedAt, now + 1000);
  assert.deepEqual(await read(retry), await read(a));
});

await scenario('P1-05 开启、启动升级及切换家庭同步信息写失败均保留可重试入口', async ({ device }) => {
  const page = await device();
  await page.evaluate(() => store.upsertEvent(fixture));
  const restore = await failWrites(page, 'babyrecord.sync');
  await assert.rejects(page.evaluate(() => sync.enableSync()), /保存失败/);
  assert.equal(await restore(), 1);
  assert.deepEqual(await page.evaluate(() => [sync.syncStatus().running, sync.syncStatus().enabled]), [false, false]);
  assert.match(await page.evaluate(() => sync.syncStatus().lastError), /保存失败/);
  await page.evaluate(() => sync.enableSync());
  const oldKey = await page.evaluate(() => meta().key);
  const next = await device();
  const key = await next.evaluate(async () => (await sync.enableSync()).key);
  const recover = await failWrites(page, 'babyrecord.sync');
  await assert.rejects(page.evaluate(k => sync.enableSync(k, { confirmSwitch: () => true }), key), /fixture quota/);
  assert.equal(await recover(), 1);
  assert.equal(await page.evaluate(() => meta().key === sync.syncStatus().key && !sync.syncStatus().running), true);
  assert.equal(await page.evaluate(k => meta().key === k, oldKey), true);
  assert.match(await page.evaluate(() => sync.syncStatus().lastError), /保存失败/);
  const release = await failWrites(page, 'babyrecord.sync');
  await page.evaluate(() => { BABY_CONFIG.appVersion = '1.21.0'; sync.initSync(); });
  await page.waitForFunction(() => !sync.syncStatus().running);
  assert.ok(await release() > 0);
  assert.match(await page.evaluate(() => sync.syncStatus().lastError), /保存失败/);
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await page.waitForFunction(() => !sync.syncStatus().running && !sync.syncStatus().lastError);
  assert.equal(await page.evaluate(() => meta().appVer), '1.21.0');
  await page.evaluate(k => sync.enableSync(k, { confirmSwitch: () => true }), key);
  assert.equal(await page.evaluate(k => meta().key === k, key), true);
});
