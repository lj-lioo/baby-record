import assert from 'node:assert/strict';
import { test } from 'node:test';
import { event, failWrites, isolated, now, paired, syncNow } from './support/defect-lab.mjs';

const rid = 'ev:' + event.id;
const raw = (page, key = 'babyrecord.v1') => page.evaluate(k => localStorage.getItem(k), key);
const setRaw = (page, value, key = 'babyrecord.v1') =>
  page.evaluate(({ k, v }) => localStorage.setItem(k, v), { k: key, v: value });
const deleted = (db, id) => db.prepare('SELECT deleted FROM records WHERE id = ?').get(id)?.deleted;
const spaces = (db, id) => db.prepare('SELECT COUNT(DISTINCT space) n FROM records WHERE id = ? AND deleted = 0').get(id).n;

async function readFromEmpty(device, key) {
  const reader = await device();
  const data = await reader.evaluate(async key => {
    await sync.enableSync(key);
    return {
      events: store.events().map(e => ({ id: e.id, title: e.title })),
      photos: store.photos().map(p => ({ id: p.id, note: p.note })),
      growth: store.growth().map(g => g.id),
      meds: store.meds().map(m => m.id),
      care: store.care().filter(c => !c.deleted).map(c => c.id),
    };
  }, key);
  await reader.close();
  return data;
}

await test('P0-02 默认安全合并保留本机与云端记录，差异摘要准确且旧备份缺项不发删除', { timeout: 15000 }, () =>
  isolated(async ({ device, db, requests }) => {
    const page = await device();
    const careId = await page.evaluate(async () => {
      store.upsertEvent({ ...fixture, id: 'keep', title: '保留项' });
      store.upsertEvent({ ...fixture, id: 'update', title: '旧标题' });
      store.upsertGrowth({ id: 'height', date: fixture.date, height: 60 });
      store.upsertMed({ id: 'med', name: '维生素', start: fixture.date });
      store.upsertPhoto({ id: 'photo', note: '合影' });
      const care = store.addCare([{ kind: 'face', date: fixture.date, time: '09:00' }])[0];
      await sync.enableSync();
      return care.id;
    });
    const ids = ['ev:keep', 'ev:update', 'gr:height', 'md:med', 'ph:photo', 'care:' + careId];
    assert.deepEqual(ids.map(id => deleted(db, id)), ids.map(() => 0));

    await page.clock.setFixedTime(now + 2000);
    const backupText = JSON.stringify({
      app: 'baby-record',
      data: {
        events: [
          { ...event, id: 'keep', title: '过期标题', updatedAt: now - 1000 },
          { ...event, id: 'update', title: '新标题', updatedAt: now + 1000 },
          { ...event, id: 'added', title: '旧备份新增' },
        ],
        settings: { babyName: '旧资料', profileUpdatedAt: 1 },
      },
    });
    const originalBackup = backupText;
    const summary = await page.evaluate(text => store.previewImport(text), backupText);
    assert.deepEqual(summary, { added: 1, updated: 1, localOnly: 4, syncedOnly: 0, skipped: 1 });
    assert.equal(backupText, originalBackup);

    // 走真实设置页导入弹层：打开时同步暂停，默认选择安全合并。
    await page.evaluate(async () => {
      const { renderSettings } = await import('/js/views/settings.js');
      renderSettings(document.querySelector('#view'));
    });
    await page.setInputFiles('#fileImport', {
      name: 'backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(backupText, 'utf8'),
    });
    await page.locator('#sheet').waitFor({ state: 'visible' });
    const sheetText = await page.locator('#sheet').innerText();
    assert.match(sheetText, /新增 1 条/);
    assert.match(sheetText, /更新 1 条/);
    assert.match(sheetText, /保留备份里没有的 4 条/);
    assert.match(sheetText, /跳过 1 条/);
    assert.match(sheetText, /本页同步已暂停/);

    const sentBefore = requests.length;
    await page.evaluate(() => sync.syncNow('should-be-paused'));
    assert.equal(requests.length, sentBefore);

    await page.click('[data-mode=merge]');
    await page.locator('#toast').filter({ hasText: '合并成功，共 3 个事项' }).waitFor();
    await page.waitForFunction(() => sync.syncStatus().running === false && sync.syncStatus().lastSyncAt === Date.now());

    const after = await page.evaluate(() => ({
      events: Object.fromEntries(store.events().map(e => [e.id, [e.title, e.updatedAt]])),
      growth: store.growth().map(g => g.id),
      meds: store.meds().map(m => m.id),
      photos: store.photos().map(p => p.id),
      care: store.care().filter(c => !c.deleted).map(c => c.id),
    }));
    assert.deepEqual(after.events.keep, ['保留项', now]);
    assert.deepEqual(after.events.update, ['新标题', now + 1000]);
    assert.deepEqual(after.events.added, ['旧备份新增', 1]);
    assert.deepEqual([after.growth, after.meds, after.photos, after.care], [['height'], ['med'], ['photo'], [careId]]);

    // 云端无任何删除标记，且新旧记录全部保留。
    const sent = requests.slice(sentBefore).flatMap(r => r.changes);
    assert.equal(sent.some(c => c.deleted), false);
    assert.deepEqual([...ids, 'ev:added'].map(id => deleted(db, id)), [...ids, 'ev:added'].map(() => 0));

    // 已确认且本机与备份都缺少的条目（非删除），合并时清掉确认并重拉，不发删除标记。
    await page.evaluate(t => {
      const m = meta();
      m.acked['ev:keep'] = t;
      delete m.dels['ev:keep'];
      const d = disk();
      d.events = d.events.filter(e => e.id !== 'keep');
      localStorage.setItem('babyrecord.sync', JSON.stringify(m));
      localStorage.setItem('babyrecord.v1', JSON.stringify(d));
    }, now);
    const reloaded = await device(page.context());
    const ghostPreview = await reloaded.evaluate(text => store.previewImport(text), JSON.stringify({ events: [] }));
    assert.equal(ghostPreview.syncedOnly, 1);
    await reloaded.evaluate(text => store.importJSON(text), JSON.stringify({ events: [] }));
    await syncNow(reloaded);
    assert.equal(requests.at(-1).changes.some(c => c.deleted), false);
    assert.equal(deleted(db, 'ev:keep'), 0);
    assert.equal(await reloaded.evaluate(() => store.getEvent('keep')?.title), '保留项');
    await reloaded.close();
  }));

