import assert from 'node:assert/strict';
import { test } from 'node:test';
import { event, isolated, now, paired, syncNow } from './support/defect-lab.mjs';

const scenario = (name, run) => test(name, () => isolated(run));
const edit = page => page.evaluate(async () => (await import('/js/views/editor.js')).openEditor({ id: fixture.id }));
const read = page => page.evaluate(() => store.getEvent(fixture.id));

await scenario('P0-13 洗澡改名、刷新、完成与撤销保留原约和三天规则，助手不能读写', async ({ device }) => {
  const page = await device();
  const before = await page.evaluate(async () => {
    (await import('/js/roles.js')).setRole('爸爸');
    const { isBath, BATH_TITLE } = await import('/js/bath.js');
    const { eligible } = await import('/js/agent-owner.js');
    const bath = store.upsertEvent({ ...fixture, title: BATH_TITLE });
    return [isBath(bath), bath.bathDue, eligible(bath)];
  });
  assert.deepEqual(before, [true, event.date, false]);
  await edit(page);
  await page.fill('#f-title', event.title);
  await page.click('#f-save');
  assert.equal(await page.textContent('#toast'), '已保存修改');
  const reload = await device(page.context());
  const result = await reload.evaluate(async () => {
    const { isBath, bathPlan } = await import('/js/bath.js');
    const { eligible, snapshot, applyRequest } = await import('/js/agent-owner.js');
    const renamed = store.getEvent(fixture.id);
    const grant = { ids: [fixture.id], write: true, history: [] };
    const events = snapshot(grant).events;
    let error;
    try { applyRequest(grant, 'rename', { ...fixture, action: 'update', version: renamed.updatedAt }); }
    catch (e) { error = e.message; }
    const after = [renamed.title, isBath(renamed), disk().events[0].bathDue, eligible(renamed)];
    const done = store.setDone(fixture.id, true);
    const next = bathPlan(store.events()).active;
    const reopened = store.setDone(fixture.id, false);
    return { events, after, error, done, next: [next.date, eligible(next)], reopened,
      dates: store.displayEvents().map(e => e.date) };
  });
  assert.match(result.error, /未共享/);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.after, [event.title, true, event.date, false]);
  assert.ok(result.done && result.reopened);
  assert.deepEqual(result.next, ['2027-01-18', false]);
  assert.deepEqual(result.dates, [event.date]);
});

await scenario('P0-13 旧排期只顺延一次，缺类别、未知类别和已设闹钟拒绝共享，保留普通预设提醒', async ({ device }) => {
  const page = await device(undefined, () => {
    const base = { date: '2027-01-14', title: '旧安排', updatedAt: 10 };
    localStorage.setItem('babyrecord.v1', JSON.stringify({ events: [
      { ...base, id: 'bath', title: '朝朝洗澡' },
      { ...base, id: 'missing' },
      { ...base, id: 'unknown', category: '__proto__' },
      { ...base, id: 'paid', category: 'other', scheduleId: 'paid:rsv' },
      { ...base, id: 'tagged', category: 'other', alarmAdded: true, alarmTagged: true, alarmSig: 'old' },
      { ...base, id: 'ordinary', category: 'other', reminders: [{ id: 'r', kind: 'preset', preset: 'eve20' }] },
    ] }));
  });
  const result = await page.evaluate(async () => {
    const { snapshot } = await import('/js/agent-owner.js');
    const { renderHome } = await import('/js/views/home.js');
    const { openEditor } = await import('/js/views/editor.js');
    const original = disk();
    const current = store.getEvent('bath');
    renderHome(document.querySelector('#view'));
    openEditor({ id: 'unknown' });
    const untouched = JSON.stringify(original) === JSON.stringify(disk());
    const renamed = store.upsertEvent({ ...current, title: '晚间安排' });
    const tagged = store.upsertEvent({ ...store.getEvent('tagged'), title: '准备书包' });
    return { untouched, bath: [current.date, renamed.bathDue, renamed.updatedAt > current.updatedAt],
      categories: ['paid', 'missing', 'unknown'].map(id => store.getEvent(id).category),
      alarm: [tagged.alarmAdded, tagged.alarmTagged, tagged.alarmSig],
      shared: snapshot({ ids: store.events().map(e => e.id) }).events.map(e => e.id) };
  });
  assert.deepEqual(result, { untouched: true, bath: [event.date, event.date, true],
    categories: ['paidvax', 'unknown', 'unknown'], alarm: [true, true, 'old'], shared: ['ordinary'] });
  assert.equal(await page.isVisible('#f-save'), true);
});

