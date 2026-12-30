import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeCloudAgenda } from '../agenda/cloud/router.mjs';
import { cloudAgendaD1 } from './support/cloud-agenda-d1.mjs';
import { api, base } from '../agenda/api.mjs';
import { channel } from '../site/js/agent-channel.js';
import { DomainError, sha256Hex } from '../agenda/cloud/domain.mjs';
import {
  authenticateDevice, authenticateGrant, consumeBootstrapCode, createDeviceInvite, createGrant,
  isCloudAgendaEnabled, issueBootstrapCode, joinDeviceWithInvite, listDevices, listGrants,
  parseTokenPrefix, revokeDevice, revokeGrant, timingSafeEqualStr,
} from '../agenda/cloud/auth.mjs';
import {
  createEvents, deleteEvent, getRequestStatus, listGrantEvents, updateEvent,
} from '../agenda/cloud/repo.mjs';

const adminSecret = crypto.randomUUID();
const env = { CLOUD_AGENDA_ADMIN_SECRET: adminSecret };
const instant = Date.UTC(2027, 0, 1);
const event = { title: '整理书架', date: '2027-01-15', time: '10:00', requestId: 'bookshelf_1' };
const grantOptions = { agentName: 'Gemini', canWrite: true };
const reject = (promise, status, code) => assert.rejects(promise,
  err => err instanceof DomainError && err.httpStatus === status && (!code || err.code === code));

async function fixture(t) {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  const first = (sql, ...args) => db.prepare(sql).get(...args);
  const count = table => first('SELECT count(*) AS n FROM ' + table).n;
  return { db, DB, first, count };
}

async function bootstrap(DB) {
  const { code } = await issueBootstrapCode(DB, env, { adminSecret });
  const result = await consumeBootstrapCode(DB, { code, spaceName: '合成空间', deviceLabel: 'A' });
  return { ...result, actor: await authenticateDevice(DB, 'Bearer ' + result.token) };
}

async function join(DB, admin, role) {
  const { code } = await createDeviceInvite(DB, admin, { role });
  const result = await joinDeviceWithInvite(DB, { code, label: 'B' });
  return { ...result, actor: await authenticateDevice(DB, result.token) };
}

// 两次操作都到达 batch 才放行，保证模拟“双方预读均成功”的交错，避免串行重试假通过。
async function race(DB, left, right) {
  const batch = DB.batch;
  const ready = Promise.withResolvers();
  let calls = 0;
  DB.batch = async statements => {
    if (++calls === 2) ready.resolve();
    await ready.promise;
    return batch(statements);
  };
  try {
    const results = await Promise.allSettled([left(), right()]);
    assert.equal(calls, 2);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const error = results.find(r => r.status === 'rejected').reason;
    assert.ok(error instanceof DomainError, error.message);
    return { winner: results.find(r => r.status === 'fulfilled').value, error };
  } finally {
    DB.batch = batch;
  }
}

