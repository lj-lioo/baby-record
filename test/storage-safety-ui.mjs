import assert from 'node:assert/strict';
import { test } from 'node:test';
import { event, failWrites, isolated, now, paired, syncNow } from './support/defect-lab.mjs';

const rid = 'ev:' + event.id;
const deleted = (db, id) => db.prepare('SELECT deleted FROM records WHERE id = ?').get(id)?.deleted;
const raw = page => page.evaluate(() => localStorage.getItem('babyrecord.v1'));
const setRaw = (page, value) => page.evaluate(value => localStorage.setItem('babyrecord.v1', value), value);
const versions = page => page.evaluate(() => {
  const { cursor, acked, dels, lastSyncAt } = meta();
  return { cursor, acked, dels, lastSyncAt };
});
const localState = page => page.evaluate(() => ({
  memory: store.state, saved: localStorage.getItem('babyrecord.v1'),
  pending: localStorage.getItem('babyrecord.alarmPending.' + fixture.id),
}));

async function failedAction(page, run, key = 'babyrecord.v1') {
  const before = await localState(page);
  const restore = await failWrites(page, key);
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await run();
  await page.locator('#toast').filter({ hasText: '本机保存失败' }).waitFor();
  assert.equal(await restore(), 1);
  assert.deepEqual(await localState(page), before);
}

// 检查真正的写盘次数及订阅者收到的状态，防止第一步成功、第二步失败。
async function singleCommit(page, run) {
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    const writes = [], published = [];
    Storage.prototype.setItem = function (key, value) {
      if (key === 'babyrecord.v1') writes.push(JSON.parse(value));
      return original.call(this, key, value);
    };
    const unsubscribe = store.subscribe(state => published.push(structuredClone(state)));
    window.finishCommit = () => {
      unsubscribe();
      Storage.prototype.setItem = original;
      return { writes, published, saved: disk() };
    };
  });
  await run();
  const { writes, published, saved } = await page.evaluate(() => finishCommit());
  assert.deepEqual(writes, [saved]);
  assert.deepEqual(published, [saved]);
  return saved;
}

