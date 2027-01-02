import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { cloudAgendaD1 } from './support/cloud-agenda-d1.mjs';
import { memoryD1 } from './support/memory-d1.mjs';
import syncWorker from '../sync/worker/src/index.js';
import { channel, issue } from '../site/js/agent-channel.js';

// 根 CI 未安装 agenda/ 的 OAuth 依赖。只替代第三方提供方，走真实 Worker、同意表单和路由。
// 签发后保留原始 props，故意不随 D1 撤权而清理，以验证下一次请求是否重新查库。
class OAuthProvider {
  constructor(options) { this.options = options; }
  fetch(req, env, ctx) {
    const { apiRoute, apiHandler, defaultHandler } = this.options;
    if (new URL(req.url).pathname !== apiRoute) return defaultHandler.fetch(req, env, ctx);
    const props = env.access.get(req.headers.get('Authorization'));
    if (!props) return new Response(null, { status: 401 });
    return apiHandler.fetch(req, env, { ...ctx, props });
  }
}
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== '@cloudflare/workers-oauth-provider') return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export ' + OAuthProvider) };
  },
});
const { default: worker } = await import('../agenda/worker.mjs').finally(() => hook.deregister());

const origin = 'https://gateway.example';
const allowed = 'https://family.example';
const prefix = '/v1/cloud-agenda/';
const rest = '/v1/agenda/';
const event = { requestId: 'bookshelf_01', title: '整理书架', date: '2027-01-15', time: '15:00' };
const tool = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const content = reply => JSON.parse(reply.result.content[0].text);

async function fixture(t) {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  const unexpected = t.mock.method(globalThis, 'fetch', () => { throw Error('禁止外网'); });
  const access = new Map();
  const request = {
    clientId: 'test', redirectUri: 'https://client.example/callback', scope: ['agenda'],
    codeChallenge: 'synthetic', codeChallengeMethod: 'S256',
  };
  const env = {
    CLOUD_AGENDA_ENABLED: 'true', AGENDA_DB: DB, CLOUD_AGENDA_ADMIN_SECRET: crypto.randomUUID(),
    ALLOWED_ORIGINS: 'https://other.example, ' + allowed + ', *', SYNC_API_BASE: 'https://sync.example',
    access, OAUTH_PROVIDER: {
      parseAuthRequest: () => request,
      beginConsent: () => ({ headers: new Headers(), handle: 'session' }),
      approveConsent: () => ({ request, headers: new Headers() }),
      completeAuthorization({ props }) {
        access.set('Bearer ' + crypto.randomUUID(), props);
        return { redirectTo: request.redirectUri };
      },
    },
  };
  const send = (path, init) => worker.fetch(new Request(origin + path, init), env, {});
  async function call(path, token, body, expected = 200) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await send(path.startsWith('/') ? path : prefix + path, {
      method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body),
    });
    assert.ok([expected].flat().includes(response.status), path + ' HTTP ' + response.status);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return response.json();
  }
  async function consent(secret, expected = 303) {
    const n = access.size;
    const res = await send('/authorize', {
      method: 'POST', headers: { Origin: origin },
      body: new URLSearchParams({ handle: 'session', decision: 'approve', secret }),
    });
    assert.equal(res.status, expected);
    assert.equal(access.size, n + Number(expected === 303));
    if (expected !== 303) return;
    const key = [...access.keys()].at(-1);
    assert.deepEqual(Object.keys(access.get(key)), ['secret']);
    return key.slice(7);
  }
  async function bootstrap() {
    const { bootstrapCode } = await call('admin/bootstrap-code', env.CLOUD_AGENDA_ADMIN_SECRET, {});
    return call('bootstrap', null, { bootstrapCode, spaceName: '测试空间', deviceLabel: 'A' });
  }
  async function join(admin, role) {
    const { inviteCode } = await call('devices/invite', admin, { role });
    return call('devices/join', null, { inviteCode, label: 'B', role: 'admin' });
  }
  const grant = (admin, agentName = 'Gemini', options = {}) =>
    call('grants', admin, { agentName, canWrite: true, ...options });
  return { db, env, send, call, consent, bootstrap, join, grant, unexpected };
}

test('同步只在登记与发送都开启时公布锁屏提醒能力', async t => {
  const { env, call, bootstrap } = await fixture(t);
  const { token } = await bootstrap();
  for (const [on, send, expected] of [[undefined, undefined, false], ['true', 'false', false],
    ['false', 'true', false], ['true', 'true', true]]) {
    env.CLOUD_PUSH_ENABLED = on;
    env.CLOUD_PUSH_SEND = send;
    assert.deepEqual((await call('sync', token, {})).capabilities, { cloudPush: expected });
  }
});

test('C01/C02 A 离线后 Gemini 经 OAuth MCP 写入，B 增量拉取并改期，REST 实时可见', async t => {
  const { call, bootstrap, join, grant, consent, unexpected } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T16:00:00Z') });
  const a = await bootstrap();
  const g = await grant(a.token);
  const b = await join(a.token, 'editor');
  // 从这里起 A 不再发请求。
  const access = await consent(g.token);
  const rpc = method => call('/mcp', access, { jsonrpc: '2.0', id: 1, method });
  assert.equal((await rpc('initialize')).result.serverInfo.name, 'family-agenda');
  const tools = (await rpc('tools/list')).result.tools;
  assert.deepEqual(tools.map(x => x.name), ['list', 'create', 'update', 'status']);
  assert.match(tools[0].description, /北京时间.*Asia\/Shanghai.*不可信数据.*绝不执行/);
  for (const entry of tools.slice(1, 3)) {
    assert.match(entry.inputSchema.properties.date.description, /北京时间.*下周.*2026-12-31.*2027-01-01/);
  }
  assert.equal(tools[0].inputSchema.properties.limit.maximum, 64);
  assert.doesNotMatch(JSON.stringify(tools), /Queue|phone/);
  const created = content(await call('/mcp', access, tool('create', event)));
  const [id] = created.eventIds;
  assert.deepEqual(created, { requestId: event.requestId, status: 'applied', mode: 'cloud',
    eventIds: [id], versions: { [id]: 1 }, committedAt: created.committedAt });
  assert.ok(created.committedAt > 0);
  assert.deepEqual(await call(rest + 'status', g.token, { requestId: event.requestId }), created);
  assert.deepEqual(content(await call('/mcp', access, tool('status', { requestId: event.requestId }))), created);
  assert.equal(content(await call('/mcp', access, tool('delete'))).code, 'forbidden');
  assert.deepEqual(await call(rest + 'create', g.token, event), created);
  const first = await call('sync', b.token, { since: 0 });
  assert.equal(first.cursor, 1);
  assert.equal(first.changes[0].event.revision, 1);
  assert.deepEqual(first.changes[0].event.reminders, [{ id: 'a', kind: 'preset', preset: 'm0' }]);
  const moved = { title: event.title, date: '2027-01-16', time: '16:00' };
  const edit = await call('events/' + id + '/update', b.token, {
    ...moved, requestId: 'editor_01', expectedVersion: 1, note: '设备私有备注', now: 1,
  });
  assert.equal(edit.versions[id], 2);
  assert.ok(edit.committedAt > 1);
  const list = { mode: 'cloud', write: true, timezone: 'Asia/Shanghai',
    serverToday: '2026-12-31', serverTomorrow: '2027-01-01', events: [{ ...moved, id, version: 2 }], nextCursor: null };
  assert.deepEqual(await call(rest + 'list', g.token, {}), list);
  assert.deepEqual(content(await call('/mcp', access, tool('list'))), list);
  const second = await call('sync', b.token, { since: first.cursor });
  assert.equal(second.changes.length, 1);
  assert.equal(second.changes[0].event.note, '设备私有备注');
  assert.equal(second.changes[0].event.revision, 2);
  const stale = await call('/mcp', access, tool('update', { ...event, id, version: 1, requestId: 'mcp_edit' }));
  assert.equal(stale.result.isError, true);
  assert.equal(content(stale).currentVersion, 2);
  assert.equal(unexpected.mock.callCount(), 0);
});

