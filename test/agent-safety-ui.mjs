import assert from 'node:assert/strict';
import { test } from 'node:test';
import { event, failWrites, isolated, now } from './support/defect-lab.mjs';

const scenario = (name, run) => test(name, () => isolated(run));
const command = { action: 'create', requestId: 'fixture-create', title: '整理书桌', date: event.date, time: '15:00' };

async function authorize(device, { extraEvents = [] } = {}) {
  const phone = await device(), client = await device();
  const secret = await phone.evaluate(async extraEvents => {
    const { setRole } = await import('/js/roles.js');
    setRole('爸爸');
    store.upsertEvent(fixture);
    for (const ev of extraEvents) store.upsertEvent(ev);
    await sync.enableSync();
    window.owner = await import('/js/agent-owner.js');
    window.agentsView = await import('/js/views/agents.js');
    window.settingsView = await import('/js/views/settings.js');
    const ids = [fixture.id, ...extraEvents.map(e => e.id)];
    const grant = await owner.grant('合成助手', true, ids);
    return grant.secret;
  }, extraEvents);
  await client.evaluate(async secret => {
    const { callAgenda } = await import('/js/agent-channel.js');
    window.call = cmd => callAgenda(location.origin, secret, cmd);
  }, secret);
  const call = cmd => client.evaluate(cmd => window.call(cmd), cmd);
  const view = await call({ action: 'list' });
  assert.deepEqual(view.events.map(e => e.title), [event.title]);
  assert.equal(view.write, true);
  return { phone, client, call, view, secret };
}

await scenario('P0-08 授权历史写入失败时整体回滚、保持 pending，恢复后重试仅写入一次', async ({ device }) => {
  const { phone, call } = await authorize(device);
  assert.equal((await call(command)).status, 'pending');
  await phone.clock.setFixedTime(now + 1000);
  const restore = await failWrites(phone, 'babyrecord.agenda.');
  await assert.rejects(phone.evaluate(() => owner.refreshAgents()), /空间不足|未能保存/);
  assert.equal(await restore(), 1);
  const failedState = await phone.evaluate(title => {
    const added = store.events().filter(e => e.title === title);
    const persisted = disk().events.filter(e => e.title === title);
    const g = owner.grants()[0];
    return { count: added.length, disk: persisted.length, history: g.history.length, ids: g.ids.length };
  }, command.title);
  assert.deepEqual(failedState, { count: 0, disk: 0, history: 0, ids: 1 });
  assert.equal((await call({ action: 'status', requestId: command.requestId })).status, 'pending');

  // 恢复写入后重试，以及重复提交同一 requestId 均保持幂等、不重复写入。
  await phone.evaluate(() => owner.refreshAgents());
  const okState = await phone.evaluate(title => {
    const added = store.events().filter(e => e.title === title);
    const persisted = disk().events.filter(e => e.title === title);
    const g = owner.grants()[0];
    return { count: added.length, disk: persisted.length, sameId: added[0]?.id === persisted[0]?.id,
      history: g.history.length, ids: g.ids.length };
  }, command.title);
  assert.deepEqual(okState, { count: 1, disk: 1, sameId: true, history: 1, ids: 2 });
  assert.equal((await call({ action: 'status', requestId: command.requestId })).status, 'applied');
  assert.equal((await call(command)).status, 'applied');
  await phone.evaluate(() => owner.refreshAgents());
  assert.equal(await phone.evaluate(t => store.events().filter(e => e.title === t).length, command.title), 1);
});

await scenario('P0-08 主库写入失败时逆序回滚授权历史，恢复后重试成功', async ({ device }) => {
  const { phone, call } = await authorize(device);
  assert.equal((await call(command)).status, 'pending');
  await phone.clock.setFixedTime(now + 1000);
  const restore = await failWrites(phone, 'babyrecord.v1');
  await assert.rejects(phone.evaluate(() => owner.refreshAgents()), /空间不足|未能保存/);
  assert.equal(await restore(), 1);
  const failedState = await phone.evaluate(title => {
    const g = owner.grants()[0];
    return {
      mem: store.events().filter(e => e.title === title).length,
      disk: disk().events.filter(e => e.title === title).length,
      history: g.history.length,
      ids: g.ids.length,
    };
  }, command.title);
  assert.deepEqual(failedState, { mem: 0, disk: 0, history: 0, ids: 1 });
  assert.equal((await call({ action: 'status', requestId: command.requestId })).status, 'pending');

  await phone.evaluate(() => owner.refreshAgents());
  assert.equal((await call({ action: 'status', requestId: command.requestId })).status, 'applied');
  assert.equal(await phone.evaluate(t => store.events().filter(e => e.title === t).length, command.title), 1);
});