await test('P0-01 首次空库可写，损坏时保留原文、暂停手动和自动同步，恢复重载后继续同步', () =>
  isolated(async ({ device, db, requests }) => {
    const page = await device();
    assert.equal(await raw(page), null);
    assert.equal(await page.evaluate(() => store.loadStatus), 'empty');
    await page.evaluate(async () => {
      store.upsertEvent(fixture);
      store.upsertGrowth({ id: 'height', date: fixture.date, height: 60 });
      store.upsertMed({ id: 'med', name: '合成用药', start: fixture.date });
      store.upsertPhoto({ id: 'photo' });
      await sync.enableSync();
    });
    const original = await raw(page);
    const before = await versions(page);
    const ids = [rid, 'ph:photo', 'gr:height', 'md:med'];
    assert.deepEqual(ids.map(id => before.acked[id]), ids.map(() => now));
    assert.deepEqual(ids.map(id => deleted(db, id)), [0, 0, 0, 0]);
    const sent = requests.length;
    const context = page.context();
    const invalid = [
      '{"events":[', '', 'null', 'false', '123', '"text"', '[]', '{}', '{"settings":{}}',
      ...['events', 'photos', 'growth', 'meds', 'care', 'snoozes'].map(key => JSON.stringify({ ...JSON.parse(original), [key]: null })),
      ...[{ events: [null] }, { events: [{}] }, { care: [42] }, { settings: [] }, { fired: 'invalid' }]
        .map(patch => JSON.stringify({ ...JSON.parse(original), ...patch })),
    ];
    // 最后一轮原文完好，单独模拟读取主键抛错。
    const denyRead = () => {
      const get = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === 'babyrecord.v1') {
          Storage.prototype.getItem = get;
          throw new DOMException('fixture denied', 'SecurityError');
        }
        return get.call(this, key);
      };
    };
    for (const value of [...invalid, original]) {
      await setRaw(page, value);
      const blocked = await device(context, value === original ? denyRead : undefined);
      assert.equal(await blocked.evaluate(() => store.loadStatus), 'protected');
      const restore = await failWrites(blocked, 'babyrecord.');
      const message = await blocked.evaluate(async () => {
        window.BABY_CONFIG.appVersion = 'fixture-upgrade';
        await import('/js/app.js');
        window.dispatchEvent(new Event('rerender'));
        window.dispatchEvent(new CustomEvent('select-date', { detail: fixture.date }));
        window.dispatchEvent(new Event('online'));
        await sync.syncNow('manual');
        return sync.syncStatus().lastError;
      });
      assert.match(message, /读取失败.*暂停.*同步.*恢复/);
      assert.equal(await blocked.locator('#view[role=alert]').innerText(), message);
      assert.deepEqual(await blocked.evaluate(() => syncErrors), [message, message]);
      await assert.rejects(blocked.evaluate(() => store.upsertEvent(fixture)), /读取失败/);
      await assert.rejects(blocked.evaluate(() => store.updateSettings({ sound: false })), /读取失败/);
      await assert.rejects(blocked.evaluate(() => store.deleteEvent(fixture.id)), /读取失败/);
      await assert.rejects(blocked.evaluate(() => store.exportJSON()), /读取失败/);
      await assert.rejects(blocked.evaluate(() => store.importJSON('{"events":[]}')), /读取失败/);
      await assert.rejects(blocked.evaluate(() => store.resetAll()), /读取失败/);
      await assert.rejects(blocked.evaluate(() => sync.enableSync()), /读取失败/);
      assert.equal(await restore(), 0);
      assert.deepEqual(await blocked.evaluate(() => [store.events().length, store.state.settings.sound]), [0, true]);
      assert.equal(await raw(blocked), value);
      assert.deepEqual(await versions(blocked), before);
      assert.equal(requests.length, sent);
      await blocked.close();
    }
    assert.deepEqual(ids.map(id => deleted(db, id)), [0, 0, 0, 0]);
    // 回到没有故障注入的页面，重新加载相同存储。
    const recovered = await device(context);
    assert.equal(await recovered.evaluate(() => store.loadStatus), 'ready');
    await syncNow(recovered);
    assert.equal(requests.length, sent + 1);
    assert.deepEqual(requests.at(-1).changes, []);
    await recovered.evaluate(() => store.upsertEvent({ ...store.events()[0], title: '更新日程' }));
    await syncNow(recovered);
    assert.deepEqual(requests.at(-1).changes.map(c => [c.id, c.deleted]), [[rid, false]]);
    assert.deepEqual(ids.map(id => deleted(db, id)), [0, 0, 0, 0]);
  }));

await test('P0-01 旧库允许缺少新集合，主键缺失时区分有效同步记录与已确认删除', () =>
  isolated(async ({ device, db, requests }) => {
    const page = await device();
    const old = JSON.stringify({ events: [{ ...event, updatedAt: 10 }], settings: { memberRole: '爸爸' } });
    await setRaw(page, old);
    const legacy = await device(page.context());
    assert.deepEqual(await legacy.evaluate(() => [store.loadStatus, store.events()[0].updatedAt, store.growth()]), ['ready', 10, []]);
    assert.equal(await raw(legacy), old);
    await legacy.evaluate(async () => {
      await sync.enableSync();
      localStorage.removeItem('babyrecord.v1');
    });
    const before = await versions(legacy);
    assert.equal(before.acked[rid], 10);
    const sent = requests.length;
    const missing = await device(page.context());
    assert.equal(await missing.evaluate(() => store.loadStatus), 'protected');
    await missing.evaluate(() => sync.syncNow());
    await assert.rejects(missing.evaluate(() => store.resetAll()), /读取失败/);
    assert.equal(await raw(missing), null);
    assert.deepEqual(await versions(missing), before);
    assert.equal(requests.length, sent);
    assert.equal(deleted(db, rid), 0);
    await setRaw(legacy, old);
    await legacy.evaluate(() => store.deleteEvent(fixture.id));
    await syncNow(legacy);
    const after = await versions(legacy);
    assert.equal(after.acked[rid], after.dels[rid]);
    assert.equal(deleted(db, rid), 1);
    await legacy.evaluate(() => localStorage.removeItem('babyrecord.v1'));
    const empty = await device(page.context());
    assert.equal(await empty.evaluate(() => store.loadStatus), 'empty');
    await syncNow(empty);
    assert.deepEqual(requests.at(-1).changes, []);
  }));