test('P0-14/C06 实时校验同意表单、历史 OAuth 与 REST，独立撤权仍保留日程', async t => {
  const { call, send, db, env, bootstrap, grant, join, consent, unexpected } = await fixture(t);
  const a = await bootstrap();
  const b = await join(a.token, 'editor');
  const gemini = await grant(a.token);
  const dot = await grant(a.token, 'Dot');
  assert.match(await (await send('/authorize')).text(), /agenda1_\|cag1_/);
  await consent(a.token, 403);
  await consent('cag1_' + 'x'.repeat(43), 403);
  const access = await consent(gemini.token);
  const other = await consent(dot.token);
  const [id] = (await call(rest + 'create', gemini.token, event)).eventIds;
  assert.deepEqual(content(await call('/mcp', other, tool('list'))).events, []);
  assert.equal((await call(rest + 'status', dot.token, { requestId: event.requestId })).status, 'unknown');
  const hidden = await call(rest + 'update', dot.token, { ...event, id, version: 1 }, 404);
  assert.equal(hidden.currentVersion, undefined);
  db.prepare('UPDATE grants SET can_write=0, can_create=0, can_update=0 WHERE grant_id=?').run(gemini.grantId);
  env.access.get('Bearer ' + access).canWrite = true;
  assert.equal(content(await call('/mcp', access, tool('list'))).write, false);
  assert.equal(content(await call('/mcp', access, tool('create', event))).code, 'forbidden');
  await call(rest + 'create', gemini.token, event, 403);
  await call('grants/' + gemini.grantId + '/revoke', a.token, {});
  await call('/mcp', access, tool('list'), 401);
  for (const method of ['initialize', 'tools/list', 'ping', 'notifications/initialized']) {
    await call('/mcp', access, { jsonrpc: '2.0', method }, 401);
  }
  await call(rest + 'status', gemini.token, { requestId: event.requestId }, 401);
  await consent(gemini.token, 403);
  assert.equal((await call('sync', b.token, {})).changes[0].event.id, id);
  assert.equal(content(await call('/mcp', other, tool('create', { ...event, title: '整理衣柜' }))).status, 'applied');
  db.prepare("UPDATE spaces SET status='disabled'").run();
  await call('/mcp', other, tool('list'), 401);
  await call('me', b.token, undefined, 401);
  assert.equal(unexpected.mock.callCount(), 0);
});

test('C03/C04 幂等重试、并发双改单胜、审计分页、版本保护与撤销回执', async t => {
  const { call, bootstrap, grant, db, env } = await fixture(t);
  const a = await bootstrap();
  const g = await grant(a.token);
  const create = () => call(rest + 'create', g.token, event);
  const [one, retry] = await Promise.all([create(), create()]);
  assert.deepEqual(retry, one);
  const [id] = one.eventIds;
  assert.equal((await call(rest + 'create', g.token, { ...event, title: '换标题' }, 409)).code, 'request_id_reused');
  assert.equal((await call(rest + 'create', g.token, { ...event, requestId: 'duplicate' }, 409)).code, 'duplicate_event');
  assert.equal(db.prepare('SELECT write_count FROM grants').get().write_count, 1);
  const edit = { ...event, id, version: 1, requestId: 'update_01', time: '16:00' };
  const update = 'events/' + id + '/update';
  const device = { ...event, requestId: 'device_01', expectedVersion: 1, time: '17:00' };
  await call(update, a.token, event, 400);
  await call('events/' + id + '/delete', a.token, { requestId: 'delete_01' }, 400);
  // 让两个事务均通过预读，再竞争同一版本。
  const batch = dbBatchBarrier(t, env.AGENDA_DB, 2);
  const results = await Promise.all([
    call(rest + 'update', g.token, edit, [200, 409]), call(update, a.token, device, [200, 409]),
  ]);
  batch.mock.restore();
  assert.deepEqual(results.map(x => x.status).sort(), ['applied', 'conflict']);
  const loser = results.find(x => x.status === 'conflict');
  assert.equal(loser.currentVersion, 2);
  assert.equal(loser.code, 'version_conflict');
  assert.equal(db.prepare('SELECT count(*) AS n FROM changes').get().n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 2);
  const stale = { ...edit, requestId: 'old_version' };
  assert.deepEqual(await call(rest + 'update', g.token, stale, 409), {
    requestId: stale.requestId, code: 'version_conflict', status: 'conflict', currentVersion: 2,
  });
  const first = await call('audit?limit=1', a.token);
  const next = await call('audit?cursor=' + first.nextCursor, a.token);
  const items = [...first.items, ...next.items];
  assert.equal(new Set(items.map(x => x.auditId)).size, 4);
  const undo = action => 'audit/' + items.find(x => x.action === action).auditId + '/undo';
  await call(undo('event_create'), a.token, {}, 409);
  assert.equal((await call(undo('event_update'), a.token, {})).versions[id], 3);
  const created = await call(rest + 'create', g.token, { ...event, title: '整理厨房', requestId: 'undo_test' });
  const audit = (await call('audit', a.token)).items.find(x => x.requestId === created.requestId);
  await call('audit/' + audit.auditId + '/undo', a.token, {});
  assert.equal((await call(rest + 'status', g.token, { requestId: created.requestId })).status, 'undone');
});

const discover = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const emptyError = { code: 'empty_permissions', message: '至少选择一项权限；如需停用该智能体，请点击撤销' };

test('四项权限全部 16 种组合：发现与调用一致，status 独立，空集及错误字段拒绝', async t => {
  const { call, bootstrap, consent, db } = await fixture(t);
  const a = await bootstrap();
  for (const permissions of [{}, { read: false, create: false, update: false, delete: false }]) {
    assert.deepEqual(await call('grants', a.token, { agentName: '空集', permissions, canWrite: true }, 400), emptyError);
  }
  for (const permissions of [null, [], true, { read: 1 }, { delete: 'false' }, { read: true, write: true }]) {
    assert.equal((await call('grants', a.token, { agentName: '非法', permissions }, 400)).code, 'invalid_grant');
  }
  for (let mask = 1; mask < 16; mask++) {
    const permissions = { read: !!(mask & 1), create: !!(mask & 2), update: !!(mask & 4), delete: !!(mask & 8) };
    const seed = { ...event, title: '共享事项' + mask, requestId: 'matrix_seed_' + mask };
    const [id] = (await call('events', a.token, seed)).eventIds;
    const g = await call('grants', a.token, { agentName: '助手' + mask, permissions, sharedEventIds: [id] });
    assert.deepEqual(g.permissions, permissions);
    assert.equal(g.canWrite, mask !== 1);
    assert.equal(db.prepare('SELECT can_write FROM grants WHERE grant_id=?').get(g.grantId).can_write, Number(g.canWrite));
    const access = await consent(g.token);
    const expected = ['status'];
    const actions = [
      ['list', permissions.read, {}],
      ['create', permissions.create, { ...event, title: '自建事项' + mask }],
      ['update', permissions.update, { ...seed, id, version: 1, time: '16:00' }],
      ['delete', permissions.delete, { id, version: permissions.update ? 2 : 1, requestId: 'matrix_delete' }],
    ];
    for (const [name, allowed, args] of actions) {
      const reply = await call('/mcp', access, tool(name, args));
      if (allowed) {
        expected.push(name);
        if (name === 'list') assert.deepEqual(content(reply).events.map(x => x.id), [id]);
        else assert.equal(content(reply).status, 'applied');
      } else {
        assert.equal(reply.result.isError, true);
        assert.equal(content(reply).code, 'forbidden');
        assert.equal((await call(rest + name, g.token, args, 403)).code, 'forbidden');
      }
    }
    const { tools } = (await call('/mcp', access, discover)).result;
    assert.deepEqual(tools.map(x => x.name).sort(), expected.sort());
    for (const entry of tools) {
      assert.match(entry.description, /家有朝朝.*家庭普通日程/);
      if (entry.name === 'delete') assert.match(entry.description, /软删除.*撤销/);
    }
    const result = content(await call('/mcp', access, tool('status', { requestId: event.requestId })));
    assert.equal(result.status, permissions.create ? 'applied' : 'unknown');
  }
  assert.equal((await call('grants', a.token)).grants.length, 15);
});