await scenario('P0-08 本地提交后回执上传中断，重试仅补发回执且不重复新增或误报冲突', async ({ device }) => {
  const { phone, call } = await authorize(device);
  assert.equal((await call(command)).status, 'pending');
  let dropped = 0;
  await phone.route('**/v1/sync', async route => {
    const body = route.request().postDataJSON();
    if (body?.changes?.some(c => c.id === 'r:' + command.requestId)) {
      dropped++;
      return route.abort('internetdisconnected');
    }
    return route.fallback();
  });
  await assert.rejects(phone.evaluate(() => owner.refreshAgents()), /暂时连不上/);
  assert.equal(dropped, 1);
  assert.equal(await phone.evaluate(t => store.events().filter(e => e.title === t).length, command.title), 1);
  assert.equal((await call({ action: 'status', requestId: command.requestId })).status, 'pending');

  await phone.unroute('**/v1/sync');
  await phone.evaluate(() => owner.refreshAgents());
  assert.equal((await call({ action: 'status', requestId: command.requestId })).status, 'applied');
  assert.equal(await phone.evaluate(t => store.events().filter(e => e.title === t).length, command.title), 1);
  assert.equal(await phone.evaluate(() => owner.grants()[0].history.length), 1);
});

await scenario('P0-08 撤销操作历史写失败不分裂，业务拒绝与 P0-13 特殊事项保护保留', async ({ device }) => {
  const bath = { id: 'bath-1', date: event.date, time: '19:00', category: 'other', title: '朝朝洗澡' };
  const { phone, call } = await authorize(device, { extraEvents: [bath] });
  assert.equal((await call(command)).status, 'pending');
  await phone.clock.setFixedTime(now + 1000);
  await phone.evaluate(() => owner.refreshAgents());

  // 撤销写失败时，日程与 undone 状态保持一致。
  const restore = await failWrites(phone, 'babyrecord.agenda.');
  await assert.rejects(phone.evaluate(() => owner.undo(owner.grants()[0], 'fixture-create')), /Quota/);
  await restore();
  const afterFail = await phone.evaluate(t => ({
    count: store.events().filter(e => e.title === t).length,
    undone: !!owner.grants()[0].history[0].undone,
  }), command.title);
  assert.deepEqual(afterFail, { count: 1, undone: false });

  // 重复新建冲突仍返回 rejected。
  const dup = { ...command, requestId: 'fixture-dup-conflict' };
  assert.equal((await call(dup)).status, 'pending');
  await phone.evaluate(() => owner.refreshAgents());
  assert.equal((await call({ action: 'status', requestId: dup.requestId })).status, 'rejected');

  // 特殊事项（洗澡）改名后仍不可共享或被助手修改。
  const renamedBath = await phone.evaluate(id => store.upsertEvent({ ...store.getEvent(id), title: '晚间安排' }), bath.id);
  const protectedReq = { action: 'update', requestId: 'bath-rename-try', id: bath.id, version: renamedBath.updatedAt,
    title: '普通事项', date: event.date, time: '20:00' };
  assert.equal((await call(protectedReq)).status, 'pending');
  await phone.evaluate(() => owner.refreshAgents());
  assert.equal((await call({ action: 'status', requestId: protectedReq.requestId })).status, 'rejected');
  assert.equal((await call({ action: 'list' })).events.length, 2); // fixture + 整理书桌，不含 bath-1
  assert.equal(await phone.evaluate(id => owner.eligible(store.getEvent(id)), bath.id), false);

  // 正常撤销成功并同步 undone 回执。
  await phone.clock.setFixedTime(now + 2000);
  await phone.evaluate(() => owner.undo(owner.grants()[0], 'fixture-create'));
  assert.equal(await phone.evaluate(t => store.events().filter(e => e.title === t).length, command.title), 0);
  assert.equal(await phone.evaluate(() => owner.grants()[0].history[0].undone), true);
  await phone.evaluate(() => owner.refreshAgents());
  assert.equal((await call({ action: 'status', requestId: command.requestId })).status, 'undone');
});