await test('P0-05 配额不足或写入中断时，状态、关联记录、提醒、缓存和通知均不提前改变', () =>
  isolated(async ({ device, db, requests }) => {
    const page = await device();
    await page.evaluate(async () => {
      const { writeThumb } = await import('/js/thumbs.js');
      await writeThumb('photo', 'fixture-thumb');
      store.upsertPhoto({ id: 'photo', thumbData: 'fixture-thumb' });
      store.upsertGrowth({ id: 'height', date: fixture.date, height: 60 });
      store.upsertMed({ id: 'med', name: '合成用药', start: fixture.date });
      store.updateSettings({ babyName: '合成资料' });
      store.addEvents([fixture, { ...fixture, id: 'done', done: true }, { ...fixture, id: 'dose', title: '维生素AD' }]);
      store.addSnooze({ id: 'later', eventId: fixture.id, fireAt: 1 });
      window.dose = { kind: 'dose', name: '维生素AD', date: fixture.date, time: '11:00' };
      const [record] = await store.recordCare([dose]);
      window.doseId = record.id;
      store.startSleep(fixture.date, '11:00');
      await sync.enableSync();
    });
    assert.equal(deleted(db, rid), 0);
    const before = await versions(page);
    const saved = await raw(page);
    await page.clock.setFixedTime(now + 1000);
    const result = await page.evaluate(async () => {
      const { removePhoto } = await import('/js/photos.js');
      const { readThumb } = await import('/js/thumbs.js');
      const { id, date } = fixture;
      const face = { kind: 'face', date, time: '10:00' };
      const actions = {
        addEvents: () => store.addEvents([{ ...fixture, id: 'new' }]),
        plan: () => store.addPlanEvents([{ ...fixture, id: 'plan' }], '2026-12-30'),
        upsertEvent: () => store.upsertEvent({ ...fixture, date: '2027-01-16' }),
        upsertEvents: () => store.upsertEvents([{ ...fixture, id: 'replacement' }], id),
        deleteEvent: () => store.deleteEvent(id),
        deleteEvents: () => store.deleteEvents([id, 'done']),
        done: () => store.setDone(id, true),
        undone: () => store.setDone('done', false),
        alarm: () => store.setAlarmAdded(id, true, 'sig', true),
        snooze: () => store.addSnooze({ id: 'other', eventId: id, fireAt: Date.now() }),
        fired: () => store.markFired('later'),
        settings: () => store.updateSettings({ babyBirthday: '2027-01-01' }),
        newPhoto: () => store.upsertPhoto({ id: 'new' }),
        editPhoto: () => store.upsertPhoto({ id: 'photo', note: '改动' }),
        removePhoto: () => removePhoto('photo'),
        editGrowth: () => store.upsertGrowth({ id: 'height', height: 70 }),
        deleteGrowth: () => store.deleteGrowth('height'),
        editMed: () => store.upsertMed({ id: 'med', name: '改动' }),
        deleteMed: () => store.deleteMed('med'),
        face: () => store.recordFaceWipe(date),
        recordCare: () => store.recordCare([face, { ...face, kind: 'urine' }]),
        finishSleep: () => store.finishSleep(date, '12:00'),
        deleteCare: () => store.deleteCare(doseId),
        editCare: () => store.upsertCare({ ...store.getCare(doseId), note: '改动' }),
        remoteCare: () => store.applyRemoteCare([{ id: doseId, deleted: true, updatedAt: Date.now() }]),
        remote: () => store.applyRemote({
          deletes: [id], photosDeletes: ['photo'], growthDeletes: ['height'], medsDeletes: ['med'],
          upserts: [{ ...fixture, id: 'remote' }], profile: { babyName: '改动', updatedAt: Date.now() },
        }),
        remoteEdits: () => store.applyRemote({
          growthUpserts: [{ id: 'height', height: 80 }], photosUpserts: [{ id: 'photo', note: '改动' }],
          medsUpserts: [{ id: 'med', name: '改动' }],
        }),
        reset: () => store.resetAll(),
        import: () => store.importJSON('{"events":[]}'),
      };
      const state = store.state, snapshot = JSON.stringify(state);
      const unchanged = () => state === store.state && snapshot === JSON.stringify(store.state);
      let hits = 0, notified = 0;
      const unsubscribe = store.subscribe(() => notified++);
      const original = Storage.prototype.setItem;
      try {
        for (const error of [new DOMException('fixture quota', 'QuotaExceededError'), Error('fixture interrupted')]) {
          Storage.prototype.setItem = function (key, value) {
            if (key !== 'babyrecord.v1') return original.call(this, key, value);
            if (!unchanged()) throw Error('写入前已改变状态');
            hits++;
            throw error;
          };
          for (const [name, act] of Object.entries(actions)) {
            let failure;
            try { await act(); } catch (e) { failure = e; }
            if (failure !== error || !unchanged()) throw Error(name + ' 未回滚或未报告原始错误 ' + failure);
          }
        }
      } finally { Storage.prototype.setItem = original; unsubscribe(); }
      return { count: Object.keys(actions).length, hits, notified, thumb: await readThumb('photo') };
    });
    assert.deepEqual(result, { count: 29, hits: 58, notified: 0, thumb: 'fixture-thumb' });
    assert.equal(await raw(page), saved);
    assert.deepEqual(await versions(page), before);
    await syncNow(page);
    assert.deepEqual(requests.at(-1).changes, []);
    assert.equal(deleted(db, rid), 0);
    assert.deepEqual(await page.evaluate(() => meta().dels), {});
  }));