await test('P0-02 仅恢复本机覆盖本机并暂停同步，重连不把云端缺失项删掉', { timeout: 15000 }, () =>
  isolated(async ({ device, db, requests }) => {
    const page = await device();
    const careId = await page.evaluate(async () => {
      store.updateSettings({ babyName: '当前名', memberRole: '爸爸', photoApi: 'https://photo.test' });
      store.upsertEvent({ ...fixture, id: 'old-keep', title: '保留' });
      store.upsertEvent({ ...fixture, id: 'cloud-only', title: '云端独有' });
      store.upsertGrowth({ id: 'g1', date: fixture.date, height: 61 });
      const c = store.addCare([{ kind: 'face', date: fixture.date, time: '08:00' }])[0];
      localStorage.setItem('babyrecord.alarmPending.x', '{}');
      localStorage.setItem('babyrecord.inviteSecret', 'secret');
      await sync.enableSync();
      return c.id;
    });
    const backup = JSON.stringify({
      events: [{ ...event, id: 'old-keep', title: '备份标题', updatedAt: now + 500 }],
      settings: { babyName: '备份名', profileUpdatedAt: now + 500 },
    });
    await page.evaluate(async () => {
      const { renderSettings } = await import('/js/views/settings.js');
      renderSettings(document.querySelector('#view'));
    });
    await page.setInputFiles('#fileImport', {
      name: 'restore.json',
      mimeType: 'application/json',
      buffer: Buffer.from(backup, 'utf8'),
    });
    await page.locator('#sheet details summary').click();
    await page.click('[data-mode=local]');
    await page.locator('#toast').filter({ hasText: '已仅恢复本机，云同步已暂停' }).waitFor();

    const state = await page.evaluate(() => ({
      events: store.events().map(e => [e.id, e.title]),
      growth: store.growth().length,
      care: store.care().length,
      settings: [store.state.settings.babyName, store.state.settings.memberRole, store.state.settings.photoApi],
      meta: meta(),
      pending: localStorage.getItem('babyrecord.alarmPending.x'),
      invite: localStorage.getItem('babyrecord.inviteSecret'),
    }));
    assert.deepEqual(state.events, [['old-keep', '备份标题']]);
    assert.deepEqual([state.growth, state.care], [0, 0]);
    assert.deepEqual(state.settings, ['备份名', '爸爸', 'https://photo.test']);
    assert.equal(state.meta.enabled, false);
    assert.deepEqual(state.meta.acked, {});
    assert.deepEqual(state.meta.dels, {});
    assert.equal(state.meta.cursor, 0);
    assert.ok(state.meta.localScope);
    assert.deepEqual([state.pending, state.invite], [null, null]);

    const sentBefore = requests.length;
    await page.evaluate(() => sync.syncNow('paused'));
    assert.equal(requests.length, sentBefore);

    // 重新开启原家庭同步：不应产生删除标记，且能拉回云端独有数据。
    await page.evaluate(() => sync.enableSync());
    const uploaded = requests.slice(sentBefore).flatMap(r => r.changes);
    assert.equal(uploaded.some(c => c.deleted), false);
    assert.deepEqual(['ev:old-keep', 'ev:cloud-only', 'gr:g1', 'care:' + careId].map(id => deleted(db, id)), [0, 0, 0, 0]);
    const restored = await page.evaluate(() => ({
      events: store.events().map(e => e.id).sort(),
      growth: store.growth().map(g => g.id),
      care: store.care().filter(c => !c.deleted).map(c => c.id),
    }));
    assert.deepEqual(restored, { events: ['cloud-only', 'old-keep'], growth: ['g1'], care: [careId] });
  }));

await test('P0-02 损坏备份、取消、保护态与写入失败均拒绝导入且完整回滚', { timeout: 15000 }, () =>
  isolated(async ({ device, requests }) => {
    const page = await device();
    await page.evaluate(async () => {
      store.upsertEvent(fixture);
      localStorage.setItem('babyrecord.alarmPending.keep', '{"ok":1}');
      await sync.enableSync();
    });
    const beforeData = await raw(page);
    const beforeMeta = await raw(page, 'babyrecord.sync');
    const sentBefore = requests.length;

    const badBackups = [
      '{bad',
      '{}',
      '[]',
      JSON.stringify({ events: [{ ...event, id: 'dup' }, { ...event, id: 'dup' }] }),
      JSON.stringify({ events: [{ ...event, id: ' ' }] }),
      JSON.stringify({ events: [{ ...event, id: 'bad\0id' }] }),
      JSON.stringify({ events: [{ ...event, updatedAt: 0 }] }),
      JSON.stringify({ events: [{ ...event, date: 'not-a-date' }] }),
      JSON.stringify({ events: [{ ...event, reminders: 'bad' }] }),
      JSON.stringify({ events: [], care: [{ id: 'c1', kind: 'unknown' }] }),
    ];
    for (const bad of badBackups) {
      await assert.rejects(page.evaluate(t => store.previewImport(t), bad), /备份文件损坏或格式不正确/);
      await assert.rejects(page.evaluate(t => store.importJSON(t), bad), /备份文件损坏或格式不正确/);
    }
    assert.equal(await raw(page), beforeData);
    assert.equal(await raw(page, 'babyrecord.sync'), beforeMeta);

    // 取消导入不改变数据，并恢复暂停态。
    await page.evaluate(async () => {
      const { renderSettings } = await import('/js/views/settings.js');
      renderSettings(document.querySelector('#view'));
    });
    await page.setInputFiles('#fileImport', {
      name: 'cancel.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ events: [{ ...event, id: 'new-one' }] }), 'utf8'),
    });
    await page.click('[data-a=no]');
    assert.equal(await raw(page), beforeData);
    assert.equal(await raw(page, 'babyrecord.sync'), beforeMeta);
    await syncNow(page);
    assert.equal(requests.length, sentBefore + 1);

    // 写入失败（含 local 模式）：主库、sync meta 和 familyKeys 均完整回滚。
    const valid = JSON.stringify({ events: [{ ...event, id: 'rollback-new', updatedAt: now + 100 }] });
    for (const mode of ['merge', 'local']) {
      const restore = await failWrites(page, 'babyrecord.v1');
      await assert.rejects(page.evaluate(({ text, mode }) => store.importJSON(text, { mode }), { text: valid, mode }), /fixture quota/);
      assert.equal(await restore(), 1);
      assert.equal(await raw(page), beforeData);
      assert.equal(await raw(page, 'babyrecord.sync'), beforeMeta);
      assert.equal(await raw(page, 'babyrecord.alarmPending.keep'), '{"ok":1}');
    }

    // 保护态拒绝导入与重置。
    await setRaw(page, '{corrupted');
    const blocked = await device(page.context());
    assert.equal(await blocked.evaluate(() => store.loadStatus), 'protected');
    await assert.rejects(blocked.evaluate(t => store.previewImport(t), valid), /读取失败/);
    await assert.rejects(blocked.evaluate(t => store.importJSON(t), valid), /读取失败/);
    await assert.rejects(blocked.evaluate(() => store.resetAll()), /读取失败/);
    await blocked.close();
  }));