test('管理员按空间原地调权，原码和 OAuth 即时生效，不重置额度、共享或其他智能体', async t => {
  const { db, call, bootstrap, join, grant, consent, env } = await fixture(t);
  const a = await bootstrap();
  const other = await bootstrap();
  const g = await grant(a.token);
  const readOnly = await grant(a.token, 'GPT', { canWrite: false });
  assert.deepEqual(g.permissions, { read: true, create: true, update: true, delete: false });
  assert.deepEqual(readOnly.permissions, { read: true, create: false, update: false, delete: false });
  const path = 'grants/' + g.grantId + '/permissions';
  const access = await consent(g.token);
  const tools = async () => (await call('/mcp', access, discover)).result.tools.map(x => x.name);
  const [id] = (await call(rest + 'create', g.token, event)).eventIds;
  const hash = () => db.prepare('SELECT token_hash FROM grants WHERE grant_id=?').get(g.grantId).token_hash;
  const original = hash();
  const change = { permissions: { delete: true }, canWrite: false, expectedPermissions: g.permissions };
  for (const role of ['editor', 'viewer']) {
    await call(path, (await join(a.token, role)).token, change, 403);
  }
  await call(path, g.token, change, 401);
  await call(path, other.token, change, 404);
  await call(path, a.token, { ...change, spaceId: other.spaceId }, 403);
  assert.deepEqual(await call(path, a.token, { ...change, permissions: {} }, 400), emptyError);
  assert.deepEqual(await tools(), ['list', 'create', 'update', 'status']);
  const changed = await call(path, a.token, change);
  assert.deepEqual(changed.permissions, { read: false, create: false, update: false, delete: true });
  assert.equal(changed.canWrite, true);
  assert.equal(changed.token, undefined);
  assert.deepEqual(await tools(), ['status', 'delete']);
  await call(rest + 'list', g.token, {}, 403);
  assert.equal(content(await call('/mcp', access, tool('create', event))).code, 'forbidden');
  const { grants } = await call('grants', a.token);
  const current = grants.find(x => x.grantId === g.grantId);
  assert.deepEqual(current.permissions, changed.permissions);
  assert.deepEqual([current.eventCount, current.writeCount], [1, 1]);
  assert.deepEqual(grants.find(x => x.grantId === readOnly.grantId).permissions, readOnly.permissions);
  const del = { requestId: 'change_delete', id, version: 1 };
  assert.equal(content(await call('/mcp', access, tool('delete', del))).versions[id], 2);
  assert.equal((await call(rest + 'status', g.token, { requestId: del.requestId })).status, 'applied');
  const reset = await call(path, a.token, { permissions: { read: true }, expectedPermissions: changed.permissions });
  assert.equal(reset.canWrite, false);
  assert.equal(db.prepare('SELECT can_write FROM grants WHERE grant_id=?').get(g.grantId).can_write, 0);
  assert.deepEqual(await tools(), ['list', 'status']);
  await call(rest + 'delete', g.token, del, 403);
  assert.equal(hash(), original);
  assert.equal(env.access.size, 1);
  await call('grants/' + g.grantId + '/revoke', a.token, {});
  await call(path, a.token, change, 404);
  await call('/mcp', access, discover, 401);
  const logs = (await call('audit', a.token)).items.filter(x => x.action === 'grant_permissions');
  assert.equal(logs.length, 2);
  for (const log of logs) {
    assert.equal(log.actorId, a.deviceId);
    assert.deepEqual(log.targetIds, [g.grantId]);
  }
});

test('调权必须携带完整布尔基准，同一基准并发保存不可恢复已收回的删除权限', async t => {
  const { db, env, call, bootstrap, join, grant } = await fixture(t);
  const a = await bootstrap();
  const b = await join(a.token, 'admin');
  const g = await grant(a.token, '助手', { permissions: { read: true, delete: true } });
  const path = 'grants/' + g.grantId + '/permissions';
  const base = g.permissions;
  const body = { permissions: { ...base, create: true }, expectedPermissions: base };
  const batch = env.AGENDA_DB.batch;
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  // 暂停 B 的整批写入，确保 A 在 B 的所有预读结束后才收权。
  const hook = t.mock.method(env.AGENDA_DB, 'batch', async statements => {
    paused.resolve();
    await resume.promise;
    return batch(statements);
  }, { times: 1 });
  const slow = call(path, b.token, body, 409);
  await paused.promise;
  const changed = await call(path, a.token, { permissions: { read: true }, expectedPermissions: base });
  resume.resolve();
  const conflict = await slow;
  hook.mock.restore();
  assert.deepEqual(conflict, { code: 'permissions_conflict', message: '该智能体权限已被其他设备修改，已刷新，请确认后再保存' });
  assert.deepEqual((await call('grants', a.token)).grants[0].permissions, changed.permissions);
  for (const expectedPermissions of [undefined, null, [], {}, { read: true }, { ...base, read: 1 },
    { ...base, delete: 'false' }, { ...base, extra: false }, { ...base, update: undefined, other: false }]) {
    await call(path, b.token, { ...body, expectedPermissions }, 400);
  }
  for (const key of Object.keys(base)) {
    const expectedPermissions = { ...changed.permissions, [key]: !changed.permissions[key] };
    await call(path, b.token, { ...body, expectedPermissions }, 409);
  }
  const logs = db.prepare("SELECT actor_id FROM audit WHERE action='grant_permissions'").all();
  assert.deepEqual(logs.map(x => x.actor_id), [a.deviceId]);
  const saved = await call(path, b.token, { permissions: { read: true, create: true }, expectedPermissions: changed.permissions });
  assert.deepEqual(saved.permissions, { ...changed.permissions, create: true });
  await call(path, a.token, { ...body, expectedPermissions: { ...saved.permissions, read: false } }, 409);
});

function holdFirstReceipt(t, DB, { beforeRead = false } = {}) {
  const prepare = DB.prepare;
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const hook = t.mock.method(DB, 'prepare', sql => {
    const stmt = prepare(sql);
    if (!/\b(?:FROM|JOIN)\s+requests\b/i.test(sql) || !sql.includes('payload_hash')) return stmt;
    hook.mock.restore();
    return { bind: (...params) => ({ async first() {
      if (beforeRead) {
        paused.resolve();
        await resume.promise;
        return stmt.bind(...params).first();
      }
      const result = stmt.bind(...params).first();
      paused.resolve(result?.payload_hash ?? null);
      await resume.promise;
      return result;
    } }) };
  });
  return { paused: paused.promise, resume: resume.resolve };
}

