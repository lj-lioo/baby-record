import assert from 'node:assert/strict';
import { event, failWrites, knownDefects, now } from '../support/defect-lab.mjs';

// reproCommand: node test/known-defects/agents.mjs
const defect = knownDefects(import.meta.url);
const command = { action: 'create', requestId: 'fixture-create', title: '整理书桌', date: event.date, time: '15:00' };

// 仅给独立客户端传递合成授权。授权手机和客户端都通过真实通道读写本用例的内存 Worker。
async function authorize(device) {
  const phone = await device(), client = await device();
  const secret = await phone.evaluate(async () => {
    const { setRole } = await import('/js/roles.js');
    setRole('爸爸');
    store.upsertEvent(fixture);
    await sync.enableSync();
    window.owner = await import('/js/agent-owner.js');
    const grant = await owner.grant('合成助手', true, [fixture.id]);
    return grant.secret;
  });
  await client.evaluate(async secret => {
    const { callAgenda } = await import('/js/agent-channel.js');
    window.call = command => callAgenda(location.origin, secret, command);
  }, secret);
  const call = input => client.evaluate(input => window.call(input), input);
  const view = await call({ action: 'list' });
  assert.deepEqual(view.events.map(e => e.title), [event.title]);
  assert.equal(view.write, true);
  return { phone, call, view };
}

// P0-08 · receive 在 applyRequest 后保存历史失败，已写入却 rejected，应保持回执一致。
await defect({
  id: 'P0-08',
  source: 'site/js/agent-owner.js refreshAgents / receive / applyRequest / save',
  currentDefect: '授权历史写入失败，日程已保存但智能体收到 rejected。',
  expectedSafeBehavior: '写入和回执保持一致，失败回滚或可靠恢复，避免重试重复执行。',
}, async ({ device }) => {
  const { phone, call } = await authorize(device);
  assert.equal((await call(command)).status, 'pending');
  await phone.clock.setFixedTime(now + 1000);
  const restore = await failWrites(phone, 'babyrecord.agenda.');
  await phone.evaluate(() => owner.refreshAgents());
  assert.equal(await restore(), 1);
  const stored = await phone.evaluate(title => {
    const added = store.events().filter(e => e.title === title);
    const persisted = disk().events.filter(e => e.title === title);
    return { count: added.length, disk: persisted.length, sameId: added[0]?.id === persisted[0]?.id,
      history: owner.grants()[0].history.length };
  }, command.title);
  assert.deepEqual(stored, { count: 1, disk: 1, sameId: true, history: 0 });
  const receipt = await call({ action: 'status', requestId: command.requestId });
  assert.equal(receipt.status, 'rejected');
  return { ...stored, receipt: receipt.status };
});

// P0-09 · revoke 先保存本机撤权，断网后 callAgenda 仍能查和排队，应跟踪远端失效。
await defect({
  id: 'P0-09',
  source: 'site/js/agent-owner.js revoke → site/js/agent-channel.js callAgenda',
  currentDefect: '撤权请求断网失败，本机已撤销，独立客户端仍能读取旧快照并提交 pending 请求。',
  expectedSafeBehavior: '断网明确标记远端撤权待完成并可靠重试，远端撤权生效后拒绝查询和入队。',
}, async ({ device, requests }) => {
  const { phone, call, view } = await authorize(device);
  const before = requests.length;
  let blocked = 0;
  await phone.route('**/v1/sync', route => {
    blocked++;
    return route.abort('internetdisconnected');
  });
  await assert.rejects(phone.evaluate(() => owner.revoke(owner.grants()[0])), /连不上同步服务/);
  assert.equal(blocked, 1);
  assert.equal(requests.length, before);
  const revoked = await phone.evaluate(() => owner.grants()[0].revoked);
  assert.equal(revoked, true);
  const remote = await call({ action: 'list' });
  assert.deepEqual(remote, view);
  const status = () => call({ action: 'status', requestId: command.requestId });
  assert.equal((await status()).status, 'unknown');
  assert.equal((await call(command)).status, 'pending');
  const queued = (await status()).status;
  assert.equal(queued, 'pending');
  return { revoked, remoteTitles: remote.events.map(e => e.title), queued };
});

// P0-13 · isBath 依赖标题，normalizeEvent 丢失 bathDue 后 eligible 放行，应保留特殊类型。
await defect({
  id: 'P0-13',
  source: 'site/js/bath.js isBath → site/js/store.js normalizeEvent → site/js/agent-owner.js eligible',
  currentDefect: '只改洗澡事项标题，bathDue 消失，原特殊事项被识别为可共享普通日程。',
  expectedSafeBehavior: '特殊事项身份独立于可编辑标题，改名仍保留到期规则且不能共享给智能体。',
}, async ({ device }) => {
  const phone = await device();
  const result = await phone.evaluate(async () => {
    const { BATH_TITLE, isBath } = await import('/js/bath.js');
    const { eligible } = await import('/js/agent-owner.js');
    const bath = store.upsertEvent({ ...fixture, title: BATH_TITLE });
    const renamed = store.upsertEvent({ ...bath, title: fixture.title });
    return { before: [isBath(bath), bath.bathDue, eligible(bath)],
      after: [isBath(renamed), Object.hasOwn(disk().events[0], 'bathDue'), eligible(renamed)] };
  });
  assert.deepEqual(result.before, [true, event.date, false]);
  assert.deepEqual(result.after, [false, false, true]);
  return result;
});