await test('P0-02 清空本机并断开同步不删除云端全家记录，重连可完整恢复', { timeout: 15000 }, () =>
  isolated(async ({ device, db, requests }) => {
    const page = await device();
    const key = await page.evaluate(async () => {
      store.upsertEvent(fixture);
      store.upsertGrowth({ id: 'g1', date: fixture.date, height: 55 });
      store.addCare([{ kind: 'face', date: fixture.date, time: '10:00' }]);
      localStorage.setItem('babyrecord.alarmPending.test', '1');
      localStorage.setItem('babyrecord.agenda.test', '1');
      localStorage.setItem('babyrecord.inviteSecret', 'sec');
      const status = await sync.enableSync();
      const { renderSettings } = await import('/js/views/settings.js');
      renderSettings(document.querySelector('#view'));
      return status.key;
    });
    assert.equal(await page.locator('#btnReset').innerText(), '清空本机并断开同步');
    await page.click('#btnReset');
    assert.match(await page.locator('#sheet').innerText(), /只清本机，不删云端全家记录/);
    const sentBefore = requests.length;
    await page.click('[data-a=yes]');
    await page.locator('#toast').filter({ hasText: '已清空本机并断开同步，云端记录保留' }).waitFor();

    const after = await page.evaluate(() => ({
      events: store.events().length,
      growth: store.growth().length,
      care: store.care().length,
      status: sync.syncStatus(),
      extraKeys: ['babyrecord.alarmPending.test', 'babyrecord.agenda.test', 'babyrecord.inviteSecret']
        .map(k => localStorage.getItem(k)),
    }));
    assert.deepEqual([after.events, after.growth, after.care], [0, 0, 0]);
    assert.equal(after.status.enabled, false);
    assert.equal(after.status.key, '');
    assert.deepEqual(after.extraKeys, [null, null, null]);

    await page.evaluate(() => sync.syncNow('after-reset'));
    assert.equal(requests.length, sentBefore);
    assert.equal(deleted(db, rid), 0);
    assert.equal(deleted(db, 'gr:g1'), 0);

    const cloud = await readFromEmpty(device, key);
    assert.deepEqual(cloud.events, [{ id: event.id, title: event.title }]);
    assert.deepEqual(cloud.growth, ['g1']);
    assert.equal(cloud.care.length, 1);
  }));

await test('P0-03 首次空库加入家庭与同家庭重连正常，不泄露明文密钥指纹', { timeout: 15000 }, () =>
  isolated(async ({ device, requests }) => {
    const [a, b] = await paired(device);
    const key = await a.evaluate(() => meta().key);
    const metaB = await b.evaluate(() => meta());
    assert.ok(metaB.localScope);
    assert.equal(metaB.localScope.includes(key), false);
    assert.equal(await b.evaluate(() => store.getEvent(fixture.id).title), event.title);

    // 同一家庭断线重连合并本机离线新增，不要求切换确认。
    await b.evaluate(() => {
      sync.disableSync();
      store.upsertEvent({ ...fixture, id: 'offline-same', title: '同家庭离线新增' });
    });
    await b.evaluate(k => sync.enableSync(k), key);
    await syncNow(a);
    assert.equal(await a.evaluate(() => store.getEvent('offline-same')?.title), '同家庭离线新增');
    assert.ok(requests.length > 0);
  }));