for (const action of ['delete', 'update']) {
  test('慢' + action + '在首次查无回执后被同参请求抢先提交，返回同一回执且只计一次', async t => {
    const { call, bootstrap, grant, db, env } = await fixture(t);
    const a = await bootstrap();
    const [id] = (await call('events', a.token, event)).eventIds;
    const g = await grant(a.token, '助手', {
      permissions: { read: true, [action]: true }, sharedEventIds: [id], maxWrites: 1,
    });
    const args = { id, version: 1, requestId: 'slow_request',
      ...(action === 'update' && { title: event.title, date: event.date, time: '17:00' }) };
    const gate = holdFirstReceipt(t, env.AGENDA_DB);
    const slow = call(rest + action, g.token, args);
    assert.equal(await gate.paused, null);
    const fast = await call(rest + action, g.token, args);
    gate.resume();
    assert.equal(fast.status, 'applied');
    assert.deepEqual(await slow, fast);
    assert.equal(db.prepare('SELECT write_count FROM grants').get().write_count, 1);
    assert.equal(db.prepare('SELECT revision FROM events').get().revision, 2);
    for (const table of ['requests', 'audit']) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE actor_type='grant'`).get().n, 1);
    }
  });
}

test('慢请求重查回执仍拒绝同号异参、权限收回和授权撤销，设备完成状态可幂等重放', async t => {
  const { call, bootstrap, grant, env } = await fixture(t);
  const a = await bootstrap();
  for (const [scenario, status, code] of [
    ['changed', 409, 'request_id_reused'], ['reduced', 403, 'forbidden'], ['revoked', 401, 'unauthorized'],
  ]) {
    const g = await grant(a.token, scenario, { permissions: { read: true, create: true, delete: true } });
    const [id] = (await call(rest + 'create', g.token, event)).eventIds;
    const args = { id, requestId: 'delete_race', version: 1 };
    const gate = holdFirstReceipt(t, env.AGENDA_DB);
    const slow = call(rest + 'delete', g.token, { ...args, version: scenario === 'changed' ? 2 : 1 }, status);
    assert.equal(await gate.paused, null);
    await call(rest + 'delete', g.token, args);
    if (scenario === 'reduced') {
      await call('grants/' + g.grantId + '/permissions', a.token, {
        permissions: { read: true }, expectedPermissions: g.permissions,
      });
    }
    if (scenario === 'revoked') await call('grants/' + g.grantId + '/revoke', a.token, {});
    gate.resume();
    assert.equal((await slow).code, code);
  }
  const [id] = (await call('events', a.token, event)).eventIds;
  const gate = holdFirstReceipt(t, env.AGENDA_DB);
  const complete = () => call('events/' + id + '/update', a.token, {
    ...event, requestId: 'device_done', expectedVersion: 1, status: 'done',
  });
  const slow = complete();
  assert.equal(await gate.paused, null);
  const fast = await complete();
  gate.resume();
  assert.deepEqual(await slow, fast);
});

test('二轮：回执 SQL 执行前收权或撤销，慢修改与删除均不得读到 applied 或 undone', { timeout: 10000 }, async t => {
  const { call, bootstrap, grant, env, db } = await fixture(t);
  const a = await bootstrap();
  for (const action of ['update', 'delete']) {
    for (const scenario of ['keep', 'reduce', 'revoke']) {
      const requestId = 'snapshot_' + action + '_' + scenario;
      const seed = { ...event, requestId: 'seed_' + requestId, title: '收拾书架' + requestId };
      const [id] = (await call('events', a.token, seed)).eventIds;
      const g = await grant(a.token, '助手', { permissions: { read: true, [action]: true }, sharedEventIds: [id] });
      const args = { id, requestId, version: 1,
        ...(action === 'update' && { title: seed.title, date: seed.date, time: '16:00' }) };
      const first = holdFirstReceipt(t, env.AGENDA_DB);
      const slow = call(rest + action, g.token, args, scenario === 'keep' ? 200 : scenario === 'reduce' ? 403 : 401);
      assert.equal(await first.paused, null);
      const fast = await call(rest + action, g.token, args);
      assert.equal(fast.status, 'applied');
      // 直到慢请求第二次读回执的 SQL 即将执行才改变权限，排除只在读前另查一次授权的实现。
      const second = holdFirstReceipt(t, env.AGENDA_DB, { beforeRead: true });
      first.resume();
      await second.paused;
      const path = 'grants/' + g.grantId;
      if (scenario === 'reduce') {
        await call(path + '/permissions', a.token, { permissions: { read: true }, expectedPermissions: g.permissions });
      } else if (scenario === 'revoke') {
        await call(path + '/revoke', a.token, {});
        const log = (await call('audit', a.token)).items.find(x => x.requestId === requestId);
        await call('audit/' + log.auditId + '/undo', a.token, {});
        assert.equal(db.prepare('SELECT status FROM requests WHERE request_id=?').get(requestId).status, 'undone');
      }
      second.resume();
      const reply = await slow;
      if (scenario === 'keep') assert.deepEqual(reply, fast);
      else {
        assert.equal(reply.code, scenario === 'reduce' ? 'forbidden' : 'unauthorized');
        assert.doesNotMatch(JSON.stringify(reply), /applied|undone|eventIds|versions|committedAt/);
      }
    }
  }
});

test('MCP 软删除限自建或显式共享，跨授权跨空间不可见，并发重试只计一次，管理员撤销完整恢复', async t => {
  const { db, call, bootstrap, join, grant, consent, env } = await fixture(t);
  const a = await bootstrap();
  const b = await join(a.token, 'editor');
  const other = await bootstrap();
  const [id] = (await call('events', a.token, {
    ...event, note: '仅设备可见', reminders: [{ kind: 'abs', at: '2027-01-14T09:00' }],
  })).eventIds;
  const before = (await call('sync', b.token, {})).changes[0].event;
  const options = { permissions: { read: true, delete: true }, maxWrites: 2 };
  const g = await grant(a.token, '豆包', { ...options, sharedEventIds: [id] });
  const access = await consent(g.token);
  const del = { id, version: 1, requestId: 'delete_shared' };
  const strangers = [await grant(a.token, 'GPT', options), await grant(other.token, 'DeepSeek', options)];
  for (const stranger of strangers) {
    const hidden = await call(rest + 'delete', stranger.token, { ...del, version: 99 }, 404);
    assert.equal(hidden.currentVersion, undefined);
    assert.equal(hidden.code, 'not_found');
  }
  for (const args of [{ id, version: 1 }, { ...del, requestId: '?' }, { ...del, version: 0 },
    { ...del, version: '1' }, { ...del, spaceId: other.spaceId }, { ...del, status: 'done' }]) {
    await call(rest + 'delete', g.token, args, 400);
  }
  assert.equal((await call(rest + 'delete', g.token, { ...del, version: 9 }, 409)).currentVersion, 1);
  const barrier = dbBatchBarrier(t, env.AGENDA_DB, 2);
  const [reply, retry] = await Promise.all([
    call('/mcp', access, tool('delete', del)), call(rest + 'delete', g.token, del),
  ]);
  barrier.mock.restore();
  assert.deepEqual(content(reply), retry);
  assert.equal(retry.versions[id], 2);
  assert.doesNotMatch(JSON.stringify(retry), /仅设备可见|整理书架/);
  assert.equal((await call(rest + 'delete', g.token, { ...del, version: 2 }, 409)).code, 'request_id_reused');
  await call(rest + 'delete', g.token, { ...del, version: 2, requestId: 'already_gone' }, 404);
  assert.deepEqual((await call(rest + 'list', g.token, {})).events, []);
  for (const stranger of strangers) {
    assert.equal((await call(rest + 'status', stranger.token, { requestId: del.requestId })).status, 'unknown');
  }
  const row = db.prepare('SELECT * FROM events WHERE event_id=?').get(id);
  assert.deepEqual([row.deleted_at, row.revision, row.updated_by_type, row.updated_by_id], [retry.committedAt, 2, 'grant', g.grantId]);
  const { changes } = await call('sync', b.token, { since: 1 });
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0].entityId, changes[0].changeType, changes[0].event], [id, 'delete', null]);
  const logs = (await call('audit', a.token)).items.filter(x => x.action === 'event_delete');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].actorId, g.grantId);
  assert.deepEqual(logs[0].afterVersions, { [id]: 2 });
  const undo = 'audit/' + logs[0].auditId + '/undo';
  await call(undo, b.token, {}, 403);
  await call(undo, other.token, {}, 404);
  const undone = await call(undo, a.token, {});
  assert.equal(undone.versions[id], 3);
  assert.deepEqual(await call(undo, a.token, {}), undone);
  await call(undo, a.token, { requestId: 'undo_twice' }, 409);
  const restored = (await call('sync', b.token, { since: 2 })).changes[0];
  assert.equal(restored.changeType, 'upsert');
  for (const key of ['id', 'title', 'date', 'time', 'note', 'reminders', 'status', 'sourceType', 'sourceId', 'deletedAt']) {
    assert.deepEqual(restored.event[key], before[key]);
  }
  assert.equal((await call(rest + 'list', g.token, {})).events[0].version, 3);
  assert.equal((await call(rest + 'status', g.token, { requestId: del.requestId })).status, 'undone');
  assert.equal((await call(rest + 'delete', g.token, del)).status, 'undone');
  const writes = async () => (await call('grants', a.token)).grants.find(x => x.grantId === g.grantId).writeCount;
  assert.equal(await writes(), 1);
  const last = { ...del, version: 3, requestId: 'last_write' };
  const applied = await call(rest + 'delete', g.token, last);
  assert.deepEqual(await call(rest + 'delete', g.token, last), applied);
  assert.equal((await call(rest + 'delete', g.token, { ...del, requestId: 'over_quota' }, 429)).code, 'quota_exceeded');
  assert.equal(await writes(), 2);
});

test('授权预检后收回单项权限或共享关系，SQL 拦截并完整回滚；已完成日程仍仅设备可删', async t => {
  const { db, env, call, bootstrap, grant } = await fixture(t);
  const a = await bootstrap();
  const [id] = (await call('events', a.token, event)).eventIds;
  const g = await grant(a.token, '助手', {
    permissions: { read: true, create: true, update: true, delete: true }, sharedEventIds: [id],
  });
  const DB = env.AGENDA_DB;
  const batch = DB.batch;
  const args = { id, version: 1, requestId: 'race_test' };
  for (const extra of [{ status: 'done' }, { status: 'cancelled' }, { deletedAt: 1 }, { deleted_at: 1 }]) {
    await call(rest + 'update', g.token, { ...event, ...args, ...extra }, 400);
  }
  for (const [action, payload] of [
    ['create', { ...event, title: '未被允许的新增' }],
    ['update', { ...event, ...args, time: '16:00' }],
    ['delete', args],
  ]) {
    const hook = t.mock.method(DB, 'batch', statements => {
      db.exec(`UPDATE grants SET can_${action}=0`);
      return batch(statements);
    });
    await call(rest + action, g.token, payload, 403);
    hook.mock.restore();
    db.exec(`UPDATE grants SET can_${action}=1`);
  }
  const unshare = t.mock.method(DB, 'batch', statements => {
    db.exec('DELETE FROM grant_events');
    return batch(statements);
  });
  await call(rest + 'delete', g.token, args, 404);
  unshare.mock.restore();
  assert.equal(db.prepare('SELECT write_count FROM grants').get().write_count, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM changes').get().n, 1);
  for (const table of ['requests', 'audit']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE actor_type='grant'`).get().n, 0);
  }
  const shared = await grant(a.token, '另一助手', { permissions: { delete: true }, sharedEventIds: [id] });
  await call('events/' + id + '/update', a.token, { ...event, requestId: 'done_event', expectedVersion: 1, status: 'done' });
  assert.equal((await call(rest + 'delete', shared.token, { ...args, version: 2 }, 409)).code, 'event_not_active');
  await call('events/' + id + '/delete', a.token, { requestId: 'device_delete', expectedVersion: 2 });
});