await test('P0-05 设置、生长和用药界面在失败时保留原值，生成计划与生日同时提交', () =>
  isolated(async ({ device }) => {
    const page = await device();
    await page.evaluate(async () => {
      store.upsertGrowth({ id: 'height', date: fixture.date, height: 60 });
      store.upsertMed({ id: 'med', name: '合成用药', start: fixture.date });
      const { renderSettings } = await import('/js/views/settings.js');
      renderSettings(document.querySelector('#view'));
    });
    const saved = await raw(page);
    const restore = await failWrites(page, 'babyrecord.v1');
    await page.click('#soundOn');
    assert.equal(await page.isChecked('#soundOn'), true);
    assert.match(await page.innerText('#toast'), /本机保存失败/);
    await page.evaluate(async () => {
      const { renderGrowth } = await import('/js/views/growth.js');
      renderGrowth(document.querySelector('#view'));
    });
    await page.click('[data-tab=list]');
    for (const [row, del] of [['[data-gid=height]', '#grDel'], ['[data-mid=med]', '#mdDel']]) {
      await page.click(row);
      await page.click(del);
      await page.click('[data-a=yes]');
      assert.match(await page.innerText('#toast'), /本机保存失败/);
      assert.equal(await page.isVisible(row), true);
    }
    assert.equal(await restore(), 3);
    assert.equal(await raw(page), saved);
    const plan = await page.evaluate(() => {
      const seen = [];
      store.subscribe(() => seen.push([disk().settings.babyBirthday, disk().events[0].id]));
      store.addPlanEvents([fixture], '2026-12-30');
      return seen;
    });
    assert.deepEqual(plan, [['2026-12-30', event.id]]);
  }));