await test('P0-03 切换家庭严格拦截并隔离 Store、相册队列、缩略图缓存与旧家庭键', { timeout: 15000 }, () =>
  isolated(async ({ device, db }) => {
    const famA = await device(), famB = await device();
    const keyA = await famA.evaluate(async () => {
      const { writeThumb } = await import('/js/thumbs.js');
      const sampleThumb = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      await writeThumb('shared-photo', sampleThumb);
      store.upsertEvent({ ...fixture, id: 'a-only', title: '家庭A日程' });
      store.upsertPhoto({ id: 'shared-photo', note: '家庭A照片' });
      store.upsertGrowth({ id: 'a-growth', date: fixture.date, height: 60 });
      store.upsertMed({ id: 'a-med', name: '家庭A用药', start: fixture.date });
      store.addCare([{ kind: 'face', date: fixture.date, time: '09:00' }]);
      localStorage.setItem('babyrecord.alarmPending.a', '1');
      localStorage.setItem('babyrecord.agenda.a', '1');
      localStorage.setItem('agenda.web', '1');
      window.photos = await import('/js/photos.js');
      window.BABY_CONFIG.photoApi = location.origin;
      const canvas = document.createElement('canvas');
      const file = await new Promise(resolve => canvas.toBlob(resolve));
      await photos.addPhotoFromFile(file, { upload: false });
      window.BABY_CONFIG.photoApi = '';
      return (await sync.enableSync()).key;
    });
    const keyB = await famB.evaluate(async () => {
      store.upsertEvent({ ...fixture, id: 'b-only', title: '家庭B日程' });
      store.upsertPhoto({ id: 'shared-photo', note: '家庭B照片' });
      return (await sync.enableSync()).key;
    });
    assert.notEqual(keyA, keyB);
    assert.ok((await famA.evaluate(() => photos.getUploadSession().pending)) > 0);

    // 1) 直接程序调用 enableSync(keyB) 必须拒绝。
    const beforeData = await raw(famA);
    const beforeMeta = await raw(famA, 'babyrecord.sync');
    await assert.rejects(famA.evaluate(k => sync.enableSync(k), keyB), /确认清空本机并隔离旧家庭/);
    assert.equal(await raw(famA), beforeData);
    assert.equal(await raw(famA, 'babyrecord.sync'), beforeMeta);

    // 2) 取消切换（含配对链接 openPairSheet 入口）：原家庭完整保留。
    await famA.evaluate(async k => {
      const { openPairSheet } = await import('/js/views/settings.js');
      openPairSheet(k);
    }, keyB);
    await famA.click('#pairJoin');
    await famA.locator('#sheet').filter({ hasText: '清空本机并加入新家庭' }).waitFor();
    await famA.click('[data-a=no]');
    await famA.locator('#toast').filter({ hasText: '已取消切换家庭，原数据保留' }).waitFor();
    assert.equal(await raw(famA), beforeData);
    assert.equal(await raw(famA, 'babyrecord.sync'), beforeMeta);
    assert.ok((await famA.evaluate(() => photos.getUploadSession().pending)) > 0);

    // 3) 确认切换但网络拉取失败（返回 503）：仍是家庭 A。
    await famA.route('**/v1/sync', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' }));
    try {
      await assert.rejects(famA.evaluate(k => sync.enableSync(k, { confirmSwitch: () => true }), keyB));
    } finally {
      await famA.unroute('**/v1/sync').catch(() => {});
    }
    assert.equal(await raw(famA), beforeData);
    assert.equal(await raw(famA, 'babyrecord.sync'), beforeMeta);

    // 4) 确认切换但写主库失败：meta 与 familyKeys 全部回滚。
    const restore = await failWrites(famA, 'babyrecord.v1');
    await assert.rejects(famA.evaluate(k => sync.enableSync(k, { confirmSwitch: () => true }), keyB), /fixture quota/);
    assert.equal(await restore(), 1);
    assert.equal(await raw(famA), beforeData);
    assert.equal(await raw(famA, 'babyrecord.sync'), beforeMeta);
    assert.equal(await raw(famA, 'babyrecord.alarmPending.a'), '1');

    // 5) 确认切换成功（通过设置页粘贴入口）：完全隔离！
    await famA.evaluate(async () => {
      sync.disableSync();
      const { renderSettings } = await import('/js/views/settings.js');
      renderSettings(document.querySelector('#view'));
    });
    await famA.fill('#syncPaste', keyB);
    await famA.click('#btnSyncJoin');
    await famA.locator('#sheet').filter({ hasText: '清空本机并加入新家庭' }).waitFor();
    await famA.click('[data-a=yes]');
    await famA.locator('#toast').filter({ hasText: '已连接家庭同步' }).waitFor();

    const switched = await famA.evaluate(async () => {
      const { readThumb } = await import('/js/thumbs.js');
      return {
        events: store.events().map(e => e.id),
        photos: store.photos().map(p => ({ id: p.id, note: p.note })),
        growth: store.growth().length,
        meds: store.meds().length,
        care: store.care().length,
        thumb: await readThumb('shared-photo'),
        pending: photos.getUploadSession().pending,
        pendingIds: [...photos.getUploadSession().pendingIds],
        extraKeys: ['babyrecord.alarmPending.a', 'babyrecord.agenda.a', 'agenda.web'].map(k => localStorage.getItem(k)),
      };
    });
    assert.deepEqual(switched.events, ['b-only']);
    assert.deepEqual(switched.photos, [{ id: 'shared-photo', note: '家庭B照片' }]);
    assert.deepEqual([switched.growth, switched.meds, switched.care], [0, 0, 0]);
    assert.equal(switched.thumb, '');
    assert.deepEqual([switched.pending, switched.pendingIds], [0, []]);
    assert.deepEqual(switched.extraKeys, [null, null, null]);

    // 验证后续同步也不会把 A 的记录传到 B 或删掉 A。
    await syncNow(famA);
    const cloudA = await readFromEmpty(device, keyA);
    const cloudB = await readFromEmpty(device, keyB);
    assert.deepEqual(cloudA.events, [{ id: 'a-only', title: '家庭A日程' }]);
    assert.equal(cloudA.photos.length, 2);
    assert.ok(cloudA.photos.some(p => p.id === 'shared-photo' && p.note === '家庭A照片'));
    assert.ok(cloudA.photos.some(p => p.id !== 'shared-photo' && p.note === ''));
    assert.deepEqual(cloudA.growth, ['a-growth']);
    assert.deepEqual(cloudA.meds, ['a-med']);
    assert.equal(cloudA.care.length, 1);
    assert.deepEqual(cloudB.events, [{ id: 'b-only', title: '家庭B日程' }]);
    assert.deepEqual(cloudB.photos, [{ id: 'shared-photo', note: '家庭B照片' }]);
    assert.equal(spaces(db, 'ev:a-only'), 1);
    assert.equal(deleted(db, 'ev:a-only'), 0);

    // 兼容旧版无 localScope 的 babyrecord.sync：仍能拦截切换至新家庭。
    const legacy = await device();
    await legacy.evaluate(k => {
      localStorage.setItem('babyrecord.sync', JSON.stringify({ key: k, enabled: false }));
      store.upsertEvent({ ...fixture, id: 'legacy-a' });
    }, keyA);
    await assert.rejects(legacy.evaluate(k => sync.enableSync(k), keyB), /确认清空本机并隔离旧家庭/);
    assert.equal(await legacy.evaluate(() => store.getEvent('legacy-a').id), 'legacy-a');
    await legacy.close();
  }));

await test('P0-04 双标签页并发新增、降级无锁、同时读旧父版本修复及删除防复活', { timeout: 15000 }, () =>
  isolated(async ({ device }) => {
    const first = await device();
    const second = await device(first.context());
    // 禁用 navigator.locks 验证纯 optimistic concurrency 路径同样可靠。
    for (const p of [first, second]) {
      await p.evaluate(() => {
        try { Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }); } catch {}
      });
    }

    // 1) 顺序交错写入不同记录与不同集合、设置字段。
    await first.evaluate(() => {
      store.upsertEvent({ ...fixture, id: 'first', title: '第一条' });
      store.updateSettings({ babyName: '朝朝' });
    });
    await second.evaluate(() => {
      store.upsertEvent({ ...fixture, id: 'second', title: '第二条' });
      store.upsertGrowth({ id: 'g2', date: fixture.date, weight: 5.5 });
      store.updateSettings({ sound: false });
    });
    const checkMerged = async p => p.evaluate(() => ({
      events: store.events().map(e => e.id).sort(),
      diskEvents: disk().events.map(e => e.id).sort(),
      growth: store.growth().map(g => g.id),
      settings: [store.state.settings.babyName, store.state.settings.sound],
    }));
    await first.waitForFunction(() => store.events().length === 2);
    assert.deepEqual(await checkMerged(first), {
      events: ['first', 'second'], diskEvents: ['first', 'second'], growth: ['g2'], settings: ['朝朝', false],
    });
    assert.deepEqual(await checkMerged(second), {
      events: ['first', 'second'], diskEvents: ['first', 'second'], growth: ['g2'], settings: ['朝朝', false],
    });

    // 2) 模拟极端并发（双方读到同一父版本后互相覆盖落盘）：被覆盖页通过 storage 事件自动补写修复且无死循环。
    const racer1 = await device();
    const racer2 = await device(racer1.context());
    await racer1.evaluate(() => {
      window.writes = 0;
      const orig = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === 'babyrecord.v1') window.writes++;
        return orig.call(this, k, v);
      };
      store.upsertEvent({ ...fixture, id: 'race-1', title: '竞态1' });
    });
    // 构造与 race-1 相同父版本（''）的并发落盘快照，模拟两页在同一毫秒读到空库后先后写盘。
    await racer2.evaluate(() => {
      const sibling = {
        ...store.state,
        events: [{ ...fixture, id: 'race-2', title: '竞态2', updatedAt: Date.now() }],
        _local: { rev: 'sibling-r2', parent: '', scope: '' },
      };
      localStorage.setItem('babyrecord.v1', JSON.stringify(sibling));
      window.dispatchEvent(new StorageEvent('storage', { key: 'babyrecord.v1', newValue: JSON.stringify(sibling) }));
    });
    await racer1.waitForFunction(() => disk().events.length === 2);
    await racer2.waitForFunction(() => store.events().length === 2);
    const raceResult = await racer1.evaluate(() => ({
      events: disk().events.map(e => e.id).sort(),
      writes: window.writes,
    }));
    assert.deepEqual(raceResult.events, ['race-1', 'race-2']);
    assert.ok(raceResult.writes <= 3, '不应产生循环补写，实际写入次数: ' + raceResult.writes);

    // 3) 明确删除优先：另一页基于过期内存（同一事件循环内磁盘已删、storage 事件尚未送达）编辑已删除条目必须报错，不能复活。
    const stale = await device(racer1.context());
    await assert.rejects(stale.evaluate(() => {
      const ev = store.getEvent('race-1');
      if (!ev) throw Error('missing race-1');
      const d = disk();
      d.events = d.events.filter(e => e.id !== 'race-1');
      d._local = { ...d._local, parent: d._local.rev, rev: 'deleted-elsewhere' };
      localStorage.setItem('babyrecord.v1', JSON.stringify(d));
      store.upsertEvent({ ...ev, title: '过期编辑' });
    }), /另一页已删除这条记录/);
    assert.deepEqual(await racer1.evaluate(() => disk().events.map(e => e.id)), ['race-2']);
    await stale.close();
    await racer1.close();
    await racer2.close();
  }));

