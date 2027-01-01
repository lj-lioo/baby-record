import assert from 'node:assert/strict';
import { test } from 'node:test';
import { event, isolated, now, paired, syncNow } from './support/defect-lab.mjs';

const raw = page => page.evaluate(() => localStorage.getItem('babyrecord.v1'));
const rid = event.id + ':due:' + now;
const elders = ['爷爷', '奶奶', '姥姥', '姥爷'];

async function prepare(page, role) {
  await page.evaluate(async role => {
    window.roles = await import('/js/roles.js');
    window.alarms = await import('/js/views/alarm.js');
    window.root = document.querySelector('#view');
    window.renderPage = async (name, fn) => (await import('/js/views/' + name + '.js'))[fn](root);
    store.updateSettings({ sound: false });
    store.upsertEvent({ ...fixture, title: '合成体检', category: 'checkup',
      reminders: [{ id: 'due', kind: 'preset', preset: 'm0' }] });
    store.upsertEvent({ ...fixture, id: 'finished', done: true });
    store.addCare([{ kind: 'urine', date: fixture.date, time: '11:00' }]);
    roles.setRole(role);
  }, role);
}

for (const role of ['爸爸', '妈妈', ...elders]) {
  await test('P0-07 ' + role + ' · 日程、编辑、照护、生长、设置、全屏提醒和相册', { timeout: 20000 }, () =>
    isolated(async ({ device }) => {
      const page = await device();
      const edit = !elders.includes(role);
      await prepare(page, role);
      assert.deepEqual(await page.evaluate(() => [roles.getRole(), roles.canEditEvents(), roles.canSetAlarm(),
        roles.canEditPlans(), roles.canEditProfile(), roles.canEditGrowth(), roles.canEditDangerousSettings(),
        roles.canInvite(), roles.canDeleteAlbum(), roles.canUploadAlbum(), roles.canDownloadAlbum()]),
      [role, ...Array(8).fill(edit), true, true]);
      const controls = async selectors => {
        for (const selector of selectors) assert.equal(await page.locator(selector).count() > 0, edit, role + ' ' + selector);
      };
      await page.evaluate(() => renderPage('home', 'renderHome'));
      assert.match(await page.locator('#dayCard').innerText(), /合成体检/);
      await controls(['#addHere', '#btnVoice', '[data-act=edit]', '[data-act=done]', '[data-act=undone]',
        '[data-act=plan]', '[data-act=alarm]', '#remindCard [data-done]']);
      await page.click('#remindCard .ritem .rtitle');
      await controls(['#evdDone', '#evdAlarm']);
      await page.click('#evdClose');
      await page.evaluate(async () => (await import('/js/views/editor.js')).openEditor({ id: fixture.id }));
      await controls(['#f-save', '#f-del', '#f-sc']);
      if (edit) {
        await page.fill('#f-note', '核对通过');
        await page.click('#f-save');
        assert.equal(await page.evaluate(() => disk().events[0].note), '核对通过');
      } else assert.match(await page.innerText('#toast'), /不能/);
      await page.evaluate(() => renderPage('care', 'renderCare'));
      assert.match(await page.innerText('#care-log'), /小便/);
      await controls(['#care-sleep', '#care-face', '#care-import', '#care-add-dose', '[data-care-id]', '[data-plan-action]']);
      await page.evaluate(() => renderPage('growth', 'renderGrowth'));
      await controls(['#btnAddGrowth', '#btnAddMed', '#btnGoSetBday']);
      await page.evaluate(() => renderPage('settings', 'renderSettings'));
      await controls(['#btnBabyProfile', '#btnReset', '#btnImport', '#btnVax', '#btnSyncJoin', '#btnPhotoSave']);
      await page.check('#soundOn');
      assert.equal(await page.evaluate(() => disk().settings.sound), true);
      await page.uncheck('#soundOn');
      if (!edit) {
        await page.click('#btnPickRole');
        assert.deepEqual(await page.locator('.role-pick').evaluateAll(nodes => nodes.map(n => [n.dataset.role, n.disabled])),
          [['爸爸', true], ['妈妈', true]]);
        assert.match(await page.innerText('#sheet'), /请重新选择爸爸或妈妈/);
        assert.deepEqual(await page.evaluate(() => [roles.selectLocalRole('爸爸'), roles.selectLocalRole('妈妈'),
          roles.getRole(), disk().settings.memberRole]), [false, false, role, role]);
        await page.evaluate(() => document.querySelector('#sheetBackdrop').click());
      }
      const before = await raw(page);
      await page.evaluate(() => {
        window.doneCalls = [];
        const original = store.setDone;
        store.setDone = function (...args) { doneCalls.push(args); return original.apply(this, args); };
        alarms.checkDueAlarms();
      });
      assert.equal(await page.innerText('#alarm .a-title'), '合成体检');
      await controls(['#aDone', '#aSnooze']);
      await page.click(edit ? '#aDone' : '#aOk');
      await page.evaluate(() => alarms.checkDueAlarms());
      assert.equal(await page.isVisible('#alarm'), false);
      assert.deepEqual(await page.evaluate(() => doneCalls), edit ? [[event.id, true, rid]] : []);
      const saved = JSON.parse(await raw(page));
      assert.equal(saved.events[0].done, edit);
      assert.equal(saved.fired[rid], edit ? now : undefined);
      if (!edit) assert.equal(await raw(page), before);

      // 在页面中合成图片，缩略图、中图、原图只交给本地请求拦截器。
      const uploads = [];
      await page.route('**/v1/file/**', route => {
        if (route.request().method() === 'PUT') uploads.push(route.request().url());
        return route.fulfill({ json: { ok: true } });
      });
      await page.evaluate(async () => {
        location.hash = '#/album';
        BABY_CONFIG.photoApi = location.origin;
        await renderPage('album', 'renderAlbum');
      });
      await page.click('#btnAddPhoto');
      assert.equal(await page.isVisible('#pickAlbum'), true);
      await page.click('#pickCancel');
      await page.evaluate(async () => {
        const blob = await new Promise(resolve => document.createElement('canvas').toBlob(resolve));
        const files = new DataTransfer();
        files.items.add(new File([blob], 'test.png', { type: 'image/png', lastModified: Date.now() }));
        const input = document.querySelector('#filePhotoAlbum');
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForFunction(() => disk().photos[0]?.remoteReady);
      assert.equal(uploads.length, 3);
      await page.click('.album-cell');
      await page.click('#avMenu');
      assert.equal(await page.isVisible('#avDl'), true);
      assert.equal(await page.locator('#avNote').isEditable(), edit);
      await controls(['#avDel', '#avSave']);
      if (edit) {
        await page.fill('#avNote', '说明');
        await page.click('#avSave');
        assert.equal(await page.evaluate(() => disk().photos[0].note), '说明');
      }
    }));
}

await test('四位长辈直接调用业务方法，主库、内存、通知、同步和辅助键均不变', () =>
  isolated(async ({ device, requests }) => {
    const page = await device();
    await prepare(page, '爸爸');
    const failures = await page.evaluate(async elders => {
      const photos = await import('/js/photos.js');
      const push = await import('/js/push.js');
      const { startAlarmCallback } = await import('/js/alarm-callback.js');
      const actions = await import('/js/views/actions.js');
      const { alarmSig } = await import('/js/shortcuts.js');
      const e = store.getEvent(fixture.id);
      const sig = alarmSig(e);
      localStorage.setItem('babyrecord.alarmPending.' + e.id, JSON.stringify({ sig, receipt: 'test' }));
      const med = store.upsertMed({ id: 'med', name: '合成', start: e.date });
      const growth = store.upsertGrowth({ id: 'growth', date: e.date, height: 55 });
      const photo = store.upsertPhoto({ id: 'photo', note: '保留', remoteReady: true });
      const care = store.care()[0];
      const sleep = store.startSleep(e.date, '11:30');
      const snooze = { id: 'later', eventId: e.id, fireAt: Date.now() + 600000 };
      const backup = JSON.stringify({ events: [fixture] });
      const writes = {
        complete: () => store.setDone(e.id, true, 'alarm'),
        undo: () => store.setDone('finished', false),
        edit: () => store.upsertEvent({ ...e, title: '改名' }),
        move: () => store.upsertEvents([{ ...e, date: '2027-01-16' }], 'finished'),
        add: () => store.addEvents([{ ...fixture, id: 'new' }]),
        plan: () => store.addPlanEvents([{ ...fixture, id: 'plan', scheduleId: 'chk:1' }], '2026-10-01'),
        delete: () => store.deleteEvent(e.id),
        batch: () => store.deleteEvents([e.id, 'finished']),
        alarm: () => store.setAlarmAdded(e.id, true, sig),
        snooze: () => store.addSnooze(snooze),
        fired: () => store.markFired('alarm'),
        later: () => store.markFired('alarm', snooze),
        care: () => store.addCare([care]),
        dose: () => store.recordCare([{ kind: 'dose', date: e.date, time: '11:00', name: '维生素AD' }]),
        imported: () => store.appendImportedCare([{ ...care, id: 'import-1' }]),
        face: () => store.recordFaceWipe(e.date),
        wake: () => store.finishSleep(e.date, '11:45'),
        editCare: () => store.upsertCare({ ...care, note: '修改' }),
        deleteCare: () => store.deleteCare(care.id),
        undoCare: () => store.deleteCareBatch([care.id, sleep.id]),
        growth: () => store.upsertGrowth({ ...growth, height: 60 }),
        deleteGrowth: () => store.deleteGrowth(growth.id),
        med: () => store.upsertMed({ ...med, end: e.date }),
        deleteMed: () => store.deleteMed(med.id),
        note: () => store.upsertPhoto({ ...photo, note: '改动' }),
        clearUpload: () => store.upsertPhoto({ ...photo, remoteReady: false }),
        deletePhoto: () => store.deletePhoto(photo.id),
        removePhoto: () => photos.removePhoto(photo.id),
        remotePhoto: () => photos.deleteRemotePhoto(photo.id),
        migration: () => photos.migrateLegacyToPlain(),
        clearCache: () => photos.clearVideoCache(),
        profile: () => store.updateSettings({ babyName: '修改' }),
        settings: () => store.updateSettings({ sound: true, photoApi: 'test' }),
        mixed: () => store.updateSettings({ memberRole: '爸爸', shortcutName: '新名' }),
        elevate: () => store.updateSettings({ memberRole: '妈妈' }),
        unset: () => store.updateSettings({ memberRole: '' }),
        merge: () => store.importJSON(backup),
        replace: () => store.importJSON(backup, { mode: 'local' }),
        reset: () => store.resetAll(),
        export: () => store.exportJSON(),
        enable: () => sync.enableSync(),
        disable: () => sync.disableSync(),
        pause: () => sync.pauseSync(),
        subscribe: () => push.enablePush(),
        unsubscribe: () => push.disablePush(),
        retireLegacy: () => push.disableLegacySubscription({ endpoint: 'https://old.example/fixture' }),
        push: () => push.sendTestPush(),
      };
      const failed = [];
      for (const role of elders) {
        roles.setRole(role);
        const snapshot = () => JSON.stringify([store.state, { ...localStorage }]);
        const before = snapshot();
        const unsub = store.subscribe(() => failed.push(role + ' 触发通知'));
        for (const [name, attempt] of Object.entries(writes)) {
          try { await attempt(); failed.push(role + ' ' + name); }
          catch (err) { if (!err.roleDenied) failed.push(role + ' ' + name + ' ' + err.message); }
        }
        if (startAlarmCallback({ name: 'test' }) || actions.applyAlarmCallback({ id: e.id, sig, nonce: 'test' })) failed.push(role + ' 回执');
        if (snapshot() !== before) failed.push(role + ' 状态变化');
        unsub();
      }
      return failed;
    }, elders);
    assert.deepEqual(failures, []);
    assert.equal(requests.length, 0);
  }));

await test('切换身份后旧提醒、编辑、改期、计划和资料弹窗点击时复核，拒写留窗', () =>
  isolated(async ({ device }) => {
    const page = await device();
    await prepare(page, '妈妈');
    const denied = async selector => {
      const before = await raw(page);
      await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
      await page.click(selector);
      assert.match(await page.innerText('#toast'), /不能|只能查看/);
      assert.equal(await page.isVisible(selector), true);
      assert.equal(await raw(page), before);
    };
    await page.evaluate(() => {
      alarms.checkDueAlarms();
      roles.setRole('奶奶');
      // 即使底层被替换，旧按钮也不能发起保存。
      window.attempts = [];
      for (const method of ['setDone', 'markFired']) store[method] = () => attempts.push(method);
    });
    await denied('#aDone');
    await denied('#aSnooze');
    await page.click('#aOk');
    assert.deepEqual(await page.evaluate(() => attempts), []);
    assert.equal(await page.isVisible('#alarm'), false);
    for (const [module, fn, selectors] of [
      ['editor', 'openEditor', ['#f-save', '#f-sc', '#f-del']],
      ['planned', 'openPlannedSheet', ['#pd-save']],
      ['vaxplan', 'openVaxPlan', ['#vp-ok']],
      ['settings', 'openBabyProfile', ['[data-a=save]']],
    ]) {
      await page.evaluate(async ([module, fn]) => {
        roles.setRole('妈妈');
        (await import('/js/views/' + module + '.js'))[fn](store.getEvent(fixture.id));
        roles.setRole('奶奶');
      }, [module, fn]);
      for (const selector of selectors) await denied(selector);
    }
    await page.evaluate(async () => {
      (await import('/js/ui.js')).closeSheet();
      (await import('/js/views/settings.js')).openPairSheet('synthetic');
    });
    assert.equal(await page.locator('#pairJoin').count(), 0);
  }));

await test('照护异步保存中降权、跨页切换身份早于 storage 通知，均不能覆盖磁盘', () =>
  isolated(async ({ device }) => {
    const page = await device();
    await prepare(page, '爸爸');
    const result = await page.evaluate(async () => {
      const pending = store.recordCare([{ kind: 'urine', date: fixture.date, time: '11:45' }]);
      roles.setRole('姥姥');
      const denied = await pending.then(() => false, e => e.roleDenied);
      roles.setRole('妈妈');
      roles.openRolePicker({ force: true });
      const other = disk();
      other.settings.memberRole = '姥爷';
      localStorage.setItem('babyrecord.v1', JSON.stringify(other));
      document.querySelector('[data-role="爸爸"]').click();
      const pickerDenied = !document.querySelector('#sheet').hidden && document.querySelector('#toast').textContent.includes('只能查看');
      let blocked = false;
      try { store.setDone(fixture.id, true); } catch (e) { blocked = e.roleDenied; }
      store.refresh();
      return [denied, blocked, pickerDenied, roles.getRole(), disk().events[0].done, disk().care.length];
    });
    assert.deepEqual(result, [true, true, true, '姥爷', false, 1]);
  }));

await test('长辈设备正常接收父母同步、计划去重、照护单独增量和同源跨页刷新', () =>
  isolated(async ({ device }) => {
    const [parent, elder] = await paired(device);
    await parent.evaluate(() => {
      store.updateSettings({ memberRole: '妈妈', babyName: '合成' });
      store.upsertEvent({ ...fixture, title: '已更新' });
      store.addCare([{ kind: 'urine', date: fixture.date, time: '10:00' }]);
      store.upsertGrowth({ id: 'growth', date: fixture.date, height: 58 });
      store.upsertMed({ id: 'med', name: '合成用药', start: fixture.date });
    });
    await syncNow(parent);
    await elder.evaluate(() => {
      store.updateSettings({ memberRole: '爷爷' });
      // 模拟旧设备已有重复计划，常规同步仍需正常收敛。
      store.applyRemote({ upserts: ['a', 'b'].map(id => ({ ...fixture, id, scheduleId: 'chk:1' })) });
    });
    const tab = await device(elder.context());
    await syncNow(elder);
    await tab.waitForFunction(() => store.getEvent(fixture.id).title === '已更新' && !store.getEvent('b'));
    for (const p of [elder, tab]) {
      assert.deepEqual(await p.evaluate(() => {
        const { settings, care, events, growth, meds } = store.state;
        return [settings.memberRole, settings.babyName, care.length, events.length, growth[0].height, meds[0].name];
      }), ['爷爷', '合成', 1, 2, 58, '合成用药']);
    }
    await parent.evaluate(() => store.addCare([{ kind: 'stool', date: fixture.date, time: '11:00' }]));
    await syncNow(parent);
    await syncNow(elder);
    assert.equal(await elder.evaluate(() => store.care().length), 2);
    await parent.clock.setFixedTime(now + 1000);
    await parent.evaluate(() => store.deleteEvent(fixture.id));
    await syncNow(parent);
    await syncNow(elder);
    assert.equal(await elder.evaluate(() => store.getEvent(fixture.id)), undefined);
  }));

await test('双标签页写入时长辈补传可回填三种状态，只有 IDB 已确认的同一张缩略图可与空值互换', { timeout: 15000 }, () =>
  isolated(async ({ device }) => {
    // 让另一页的写入先于本页的 storage 通知，强制 commit 重新读取磁盘。
    const page = await device(undefined, () => {
      window.addEventListener('storage', e => e.stopImmediatePropagation(), true);
    });
    const id = await page.evaluate(async () => {
      store.updateSettings({ memberRole: '姥姥', sound: false });
      BABY_CONFIG.photoApi = location.origin;
      window.photos = await import('/js/photos.js');
      const blob = await new Promise(resolve => document.createElement('canvas').toBlob(resolve));
      const { photo } = await photos.addPhotoFromFile(blob, { upload: false });
      return photo.id;
    });
    const tab = await device(page.context());
    const revisions = [];
    await page.route('**/v1/file/**', async route => {
      // 缩略图、中图、原图每次返回前，另一页都写入一版不相关设置。
      const rev = await tab.evaluate(() => {
        store.refresh();
        store.updateSettings({ sound: !store.state.settings.sound });
        return disk()._local.rev;
      });
      revisions.push(rev);
      await route.fulfill({ json: { ok: true } });
    });
    const result = await page.evaluate(async id => {
      const { hasStoredThumb } = await import('/js/thumbs.js');
      const src = store.getPhoto(id).thumbData;
      const confirmed = !!src && hasStoredThumb(id, src) && disk().photos[0].thumbData === '';
      await photos.retryUpload(id);
      const { thumbRemote, mediumReady, remoteReady, thumbData } = disk().photos[0];
      const preserved = store.getPhoto(id).thumbData === src && disk().settings.sound;
      // 反向也要兼容：从磁盘取到的空值对照内存中的已确认缩略图。
      store.upsertPhoto({ ...store.getPhoto(id), thumbData: '' });
      const before = localStorage.getItem('babyrecord.v1');
      let denied = false;
      try { store.upsertPhoto({ ...store.getPhoto(id), thumbData: 'data:image/png;base64,YWJj' }); }
      catch (error) { denied = error.roleDenied; }
      return [confirmed, thumbRemote, mediumReady, remoteReady, thumbData, preserved, denied,
        before === localStorage.getItem('babyrecord.v1')];
    }, id);
    assert.equal(new Set(revisions).size, 3);
    assert.deepEqual(result, [true, true, true, true, '', true, true, true]);
    await page.waitForFunction(id => !!store.getPhoto(id).thumbData, id);
    assert.equal(await page.evaluate(async id => {
      const { readThumb } = await import('/js/thumbs.js');
      return store.getPhoto(id).thumbData === await readThumb(id);
    }, id), true);
  }));

await test('角色空值仅兼容旧库和首装，损坏值及长辈均只读', async () => {
  const { canEditRole } = await import('../site/js/role-policy.js');
  for (const role of ['', undefined, null, '爸爸', '妈妈']) assert.equal(canEditRole(role), true, String(role));
  for (const role of [false, 0, '  ', 'hacker', [], {}, ...elders]) assert.equal(canEditRole(role), false, String(role));
});

await test('回执遇损坏主库或 settings 时拒绝发起且不写键，仍可跨浏览器代转', () =>
  isolated(async ({ device, requests }) => {
    const sender = await device();
    const relay = await device();
    const url = await sender.evaluate(async () => {
      const { startAlarmCallback } = await import('/js/alarm-callback.js');
      return startAlarmCallback({ name: '合成测试' }).url;
    });
    const failures = await relay.evaluate(async () => {
      const { startAlarmCallback } = await import('/js/alarm-callback.js');
      const failed = [];
      for (const raw of ['{', '123', '[]', 'null', 'false', '"text"', '{"settings":123}', '{"settings":[]}',
        '{"settings":null}', '{"settings":false}', '{"settings":"text"}', '{"settings":{"memberRole":0}}']) {
        localStorage.clear(); // 每种坏值在独立的空回执状态下验证。
        localStorage.setItem('babyrecord.v1', raw);
        if (startAlarmCallback({ name: '无效' }) !== null || localStorage.length !== 1 ||
            localStorage.getItem('babyrecord.v1') !== raw) failed.push(raw);
      }
      return failed;
    });
    assert.deepEqual(failures, []);
    assert.equal(requests.length, 0);
    const delivered = await relay.evaluate(async url => {
      const { deliverAlarmCallback } = await import('/js/alarm-callback.js');
      localStorage.setItem('babyrecord.v1', '{"settings":123}');
      return [await deliverAlarmCallback(new URL(url)), localStorage.length];
    }, url);
    assert.deepEqual(delivered, [{ test: true }, 1]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].changes[0].id, 'alarm-callback');
  }));