await scenario('P0-13 用药、疫苗、体检及未知类型改名后不可降级共享，旧设备改名不抹掉标识', async ({ device }) => {
  const page = await device();
  const result = await page.evaluate(async () => {
    const { eventDoseKey } = await import('/js/care.js');
    const { eligible } = await import('/js/agent-owner.js');
    const originals = [
      { title: '维生素Ｋ１' }, { title: '维生素AD' }, { scheduleId: 'vitk:1' }, { title: '服用益生菌' },
      { category: 'vaccine' }, { category: 'paidvax' }, { category: 'checkup' }, { category: 'future' },
      { category: false }, { category: null }, { specialType: 'future' }, { kind: 'unknown' },
    ].map((patch, i) => store.upsertEvent({ ...fixture, id: 'item-' + i, ...patch }));
    store.upsertEvents(originals.map(e => ({ ...e, category: 'other', title: '改名' })));
    const shared = () => store.events().filter(eligible).map(e => e.id);
    const local = shared();
    store.applyRemote({ upserts: originals.map(({ id }) => ({ ...fixture, id, updatedAt: Date.now() + 1000 })) });
    return { local, remote: shared(), doses: store.events().slice(0, 3).map(eventDoseKey) };
  });
  assert.deepEqual(result, { local: [], remote: [], doses: ['k1', 'ad', 'k1'] });
});

await scenario('P1-01 另一台设备同步改期，旧编辑保留输入，刷新核对后正常保存', async ({ device }) => {
  const [editor, remote] = await paired(device);
  await edit(editor);
  assert.equal(await editor.inputValue('#f-date'), event.date);
  const moved = '2027-01-22';
  await remote.clock.setFixedTime(now + 1000);
  await remote.evaluate(date => store.upsertEvent({ ...store.getEvent(fixture.id), date }), moved);
  await syncNow(remote);
  await editor.clock.setFixedTime(now + 2000);
  await syncNow(editor);
  const before = await read(editor);
  assert.deepEqual([before.date, before.title, before.updatedAt], [moved, event.title, now + 1000]);
  await editor.fill('#f-title', '整理新书架');
  await editor.fill('#f-note', '草稿');
  await editor.click('#f-addcustom');
  await editor.click('#f-save');
  assert.match(await editor.innerText('#f-conflict'), /更新或删除.*刷新核对/);
  assert.equal(await editor.inputValue('#f-title'), '整理新书架');
  assert.equal(await editor.inputValue('#f-note'), '草稿');
  assert.equal(await editor.inputValue('#f-date'), event.date);
  assert.equal(await editor.locator('.custom-row').count(), 1);
  assert.deepEqual(await read(editor), before);
  await syncNow(editor);
  await syncNow(remote);
  assert.deepEqual(await read(remote), before);
  await editor.click('#f-reload');
  assert.equal(await editor.inputValue('#f-date'), moved);
  await editor.fill('#f-title', '核对后保存');
  await editor.click('#f-save');
  assert.equal(await editor.textContent('#toast'), '已保存修改');
  assert.deepEqual(await read(editor), { ...before, title: '核对后保存', updatedAt: now + 2000 });
});

await scenario('P1-01 同一浏览器另一页删除后保存和设闹钟均不复活，退出后可新增', async ({ device }) => {
  const page = await device();
  await page.evaluate(() => store.upsertEvent(fixture));
  const other = await device(page.context());
  await edit(page);
  await page.fill('#f-title', '未保存');
  await other.evaluate(() => store.deleteEvent(fixture.id));
  await page.waitForFunction(() => !store.getEvent(fixture.id));
  for (const button of ['#f-save', '#f-sc']) {
    await page.click(button);
    assert.equal(await page.inputValue('#f-title'), '未保存');
    assert.match(await page.textContent('#toast'), /删除.*刷新/);
    assert.deepEqual(await page.evaluate(() => disk().events), []);
  }
  await page.click('#f-exit');
  assert.equal(await page.isVisible('#sheet'), false);
  await page.evaluate(async () => (await import('/js/views/editor.js')).openEditor({ date: fixture.date }));
  await page.fill('#f-title', '新安排');
  await page.click('#f-save');
  assert.deepEqual(await other.evaluate(() => disk().events.map(e => e.title)), ['新安排']);
});