await test('P0-04 storage 事件不覆盖保护态，跨页换家庭/清空自动分离，sync meta 并发不互覆', { timeout: 15000 }, () =>
  isolated(async ({ device, db, send }) => {
    // 1) 保护态忽略 storage 事件，不覆盖损坏原文。
    const page = await device();
    await setRaw(page, '{broken');
    const protectedPage = await device(page.context());
    assert.equal(await protectedPage.evaluate(() => store.loadStatus), 'protected');
    await protectedPage.evaluate(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'babyrecord.v1', newValue: '{"events":[]}' }));
    });
    assert.equal(await protectedPage.evaluate(() => store.loadStatus), 'protected');
    assert.equal(await raw(protectedPage), '{broken');
    await protectedPage.close();

    // 2) 另一页清空/隔离家庭时，本页收到 storage 事件立即进入 detached 保护态并阻止旧数据回写。
    const t1 = await device(), t2 = await device(t1.context());
    await t1.evaluate(async () => {
      store.upsertEvent({ ...fixture, id: 'keep-a' });
      await sync.enableSync();
    });
    await t2.evaluate(() => store.resetAll());
    await t1.waitForFunction(() => store.loadStatus === 'protected');
    assert.match(await t1.evaluate(() => store.loadError), /另一页清空、恢复或切换家庭/);
    await assert.rejects(t1.evaluate(() => store.upsertEvent({ ...fixture, id: 'stale-write' })), /另一页清空/);
    assert.deepEqual(await t2.evaluate(() => disk().events), []);
    await t1.close();
    await t2.close();

    // 3) 多标签页 sync.js meta 并发写入保护：慢页不能用旧 meta 覆盖快页的新确认状态与游标。
    const s1 = await device(), s2 = await device(s1.context());
    for (const p of [s1, s2]) {
      await p.evaluate(() => {
        try { Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }); } catch {}
      });
    }
    await s1.evaluate(async () => {
      store.upsertEvent({ ...fixture, id: 'init' });
      await sync.enableSync();
    });
    await s2.evaluate(() => store.refresh());
    await s1.evaluate(() => store.upsertEvent({ ...fixture, id: 'slow-ev' }));

    // 拦截 s1 的 /v1/sync 响应（走本地 memoryD1 send，绝不发外网），等待 s2 先完成同步推进 cursor 与 acked。
    let release, gateTimer;
    let held = false;
    let gate = new Promise(resolve => { release = resolve; });
    const releaseOnce = () => { clearTimeout(gateTimer); release?.(); release = null; };
    gateTimer = setTimeout(releaseOnce, 5000);
    await s1.route('**/v1/sync', async route => {
      const req = route.request();
      const response = await send(new Request(req.url(), {
        method: 'POST', headers: req.headers(), body: req.postData(),
      }));
      const body = await response.text();
      if (!held) {
        held = true;
        await gate;
      }
      await route.fulfill({ status: response.status, contentType: 'application/json', body });
    });

    try {
      const slowPromise = s1.evaluate(() => sync.syncNow('slow'));
      await s1.waitForFunction(() => sync.syncStatus().running === true);
      await s2.clock.setFixedTime(now + 1000);
      await s2.evaluate(() => store.upsertEvent({ ...fixture, id: 'fast-ev' }));
      await syncNow(s2);
      const fastMeta = await s2.evaluate(() => meta());
      assert.ok(fastMeta.acked['ev:fast-ev']);

      releaseOnce();
      await slowPromise;

      const afterMeta = await s1.evaluate(() => meta());
      assert.equal(afterMeta.acked['ev:fast-ev'], fastMeta.acked['ev:fast-ev']);
      assert.ok(afterMeta.cursor >= fastMeta.cursor);
      assert.equal(deleted(db, 'ev:fast-ev'), 0);
    } finally {
      releaseOnce();
      await s1.unroute('**/v1/sync').catch(() => {});
      await s1.close();
      await s2.close();
    }
  }));