test('P0-10 受保护引导、过期边界、并发单胜与明文隔离', async t => {
  const { db, DB, first, count } = await fixture(t);
  assert.equal(await timingSafeEqualStr('测试', '测试'), true);
  for (const wrong of ['测试 ', '测', '', null, 7]) assert.equal(await timingSafeEqualStr('测试', wrong), false);
  assert.equal(await timingSafeEqualStr('\ud800', '\ufffd'), false);
  for (const config of [undefined, {}, { CLOUD_AGENDA_ADMIN_SECRET: '  ' }]) {
    await reject(issueBootstrapCode(DB, config, { adminSecret }), 503);
  }
  await reject(issueBootstrapCode(DB, env), 403);
  await reject(issueBootstrapCode(DB, env, { adminSecret: crypto.randomUUID() }), 403);
  await reject(issueBootstrapCode(DB, env, { adminSecret, ttlMs: 0 }), 400);
  assert.equal(count('bootstrap_codes'), 0);
  const { code, expiresAt } = await issueBootstrapCode(DB, env, { adminSecret, nowMs: instant });
  assert.match(code, /^[\w-]{43}$/);
  assert.equal(expiresAt, instant + 600_000);
  assert.equal(first('SELECT code_hash FROM bootstrap_codes').code_hash, await sha256Hex(code));
  const input = { code, spaceName: '合成空间', deviceLabel: '首台', nowMs: instant + 1 };
  await reject(consumeBootstrapCode(DB, { ...input, code: 'x'.repeat(43) }), 401);
  await reject(consumeBootstrapCode(DB, { ...input, nowMs: expiresAt }), 401);
  assert.equal(first('SELECT used_at FROM bootstrap_codes').used_at, null);
  assert.equal(count('spaces'), 0);
  const consume = () => consumeBootstrapCode(DB, input);
  const { winner, error } = await race(DB, consume, consume);
  assert.equal(error.httpStatus, 401);
  await reject(consume(), 401);
  assert.equal(count('spaces'), 1);
  assert.equal(count('devices'), 1);
  assert.equal(count('audit'), 1);
  assert.equal(first('SELECT actor_type FROM audit').actor_type, 'system');
  const used = first('SELECT * FROM bootstrap_codes');
  assert.equal(used.used_at, input.nowMs);
  assert.equal(used.used_by_device_id, winner.deviceId);
  assert.equal(used.space_id, winner.spaceId);
  assert.ok(used.last_mutation_id);
  assert.match(winner.token, /^cdev1_[\w-]{43}$/);
  const device = first('SELECT * FROM devices');
  assert.equal(device.role, 'admin');
  assert.equal(device.token_hash, await sha256Hex(winner.token));
  assert.equal(device.last_mutation_id, used.last_mutation_id);
  for (const secret of [adminSecret, code, winner.token]) assert.ok(!db.serialize().includes(Buffer.from(secret)));
});