await test('P0-05 相册新增或删除失败时不遗留临时缩略图、不改变待传队列', () =>
  isolated(async ({ device }) => {
    const page = await device();
    await page.evaluate(async () => {
      window.photos = await import('/js/photos.js');
      window.BABY_CONFIG.photoApi = location.origin;
      const canvas = document.createElement('canvas');
      const file = await new Promise(resolve => canvas.toBlob(resolve));
      window.add = () => photos.addPhotoFromFile(file, { upload: false });
      window.thumbKeys = async () => {
        const db = await new Promise(resolve => {
          const req = indexedDB.open('babyrecord.thumbs');
          req.onsuccess = () => resolve(req.result);
        });
        const keys = db.transaction('thumbs').objectStore('thumbs').getAllKeys();
        db.close();
        return new Promise(resolve => { keys.onsuccess = () => resolve(keys.result); });
      };
    });
    const restoreAdd = await failWrites(page, 'babyrecord.v1');
    await assert.rejects(page.evaluate(() => add()), /fixture quota/);
    assert.equal(await restoreAdd(), 1);
    assert.deepEqual(await page.evaluate(async () => [store.photos().length, photos.getUploadSession().pending, await thumbKeys()]), [0, 0, []]);
    const id = await page.evaluate(async () => (await add()).photo.id);
    const restoreDelete = await failWrites(page, 'babyrecord.v1');
    await assert.rejects(page.evaluate(id => photos.removePhoto(id), id), /fixture quota/);
    assert.equal(await restoreDelete(), 1);
    assert.deepEqual(await page.evaluate(async id => [store.getPhoto(id).id, photos.isUploading(id),
      photos.getUploadSession().pendingIds, await thumbKeys()], id), [id, true, [id], [id]]);
  }));

await test('P0-05 编辑器保存和删除失败时提示重试，原事项保留，成功删除后才上传删除标记', () =>
  isolated(async ({ device, db, requests }) => {
    const page = await device();
    await page.evaluate(async () => {
      store.upsertEvent({ ...fixture, alarmAdded: true, alarmSig: 'old' });
      await sync.enableSync();
      const { openEditor } = await import('/js/views/editor.js');
      window.edit = () => openEditor({ id: fixture.id });
      edit();
    });
    const restore = await failWrites(page, 'babyrecord.v1');
    await page.fill('#f-title', '未落盘的编辑');
    await page.click('#f-save');
    assert.match(await page.innerText('#toast'), /保存失败/);
    assert.equal(await page.isVisible('#f-title'), true);
    const remove = async () => {
      await page.click('#f-del');
      await page.click('[data-a=yes]');
    };
    await remove();
    assert.match(await page.innerText('#toast'), /未删除/);
    assert.equal(await page.isVisible('#sheet'), false);
    assert.equal(await restore(), 2);
    assert.deepEqual(await page.evaluate(() => [store.getEvent(fixture.id).title, disk().events[0].title]), [event.title, event.title]);
    await syncNow(page);
    assert.deepEqual(requests.at(-1).changes, []);
    assert.equal(deleted(db, rid), 0);
    await page.evaluate(() => edit());
    await remove();
    assert.equal(await page.innerText('#toast'), '已删除');
    assert.equal(await page.evaluate(() => disk().events.length), 0);
    await syncNow(page);
    assert.deepEqual(requests.at(-1).changes.map(c => [c.id, c.deleted]), [[rid, true]]);
    assert.equal(deleted(db, rid), 1);
  }));