await scenario('P0-09 离线撤权持久化待完成状态、禁止旧请求重放、UI 提示并支持自动与手动重试完成', async ({ device }) => {
  const { phone, call } = await authorize(device);
  // 撤权前先在远端排入一条待执行请求，验证撤权后绝不执行或重放。
  assert.equal((await call(command)).status, 'pending');
  let blocked = 0;
  await phone.route('**/v1/sync', route => {
    blocked++;
    return route.abort('internetdisconnected');
  });
  await assert.rejects(phone.evaluate(() => owner.revoke(owner.grants()[0])), /连不上同步服务/);
  assert.equal(blocked, 1);

  // 刷新页面后待撤权状态仍保留，不丢失。
  const reloaded = await device(phone.context());
  const persisted = await reloaded.evaluate(async () => {
    const owner = await import('/js/agent-owner.js');
    const g = owner.grants()[0];
    return {
      revoked: g.revoked,
      revokeState: g.revokeState,
      hasSecret: !!g.secret,
      hasError: !!g.revokeError,
      isPending: owner.isRevokePending(g),
      pendingCount: owner.pendingRevokes().length,
    };
  });
  assert.deepEqual(persisted, { revoked: true, revokeState: 'pending', hasSecret: true, hasError: true, isPending: true, pendingCount: 1 });

  // 在断网状态下检查设置页和 AI 日程管理 UI 提示，以及不再展示「查看授权码」。
  await reloaded.route('**/v1/sync', route => route.abort('internetdisconnected'));
  await reloaded.evaluate(async () => {
    (await import('/js/views/settings.js')).renderSettings(document.querySelector('#view'));
  });
  assert.match(await reloaded.textContent('#agents'), /1 项远端撤权待完成/);
  assert.match(await reloaded.textContent('#agentsPendingHint'), /远端撤权待完成.*自动重试/);

  await reloaded.evaluate(async () => {
    (await import('/js/views/agents.js')).openAgents({ autoRetry: false });
  });
  assert.match(await reloaded.textContent('#pendingRevokeBanner'), /远端撤权待完成.*不会再执行或重放旧请求/);
  assert.equal(await reloaded.locator('[data-key]').count(), 0);
  assert.equal(await reloaded.locator('[data-retry-revoke]').count(), 1);
  assert.equal(await reloaded.locator('[data-revoke-state="pending"]').count(), 1);

  // 断网期间调用 refreshAgents 仍保持 pending，且绝不执行撤权前的旧请求。
  await assert.rejects(reloaded.evaluate(async () => (await import('/js/agent-owner.js')).refreshAgents()), /远端撤权待完成/);
  assert.equal(await reloaded.evaluate(t => store.events().filter(e => e.title === t).length, command.title), 0);

  // 恢复网络并手动点击「重试远端撤权」，远端撤权生效并清除 pending。
  await reloaded.unroute('**/v1/sync');
  await reloaded.click('[data-retry-revoke]');
  await reloaded.waitForSelector('[data-revoke-state="done"]');
  const doneState = await reloaded.evaluate(async () => {
    const owner = await import('/js/agent-owner.js');
    const g = owner.grants()[0];
    return {
      revoked: g.revoked,
      revokeState: g.revokeState,
      hasSecret: !!g.secret,
      hasRemoteRevokedAt: g.remoteRevokedAt > 0,
      hasError: !!g.revokeError,
      pendingCount: owner.pendingRevokes().length,
      events: store.events().length,
    };
  });
  assert.deepEqual(doneState, {
    revoked: true, revokeState: 'done', hasSecret: false, hasRemoteRevokedAt: true,
    hasError: false, pendingCount: 0, events: 1,
  });
  assert.equal(await reloaded.locator('#pendingRevokeBanner').count(), 0);
  assert.equal(await reloaded.locator('[data-retry-revoke]').count(), 0);
  await reloaded.evaluate(async () => (await import('/js/views/settings.js')).renderSettings(document.querySelector('#view')));
  assert.doesNotMatch(await reloaded.textContent('#agents'), /待完成/);
  assert.equal(await reloaded.locator('#agentsPendingHint').count(), 0);

  // 远端撤权完成后，独立客户端查询、查状态、入队全部被拒绝。
  await assert.rejects(call({ action: 'list' }), /已撤销/);
  await assert.rejects(call({ action: 'status', requestId: command.requestId }), /已撤销/);
  await assert.rejects(call({ ...command, requestId: 'after-revoke-cmd' }), /已撤销/);
});