test('绑定空间引导只允许首台设备，两个不同引导码竞争也不能重复初始化', async t => {
  const { db, DB, count } = await fixture(t);
  const spaceId = 'synthetic';
  const issue = () => issueBootstrapCode(DB, env, { adminSecret, spaceId });
  await reject(issue(), 404);
  db.prepare('INSERT INTO spaces (space_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(spaceId, '预置空间', instant, instant);
  const [a, b] = await Promise.all([issue(), issue()]);
  const consume = ({ code }) => consumeBootstrapCode(DB, { code, deviceLabel: 'A' });
  const { winner, error } = await race(DB, () => consume(a), () => consume(b));
  assert.equal(winner.spaceId, spaceId);
  assert.equal(error.httpStatus, 401);
  assert.equal(count('spaces'), 1);
  assert.equal(count('devices'), 1);
  await reject(issue(), 404);
});

test('邀请过期、并发单胜、独立撤销、管理员互撤与失效邀请', async t => {
  const { DB, first, count } = await fixture(t);
  const a = await bootstrap(DB);
  await reject(createDeviceInvite(DB, a.actor, { role: 'owner' }), 400);
  const { code, expiresAt } = await createDeviceInvite(DB, a.actor, { role: 'editor', nowMs: instant, ttlMs: 10 });
  assert.equal(first('SELECT code_hash FROM device_invites').code_hash, await sha256Hex(code));
  const redeem = (nowMs = instant) => joinDeviceWithInvite(DB, { code, label: 'B', nowMs });
  await reject(redeem(expiresAt), 401);
  const { winner, error } = await race(DB, redeem, redeem);
  assert.equal(error.httpStatus, 401);
  await reject(redeem(), 401);
  assert.equal(count('devices'), 2);
  assert.equal(count('audit'), 3);
  assert.equal(first('SELECT used_by_device_id FROM device_invites').used_by_device_id, winner.deviceId);
  assert.notEqual(winner.token, a.token);
  assert.equal((await authenticateDevice(DB, winner.token, { requiredRoles: ['admin', 'editor'] })).role, 'editor');
  await revokeDevice(DB, a.actor, winner);
  await reject(authenticateDevice(DB, winner.token), 401);
  assert.equal((await authenticateDevice(DB, a.token)).role, 'admin');
  await reject(revokeDevice(DB, a.actor, a), 409, 'last_admin');
  const b = await join(DB, a.actor, 'admin');
  const pending = new Map();
  for (const actor of [a.actor, b.actor]) pending.set(actor.deviceId, await createDeviceInvite(DB, actor, { role: 'admin' }));
  const before = count('audit');
  const result = await race(DB, () => revokeDevice(DB, a.actor, b), () => revokeDevice(DB, b.actor, a));
  assert.equal(result.error.httpStatus, 403);
  assert.equal(count('audit'), before + 1);
  assert.equal(first("SELECT count(*) n FROM devices WHERE status = 'active' AND role = 'admin'").n, 1);
  const [lost, live] = result.winner.deviceId === a.deviceId ? [a, b] : [b, a];
  await reject(authenticateDevice(DB, lost.token), 401);
  await reject(listDevices(DB, lost.actor), 403);
  await reject(createGrant(DB, lost.actor, grantOptions), 403);
  await reject(joinDeviceWithInvite(DB, { code: pending.get(lost.deviceId).code, label: 'C' }), 401);
  await reject(revokeDevice(DB, live.actor, live), 409);
  assert.equal(count('devices'), 3);
  assert.equal(count('grants'), 0);
  assert.equal(count('audit'), before + 1);
});

test('A2 令牌严格分域，设备写入、删除及管理权限不接受自报角色', async t => {
  const { DB, count } = await fixture(t);
  const a = await bootstrap(DB);
  const editor = await join(DB, a.actor, 'editor');
  const viewer = await join(DB, a.actor, 'viewer');
  const grant = await createGrant(DB, a.actor, grantOptions);
  const agent = await authenticateGrant(DB, 'Bearer ' + grant.token);
  const suffix = a.token.slice(6);
  for (const prefix of ['brs1_', 'agenda1_', 'cdev1_', 'cag1_']) {
    assert.equal(parseTokenPrefix(prefix + suffix), prefix);
  }
  for (const bad of [null, 0, '', a.token + '=', a.token.slice(0, -1), a.token + '\n', 'CDEV1_' + suffix,
    'cdev1_' + suffix.slice(1) + '/', 'Bearer ' + a.token, [a.token]]) {
    assert.equal(parseTokenPrefix(bad), 'unknown');
  }
  for (const bad of ['brs1_' + suffix, 'agenda1_' + suffix, 'Bearer Bearer ' + a.token, 'cag1_' + suffix]) {
    await reject(authenticateDevice(DB, bad), 401);
    await reject(authenticateGrant(DB, bad), 401);
  }
  await reject(authenticateDevice(DB, grant.token), 401);
  await reject(authenticateGrant(DB, a.token), 401);
  await reject(authenticateDevice(DB, viewer.token, { requiredRoles: ['admin', 'editor'], role: 'admin' }), 403);
  await reject(authenticateDevice(DB, editor.token, { requiredRoles: ['admin'] }), 403);
  const created = await createEvents(DB, { ...editor.actor, ...event });
  assert.equal(created.ok, true);
  const target = { eventId: created.eventIds[0], expectedVersion: 1 };
  const before = count('audit');
  const forged = { ...viewer.actor, role: 'admin' };
  for (const result of [
    await createEvents(DB, { ...forged, ...event, title: '整理客厅' }),
    await updateEvent(DB, { ...forged, ...event, ...target }),
    await deleteEvent(DB, { ...forged, ...target, requestId: 'delete_1' }),
  ]) assert.equal(result.httpStatus, 403);
  for (const actor of [viewer.actor, editor.actor, forged, { ...a.actor }, agent]) {
    await reject(createDeviceInvite(DB, actor, { role: 'admin' }), 403);
    await reject(listDevices(DB, actor), 403);
    await reject(revokeDevice(DB, actor, a), 403);
    await reject(createGrant(DB, actor, grantOptions), 403);
    await reject(listGrants(DB, actor), 403);
    await reject(revokeGrant(DB, actor, grant), 403);
  }
  assert.equal(count('audit'), before);
  assert.equal(count('events'), 1);
  const devices = await listDevices(DB, a.actor);
  const grants = await listGrants(DB, a.actor);
  assert.equal(devices.length, 3);
  assert.equal(grants.length, 1);
  const serialized = JSON.stringify([devices, grants, a.actor, agent]);
  assert.doesNotMatch(serialized, /token|secret|hash|cdev1_|cag1_|[0-9a-f]{64}/i);
});

test('P0-14 两个智能体默认互不可见，撤销立即生效且保留日程、计数与审计', async t => {
  const { DB, db, first } = await fixture(t);
  const { actor } = await bootstrap(DB);
  assert.deepEqual(await listGrants(DB, actor), []);
  const gemini = await createGrant(DB, actor, { ...grantOptions, maxEvents: 2, maxWrites: 3 });
  const dot = await createGrant(DB, actor, { ...grantOptions, agentName: 'Dot' });
  assert.match(gemini.token, /^cag1_[\w-]{43}$/);
  assert.notEqual(gemini.token, dot.token);
  assert.equal(first('SELECT token_hash FROM grants WHERE grant_id = ?', gemini.grantId).token_hash,
    await sha256Hex(gemini.token));
  const g = await authenticateGrant(DB, gemini.token);
  const d = await authenticateGrant(DB, dot.token);
  const created = await createEvents(DB, { ...g, ...event });
  assert.equal(created.ok, true);
  const eventId = created.eventIds[0];
  assert.deepEqual((await listGrantEvents(DB, d)).events, []);
  assert.equal((await getRequestStatus(DB, { ...d, requestId: event.requestId })).status, 'unknown');
  assert.equal((await updateEvent(DB, { ...d, ...event, eventId, expectedVersion: 1 })).httpStatus, 404);
  const dotEvent = await createEvents(DB, { ...d, ...event, title: '整理客厅' });
  assert.equal(dotEvent.ok, true);
  assert.deepEqual((await listGrantEvents(DB, g)).events.map(e => e.id), [eventId]);
  await revokeGrant(DB, actor, { grantId: g.grantId, nowMs: instant });
  await reject(authenticateGrant(DB, gemini.token), 401);
  for (const result of [
    await listGrantEvents(DB, g),
    await getRequestStatus(DB, { ...g, requestId: event.requestId }),
    await createEvents(DB, { ...g, ...event, requestId: 'new_after' }),
    await updateEvent(DB, { ...g, ...event, eventId, expectedVersion: 1, requestId: 'edit_after' }),
  ]) assert.equal(result.httpStatus, 401);
  assert.deepEqual(await authenticateGrant(DB, dot.token), d);
  assert.deepEqual((await listGrantEvents(DB, d)).events.map(e => e.id), dotEvent.eventIds);
  assert.equal((await createEvents(DB, { ...d, ...event, title: '整理阳台', requestId: 'dot_after' })).ok, true);
  const retained = first('SELECT * FROM events WHERE event_id = ?', eventId);
  assert.equal(retained.title, event.title);
  assert.equal(retained.deleted_at, null);
  const revoked = (await listGrants(DB, actor)).find(row => row.grantId === g.grantId);
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.revokedAt, instant);
  assert.equal(revoked.revokedByDeviceId, actor.deviceId);
  assert.deepEqual([revoked.eventCount, revoked.maxEvents, revoked.writeCount, revoked.maxWrites], [1, 2, 1, 3]);
  assert.equal(first("SELECT actor_id FROM audit WHERE action = 'grant_revoke'").actor_id, actor.deviceId);
  for (const token of [gemini.token, dot.token]) assert.ok(!db.serialize().includes(Buffer.from(token)));
});