await test('P0-05 下载混合记录落盘失败不确认、不推进游标，重试不把未保存的记录删回云端', () =>
  isolated(async ({ device, db, requests }) => {
    const [source, target] = await paired(device);
    const before = await versions(target);
    const saved = await raw(target);
    await source.clock.setFixedTime(now + 1000);
    await source.evaluate(() => {
      store.deleteEvent(fixture.id);
      store.upsertEvent({ ...fixture, id: 'remote' });
      store.addCare([{ kind: 'face', date: fixture.date, time: '09:00' }]);
    });
    await syncNow(source);
    assert.equal(deleted(db, 'ev:remote'), 0);
    const restore = await failWrites(target, 'babyrecord.v1');
    await target.evaluate(() => sync.syncNow());
    assert.equal(await restore(), 1);
    assert.match(await target.evaluate(() => sync.syncStatus().lastError), /fixture quota/);
    assert.equal(await raw(target), saved);
    assert.deepEqual(await versions(target), before);
    assert.deepEqual(await target.evaluate(() => [store.events().map(e => e.id), store.care()]), [[event.id], []]);
    await syncNow(target);
    assert.deepEqual(requests.at(-1).changes, []);
    assert.deepEqual(await target.evaluate(() => [disk().events.map(e => e.id), disk().care.length]), [['remote'], 1]);
    assert.equal(deleted(db, 'ev:remote'), 0);
    const restoreMeta = await failWrites(target, 'babyrecord.sync');
    await target.evaluate(() => sync.syncNow());
    assert.ok(await restoreMeta() > 0);
    assert.match(await target.evaluate(() => sync.syncStatus().lastError), /fixture quota/);
    assert.equal(await target.evaluate(() => sync.syncStatus().running), false);
    await syncNow(target);
    assert.deepEqual(requests.at(-1).changes, []);
  }));

await test('P0-05 全屏提醒失败可止铃，稍后和完成失败不关窗、不标已响，成功只提交一次', () =>
  isolated(async ({ device }) => {
    const page = await device();
    const reminder = event.id + ':due:' + now;
    await page.evaluate(async () => {
      store.updateSettings({ sound: false });
      store.upsertEvent({ ...fixture, category: 'checkup', reminders: [{ id: 'due', kind: 'preset', preset: 'm0' }] });
      window.alarms = await import('/js/views/alarm.js');
      alarms.checkDueAlarms();
    });
    for (const selector of ['#aSnooze', '#aDone', '#aOk']) {
      await failedAction(page, () => page.click(selector));
      assert.equal(await page.isVisible('#alarm'), selector !== '#aOk');
      assert.equal(await page.evaluate(() => alarms.alarmShowing()), selector !== '#aOk');
    }
    await page.evaluate(() => alarms.checkDueAlarms());
    assert.equal(await page.isVisible('#alarm'), false);
    assert.equal(await page.evaluate(() => document.body.style.overflow), '');
    await page.evaluate(rid => alarms.showAlarm({ rid, eventId: fixture.id }), reminder);
    const snoozed = await singleCommit(page, () => page.click('#aSnooze'));
    assert.equal(snoozed.fired[reminder], now);
    assert.equal(snoozed.snoozes.length, 1);
    assert.equal(snoozed.snoozes[0].eventId, event.id);
    assert.equal(snoozed.snoozes[0].fireAt, now + 600000);
    assert.equal(await page.isVisible('#alarm'), false);
    await page.clock.setFixedTime(now + 600000);
    await page.evaluate(() => alarms.checkDueAlarms());
    const done = await singleCommit(page, () => page.click('#aDone'));
    assert.equal(done.fired[snoozed.snoozes[0].id], now + 600000);
    assert.equal(done.events[0].done, true);
    assert.equal(done.events[0].completedAt, now + 600000);
    assert.equal(await page.isVisible('#alarm'), false);
  }));