await scenario('P0-08 陈旧授权与双标签页并发处理同一 create/update 请求均幂等且不误写 rejected', async ({ device }) => {
  const { phone, call } = await authorize(device);
  const tabB = await device(phone.context());
  await tabB.evaluate(async () => {
    window.owner = await import('/js/agent-owner.js');
  });

  // 1) create：两页并发处理同一 requestId，仅新增 1 条日程、回执为 applied、绝无 rejected。
  assert.equal((await call(command)).status, 'pending');
  const receiptWrites = [];
  await phone.clock.setFixedTime(now + 1000);
  await tabB.clock.setFixedTime(now + 1000);
  const resultsCreate = await Promise.all([
    phone.evaluate(async cmd => {
      const stale = owner.grants()[0];
      await owner.refreshAgents();
      // 再次用陈旧内存 grant 直接调用 applyRequest（此时磁盘已落盘同 requestId，应短路而不抛 agentReject）。
      owner.applyRequest(stale, cmd.requestId, cmd);
      return owner.grants()[0].history.length;
    }, command),
    tabB.evaluate(() => owner.refreshAgents().then(() => owner.grants()[0].history.length)),
  ]);
  assert.deepEqual(resultsCreate, [1, 1]);
  assert.equal((await call({ action: 'status', requestId: command.requestId })).status, 'applied');
  assert.equal(await phone.evaluate(t => store.events().filter(e => e.title === t).length, command.title), 1);

  // 2) update：两页并发处理同一 requestId，且用陈旧 grant + 旧版本号直调 applyRequest 均短路而不误写 rejected。
  const baseVersion = await phone.evaluate(() => store.getEvent(fixture.id).updatedAt);
  const updateCmd = {
    action: 'update', requestId: 'fixture-update-race', id: event.id, version: baseVersion,
    title: '整理客厅书架', date: event.date, time: '16:00',
  };
  assert.equal((await call(updateCmd)).status, 'pending');
  const trackReceipts = page => page.route('**/v1/sync', async route => {
    const body = route.request().postDataJSON();
    if (body?.changes?.some(c => c.id === 'r:' + updateCmd.requestId)) receiptWrites.push(body);
    return route.fallback();
  });
  await trackReceipts(phone);
  await trackReceipts(tabB);
  await phone.clock.setFixedTime(now + 2000);
  await tabB.clock.setFixedTime(now + 2000);
  await Promise.all([
    phone.evaluate(() => owner.refreshAgents()),
    tabB.evaluate(() => owner.refreshAgents()),
  ]);
  await phone.evaluate(async cmd => {
    const stale = { ...owner.grants()[0], history: [] };
    owner.applyRequest(stale, cmd.requestId, cmd);
  }, updateCmd);
  assert.equal(await phone.evaluate(() => store.getEvent(fixture.id).title), updateCmd.title);
  assert.equal(await phone.evaluate(() => owner.grants()[0].history.filter(h => h.id === 'fixture-update-race').length), 1);
  assert.equal((await call({ action: 'status', requestId: updateCmd.requestId })).status, 'applied');
  assert.ok(receiptWrites.length >= 1);

  // 3) authorize 竞态窗口：模拟另一标签页在 applyRequest 初检后、store.applyAgentEvents 的 authorize 执行前提交同 requestId。
  const raceCreate = { action: 'create', requestId: 'fixture-create-auth-race', title: '核对收纳箱', date: event.date, time: '17:00' };
  const raceUpdateBase = await phone.evaluate(() => store.getEvent(fixture.id).updatedAt);
  const raceUpdate = {
    action: 'update', requestId: 'fixture-update-auth-race', id: event.id, version: raceUpdateBase,
    title: '整理阳台书架', date: event.date, time: '18:00',
  };
  const authRaceResult = await phone.evaluate(({ raceCreate, raceUpdate }) => {
    const agendaKey = Object.keys(localStorage).find(k => k.startsWith('babyrecord.agenda.'));
    const runRace = (cmd, simulateCommit) => {
      const stale = owner.grants()[0];
      const origGet = Storage.prototype.getItem;
      let fired = false;
      Storage.prototype.getItem = function (k) {
        if (!fired && this === localStorage && k === 'babyrecord.v1') {
          fired = true;
          simulateCommit();
        }
        return origGet.call(this, k);
      };
      try {
        owner.applyRequest(stale, cmd.requestId, cmd);
      } finally {
        Storage.prototype.getItem = origGet;
      }
      return fired;
    };
    const commitIntoDisk = (cmd, mutateEvents) => {
      const main = JSON.parse(localStorage.getItem('babyrecord.v1'));
      main.events = mutateEvents(main.events);
      localStorage.setItem('babyrecord.v1', JSON.stringify(main));
      const all = JSON.parse(localStorage.getItem(agendaKey));
      all[0].history.unshift({ id: cmd.requestId, before: null, after: [], title: cmd.title, date: cmd.date, at: Date.now() });
      localStorage.setItem(agendaKey, JSON.stringify(all));
    };
    const createFired = runRace(raceCreate, () => commitIntoDisk(raceCreate, events => [
      ...events, { id: 'ai-race-1', category: 'other', title: raceCreate.title, date: raceCreate.date, time: raceCreate.time,
        reminders: [], updatedAt: Date.now() + 10 },
    ]));
    const updateFired = runRace(raceUpdate, () => commitIntoDisk(raceUpdate, events => events.map(e =>
      e.id === fixture.id ? { ...e, title: raceUpdate.title, time: raceUpdate.time, updatedAt: e.updatedAt + 100 } : e)));
    return {
      createFired,
      updateFired,
      createCount: store.events().filter(e => e.title === raceCreate.title).length,
      diskCreateCount: disk().events.filter(e => e.title === raceCreate.title).length,
      diskUpdateTitle: disk().events.find(e => e.id === fixture.id).title,
    };
  }, { raceCreate, raceUpdate });
  assert.deepEqual(authRaceResult, {
    createFired: true, updateFired: true, createCount: 0, diskCreateCount: 1, diskUpdateTitle: raceUpdate.title,
  });
});