test('跨空间探测等同不存在，混合共享列表原子回滚，只读授权不能写', async t => {
  const { DB, db, count } = await fixture(t);
  const a = await bootstrap(DB);
  const b = await bootstrap(DB);
  const other = await createGrant(DB, b.actor, grantOptions);
  const remote = await createEvents(DB, { ...b.actor, ...event });
  const local = await createEvents(DB, { ...a.actor, ...event, requestId: 'local_ev', repeat: 'daily', count: 4 });
  const [active, done, cancelled, deleted] = local.eventIds;
  for (const [status, id] of [['done', done], ['cancelled', cancelled]]) {
    db.prepare('UPDATE events SET status = ? WHERE event_id = ?').run(status, id);
  }
  assert.equal((await deleteEvent(DB, {
    ...a.actor, eventId: deleted, expectedVersion: 1, requestId: 'delete_it',
  })).ok, true);
  const before = count('audit');
  const guess = 'missing_' + crypto.randomUUID();
  for (const deviceId of [b.deviceId, guess]) await reject(revokeDevice(DB, a.actor, { deviceId }), 404, 'not_found');
  for (const grantId of [other.grantId, guess]) await reject(revokeGrant(DB, a.actor, { grantId }), 404, 'not_found');
  for (const eventId of [remote.eventIds[0], guess, done, cancelled, deleted]) {
    await reject(createGrant(DB, a.actor, { ...grantOptions, sharedEventIds: [active, eventId] }), 404, 'not_found');
  }
  for (const bad of [{ canWrite: 'false' }, { maxWrites: 251 }, { maxEvents: 65 },
    { maxEvents: 1, sharedEventIds: [active, done] }, { sharedEventIds: [active, active] }]) {
    await reject(createGrant(DB, a.actor, { ...grantOptions, ...bad }), 400);
  }
  assert.equal(count('grants'), 1);
  assert.equal(count('grant_events'), 0);
  assert.equal(count('audit'), before);
  assert.equal((await authenticateDevice(DB, b.token)).spaceId, b.spaceId);
  assert.equal((await authenticateGrant(DB, other.token)).spaceId, b.spaceId);
  assert.equal((await getRequestStatus(DB, { ...a.actor, requestId: event.requestId })).status, 'unknown');
  const read = await createGrant(DB, a.actor, { ...grantOptions, canWrite: false, sharedEventIds: [active] });
  const actor = await authenticateGrant(DB, read.token);
  assert.deepEqual((await listGrantEvents(DB, actor)).events.map(e => e.id), [active]);
  assert.equal((await createEvents(DB, { ...actor, ...event, canWrite: true })).httpStatus, 403);
  assert.equal((await listDevices(DB, a.actor)).length, 1);
  assert.deepEqual((await listGrants(DB, a.actor)).map(g => g.grantId), [read.grantId]);
});