async function alarmDevice(device) {
  const page = await device();
  // 保留真实批量方案与 URL 校验，最后一步仅导航到页内锚点，绝不调用系统快捷指令。
  await page.route('**/js/alarm-batch.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export * from '/js/alarm-batch.js?real';
      import { alarmBatchUrl as build } from '/js/alarm-batch.js?real';
      export const alarmBatchUrl = (...args) => build(...args) && '#fixture';`,
  }));
  await page.evaluate(async () => {
    store.updateSettings({ sound: false, memberRole: '爸爸' });
    window.actions = await import('/js/views/actions.js');
    const { alarmSig } = await import('/js/shortcuts.js');
    const { buildAlarmBatch } = await import('/js/alarm-batch.js');
    const scheduled = { ...fixture, time: '14:00', reminders: [{ id: 'r', kind: 'preset', preset: 'm0' }] };
    const previous = alarmSig({ ...scheduled, time: '13:00' });
    store.addEvents([fixture.id, 'second', 'third'].map(id => ({
      ...scheduled, id, alarmAdded: true, alarmTagged: true, alarmSig: previous,
    })));
    window.batch = buildAlarmBatch(store.events().slice(1), store.events()).groups;
    window.setPending = receipt => localStorage.setItem('babyrecord.alarmPending.' + fixture.id,
      JSON.stringify({ sig: alarmSig(scheduled), tagged: true, receipt }));
    setPending('fixture');
  });
  assert.equal(await page.evaluate(() => batch.length), 2);
  return page;
}

await test('P0-05 单个闹钟确认或清除失败保留待核对标记和弹窗，批量确认要么全部成功要么全部回滚', () =>
  isolated(async ({ device }) => {
    const page = await alarmDevice(device);
    await page.evaluate(() => actions.openAlarmSheet(store.getEvent(fixture.id)));
    for (const selector of ['#al-confirm', '#al-cleared']) {
      await failedAction(page, () => page.click(selector));
      assert.equal(await page.isVisible(selector), true);
      assert.ok((await localState(page)).pending);
    }
    const before = await localState(page);
    const restore = await failWrites(page, 'babyrecord.v1');
    await assert.rejects(page.evaluate(() => actions.confirmAlarmBatch(batch)), /fixture quota/);
    assert.equal(await restore(), 1);
    assert.deepEqual(await localState(page), before);
    await page.evaluate(() => actions.openAlarmBatchSheet(batch.map(group => group.id)));
    await page.click('#al-batch-go');
    await failedAction(page, () => page.click('#al-batch-done'));
    assert.equal(await page.isVisible('#al-batch-done'), true);
    const saved = await singleCommit(page, () => page.click('#al-batch-done'));
    assert.equal(await page.isVisible('#sheet'), false);
    assert.deepEqual(saved.events[0], before.memory.events[0]);
    assert.deepEqual(saved.events.slice(1).map(e => [e.id, e.alarmSig, e.alarmAdded, e.alarmTagged]),
      await page.evaluate(() => batch.map(group => [group.id, group.next, true, true])));
    assert.equal((await localState(page)).pending, before.pending);
  }));

await test('P0-05 单个和批量快捷指令回执写入失败时应用提示重试并保留弹窗', () =>
  isolated(async ({ device }) => {
    const page = await alarmDevice(device);
    await page.evaluate(async () => { await import('/js/app.js'); });
    for (const multiple of [false, true]) {
      await page.evaluate(async multiple => {
        const { startAlarmCallback, deliverAlarmCallback } = await import('/js/alarm-callback.js');
        const { createShortcutName, alarmSig } = await import('/js/shortcuts.js');
        const { alarmBatchShortcutName } = await import('/js/alarm-batch.js');
        const ev = store.getEvent(fixture.id);
        const attempt = startAlarmCallback(multiple ? { name: alarmBatchShortcutName(), batch }
          : { name: createShortcutName(), id: ev.id, sig: alarmSig(ev) });
        if (multiple) actions.openAlarmBatchSheet(batch.map(group => group.id));
        else { setPending(attempt.nonce); actions.openAlarmSheet(ev); }
        const url = new URL(attempt.url);
        url.searchParams.set('result', multiple ? 'BABY_ALARM_REPLACED' : 'BABY_ALARM_OK');
        await deliverAlarmCallback(url);
      }, multiple);
      await failedAction(page, () => page.evaluate(() => window.dispatchEvent(new Event('focus'))));
      assert.equal(await page.innerText('#toast'), '本机保存失败，请检查存储空间后重试');
      assert.equal(await page.isVisible(multiple ? '#al-batch-go' : '#al-confirm'), true);
    }
  }));

await test('P0-05 清空、关闭同步和选择身份失败均提示且保留原状态，导出异常可见', () =>
  isolated(async ({ device, requests }) => {
    const page = await device();
    await page.evaluate(async () => {
      store.updateSettings({ memberRole: '爸爸' });
      store.upsertEvent(fixture);
      await sync.enableSync();
      const { renderSettings } = await import('/js/views/settings.js');
      renderSettings(document.querySelector('#view'));
    });
    const sent = requests.length;
    const before = await versions(page);
    for (const [selector, key] of [['#btnReset', 'babyrecord.v1'], ['#btnSyncOff', 'babyrecord.sync']]) {
      await page.click(selector);
      await failedAction(page, () => page.click('[data-a=yes]'), key);
      assert.equal(await page.isVisible('#btnSyncOff'), true);
      assert.deepEqual(await page.evaluate(() => [sync.syncStatus().enabled, meta().enabled]), [true, true]);
      assert.deepEqual(await versions(page), before);
    }
    await page.evaluate(() => { store.exportJSON = () => { throw new Error('fixture export'); }; });
    await page.click('#btnExport');
    assert.equal(await page.innerText('#toast'), '导出失败：fixture export');
    await page.evaluate(async () => {
      const { openRolePicker } = await import('/js/roles.js');
      window.picked = [];
      openRolePicker({ force: true, onDone: role => picked.push(role) });
    });
    const choose = () => page.click('.role-pick[data-role="妈妈"]');
    await failedAction(page, choose);
    assert.equal(await page.isVisible('.role-pick[data-role="妈妈"]'), true);
    assert.deepEqual(await page.evaluate(() => [store.state.settings.memberRole, picked]), ['爸爸', []]);
    await choose();
    assert.deepEqual(await page.evaluate(() => [disk().settings.memberRole, picked]), ['妈妈', ['妈妈']]);
    assert.equal(await page.isVisible('#sheet'), false);
    assert.equal(requests.length, sent);
  }));

await test('P0-05 设置页渲染后资料变化，失败回填取最新值和视频默认上限', () =>
  isolated(async ({ device }) => {
    const page = await device();
    await page.evaluate(async () => {
      const { renderSettings } = await import('/js/views/settings.js');
      store.updateSettings({ memberRole: '爸爸', videoCacheMB: 800 });
      renderSettings(document.querySelector('#view'));
      store.updateSettings({ memberRole: '妈妈', sound: false, shortcutName: '新名称',
        pushApi: 'https://fixture.test', videoMaxMB: 300, videoCacheMB: 0 });
    });
    assert.equal(await page.locator('#pushApi').count(), 0);
    assert.equal(await page.evaluate(() => store.state.settings.pushApi), 'https://fixture.test');
    for (const [selector, input, expected] of [
      ['#soundOn', true, false], ['#familyRole', '爸爸', '妈妈'], ['#scName', '其他', '新名称'],
      ['#videoMaxMB', '90', '300'], ['#videoCacheMB', '100', '500'],
    ]) {
      const prop = selector === '#soundOn' ? 'checked' : 'value';
      await failedAction(page, () => page.locator(selector).evaluate((el, { prop, input }) => {
        el[prop] = input;
        el.dispatchEvent(new Event('change'));
      }, { prop, input }));
      assert.equal(await page.locator(selector).evaluate((el, prop) => el[prop], prop), expected);
    }
  }));