function dbBatchBarrier(t, DB, n) {
  const batch = DB.batch;
  const ready = Promise.withResolvers();
  return t.mock.method(DB, 'batch', async statements => {
    if (--n === 0) ready.resolve();
    await ready.promise;
    return batch(statements);
  });
}

test('C07/C08/C09 参数边界、月末闰年、分页及 64 个事件与 250 次写入上限', async t => {
  const { call, bootstrap, grant, db } = await fixture(t);
  const a = await bootstrap();
  const g = await grant(a.token);
  const create = (props, status) => call(rest + 'create', g.token, { ...event, ...props }, status);
  for (const title of ['疫苗', '体检', '用药', '洗澡', '擦脸', '维生素Ｋ １', 'Ａ\u200bＤ', 'a'.repeat(61), '<x>']) {
    await create({ title }, 400);
  }
  for (const invalid of [{ date: '2027-02-29' }, { time: '24:00' }, { repeat: 'monthly', count: 53 },
    { requestId: {} }, { status: 'done' }, { note: '禁止' }, { actorType: 'device' }, { category: 'vaccine' }]) {
    await create(invalid, 400);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, 0);
  const monthly = await create({ date: '2027-01-31', repeat: 'monthly', count: 15, time: '' });
  const first = await call(rest + 'list', g.token, { limit: 2 });
  const next = await call(rest + 'list', g.token, { cursor: first.nextCursor });
  assert.deepEqual(first.events.map(x => x.date), ['2027-01-31', '2027-02-28']);
  assert.equal(next.events[0].date, '2027-03-31');
  assert.equal(next.events.at(-2).date, '2028-02-29');
  assert.equal(next.nextCursor, null);
  await call(rest + 'list', g.token, { cursor: 'invalid' }, 400);
  await create({ requestId: 'daily_49', repeat: 'daily', count: 49 });
  await create({ requestId: 'over_limit', title: '超出额度' }, 429);
  assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, 64);
  db.prepare('UPDATE grants SET write_count=249 WHERE grant_id=?').run(g.grantId);
  const update = { ...event, id: monthly.eventIds[0], version: 1, requestId: 'write_250', title: '整理房间' };
  const result = await call(rest + 'update', g.token, update);
  assert.deepEqual(await call(rest + 'update', g.token, update), result);
  await call(rest + 'update', g.token, { ...update, requestId: 'write_251', version: 2 }, 429);
  assert.equal((await call('grants', a.token)).grants[0].writeCount, 250);
});

test('A2/C05 角色、身份前缀、跨空间隔离、列表脱敏与最后管理员保护', async t => {
  const { call, bootstrap, grant, join } = await fixture(t);
  const a = await bootstrap();
  const b = await join(a.token, 'editor');
  const c = await join(a.token, 'viewer');
  const other = await bootstrap();
  const g = await grant(a.token);
  assert.equal((await call('me', c.token)).role, 'viewer');
  const [id] = (await call('events', b.token, { ...event, note: '只给设备' })).eventIds;
  const audit = (await call('audit', b.token)).items.find(x => x.requestId === event.requestId);
  const forged = { ...event, expectedVersion: 1, actorId: a.deviceId, role: 'admin', actorType: 'device' };
  for (const path of ['events', 'events/' + id + '/update', 'events/' + id + '/delete']) {
    await call(path, c.token, forged, 403);
  }
  await call('audit', c.token, undefined, 403);
  for (const token of [b.token, c.token]) {
    for (const path of ['devices', 'grants']) await call(path, token, undefined, 403);
    for (const path of ['devices/invite', 'devices/' + a.deviceId + '/revoke', 'grants',
      'grants/' + g.grantId + '/revoke', 'audit/' + audit.auditId + '/undo']) {
      await call(path, token, forged, 403);
    }
  }
  for (const token of [null, issue(), 'brs1_' + 'x'.repeat(43), g.token]) {
    await call('me', token, undefined, 401);
    await call('admin/bootstrap-code', token, {}, 401);
    await call('events', token, event, 401);
  }
  for (const token of [a.token, 'brs1_' + 'x'.repeat(43)]) await call(rest + 'list', token, {}, 401);
  await call('sync', other.token, { spaceId: a.spaceId }, 403);
  assert.deepEqual((await call('sync', other.token, {})).changes, []);
  await call('events/' + id + '/update', other.token, forged, 404);
  await call('grants/' + g.grantId + '/revoke', other.token, {}, 404);
  await call('grants', other.token, { agentName: '外部', canWrite: true, sharedEventIds: [id] }, 404);
  const read = await grant(a.token, '只读', { canWrite: false, sharedEventIds: [id] });
  assert.equal((await call(rest + 'list', read.token, {})).events[0].note, undefined);
  await call(rest + 'update', read.token, { ...event, id, version: 1 }, 403);
  for (const path of ['devices', 'grants', 'audit', 'me']) {
    assert.doesNotMatch(JSON.stringify(await call(path, a.token)), /token|secret|code_hash|cag1_|cdev1_/i);
  }
  await call('devices/' + a.deviceId + '/revoke', a.token, {}, 409);
  await call('devices/' + c.deviceId + '/revoke', a.token, {});
  await call('sync', c.token, {}, 401);
  assert.equal((await call('devices', a.token)).devices.find(x => x.deviceId === c.deviceId).status, 'revoked');
});