await test('P0-04 照护软删除墓碑跨页防复活（upsertCare / finishSleep）', { timeout: 15000 }, () =>
  isolated(async ({ device }) => {
    const page = await device();
    await page.evaluate(() => {
      const [face] = store.addCare([{ kind: 'face', date: fixture.date, time: '09:00' }]);
      const sleep = store.startSleep(fixture.date, '11:00');
      window.faceId = face.id;
      window.sleepId = sleep.id;
    });

    // 同一 JS 事件循环内模拟另一页写入照护软删除墓碑（storage 事件尚未送达）。
    const result = await page.evaluate(() => {
      const writeTombstone = id => {
        const d = disk();
        d.care = d.care.map(r => r.id === id ? { id, updatedAt: r.updatedAt + 100, deleted: true } : r);
        d._local = { ...d._local, parent: d._local.rev, rev: 'del-' + id };
        localStorage.setItem('babyrecord.v1', JSON.stringify(d));
      };
      const errors = [];
      writeTombstone(faceId);
      try {
        store.upsertCare({ ...store.getCare(faceId), note: '过期修改' });
      } catch (e) { errors.push(e.message); }
      const afterUpsert = disk().care.find(r => r.id === faceId);

      writeTombstone(sleepId);
      try {
        store.finishSleep(fixture.date, '12:30');
      } catch (e) { errors.push(e.message); }
      const afterSleep = disk().care.find(r => r.id === sleepId);
      return { errors, afterUpsert, afterSleep };
    });

    assert.equal(result.errors.length, 2);
    assert.match(result.errors[0], /另一页已删除这条记录/);
    assert.match(result.errors[1], /另一页已删除这条记录/);
    assert.equal(result.afterUpsert.deleted, true);
    assert.equal(result.afterSleep.deleted, true);
    await page.close();
  }));

await test('P0-03 enableSync 分页拉取按 id 去重，避免重复主键与已删记录回写', { timeout: 15000 }, () =>
  isolated(async ({ device }) => {
    const page = await device();
    const { keyB, page1, page2, v2 } = await page.evaluate(async () => {
      const core = await import('/js/sync-core.js');
      const key = core.newSyncKey();
      const { enc } = await core.deriveKeys(key);
      const t1 = Date.now(), t2 = t1 + 1000;
      const sealEv = async (id, title, updatedAt) => ({
        id: 'ev:' + id, updatedAt, deleted: false,
        data: await core.seal(enc, 'ev:' + id, updatedAt, {
          type: 'event', event: { ...fixture, id, title, updatedAt },
        }),
      });
      return {
        keyB: key,
        v2: t2,
        page1: [await sealEv('dup-update', '旧版标题', t1), await sealEv('dup-delete', '将被删除', t1)],
        page2: [
          await sealEv('dup-update', '新版标题', t2),
          { id: 'ev:dup-delete', updatedAt: t2, deleted: true, data: null },
        ],
      };
    });

    let round = 0;
    await page.route('**/v1/sync', async route => {
      round++;
      const payload = round === 1
        ? { cursor: 1, more: true, changes: page1, accepted: [], conflicts: [] }
        : { cursor: 2, more: false, changes: page2, accepted: [], conflicts: [] };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    });

    try {
      await page.evaluate(k => sync.enableSync(k), keyB);
      assert.equal(round, 2);
      const check = await page.evaluate(() => ({
        events: store.events().map(e => [e.id, e.title, e.updatedAt]),
        diskIds: disk().events.map(e => e.id),
        dels: meta().dels,
        acked: meta().acked,
        preview: store.previewImport(store.exportJSON()),
      }));
      assert.deepEqual(check.events, [['dup-update', '新版标题', v2]]);
      assert.deepEqual(check.diskIds, ['dup-update']);
      assert.equal(check.dels['ev:dup-delete'], v2);
      assert.equal(check.acked['ev:dup-delete'], v2);
      assert.equal(check.acked['ev:dup-update'], v2);
      assert.equal(check.preview.added, 0);
      assert.equal(check.preview.updated, 0);
    } finally {
      await page.unroute('**/v1/sync').catch(() => {});
      await page.close();
    }
  }));