await scenario('P1-01 写盘重试时同版本内容变化也拦截，其他记录变化不误拦', async ({ device }) => {
  const page = await device();
  await page.evaluate(() => store.upsertEvent(fixture));
  await edit(page);
  await page.fill('#f-title', '本页草稿');
  // 模拟首次检查之后、提交之前到达的跨页写入，刻意不派发 storage。
  await page.evaluate(() => {
    const other = disk();
    other.events[0].note = '另一页的备注';
    const original = Storage.prototype.getItem;
    let reads = 0;
    Storage.prototype.getItem = function (key) {
      if (key === 'babyrecord.v1' && ++reads === 2) {
        Storage.prototype.getItem = original;
        localStorage.setItem(key, JSON.stringify(other));
      }
      return original.call(this, key);
    };
    document.querySelector('#f-save').click();
    Storage.prototype.getItem = original;
  });
  assert.equal(await page.inputValue('#f-title'), '本页草稿');
  assert.match(await page.textContent('#toast'), /刷新核对/);
  assert.deepEqual(await page.evaluate(() => disk().events.map(e => [e.title, e.note])), [[event.title, '另一页的备注']]);
  await page.click('#f-reload');
  assert.equal(await page.inputValue('#f-note'), '另一页的备注');
  await page.evaluate(() => store.upsertEvent({ ...fixture, id: 'second' }));
  await page.fill('#f-title', '正常修改');
  await page.click('#f-save');
  assert.equal((await read(page)).title, '正常修改');
  assert.equal(await page.evaluate(() => disk().events.length), 2);
});

await scenario('P1-07 同日改时、跨日、改提醒、完成、撤销、删除、取消、同步与合并导入原子清理稍后提醒', async ({ device }) => {
  const page = await device();
  const results = await page.evaluate(async () => {
    const { allReminderInstances } = await import('/js/reminders.js');
    const { id } = fixture;
    const preset = { id: 'r', kind: 'preset', preset: 'm0' };
    const absolute = { id: 'a', kind: 'abs', at: fixture.date + 'T14:00' };
    const change = patch => store.upsertEvent({ ...store.getEvent(id), ...patch });
    const remote = patch => store.applyRemote({ upserts: [{ ...store.getEvent(id), ...patch, updatedAt: Date.now() + 1000 }] });
    const actions = {
      time: () => change({ time: '16:00' }),
      date: () => change({ date: '2027-01-16' }),
      preset: () => change({ reminders: [{ ...preset, preset: 'h1' }, absolute] }),
      absolute: () => change({ reminders: [preset, { ...absolute, at: fixture.date + 'T15:00' }] }),
      remove: () => change({ reminders: [] }),
      done: () => store.setDone(id, true, 'ring'),
      undo: () => store.setDone(id, false),
      delete: () => store.deleteEvent(id),
      cancel: () => change({ cancelled: true }),
      batch: () => store.upsertEvents([{ ...store.getEvent(id), time: '13:00' }]),
      sync: () => remote({ time: '13:00' }),
      syncDone: () => remote({ done: true }),
      syncDelete: () => store.applyRemote({ deletes: [id] }),
      merge: () => store.importJSON(JSON.stringify({ events: [{ ...fixture, time: '17:00', updatedAt: Date.now() + 1000 }] })),
    };
    const counts = [];
    for (const [name, action] of Object.entries(actions)) {
      store.resetAll();
      store.upsertEvent({ ...fixture, done: name === 'undo', reminders: [preset, absolute] });
      store.addSnooze({ id: 'keep', eventId: 'another', fireAt: 1000 });
      store.addSnooze({ id: 'old', eventId: id, fireAt: Date.now() + 600000 });
      change({ title: '只改名' });
      if (name !== 'undo' && allReminderInstances().find(r => r.rid === 'old')?.fireAt !== Date.now() + 600000)
        throw Error(name + ' 改名误清提醒');
      const original = Storage.prototype.setItem;
      const state = store.state, before = JSON.stringify(state), raw = localStorage.getItem('babyrecord.v1');
      let writes = 0, notifications = 0;
      const unsubscribe = store.subscribe(() => notifications++);
      try {
        Storage.prototype.setItem = function (key, value) {
          if (key === 'babyrecord.v1' && ++writes === 1) throw Error('模拟写盘失败');
          return original.call(this, key, value);
        };
        let failure;
        try { action(); } catch (e) { failure = e.message; }
        if (failure !== '模拟写盘失败' || notifications || writes !== 1 || store.state !== state ||
            JSON.stringify(state) !== before || localStorage.getItem('babyrecord.v1') !== raw) throw Error(name + ' 回滚失败');
        action();
      } finally { Storage.prototype.setItem = original; unsubscribe(); }
      if (writes !== 2 || notifications !== 1 || disk().snoozes.map(s => s.id).join() !== 'keep' ||
          JSON.stringify(store.state.snoozes) !== JSON.stringify(disk().snoozes) ||
          allReminderInstances().some(r => r.rid === 'old')) throw Error(name + ' 旧提醒残留或提交次数不符');
      if (name === 'time' && (disk().events[0].date !== fixture.date || disk().events[0].time !== '16:00')) throw Error(name);
      if (name === 'done' && (!disk().events[0].done || disk().fired.ring !== Date.now())) throw Error(name);
      if (name === 'undo' && disk().events[0].done) throw Error(name);
      counts.push(name);
    }
    return counts;
  });
  assert.equal(results.length, 14);
});

