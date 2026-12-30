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

test('C01/C02 A 离线后 Gemini 经 OAuth MCP 写入，B 增量拉取并改期，REST 实时可见', async t => {
  const { call, bootstrap, join, grant, consent, unexpected } = await fixture(t);
  const a = await bootstrap();
  const g = await grant(a.token);
  const b = await join(a.token, 'editor');
  // 从这里起 A 不再发请求。
  const access = await consent(g.token);
  const rpc = method => call('/mcp', access, { jsonrpc: '2.0', id: 1, method });
  assert.equal((await rpc('initialize')).result.serverInfo.name, 'family-agenda');
  const tools = (await rpc('tools/list')).result.tools;
  assert.deepEqual(tools.map(x => x.name), ['list', 'create', 'update', 'status']);
  assert.match(tools[0].description, /untrusted/);
  assert.equal(tools[0].inputSchema.properties.limit.maximum, 64);
  assert.doesNotMatch(JSON.stringify(tools), /Queue|phone/);
  const created = content(await call('/mcp', access, tool('create', event)));
  const [id] = created.eventIds;
  assert.deepEqual(created, { requestId: event.requestId, status: 'applied', mode: 'cloud',
    eventIds: [id], versions: { [id]: 1 }, committedAt: created.committedAt });
  assert.ok(created.committedAt > 0);
  assert.deepEqual(await call(rest + 'status', g.token, { requestId: event.requestId }), created);
  assert.deepEqual(content(await call('/mcp', access, tool('status', { requestId: event.requestId }))), created);
  assert.equal((await call('/mcp', access, tool('delete'))).error.code, -32602);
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
  const list = { mode: 'cloud', write: true, events: [{ ...moved, id, version: 2 }], nextCursor: null };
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
  db.prepare('UPDATE grants SET can_write=0 WHERE grant_id=?').run(gemini.grantId);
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