await test('UX 微修：点遮罩关闭切换确认弹窗可恢复按钮；清空本机并发冲突显示准确提示', { timeout: 15000 }, () =>
  isolated(async ({ device }) => {
    const page = await device();
    const keyB = await page.evaluate(async () => {
      const { newSyncKey } = await import('/js/sync-core.js');
      store.upsertEvent(fixture);
      await sync.enableSync();
      sync.disableSync();
      const { renderSettings } = await import('/js/views/settings.js');
      renderSettings(document.querySelector('#view'));
      return newSyncKey();
    });

    // 1) 点击遮罩关闭 confirmSheet 后，#btnSyncJoin 应解除禁用并提示已取消。
    await page.fill('#syncPaste', keyB);
    await page.click('#btnSyncJoin');
    await page.locator('#sheet').filter({ hasText: '清空本机并加入新家庭' }).waitFor();
    await page.evaluate(() => document.querySelector('#sheetBackdrop').click());
    await page.locator('#toast').filter({ hasText: '已取消切换家庭，原数据保留' }).waitFor();
    assert.equal(await page.isDisabled('#btnSyncJoin'), false);

    // 2) 清空本机确认期间若状态已变更，应提示“记录已更新，请重新确认”而非存储空间错误。
    await page.click('#btnReset');
    await page.locator('#sheet').filter({ hasText: '只清本机，不删云端全家记录' }).waitFor();
    await page.evaluate(() => store.upsertEvent({ ...fixture, id: 'concurrent-change' }));
    await page.click('[data-a=yes]');
    await page.locator('#toast').filter({ hasText: '记录已更新，请重新确认' }).waitFor();
    assert.equal(await page.evaluate(() => store.events().length), 2);
    await page.close();
  }));

await test('P0 切换新家庭返回损坏密文、错类型或无效结构时立即中止，原家庭数据与队列完整保留', { timeout: 15000 }, () =>
  isolated(async ({ device }) => {
    const page = await device();
    const { keyB, cases } = await page.evaluate(async () => {
      const core = await import('/js/sync-core.js');
      store.upsertEvent({ ...fixture, id: 'a-keep', title: '家庭A' });
      window.photos = await import('/js/photos.js');
      window.BABY_CONFIG.photoApi = location.origin;
      const canvas = document.createElement('canvas');
      const file = await new Promise(resolve => canvas.toBlob(resolve));
      await photos.addPhotoFromFile(file, { upload: false });
      window.BABY_CONFIG.photoApi = '';
      await sync.enableSync();

      const key = core.newSyncKey();
      const { enc } = await core.deriveKeys(key);
      const t = Date.now() + 1000;
      const seal = (id, payload) => core.seal(enc, id, t, payload);
      return {
        keyB: key,
        cases: [
          ['ev-corrupt', { id: 'ev:bad', updatedAt: t, deleted: false, data: 'not-valid-cipher' }],
          ['ev-type', { id: 'ev:bad', updatedAt: t, deleted: false, data: await seal('ev:bad', { type: 'wrong' }) }],
          ['ph-corrupt', { id: 'ph:bad', updatedAt: t, deleted: false, data: 'bad' }],
          ['gr-type', { id: 'gr:bad', updatedAt: t, deleted: false, data: await seal('gr:bad', { type: 'event' }) }],
          ['md-type', { id: 'md:bad', updatedAt: t, deleted: false, data: await seal('md:bad', { type: 'growth' }) }],
          ['care-invalid', { id: 'care:bad', updatedAt: t, deleted: false, data: await seal('care:bad', { type: 'care', record: { id: 'bad', kind: 'unknown' } }) }],
          ['profile-corrupt', { id: core.PROFILE_ID, updatedAt: t, deleted: false, data: 'bad' }],
          ['profile-type', { id: core.PROFILE_ID, updatedAt: t, deleted: false, data: await seal(core.PROFILE_ID, { type: 'wrong' }) }],
        ],
      };
    });

    const beforeData = await raw(page);
    const beforeMeta = await raw(page, 'babyrecord.sync');
    const beforePending = await page.evaluate(() => photos.getUploadSession().pending);
    assert.ok(beforePending > 0);

    for (const [label, record] of cases) {
      await page.route('**/v1/sync', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ cursor: 9, more: false, changes: [record], accepted: [], conflicts: [] }),
      }));
      try {
        await assert.rejects(
          page.evaluate(k => sync.enableSync(k, { confirmSwitch: () => true }), keyB),
          /新家庭数据解密失败，已保留原家庭数据/,
          label,
        );
      } finally {
        await page.unroute('**/v1/sync').catch(() => {});
      }
      assert.equal(await raw(page), beforeData, label);
      assert.equal(await raw(page, 'babyrecord.sync'), beforeMeta, label);
      assert.equal(await page.evaluate(() => photos.getUploadSession().pending), beforePending, label);
    }
    await page.close();
  }));