await scenario('P1-07 跨页新增的稍后提醒在改时合并后清除，用药完成和撤销同样清除', async ({ device }) => {
  const page = await device();
  const result = await page.evaluate(async () => {
    const old = store.upsertEvent(fixture);
    const snooze = { id: 'other-tab', eventId: fixture.id, fireAt: Date.now() + 600000 };
    localStorage.setItem('babyrecord.v1', JSON.stringify({ ...disk(), snoozes: [snooze] }));
    store.upsertEvent({ ...old, time: '13:00' });
    const moved = disk().snoozes;
    store.upsertEvent({ ...fixture, title: '维生素AD' });
    store.addSnooze(snooze);
    const [dose] = await store.recordCare([{ kind: 'dose', date: fixture.date, name: '维生素AD', time: '11:00' }]);
    const done = [disk().events[0].done, disk().snoozes];
    store.addSnooze(snooze);
    store.deleteCare(dose.id);
    return [moved, done, [disk().events[0].done, disk().snoozes]];
  });
  assert.deepEqual(result, [[], [true, []], [false, []]]);
});

await scenario('P1-07 全屏弹窗打开后改时，点稍后不再续响，过期的稍后深链也不响', async ({ device }) => {
  const page = await device();
  await page.evaluate(async () => {
    window.alarm = await import('/js/views/alarm.js');
    store.updateSettings({ sound: false });
    store.upsertEvent({ ...fixture, reminders: [{ id: 'r', kind: 'preset', preset: 'm0' }] });
    alarm.checkDueAlarms();
  });
  await page.click('#aSnooze');
  const old = await page.evaluate(() => disk().snoozes[0]);
  await page.clock.setFixedTime(now + 600000);
  await page.evaluate(() => {
    alarm.checkDueAlarms();
    store.applyRemote({ upserts: [{ ...store.getEvent(fixture.id), time: '15:00', updatedAt: Date.now() }] });
  });
  await page.click('#aSnooze');
  assert.match(await page.textContent('#toast'), /已失效/);
  assert.deepEqual(await page.evaluate(() => disk().snoozes), []);
  await page.evaluate(s => alarm.showAlarm({ rid: s.id, eventId: s.eventId }), old);
  assert.equal(await page.isVisible('#alarm'), false);
});