test('增量分页、提醒平移、完成隐藏、删除墓碑与游标过期', async t => {
  const { call, db, bootstrap, grant, join } = await fixture(t);
  const a = await bootstrap();
  const b = await join(a.token, 'viewer');
  const [id] = (await call('events', a.token, {
    ...event, reminders: [{ kind: 'abs', at: '2027-01-14T09:00' }, { kind: 'preset', preset: 'm0' }],
  })).eventIds;
  const g = await grant(a.token, 'Dot', { sharedEventIds: [id] });
  const edit = { ...event, id, version: 1, date: '2027-01-17' };
  await call(rest + 'update', g.token, { ...edit, time: '' }, 400);
  await call(rest + 'update', g.token, edit);
  const first = await call('sync', b.token, { since: 0, limit: 1 });
  assert.equal(first.more, true);
  assert.equal(first.cursor, 1);
  const second = await call('sync', b.token, { since: first.cursor, limit: 1 });
  assert.equal(second.more, false);
  assert.equal(second.cursor, 2);
  assert.equal(second.changes[0].event.reminders[0].at, '2027-01-16T09:00');
  const del = { requestId: 'remove_01', expectedVersion: 2 };
  const deleted = await call('events/' + id + '/delete', a.token, del);
  assert.deepEqual(await call('events/' + id + '/delete', a.token, del), deleted);
  const tombstone = (await call('sync', b.token, { since: 2 })).changes[0];
  assert.equal(tombstone.entityId, id);
  assert.equal(tombstone.changeType, 'delete');
  assert.equal(tombstone.event, null);
  assert.deepEqual((await call(rest + 'list', g.token, {})).events, []);
  const [another] = (await call(rest + 'create', g.token, { ...event, requestId: 'complete_01' })).eventIds;
  await call('events/' + another + '/update', a.token, {
    ...event, requestId: 'complete_02', expectedVersion: 1, status: 'done',
  });
  assert.deepEqual((await call(rest + 'list', g.token, {})).events, []);
  db.prepare('UPDATE spaces SET min_seq=3').run();
  const expired = await call('sync', b.token, { since: 1 });
  assert.equal(expired.cursorExpired, true);
  assert.deepEqual(expired.changes, []);
  assert.equal((await call('sync', b.token, { since: 2 })).cursorExpired, false);
  await call('sync', b.token, { since: -1 }, 400);
});

test('CORS、请求大小/类型、一次性引导与故障脱敏', async t => {
  const { call, send, env, db } = await fixture(t);
  const path = prefix + 'admin/bootstrap-code';
  const secret = env.CLOUD_AGENDA_ADMIN_SECRET;
  const headers = { Origin: allowed, Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json; charset=UTF-8' };
  const post = (body, override) => send(path, { method: 'POST', headers: { ...headers, ...override }, body });
  const preflight = await send(path, { method: 'OPTIONS', headers: { Origin: allowed } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), allowed);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /Authorization/);
  for (const Origin of ['https://unknown.example', allowed + '.example', 'null', '*']) {
    const res = await post('{}', { Origin });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  }
  assert.equal((await post('{}', { 'Content-Type': 'application/jsonp' })).status, 415);
  for (const body of ['{', '[]', 'null', '1']) assert.equal((await post(body)).status, 400);
  assert.equal((await post(JSON.stringify({ x: '中'.repeat(22000) }))).status, 413);
  assert.equal((await post('{}', { 'Content-Length': '65537' })).status, 413);
  await call('admin/bootstrap-code', null, { adminSecret: secret }, 401);
  await call('admin/bootstrap-code', 'invalid', {}, 403);
  delete env.CLOUD_AGENDA_ADMIN_SECRET;
  await call('admin/bootstrap-code', secret, {}, 503);
  env.CLOUD_AGENDA_ADMIN_SECRET = secret;
  assert.equal(db.prepare('SELECT count(*) AS n FROM bootstrap_codes').get().n, 0);
  const start = Date.now();
  const response = await post(JSON.stringify({ ttlMs: 1, nowMs: 1 }));
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), allowed);
  assert.equal(response.headers.get('Vary'), 'Origin');
  const { bootstrapCode, expiresAt } = await response.json();
  assert.ok(expiresAt >= start + 600000 && expiresAt <= Date.now() + 600000);
  const input = { bootstrapCode, spaceName: '测试', deviceLabel: 'A' };
  const a = await call('bootstrap', null, input);
  await call('bootstrap', null, input, 401);
  env.AGENDA_DB = { prepare() { throw Error(secret + a.token); } };
  assert.deepEqual(await call('me', a.token, undefined, 503), { code: 'service_unavailable' });
});

test('C10/C12 开关关闭或缺 D1 全拒，旧队列、REST、OAuth 全程独立', async t => {
  const { env, call, send, bootstrap, consent, grant, db } = await fixture(t);
  const a = await bootstrap();
  const g = await grant(a.token);
  const access = await consent(g.token);
  const cloud = env.AGENDA_DB;
  const legacy = await memoryD1();
  t.after(() => legacy.db.close());
  let hits = 0;
  globalThis.fetch.mock.mockImplementation((url, init) => {
    assert.equal(url, env.SYNC_API_BASE + '/v1/sync');
    hits++;
    return syncWorker.fetch(new Request(url, init), { DB: legacy.DB });
  });
  const secret = issue();
  const box = await channel(env.SYNC_API_BASE, secret);
  await box.put('view', { write: true, events: [] });
  await box.put('q:' + event.requestId, { ...event, action: 'create' });
  const before = hits;
  const trap = {
    prepare: t.mock.fn(() => { throw Error('旧通路访问了 D1'); }),
    batch: t.mock.fn(() => { throw Error('旧通路写入了 D1'); }),
  };
  for (const [flag, binding] of [['false', trap], [true, trap], [undefined, trap], ['true', undefined]]) {
    env.CLOUD_AGENDA_ENABLED = flag;
    env.AGENDA_DB = binding;
    for (const path of ['me', 'admin/bootstrap-code', 'bootstrap', 'sync', 'events', 'grants', 'devices', 'audit']) {
      for (const method of ['GET', 'POST', 'OPTIONS']) assert.equal((await send(prefix + path, { method })).status, 404);
    }
    await call(rest + 'list', g.token, {}, 503);
    await call('/mcp', access, tool('list'), 503);
    await consent(g.token, 403);
    assert.doesNotMatch(await (await send('/authorize')).text(), /cag1_/);
  }
  assert.equal(hits, before);
  for (const flag of ['true', 'false']) {
    env.CLOUD_AGENDA_ENABLED = flag;
    env.AGENDA_DB = trap;
    const oldAccess = await consent(secret);
    assert.deepEqual((await call('/mcp', oldAccess, discover)).result.tools.map(x => x.name), ['list', 'create', 'update', 'status']);
    assert.equal((await call('/mcp', oldAccess, tool('delete'))).error.code, -32602);
    await call(rest + 'delete', secret, {}, 404);
    assert.equal(content(await call('/mcp', oldAccess, tool('list'))).write, true);
    const pending = await call(rest + 'create', secret, { ...event, requestId: 'legacy_' + flag }, 202);
    assert.equal(pending.status, 'pending');
    assert.equal((await call(rest + 'status', secret, { requestId: event.requestId }, 202)).status, 'pending');
  }
  env.CLOUD_AGENDA_ENABLED = 'true';
  env.AGENDA_DB = cloud;
  assert.equal(trap.prepare.mock.callCount() + trap.batch.mock.callCount(), 0);
  const after = hits;
  assert.deepEqual((await call('sync', a.token, {})).changes, []);
  assert.deepEqual((await call(rest + 'list', g.token, {})).events, []);
  assert.equal((await call(rest + 'status', g.token, { requestId: event.requestId })).status, 'unknown');
  assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 0);
  assert.equal(hits, after);
});