await test('P1 删除后合并导入更新版再删除并同步，双层清除过期 meta.dels 且云端不复活', { timeout: 15000 }, () =>
  isolated(async ({ device, db }) => {
    const page = await device();
    const key = await page.evaluate(async () => {
      store.upsertEvent({ ...fixture, id: 'e1', title: '初始' });
      return (await sync.enableSync()).key;
    });
    assert.equal(deleted(db, 'ev:e1'), 0);

    // 1) 删除并同步
    await page.clock.setFixedTime(now + 1000);
    await page.evaluate(() => store.deleteEvent('e1'));
    await syncNow(page);
    assert.equal(deleted(db, 'ev:e1'), 1);
    assert.equal(await page.evaluate(() => meta().dels['ev:e1']), now + 1000);

    // 2) 安全合并导入更新版 e1（updatedAt > 删除时间）→ planImport 清除旧 meta.dels
    const backup = JSON.stringify({
      events: [{ ...event, id: 'e1', title: '合并恢复版', updatedAt: now + 2000 }],
    });
    await page.evaluate(text => store.importJSON(text, { mode: 'merge' }), backup);
    assert.equal(await page.evaluate(() => Object.hasOwn(meta().dels, 'ev:e1')), false);

    await page.clock.setFixedTime(now + 2000);
    await syncNow(page);
    assert.equal(deleted(db, 'ev:e1'), 0);
    assert.equal(await page.evaluate(() => meta().acked['ev:e1']), now + 2000);

    // 3) 再次删除并同步 → 云端确实删除
    await page.clock.setFixedTime(now + 3000);
    await page.evaluate(() => store.deleteEvent('e1'));
    await syncNow(page);
    assert.equal(deleted(db, 'ev:e1'), 1);
    const afterCloud = await readFromEmpty(device, key);
    assert.deepEqual(afterCloud.events, []);

    // 4) 第二层防御：模拟旧版本残留了 meta.dels[rid] < meta.acked[rid] 的活记录，再删并同步仍发出新墓碑
    await page.clock.setFixedTime(now + 4000);
    await page.evaluate(t => {
      store.upsertEvent({ ...fixture, id: 'e2', title: '第二层防御' });
      const m = meta();
      m.dels['ev:e2'] = t - 500;
      localStorage.setItem('babyrecord.sync', JSON.stringify(m));
    }, now + 4000);
    await syncNow(page);
    assert.equal(await page.evaluate(() => Object.hasOwn(meta().dels, 'ev:e2')), false);
    assert.equal(deleted(db, 'ev:e2'), 0);

    await page.clock.setFixedTime(now + 5000);
    await page.evaluate(t => {
      store.deleteEvent('e2');
      const m = meta();
      m.dels['ev:e2'] = t - 3000; // 人为注入 < acked 的过期 del
      localStorage.setItem('babyrecord.sync', JSON.stringify(m));
    }, now + 5000);
    await syncNow(page);
    assert.equal(deleted(db, 'ev:e2'), 1);
    await page.close();
  }));

await test('P2 切换家庭确认期间暂停本页后台同步避免误报状态变化，跨标签页变更仍被拦截', { timeout: 15000 }, () =>
  isolated(async ({ device, send }) => {
    const tab1 = await device();
    const famB = await device();
    await tab1.evaluate(async () => {
      store.upsertEvent({ ...fixture, id: 'a1', title: '家庭A' });
      await sync.enableSync();
    });
    const keyB = await famB.evaluate(async () => {
      store.upsertEvent({ ...fixture, id: 'b1', title: '家庭B' });
      return (await sync.enableSync()).key;
    });
    await famB.close();

    // 模拟本页后台 syncNow('open') 正在路上，同时用户触发切换家庭：确认期间本页再触发 online/bg 也不误伤。
    let release, gateTimer, held = false;
    const gate = new Promise(resolve => { release = resolve; });
    const releaseOnce = () => { clearTimeout(gateTimer); release?.(); release = null; };
    gateTimer = setTimeout(releaseOnce, 5000);
    await tab1.route('**/v1/sync', async route => {
      const req = route.request();
      const response = await send(new Request(req.url(), {
        method: 'POST', headers: req.headers(), body: req.postData(),
      }));
      const body = await response.text();
      if (!held) {
        held = true;
        await gate;
      }
      await route.fulfill({ status: response.status, contentType: 'application/json', body });
    });

    try {
      const bgPromise = tab1.evaluate(() => sync.syncNow('open'));
      await tab1.waitForFunction(() => sync.syncStatus().running === true);
      const switchPromise = tab1.evaluate(k => sync.enableSync(k, {
        confirmSwitch: async () => {
          window.dispatchEvent(new Event('online'));
          await sync.syncNow('bg');
          return true;
        },
      }), keyB);
      releaseOnce();
      await Promise.all([bgPromise, switchPromise]);
      assert.deepEqual(await tab1.evaluate(() => store.events().map(e => e.id)), ['b1']);
    } finally {
      releaseOnce();
      await tab1.unroute('**/v1/sync').catch(() => {});
    }

    // 跨标签页并发修改：确认期间若另一页更新 babyrecord.v1，仍必须拦截并报错。
    const tab2 = await device(tab1.context());
    const keyC = await tab1.evaluate(async () => {
      const { newSyncKey } = await import('/js/sync-core.js');
      return newSyncKey();
    });
    let notifyOpen, proceed, proceedTimer;
    const opened = new Promise(resolve => { notifyOpen = resolve; });
    const proceedPromise = new Promise(resolve => { proceed = resolve; });
    const releaseProceed = val => { clearTimeout(proceedTimer); proceed?.(val); proceed = null; };
    proceedTimer = setTimeout(() => releaseProceed(false), 5000);
    await tab1.exposeFunction('onSwitchOpen', () => { notifyOpen(); return proceedPromise; });
    try {
      const crossSwitch = tab1.evaluate(k => sync.enableSync(k, { confirmSwitch: () => window.onSwitchOpen() }), keyC);
      await opened;
      await tab2.evaluate(() => store.upsertEvent({ ...fixture, id: 'tab2-edit' }));
      releaseProceed(true);
      await assert.rejects(crossSwitch, /同步状态已变化，请重新确认/);
      assert.deepEqual(await tab1.evaluate(() => store.events().map(e => e.id).sort()), ['b1', 'tab2-edit']);
    } finally {
      releaseProceed(false);
      await tab2.close();
      await tab1.close();
    }
  }));