test('管理操作拒绝过期身份快照，停用空间后设备、授权和待用邀请同时失效', async t => {
  const { DB, db, count } = await fixture(t);
  const a = await bootstrap(DB);
  const b = await join(DB, a.actor, 'admin');
  const grant = await createGrant(DB, a.actor, grantOptions);
  const { code } = await createDeviceInvite(DB, a.actor, { role: 'viewer' });
  const before = count('audit');
  db.prepare("UPDATE devices SET role = 'viewer' WHERE device_id = ?").run(b.deviceId);
  await reject(listGrants(DB, b.actor), 403);
  await reject(revokeGrant(DB, b.actor, grant), 403);
  await reject(createDeviceInvite(DB, b.actor, { role: 'admin' }), 403);
  db.prepare("UPDATE spaces SET status = 'disabled' WHERE space_id = ?").run(a.spaceId);
  await reject(authenticateDevice(DB, a.token), 401);
  await reject(authenticateGrant(DB, grant.token), 401);
  await reject(listDevices(DB, a.actor), 403);
  await reject(listGrants(DB, a.actor), 403);
  await reject(revokeDevice(DB, a.actor, b), 403);
  await reject(joinDeviceWithInvite(DB, { code, label: 'C' }), 401);
  assert.equal(count('audit'), before);
  assert.equal(count('devices'), 2);
});