async function cards(page) {
  return page.evaluate(async () => {
    const { renderHome } = await import('/js/views/home.js');
    const { renderCare } = await import('/js/views/care.js');
    const root = document.querySelector('#view');
    const rows = (selector, key) => Object.fromEntries(Array.from(root.querySelectorAll(selector),
      node => [node.dataset[key], node.innerText]));
    renderHome(root);
    const home = rows('#remindCard .ritem', 'id');
    renderCare(root);
    const care = rows('.care-medicine .care-plan', 'planId');
    return { home, care };
  });
}

await scenario('P1-09 A3 两处预告明天、展示今天和全部逾期，保留跨年原约，完成、取消、删除和改期退出待确认', async ({ device }) => {
  const page = await device();
  const initial = await page.evaluate(async () => {
    const { todayStr, addDays } = await import('/js/dates.js');
    const rows = [['old', -45], ['yesterday', -1], ['today', 0], ['tomorrow', 1], ['future', 2],
      ['done', -1], ['cancelled', -2], ['removed', -3], ['move', -5]];
    store.upsertEvents(rows.map(([id, n]) => ({ ...fixture, id, title: id + '整理', date: addDays(todayStr(), n),
      done: id === 'done', cancelled: id === 'cancelled' })));
    store.deleteEvent('removed');
    return disk();
  });
  const both = await cards(page);
  for (const card of Object.values(both)) {
    assert.deepEqual(Object.keys(card).sort(), ['move', 'old', 'today', 'tomorrow', 'yesterday']);
    assert.match(card.old, /原约2026年12月1日.*待确认/s);
    assert.match(card.yesterday, /原约1月14日.*待确认/s);
    assert.match(card.today, /today整理/);
    assert.match(card.tomorrow, /明天/);
  }
  assert.equal(await page.locator('.care-medicine-actions [data-plan-id=today]').count(), 1);
  assert.equal(await page.locator('.care-arranged .is-late').count(), 3);
  assert.deepEqual(await page.evaluate(() => disk()), initial);
  await page.click('[data-plan-id=move] [data-plan-action=move]');
  await page.fill('#pd-date', '2027-01-16');
  await page.click('#pd-save');
  await page.click('[data-plan-id=old] [data-plan-action=confirm]');
  assert.equal(await page.inputValue('#dn-date'), '2026-12-01');
  await page.click('#dn-ok');
  await page.evaluate(() => {
    store.upsertEvent({ ...store.getEvent('yesterday'), cancelled: true });
    store.deleteEvent('tomorrow');
  });
  for (const card of Object.values(await cards(page))) {
    assert.deepEqual(Object.keys(card).sort(), ['move', 'today']);
    assert.match(card.move, /明天/);
  }
  assert.deepEqual(await page.evaluate(() => ['old', 'move', 'yesterday'].map(id => store.getEvent(id).date)),
    ['2026-12-01', '2027-01-16', '2027-01-14']);
});

await scenario('P1-09 A3 每天刷新仍保留原约，已过期提醒不重新响铃，不生成新的推送', async ({ device }) => {
  const page = await device();
  await page.evaluate(async () => {
    window.reminders = await import('/js/reminders.js');
    window.alarm = await import('/js/views/alarm.js');
    store.updateSettings({ sound: false });
    store.upsertEvent({ ...fixture, reminders: [{ id: 'r', kind: 'preset', preset: 'm0' }] });
  });
  const probe = () => page.evaluate(() => {
    alarm.checkDueAlarms();
    return [reminders.allReminderInstances().map(r => r.fireAt), reminders.pushPayloads('/').length, alarm.alarmShowing()];
  });
  assert.deepEqual(await probe(), [[now], 1, true]);
  await page.click('#aOk');
  assert.deepEqual(await probe(), [[now], 0, false]);
  for (const days of [1, 2, 31, 366]) {
    await page.clock.setFixedTime(now + days * 864e5);
    for (const card of Object.values(await cards(page))) assert.match(card.fixture, /原约(?:2027年)?1月15日.*待确认/s);
    assert.deepEqual(await probe(), [[now], 0, false]);
    assert.equal((await read(page)).date, event.date);
  }
});