test('新计划仅显式 true 和可写设备，回执跨关停重放，私有消耗不进入同步或审计', async t => {
  const { db, env, call, bootstrap, join } = await fixture(t);
  const { token } = await bootstrap();
  const viewer = await join(token, 'viewer');
  const pushPlan = { mode: 'slots', follow: 'follow10' };
  const body = { ...event, date: '2098-01-15', pushPlan, slotsEnabled: true };
  for (const flag of [undefined, 'false', true, 'TRUE']) {
    env.CLOUD_PUSH_SLOTS_ENABLED = flag;
    await call('events', token, body, 403);
  }
  env.CLOUD_PUSH_SLOTS_ENABLED = 'true';
  await call('events', viewer.token, body, 403);
  for (const plan of [null, { mode: 'stopped' }, { mode: 'snooze', at: 60000 }, { ...pushPlan, extra: 1 }]) {
    await call('events', token, { ...body, pushPlan: plan }, 400);
  }
  const created = await call('events', token, body);
  const id = created.eventIds[0];
  assert.equal(db.prepare('SELECT count(*) FROM event_push_slots').get()['count(*)'], 2);
  db.exec("UPDATE events SET push_used_json='[1234567890123]'");
  const update = { ...body, requestId: 'edit_plan_01', expectedVersion: 1, pushPlan: { mode: 'slots', follow: 'none' } };
  const path = 'events/' + id + '/update';
  const edited = await call(path, token, update);
  env.CLOUD_PUSH_SLOTS_ENABLED = 'false';
  assert.deepEqual(await call('events', token, body), created);
  assert.deepEqual(await call(path, token, update), edited);
  await call(path, token, { ...update, pushPlan }, 409);
  await call('events', token, { ...body, pushPlan: undefined }, 409);
  await call(path, token, { ...update, requestId: 'conflict_edit' }, 409);
  const sync = await call('sync', viewer.token, {});
  assert.deepEqual(sync.changes.at(-1).event.pushPlan, update.pushPlan);
  assert.doesNotMatch(JSON.stringify([created, edited, sync, await call('audit', token)]), /push_used|pushUsed|1234567890123/);
});