await scenario('P0-09 远端已写入但响应丢失、旧版撤权记录和打开设置自动重试均可收敛', async ({ device, send }) => {
  const { phone, call } = await authorize(device);
  // 模拟撤权请求已到 Worker 并落盘，但响应中断导致本机仍为 pending。
  let dropOnce = true;
  await phone.route('**/v1/sync', async route => {
    const req = route.request();
    const body = req.postDataJSON();
    if (dropOnce && body?.changes?.some(c => c.id === 'view' && c.updatedAt === Number.MAX_SAFE_INTEGER)) {
      dropOnce = false;
      const resp = await send(new Request(req.url(), { method: 'POST', headers: req.headers(), body: req.postData() }));
      assert.equal(resp.status, 200);
      return route.abort('internetdisconnected');
    }
    return route.fallback();
  });
  await assert.rejects(phone.evaluate(() => owner.revoke(owner.grants()[0])), /连不上同步服务/);
  assert.equal(await phone.evaluate(() => owner.pendingRevokes().length), 1);

  // 模拟旧版记录（无 revokeState 字段，仅 revoked: true + secret）。
  await phone.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith('babyrecord.agenda.'));
    const list = JSON.parse(localStorage.getItem(key));
    delete list[0].revokeState;
    delete list[0].revokeError;
    localStorage.setItem(key, JSON.stringify(list));
  });
  await phone.evaluate(() => sync.syncNow('manual')); // 预热
  // 仅打开设置页触发自动重试（通过重读 view.revoked 收敛，不被随机 IV 冲突卡住）。
  await phone.unroute('**/v1/sync');
  await phone.evaluate(() => {
    window.settingsView.renderSettings(document.querySelector('#view'));
  });
  await phone.waitForFunction(() => owner.pendingRevokes().length === 0);
  const final = await phone.evaluate(() => {
    const g = owner.grants()[0];
    return { revokeState: g.revokeState, hasSecret: !!g.secret, remoteRevokedAt: g.remoteRevokedAt > 0 };
  });
  assert.deepEqual(final, { revokeState: 'done', hasSecret: false, remoteRevokedAt: true });
  await assert.rejects(call({ action: 'list' }), /已撤销/);
});