test('审计写入故障原样抛出，兑换和撤权全部回滚，恢复后可安全重试', async t => {
  const { DB, first, count } = await fixture(t);
  const a = await bootstrap(DB);
  const invite = await createDeviceInvite(DB, a.actor, { role: 'viewer' });
  const grant = await createGrant(DB, a.actor, grantOptions);
  const before = count('audit');
  const batch = DB.batch;
  const failure = new Error('synthetic audit failure');
  DB.batch = statements => batch([...statements.slice(0, -1), { run() { throw failure; } }]);
  const consume = () => joinDeviceWithInvite(DB, { code: invite.code, label: 'B' });
  await assert.rejects(consume(), err => err === failure);
  await assert.rejects(revokeGrant(DB, a.actor, grant), err => err === failure);
  assert.equal(count('devices'), 1);
  assert.equal(first('SELECT used_at FROM device_invites').used_at, null);
  assert.equal(count('audit'), before);
  assert.equal((await authenticateGrant(DB, grant.token)).grantId, grant.grantId);
  DB.batch = batch;
  assert.equal((await consume()).role, 'viewer');
  await revokeGrant(DB, a.actor, grant);
  await reject(authenticateGrant(DB, grant.token), 401);
  assert.equal(count('audit'), before + 2);
});

test('C12 关闭态无云端入口，旧 REST/MCP 只从受信 env 注入同步地址，默认地址兼容', async t => {
  const { DB, count } = await fixture(t);
  for (const config of [undefined, {}, { CLOUD_AGENDA_ENABLED: 'true' },
    ...[undefined, 'false', 'TRUE', true].map(value => ({ CLOUD_AGENDA_ENABLED: value, AGENDA_DB: DB }))]) {
    assert.equal(isCloudAgendaEnabled(config), false);
  }
  assert.equal(isCloudAgendaEnabled({ CLOUD_AGENDA_ENABLED: 'true', AGENDA_DB: DB }), true);
  const isolated = 'https://isolated.invalid';
  const secret = 'agenda1_' + 'A'.repeat(43);
  const urls = [];
  let changes = [];
  t.mock.method(globalThis, 'fetch', (url, init) => {
    urls.push(url);
    const body = JSON.parse(init.body);
    if (body.changes.length) changes = body.changes;
    return Response.json({ changes, accepted: ['view'], more: false });
  });
  // 即使已绑定数据库、提供有效管理员凭据，关闭态也不签发引导码、不发出请求。
  const disabled = { ...env, CLOUD_AGENDA_ENABLED: 'false', AGENDA_DB: DB };
  const response = await routeCloudAgenda(new Request('https://agenda.invalid/v1/cloud-agenda/admin/bootstrap-code', {
    method: 'POST', headers: { Authorization: 'Bearer ' + adminSecret, 'Content-Type': 'application/json' }, body: '{}',
  }), disabled);
  assert.equal(response.status, 404);
  assert.equal(count('bootstrap_codes'), 0);
  assert.deepEqual(urls, []);

  const view = { write: false, events: [] };
  await (await channel(isolated, secret)).put('view', view);
  const call = (path, body, config) => api(new Request('https://agenda.invalid/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), secret, config);
  const config = { SYNC_API_BASE: isolated };
  const rest = await call('v1/agenda/list', { SYNC_API_BASE: 'https://ignored.invalid' }, config);
  assert.deepEqual(await rest.json(), view);
  const mcp = await call('mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list' } }, config);
  assert.deepEqual(JSON.parse((await mcp.json()).result.content[0].text), view);
  assert.deepEqual(await (await call('v1/agenda/list', {})).json(), view);
  assert.deepEqual(urls, [isolated, isolated, isolated, base].map(origin => origin + '/v1/sync'));
});