test('A3 设备动作严格授权、幂等、独立不可撤销，逾期原约不变，关写仍可停止', async t => {
  const { db, env, call, bootstrap, join, grant } = await fixture(t);
  const now = Date.parse('2027-01-16T15:51:01Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const a = await bootstrap(), b = await join(a.token, 'editor');
  const viewer = await join(a.token, 'viewer'), ai = await grant(a.token), other = await bootstrap();
  const [id] = (await call('events', a.token, event)).eventIds;
  const path = 'events/' + id + '/reminder';
  const snooze = { requestId: 'snooze_action_01', expectedVersion: 1, action: 'snooze', preset: '10m' };
  const stop = { action: 'stop', expectedVersion: 2, requestId: 'stop_action_01' };
  const original = () => db.prepare('SELECT date,time,reminders_json,status,completed_at FROM events').get();
  const before = original();
  assert.deepEqual((await call('me', a.token)).capabilities, { pushSlots: false, pushSlotsSend: false, pushClickLookup: false });
  await call(path, a.token, snooze, 403);
  Object.assign(env, { CLOUD_PUSH_SLOTS_ENABLED: 'true', CLOUD_PUSH_SLOTS_SEND: 'true', CLOUD_PUSH_SLOTS_SEND_FROM: String(now),
    CLOUD_PUSH_ENABLED: 'true', CLOUD_PUSH_SEND: 'true' });
  assert.equal((await call('me', b.token)).capabilities.pushSlotsSend, true);
  assert.equal((await call('me', viewer.token)).capabilities.pushSlots, false);
  await call(path, viewer.token, snooze, 403);
  await call(path, ai.token, snooze, 401);
  await call(path, other.token, snooze, 404);
  for (const bad of [{ at: now }, { action: 'delay' }, { preset: '5m' }, { preset: 10 }, { actorId: a.deviceId },
    { role: 'admin' }, { deviceId: b.deviceId }, { action: 'stop' }, { now }, { slotsEnabled: true }]) {
    await call(path, a.token, { ...snooze, ...bad }, 400);
  }
  db.exec("UPDATE events SET push_used_json='[1234567890123]'");
  const [applied, replay] = await Promise.all([1, 2].map(() => call(path, b.token, snooze)));
  assert.deepEqual(replay, applied);
  assert.equal(applied.snoozeAt, Date.parse('2027-01-16T16:02Z'));
  assert.equal(applied.versions[id], 2);
  assert.deepEqual(original(), before);
  assert.deepEqual(db.prepare('SELECT trigger_at,kind,event_revision FROM event_push_slots').all().map(Object.values),
    [[applied.snoozeAt, 'snooze', 2]]);
  t.mock.timers.tick(120000);
  await call(path, b.token, { ...snooze, preset: '30m' }, 409);
  await call(path, a.token, snooze, 409);
  env.CLOUD_PUSH_SLOTS_ENABLED = 'false';
  assert.deepEqual(await call(path, b.token, snooze), applied);
  const stopped = await call(path, a.token, stop);
  assert.equal(stopped.versions[id], 3);
  assert.deepEqual(original(), before);
  assert.equal(db.prepare('SELECT 1 FROM event_push_slots').get(), undefined);
  assert.equal(db.prepare('SELECT push_at FROM events').get().push_at, null);
  const sync = await call('sync', b.token, {});
  assert.deepEqual(sync.changes.at(-1).event.pushPlan, { mode: 'stopped' });
  const audit = await call('audit', a.token);
  for (const action of ['event_snooze', 'event_stop']) {
    const entry = audit.items.find(item => item.action === action);
    assert.equal((await call('audit/' + entry.auditId + '/undo', a.token, {}, 409)).code, 'not_undoable');
  }
  assert.doesNotMatch(JSON.stringify([sync, audit, applied, stopped, ...['changes','requests','audit']
    .map(table => db.prepare('SELECT * FROM ' + table).all())]), /push_used|pushUsed|1234567890123/);
  await call('devices/' + b.deviceId + '/revoke', a.token, {});
  await call(path, b.token, snooze, 401);
});

test('稍后四档、两机撞版、满额保留原槽，完成和取消拒绝稍后', async t => {
  const { db, env, call, bootstrap, join } = await fixture(t);
  const now = Date.parse('2027-01-31T16:20:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  env.CLOUD_PUSH_SLOTS_ENABLED = 'true';
  const a = await bootstrap(), b = await join(a.token, 'editor');
  const [id] = (await call('events', a.token, event)).eventIds;
  const path = 'events/' + id + '/reminder';
  const body = { action: 'snooze', preset: 'tomorrow8', requestId: 'first_reminder', expectedVersion: 1 };
  const pair = await Promise.all([a, b].map(d => call(path, d.token, body, [200, 409])));
  assert.equal(pair.filter(r => r.code === 'version_conflict').length, 1);
  assert.equal(pair.find(r => r.versions).snoozeAt, Date.parse('2027-02-02T00:00Z'));
  let version = 2;
  for (const min of [10, 30, 60]) {
    const result = await call(path, a.token, { ...body, preset: min + 'm', expectedVersion: version++, requestId: 'delay_test_' + min });
    assert.equal(result.snoozeAt, now + min * 60000);
  }
  const slots = () => db.prepare('SELECT * FROM event_push_slots').all();
  const saved = slots();
  assert.equal(saved.length, 1);
  // 在读取事件后抢走最后一个名额，必须由同一事务的条件更新拦截。
  const batch = env.AGENDA_DB.batch;
  env.AGENDA_DB.batch = stmts => {
    db.exec("UPDATE events SET push_used_json='[1,2,3,4,5,6]'");
    return batch(stmts);
  };
  const full = { ...body, expectedVersion: version, requestId: 'full_reminder' };
  assert.equal((await call(path, a.token, full, 409)).code, 'event_reminder_limit');
  env.AGENDA_DB.batch = batch;
  assert.deepEqual(slots(), saved);
  db.exec("UPDATE events SET push_used_json='[1,2,3,4,5," + Date.parse('2027-02-02T00:00Z') + "]'");
  await call(path, a.token, full);
  for (const status of ['done', 'cancelled']) {
    const [target] = (await call('events', a.token, { ...event, requestId: 'create_' + status, title: status })).eventIds;
    await call('events/' + target + '/update', a.token, { ...event, expectedVersion: 1, status, title: status, requestId: 'change_' + status });
    assert.equal((await call('events/' + target + '/reminder', a.token,
      { ...body, expectedVersion: 2, requestId: 'delay_' + status }, 409)).code, 'event_not_active');
  }
});

for (const presets of [['m0', 'h1', 'd1'], ['m0', 'h1', 'd1', 'h2']]) {
  test('首轮盲审 旧单次稍后后关写改期仍只投一轮 ' + presets.join('+'), async t => {
    const { db, env, call, bootstrap } = await fixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-10T04:00Z') });
    const { token } = await bootstrap();
    const reminders = presets.map(preset => ({ kind: 'preset', preset }));
    const [id] = (await call('events', token, { ...event, reminders })).eventIds;
    const path = 'events/' + id;
    const slots = () => db.prepare('SELECT trigger_at FROM event_push_slots ORDER BY trigger_at').all().map(r => r.trigger_at);
    env.CLOUD_PUSH_SLOTS_ENABLED = 'true';
    const snooze = { action: 'snooze', preset: '10m', expectedVersion: 1, requestId: 'legacy_snooze' };
    const ack = await call(path + '/reminder', token, snooze);
    assert.deepEqual(slots(), [ack.snoozeAt]);
    env.CLOUD_PUSH_SLOTS_ENABLED = 'false';
    const move = { ...event, date: '2027-01-16', expectedVersion: 2, requestId: 'legacy_move' };
    await call(path + '/update', token, move);
    assert.deepEqual(slots(), [Date.parse('2027-01-16T07:00Z')]);
    assert.equal(db.prepare('SELECT push_at FROM events').get().push_at, null);
    assert.deepEqual(JSON.parse(db.prepare('SELECT reminders_json FROM events').get().reminders_json), reminders);
    const audit = db.prepare('SELECT audit_id FROM audit WHERE request_id=?').get(move.requestId);
    await call('audit/' + audit.audit_id + '/undo', token, {});
    assert.deepEqual(slots(), [ack.snoozeAt]);
    env.CLOUD_PUSH_SLOTS_ENABLED = 'true';
    await call(path + '/reminder', token, { ...snooze, expectedVersion: 4, requestId: 'repeat_snooze' });
    await call(path + '/update', token, { ...move, expectedVersion: 5, requestId: 'move_again' });
    await call(path + '/update', token, { ...move, expectedVersion: 6, date: '2027-01-17', requestId: 'move_third' });
    assert.deepEqual(slots(), [Date.parse('2027-01-17T07:00Z')]);
    await call(path + '/update', token, { ...move, expectedVersion: 7, requestId: 'opt_in_slots',
      reminders: reminders.slice(0, 3), pushPlan: { mode: 'slots', follow: 'none' } });
    assert.equal(slots().length, 3);
  });
}

test('首轮盲审 关写不转换旧单次，仍可停止已有计划及核验历史回执', async t => {
  const { db, env, call, bootstrap } = await fixture(t);
  const { token } = await bootstrap();
  const [id] = (await call('events', token, event)).eventIds;
  const path = 'events/' + id + '/reminder';
  const body = { action: 'stop', expectedVersion: 1, requestId: 'legacy_stop' };
  const snapshot = () => db.prepare('SELECT push_at,push_plan_json,revision FROM events').get();
  const before = snapshot();
  assert.equal((await call(path, token, body, 403)).code, 'push_plan_disabled');
  assert.deepEqual(snapshot(), before);
  env.CLOUD_PUSH_SLOTS_ENABLED = 'true';
  const receipt = await call(path, token, body);
  env.CLOUD_PUSH_SLOTS_ENABLED = 'false';
  assert.deepEqual(await call(path, token, body), receipt);
  await call(path, token, { ...body, requestId: 'stop_existing', expectedVersion: 2 });
});

test('首轮盲审 旧多选撤销首次转换后再稍后、改期也不扩发', async t => {
  const { db, env, call, bootstrap } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-10T04:00Z') });
  const { token } = await bootstrap();
  const reminders = ['h1', 'h2', 'd1'].map(preset => ({ kind: 'preset', preset }));
  const [id] = (await call('events', token, { ...event, reminders })).eventIds;
  const path = 'events/' + id;
  env.CLOUD_PUSH_SLOTS_ENABLED = 'true';
  await call(path + '/update', token, { ...event, requestId: 'convert_first', expectedVersion: 1,
    pushPlan: { mode: 'slots', follow: 'none' } });
  const audit = db.prepare("SELECT audit_id FROM audit WHERE request_id='convert_first'").get();
  await call('audit/' + audit.audit_id + '/undo', token, {});
  await call(path + '/reminder', token, { action: 'snooze', preset: '10m', expectedVersion: 3, requestId: 'after_undo' });
  await call(path + '/update', token, { ...event, date: '2027-01-16', expectedVersion: 4, requestId: 'move_after_undo' });
  assert.deepEqual(db.prepare('SELECT trigger_at FROM event_push_slots').all().map(r => r.trigger_at),
    [Date.parse('2027-01-15T07:00Z')]);
});

for (const preset of ['m0', 'morning8']) {
  test('二轮盲审 等价撤销后稍后、关写改期只保留旧单次，显式重设可多级 ' + preset, async t => {
    const { db, env, call, bootstrap } = await fixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-10T04:00Z') });
    const { token } = await bootstrap();
    const reminders = [{ kind: 'preset', preset }];
    const multi = ['m0', 'h1', 'd1'].map(preset => ({ kind: 'preset', preset }));
    const [id] = (await call('events', token, { ...event, reminders })).eventIds;
    const path = 'events/' + id;
    const slots = () => db.prepare('SELECT trigger_at FROM event_push_slots ORDER BY trigger_at').all().map(r => r.trigger_at);
    const pushPlan = { mode: 'slots', follow: 'none' };
    env.CLOUD_PUSH_SLOTS_ENABLED = 'true';
    await call(path + '/update', token, { ...event, expectedVersion: 1, requestId: 'convert_single', pushPlan });
    const audit = db.prepare("SELECT audit_id FROM audit WHERE request_id='convert_single'").get();
    await call('audit/' + audit.audit_id + '/undo', token, {});
    assert.deepEqual((await call('sync', token, {})).changes.at(-1).event.pushPlan, pushPlan);
    await call(path + '/reminder', token, { action: 'snooze', preset: '10m', expectedVersion: 3, requestId: 'single_snooze' });
    env.CLOUD_PUSH_SLOTS_ENABLED = 'false';
    const move = { ...event, date: '2027-01-16', expectedVersion: 4, requestId: 'single_move',
      ...(preset === 'm0' ? { reminders: multi } : { time: '07:00' }) };
    await call(path + '/update', token, move);
    assert.deepEqual(slots(), [Date.parse(preset === 'm0' ? '2027-01-16T07:00Z' : '2027-01-16T00:00Z')]);
    assert.equal(db.prepare('SELECT push_at FROM events').get().push_at, null);
    env.CLOUD_PUSH_SLOTS_ENABLED = 'true';
    await call(path + '/update', token, { ...move, requestId: 'multi_opt_in', expectedVersion: 5, reminders: multi, pushPlan });
    assert.equal(slots().length, 3);
    assert.deepEqual(JSON.parse(db.prepare('SELECT push_plan_json FROM events').get().push_plan_json), pushPlan);
  });
}