await scenario('P0-09 切换家庭隔离旧待撤权记录，不串传到新家庭', async ({ device }) => {
  const { phone } = await authorize(device);
  await phone.route('**/v1/sync', route => route.abort('internetdisconnected'));
  await assert.rejects(phone.evaluate(() => owner.revoke(owner.grants()[0])), /连不上同步服务/);
  assert.equal(await phone.evaluate(() => owner.pendingRevokes().length), 1);
  await phone.unroute('**/v1/sync');

  // 切换到全新家庭。
  const other = await device();
  const newKey = await other.evaluate(async () => (await sync.enableSync()).key);
  await phone.evaluate(async key => {
    await sync.enableSync(key, { confirmSwitch: async () => true });
    window.settingsView.renderSettings(document.querySelector('#view'));
  }, newKey);
  const afterSwitch = await phone.evaluate(() => ({
    grants: owner.grants().length,
    pending: owner.pendingRevokes().length,
    agendaKeys: Object.keys(localStorage).filter(k => k.startsWith('babyrecord.agenda.')),
  }));
  assert.deepEqual(afterSwitch, { grants: 0, pending: 0, agendaKeys: [] });
  assert.doesNotMatch(await phone.textContent('#agents'), /待完成/);
  assert.equal(await phone.locator('#agentsPendingHint').count(), 0);
});

await scenario('P0-09 家庭同步接口异常时，待撤权重试仍可通过独立授权通道完成且不影响其他有效授权', async ({ device }) => {
  const { phone, call, secret } = await authorize(device);
  const second = await phone.evaluate(async () => (await owner.grant('另一助手', false, [fixture.id])).secret);
  const secondCall = cmd => phone.evaluate(async ({ secret, cmd }) => {
    const { callAgenda } = await import('/js/agent-channel.js');
    return callAgenda(location.origin, secret, cmd);
  }, { secret: second, cmd });
  await phone.route('**/v1/sync', route => route.abort('internetdisconnected'));
  await assert.rejects(phone.evaluate(() => owner.revoke(owner.grants().find(g => g.name === '合成助手'))), /连不上同步服务/);
  assert.equal(await phone.evaluate(() => owner.pendingRevokes().length), 1);

  // 让家庭同步令牌返回 500，而独立授权通道令牌正常放行。
  await phone.unroute('**/v1/sync');
  const familyToken = await phone.evaluate(async () => {
    const { deriveKeys } = await import('/js/sync-core.js');
    return (await deriveKeys(sync.syncStatus().key)).token;
  });
  await phone.route('**/v1/sync', route => {
    const auth = route.request().headers().authorization || '';
    if (auth === 'Bearer ' + familyToken) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"server_error"}' });
    }
    return route.fallback();
  });
  await assert.rejects(phone.evaluate(() => owner.refreshAgents()), /等待家庭同步恢复/);
  assert.equal(await phone.evaluate(() => owner.pendingRevokes().length), 0);
  await assert.rejects(call({ action: 'list' }), /已撤销/);
  assert.deepEqual((await secondCall({ action: 'list' })).events.map(e => e.title), [event.title]);
  assert.ok(secret.startsWith('agenda1_'));

  // 确认 PR-06 权限红线：长辈直调 store.applyAgentEvents 被拒且标记 roleDenied。
  const denied = await phone.evaluate(async () => {
    const { setRole } = await import('/js/roles.js');
    setRole('爷爷');
    try {
      store.applyAgentEvents({ upserts: [{ ...fixture, title: '长辈越权' }] });
      return { ok: true };
    } catch (e) {
      return { ok: false, roleDenied: !!e.roleDenied };
    } finally {
      setRole('爸爸');
    }
  });
  assert.deepEqual(denied, { ok: false, roleDenied: true });
});
