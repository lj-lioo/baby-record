import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cloudAgendaD1 } from './support/cloud-agenda-d1.mjs';
import {
  authenticateDevice,
  consumeBootstrapCode,
  createDeviceInvite,
  createGrant,
  issueBootstrapCode,
  joinDeviceWithInvite,
  revokeDevice,
} from '../agenda/cloud/auth.mjs';
import {
  CHALLENGE_TTL_MS,
  confirmDevicePush,
  decryptSubscription,
  encryptSubscription,
  getDevicePushStatus,
  subscribeDevicePush,
  toUint8Array,
  unsubscribeDevicePush,
  updateDevicePushSettings,
  validateApplePushEndpoint,
  validateSubscriptionInput,
} from '../agenda/cloud/push-subscriptions.mjs';
import { createEvents, deleteEvent, listAudit, undoAudit, updateEvent } from '../agenda/cloud/repo.mjs';
import { routeCloudAgenda } from '../agenda/cloud/router.mjs';
import { DomainError, sha256Hex } from '../agenda/cloud/domain.mjs';

const b64u = (bytes) =>
  Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const makeKek = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

async function makeP256Pub() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = await crypto.subtle.exportKey('raw', pair.publicKey);
  return b64u(new Uint8Array(raw));
}

const makeAuth = (seed = 7) => b64u(new Uint8Array(16).fill(seed));
async function makeSub(endpoint = 'https://web.push.apple.com/v1/sub/' + crypto.randomUUID(), seed = 1) {
  return {
    endpoint,
    keys: { p256dh: await makeP256Pub(), auth: makeAuth(seed + 10) },
  };
}

const fixedClock = (ms) => ({ clock: () => ms });
const ORIGIN = 'https://lj-lioo.github.io';
const ADMIN_SECRET = 'synthetic-admin-secret-for-push-test';

async function setup(t, envOverrides = {}) {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  const kek = makeKek();
  const env = {
    CLOUD_AGENDA_ENABLED: 'true',
    CLOUD_AGENDA_ADMIN_SECRET: ADMIN_SECRET,
    CLOUD_PUSH_ENABLED: 'true',
    PUSH_SUBSCRIPTION_KEK: kek,
    PUSH_KEY_ID: 'kek-test-1',
    PUSH_VAPID_ID: 'vapid-test-1',
    PUSH_VAPID_PUBLIC_KEY: await makeP256Pub(),
    ALLOWED_ORIGINS: ORIGIN,
    AGENDA_DB: DB,
    ...envOverrides,
  };
  const { code } = await issueBootstrapCode(DB, env, { adminSecret: ADMIN_SECRET });
  const admin = await consumeBootstrapCode(DB, { code, spaceName: '测试家', deviceLabel: '爸爸手机' });
  const adminActor = await authenticateDevice(DB, admin.token);

  const editorInv = await createDeviceInvite(DB, adminActor, { role: 'editor' });
  const editor = await joinDeviceWithInvite(DB, { code: editorInv.code, label: '妈妈手机' });
  const editorActor = await authenticateDevice(DB, editor.token);

  const viewerInv = await createDeviceInvite(DB, adminActor, { role: 'viewer' });
  const viewer = await joinDeviceWithInvite(DB, { code: viewerInv.code, label: '长辈手机' });
  const viewerActor = await authenticateDevice(DB, viewer.token);

  const grant = await createGrant(DB, adminActor, { agentName: 'Gemini', canWrite: true });

  const req = (path, { method = 'POST', token, body, origin = ORIGIN, rawBody, deps, customEnv } = {}) => {
    const headers = new Headers();
    if (origin !== null) headers.set('Origin', origin);
    if (token) headers.set('Authorization', 'Bearer ' + token);
    if (method === 'POST' && (body !== undefined || rawBody !== undefined)) {
      headers.set('Content-Type', 'application/json');
    }
    const request = new Request('https://agenda.example/v1/cloud-agenda/' + path, {
      method,
      headers,
      body: method === 'POST' ? (rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined) : undefined,
    });
    return routeCloudAgenda(request, customEnv ?? env, deps);
  };

  return { db, DB, env, kek, admin, adminActor, editor, editorActor, viewer, viewerActor, grant, req };
}

test('0001 → 0002 → 0003 迁移、精简列校验、CHECK 约束与 5 条稀疏索引命中（含 ix_device_open）', async (t) => {
  const { db } = await cloudAgendaD1({
    afterMigration(d, file) {
      if (file !== '0002_agent_granular_permissions.sql') return;
      d.exec(`
        INSERT INTO spaces(space_id, name, created_at, updated_at) VALUES ('s1', '家', 1, 1);
        INSERT INTO devices(space_id, device_id, label, role, token_hash, created_at, last_mutation_id)
          VALUES ('s1', 'd1', '爸爸', 'admin', 'h_dev_1', 1, 'm1');
        INSERT INTO events(
          space_id, event_id, title, title_norm, date, time, source_type, source_id,
          created_at, updated_at, updated_by_type, updated_by_id, last_mutation_id
        ) VALUES ('s1', 'e1', '取快递', '取快递', '2027-01-15', '15:00', 'device', 'd1', 1, 1, 'device', 'd1', 'm2');
      `);
    },
  });
  t.after(() => db.close());

  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get('e1').push_at, null);

  const subCols = new Set(db.prepare('PRAGMA table_info(push_subscriptions)').all().map((c) => c.name));
  for (const removed of ['quiet_start', 'quiet_end', 'mute_until', 'display']) {
    assert.equal(subCols.has(removed), false, `不应存在字段 ${removed}`);
  }
  for (const required of [
    'space_id', 'device_id', 'endpoint_hash', 'sub_box', 'key_id', 'vapid_id',
    'generation', 'pref_rev', 'state', 'enabled', 'enabled_at',
    'challenge_hash', 'challenge_until', 'failures', 'next_allowed_at',
    'last_success_at', 'last_error', 'last_mutation_id', 'updated_at',
  ]) {
    assert.equal(subCols.has(required), true, `应存在字段 ${required}`);
  }

  assert.throws(() => {
    db.prepare(`INSERT INTO push_subscriptions
      (space_id, device_id, generation, state, enabled, enabled_at, updated_at)
      VALUES ('s1', 'd1', 'g1', 'disabled', 1, 100, 100)`).run();
  }, /CHECK/);
  assert.throws(() => {
    db.prepare(`INSERT INTO push_subscriptions
      (space_id, device_id, endpoint_hash, sub_box, key_id, vapid_id, generation, state, enabled, enabled_at, updated_at)
      VALUES ('s1', 'd1', 'eh1', X'01', 'k1', 'v1', 'g1', 'active', 1, NULL, 100)`).run();
  }, /CHECK/);
  assert.throws(() => {
    db.prepare(`INSERT INTO push_subscriptions
      (space_id, device_id, endpoint_hash, sub_box, key_id, vapid_id, generation, state, enabled, updated_at)
      VALUES ('s1', 'd1', NULL, NULL, NULL, NULL, 'g1', 'verifying', 0, 100)`).run();
  }, /CHECK/);

  const plan = (sql) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail).join(' | ');
  assert.match(
    plan("SELECT event_id FROM events WHERE status='active' AND deleted_at IS NULL AND push_at BETWEEN 100 AND 200 ORDER BY push_at, space_id, event_id"),
    /ix_event_due/
  );
  assert.match(plan("SELECT event_id FROM push_deliveries WHERE state='pending' AND next_at <= 100"), /ix_retry/);
  assert.match(plan("SELECT event_id FROM push_deliveries WHERE state='sending' AND lease_until <= 100"), /ix_lease/);
  // P2-4：验证清理 SQL 形状确实命中 ix_device_open 稀疏索引
  assert.match(
    plan("UPDATE push_deliveries SET state='skipped', updated_at=1 WHERE space_id='s1' AND device_id='d1' AND state IN ('pending', 'sending') AND (state = 'pending' OR dispatch_at IS NULL)"),
    /ix_device_open/
  );
  assert.match(plan("SELECT event_id FROM push_deliveries WHERE state IN ('sent','failed','skipped') AND updated_at < 100"), /ix_gc/);

  const toml = readFileSync(new URL('../agenda/wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /^CLOUD_PUSH_ENABLED\s*=\s*"true"/m);
  assert.match(toml, /^CLOUD_PUSH_SEND\s*=\s*"true"/m);
  assert.match(toml, /^\[triggers\]\s+crons\s*=\s*\["\* \* \* \* \*"\]/m);
  assert.doesNotMatch(toml, /^\s*(?:PUSH_SUBSCRIPTION_KEK|PUSH_VAPID_PRIVATE_JWK|PUSH_VAPID_SUBJECT)\s*=/m);
});

test('P1-4 & P2-1：KEK AES-256-GCM、D1 BLOB number[] 兼容、AAD 篡改拒绝与真实 P-256 公钥校验', async () => {
  const kek1 = makeKek();
  const kek2 = makeKek();
  const aad = { spaceId: 'sp_1', deviceId: 'dev_1', generation: 'gen_1', keyId: 'kek-1' };
  const sub = await makeSub('https://web.push.apple.com/v1/abc/def');

  const box1 = await encryptSubscription(kek1, aad, sub);
  const box2 = await encryptSubscription(kek1, aad, sub);
  assert.notDeepEqual(box1.slice(0, 12), box2.slice(0, 12));
  assert.deepEqual(await decryptSubscription(kek1, aad, box1), sub);

  // P1-4：模拟 Cloudflare D1 BLOB 返回普通 number[]
  const d1BlobArray = Array.from(box1);
  assert.ok(Array.isArray(d1BlobArray));
  assert.deepEqual(await decryptSubscription(kek1, aad, d1BlobArray), sub);
  assert.equal(toUint8Array([-1, 0]), null);
  assert.equal(toUint8Array([256, 0]), null);
  assert.equal(toUint8Array([1.5, 0]), null);
  assert.equal(toUint8Array(['1', 0]), null);
  await assert.rejects(
    () => decryptSubscription(kek1, aad, /** @type {any} */ ([256, ...d1BlobArray])),
    (e) => e instanceof DomainError && e.code === 'invalid_sub_box'
  );

  for (const badAad of [
    { ...aad, spaceId: 'sp_2' },
    { ...aad, deviceId: 'dev_2' },
    { ...aad, generation: 'gen_2' },
    { ...aad, keyId: 'kek-2' },
  ]) {
    await assert.rejects(() => decryptSubscription(kek1, badAad, box1));
  }
  await assert.rejects(() => decryptSubscription(kek2, aad, box1));
  await assert.rejects(() => encryptSubscription('too-short', aad, sub), (e) => e instanceof DomainError && e.httpStatus === 503);

  assert.equal(validateApplePushEndpoint('https://web.push.apple.com/v1/token123'), 'https://web.push.apple.com/v1/token123');
  assert.equal(validateApplePushEndpoint('https://fe1.web.push.apple.com/v1/token123?x=1'), 'https://fe1.web.push.apple.com/v1/token123?x=1');
  assert.equal(validateApplePushEndpoint('https://a.b.web.push.apple.com/v1/token123'), 'https://a.b.web.push.apple.com/v1/token123');
  assert.equal(validateApplePushEndpoint('https://WEB.PUSH.APPLE.COM:443/v1/t'), 'https://web.push.apple.com/v1/t');

  for (const bad of [
    'http://web.push.apple.com/v1/t',
    'https://evil.example/v1/t',
    'https://push.apple.com/v1/t',
    'https://api.push.apple.com/v1/t',
    'https://evilweb.push.apple.com/v1/t',
    'https://web.push.apple.com.evil.com/v1/t',
    'https://user:pass@web.push.apple.com/v1/t',
    'https://web.push.apple.com/v1/t#frag',
    'https://web.push.apple.com:8443/v1/t',
    'https://web.push.apple.com/',
    'https://web.push.apple.com/a\\b',
    'https://web.push.apple.com/a b',
    'https://web.push.apple.com/' + 'x'.repeat(2100),
  ]) {
    assert.throws(() => validateApplePushEndpoint(bad), DomainError, `应拒绝端点: ${bad}`);
  }

  // P2-1：真实椭圆曲线点校验，拒绝全零与非曲线 65 字节 0x04 点
  const allZeroPoint = new Uint8Array(65);
  allZeroPoint[0] = 0x04;
  const offCurvePoint = new Uint8Array(65);
  offCurvePoint[0] = 0x04;
  offCurvePoint.fill(1, 1);
  for (const badPub of [
    b64u(allZeroPoint),
    b64u(offCurvePoint),
    b64u(new Uint8Array(65).fill(0x03)),
    b64u(new Uint8Array(32).fill(0x04)),
    'not+base64/url',
  ]) {
    await assert.rejects(
      () => validateSubscriptionInput({ endpoint: sub.endpoint, keys: { p256dh: badPub, auth: makeAuth() } }),
      (e) => e instanceof DomainError && e.code === 'invalid_subscription'
    );
  }
  await assert.rejects(
    () => validateSubscriptionInput({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: b64u(new Uint8Array(15)) } }),
    DomainError
  );
  // 真实 P-256 公钥通过
  assert.deepEqual(await validateSubscriptionInput(sub), sub);
});

test('订阅 verifying → confirm、未配发送器拒绝、跨设备抢占/过期回收、限流、乐观锁与退订联动', async (t) => {
  const { db, DB, env, kek, admin, adminActor, editorActor } = await setup(t);
  const subA = await makeSub('https://web.push.apple.com/v1/device-a', 1);
  const subB = await makeSub('https://web.push.apple.com/v1/device-b', 2);

  await assert.rejects(
    () => subscribeDevicePush(DB, env, adminActor, { subscription: subA }),
    (e) => e instanceof DomainError && e.httpStatus === 503 && e.code === 'push_sender_unavailable'
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);

  const sent = [];
  const t0 = Date.UTC(2027, 0, 1, 2, 0);
  const makeDeps = (ms, fn) => ({
    clock: () => ms,
    sendVerification: fn ?? (async (msg) => { sent.push(msg); }),
  });

  const v1 = await subscribeDevicePush(DB, env, adminActor, { subscription: subA }, makeDeps(t0));
  assert.equal(v1.state, 'verifying');
  assert.equal(v1.enabled, false);
  assert.equal(sent.length, 1);
  assert.equal('challenge' in v1, false);
  assert.doesNotMatch(JSON.stringify(v1), /web\.push\.apple\.com|p256dh|auth/);

  const rowA = db.prepare('SELECT * FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId);
  assert.equal(rowA.endpoint_hash, await sha256Hex(subA.endpoint));
  assert.ok(!db.serialize().includes(Buffer.from(subA.endpoint)));
  assert.ok(!db.serialize().includes(Buffer.from(sent[0].challenge)));
  assert.deepEqual(
    await decryptSubscription(kek, {
      spaceId: admin.spaceId,
      deviceId: admin.deviceId,
      generation: rowA.generation,
      keyId: rowA.key_id,
    }, Array.from(rowA.sub_box)),
    subA
  );

  // 未过期前跨设备抢占同一端点被拒 409
  await assert.rejects(
    () => subscribeDevicePush(DB, env, editorActor, { subscription: subA }, makeDeps(t0 + 1000)),
    (e) => e instanceof DomainError && e.httpStatus === 409 && e.code === 'endpoint_conflict'
  );

  // 跨设备或错 generation 或过期 confirm 被拒
  await assert.rejects(
    () => confirmDevicePush(DB, env, editorActor, { challenge: sent[0].challenge, generation: v1.generation }, fixedClock(t0 + 2000)),
    (e) => e instanceof DomainError && e.httpStatus === 401
  );
  await assert.rejects(
    () => confirmDevicePush(DB, env, adminActor, { challenge: sent[0].challenge, generation: 'gen_wrong' }, fixedClock(t0 + 2000)),
    (e) => e instanceof DomainError && e.httpStatus === 401
  );
  await assert.rejects(
    () => confirmDevicePush(DB, env, adminActor, { challenge: sent[0].challenge, generation: v1.generation }, fixedClock(v1.challengeUntil)),
    (e) => e instanceof DomainError && e.httpStatus === 401 && e.code === 'challenge_expired'
  );

  // 正确 confirm -> 一次性激活
  const active = await confirmDevicePush(DB, env, adminActor, {
    challenge: sent[0].challenge,
    generation: v1.generation,
  }, fixedClock(t0 + 3000));
  assert.equal(active.state, 'active');
  assert.equal(active.enabled, true);
  assert.equal(active.enabledAt, t0 + 3000);
  await assert.rejects(
    () => confirmDevicePush(DB, env, adminActor, { challenge: sent[0].challenge, generation: v1.generation }, fixedClock(t0 + 4000)),
    (e) => e instanceof DomainError && e.httpStatus === 401
  );

  // P2-3：已 active 同端点重试校验完整三元组（endpoint + p256dh + auth）
  // 1) 三元组完全一致 -> 幂等返回 active（不覆写、不发挑战）
  const sentBeforeRetry = sent.length;
  const retrySame = await subscribeDevicePush(DB, env, adminActor, { subscription: subA }, makeDeps(t0 + 4500, async () => {
    throw new Error('should not be called');
  }));
  assert.equal(retrySame.state, 'active');
  assert.equal(retrySame.enabled, true);
  assert.equal(retrySame.generation, v1.generation);
  assert.equal(sent.length, sentBeforeRetry);

  // 2) 同端点但换了不同的有效 p256dh 或 auth -> 409 中文提示，原有 active 完好无损
  const changedP256Sub = { endpoint: subA.endpoint, keys: { p256dh: await makeP256Pub(), auth: subA.keys.auth } };
  const changedAuthSub = { endpoint: subA.endpoint, keys: { p256dh: subA.keys.p256dh, auth: makeAuth(99) } };
  for (const altered of [changedP256Sub, changedAuthSub]) {
    await assert.rejects(
      () => subscribeDevicePush(DB, env, adminActor, { subscription: altered }, makeDeps(t0 + 4600)),
      (e) =>
        e instanceof DomainError &&
        e.httpStatus === 409 &&
        e.code === 'endpoint_keys_changed' &&
        e.message === '该订阅密钥已变更，请先停用旧提醒后重新开启'
    );
  }
  const stillActive = db.prepare('SELECT state, enabled, endpoint_hash, sub_box FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId);
  assert.equal(stillActive.state, 'active');
  assert.equal(stillActive.enabled, 1);
  assert.equal(stillActive.endpoint_hash, await sha256Hex(subA.endpoint));
  assert.ok(stillActive.sub_box != null);

  // 已激活设备不先退订直接绑定不同端点 -> 409 endpoint_already_bound
  await assert.rejects(
    () => subscribeDevicePush(DB, env, adminActor, { subscription: subB }, makeDeps(t0 + 5000)),
    (e) => e instanceof DomainError && e.httpStatus === 409 && e.code === 'endpoint_already_bound'
  );

  const ev = await createEvents(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'push-sub-ev1', title: '取快递', date: '2027-01-15', time: '15:00', now: t0,
  });
  const eid = ev.eventIds[0];
  db.prepare(`INSERT INTO push_deliveries
    (space_id, event_id, trigger_at, device_id, event_revision, generation, state, next_at, dispatch_at, updated_at)
    VALUES
    (?, ?, 1000, ?, 1, ?, 'pending', 1000, NULL, ?),
    (?, ?, 2000, ?, 1, ?, 'sending', 2000, NULL, ?),
    (?, ?, 3000, ?, 1, ?, 'sending', 3000, 3001, ?)`
  ).run(
    admin.spaceId, eid, admin.deviceId, v1.generation, t0,
    admin.spaceId, eid, admin.deviceId, v1.generation, t0,
    admin.spaceId, eid, admin.deviceId, v1.generation, t0
  );

  // settings 拒绝免打扰字段、未知字段（含 nowMs）与过期 prefRev
  for (const extra of [{ quietStart: 1320 }, { quietEnd: 420 }, { muteUntil: t0 + 1000 }, { display: 'private' }, { nowMs: 42 }]) {
    await assert.rejects(
      () => updateDevicePushSettings(DB, env, adminActor, { enabled: false, prefRev: active.prefRev, ...extra }, fixedClock(t0 + 6000)),
      (e) => e instanceof DomainError && e.httpStatus === 400 && e.code === 'invalid_settings'
    );
  }
  await assert.rejects(
    () => updateDevicePushSettings(DB, env, adminActor, { enabled: false, prefRev: active.prefRev - 1 }, fixedClock(t0 + 6000)),
    (e) => e instanceof DomainError && e.httpStatus === 409 && e.code === 'pref_rev_conflict'
  );

  const disabled = await updateDevicePushSettings(DB, env, adminActor, { enabled: false, prefRev: active.prefRev }, fixedClock(t0 + 6000));
  assert.equal(disabled.enabled, false);
  const deliveryStates = db.prepare('SELECT trigger_at, state, error_code FROM push_deliveries ORDER BY trigger_at').all();
  assert.deepEqual(deliveryStates.map((r) => [r.trigger_at, r.state, r.error_code]), [
    [1000, 'skipped', 'device_disabled'],
    [2000, 'skipped', 'device_disabled'],
    [3000, 'sending', null],
  ]);

  const reenabled = await updateDevicePushSettings(DB, env, adminActor, { enabled: true, prefRev: disabled.prefRev }, fixedClock(t0 + 7000));
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.enabledAt, t0 + 7000);

  await assert.rejects(
    () => unsubscribeDevicePush(DB, adminActor, { generation: 'gen_stale' }, fixedClock(t0 + 8000)),
    (e) => e instanceof DomainError && e.httpStatus === 409 && e.code === 'generation_conflict'
  );
  const unsub = await unsubscribeDevicePush(DB, adminActor, { generation: v1.generation }, fixedClock(t0 + 8000));
  assert.equal(unsub.state, 'disabled');
  assert.equal(unsub.enabled, false);
  const cleared = db.prepare('SELECT endpoint_hash, sub_box, key_id, vapid_id, challenge_hash FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId);
  assert.deepEqual({ ...cleared }, { endpoint_hash: null, sub_box: null, key_id: null, vapid_id: null, challenge_hash: null });

  // 释放后，editor 登记 subA（verifying）
  const vOther = await subscribeDevicePush(DB, env, editorActor, { subscription: subA }, makeDeps(t0 + 9000));
  assert.equal(vOther.state, 'verifying');
  assert.notEqual(vOther.generation, v1.generation);

  // 限流：editor 已尝试 1 次，再试 2 次（含发送失败）成功，第 4 次被拒 429
  await subscribeDevicePush(DB, env, editorActor, { subscription: subB }, makeDeps(t0 + 10_000));
  await assert.rejects(
    () => subscribeDevicePush(DB, env, editorActor, { subscription: subB }, makeDeps(t0 + 11_000, async () => {
      throw new Error('provider down secret');
    })),
    (e) => e instanceof DomainError && e.httpStatus === 502 && e.code === 'verification_send_failed'
  );
  const afterFail = db.prepare('SELECT state, sub_box, endpoint_hash, last_error FROM push_subscriptions WHERE device_id = ?').get(editorActor.deviceId);
  assert.equal(afterFail.state, 'disabled');
  assert.equal(afterFail.sub_box, null);
  assert.equal(afterFail.endpoint_hash, null);
  assert.equal(afterFail.last_error, 'verification_send_failed');
  await assert.rejects(
    () => subscribeDevicePush(DB, env, editorActor, { subscription: subB }, makeDeps(t0 + 12_000)),
    (e) => e instanceof DomainError && e.httpStatus === 429 && e.code === 'rate_limited'
  );
  const afterWindow = await subscribeDevicePush(DB, env, editorActor, { subscription: subB }, makeDeps(t0 + 10 * 60 * 1000 + 15_000));
  assert.equal(afterWindow.state, 'verifying');
});

test('P1-1：退订在并发 settings 递增 pref_rev 后仍原子递增，不会回退版本误关新订阅', async (t) => {
  const { db, DB, env, admin, adminActor } = await setup(t);
  const sub = await makeSub('https://web.push.apple.com/v1/race-pref', 5);
  const sent = [];
  const t0 = Date.UTC(2027, 0, 1, 5, 0);
  const deps = (ms) => ({ clock: () => ms, sendVerification: async (m) => { sent.push(m); } });

  const v1 = await subscribeDevicePush(DB, env, adminActor, { subscription: sub }, deps(t0));
  const c1 = await confirmDevicePush(DB, env, adminActor, { challenge: sent[0].challenge, generation: v1.generation }, fixedClock(t0 + 10));
  // 推进 pref_rev 到 3
  const s3 = await updateDevicePushSettings(DB, env, adminActor, { enabled: false, prefRev: c1.prefRev }, fixedClock(t0 + 20));
  assert.equal(s3.prefRev, 3);

  // 拦在 unsubscribe 写入前，期间并发把 pref_rev 推到 6
  const origBatch = DB.batch;
  let injected = false;
  DB.batch = async (stmts) => {
    if (!injected) {
      injected = true;
      db.prepare('UPDATE push_subscriptions SET pref_rev = 6 WHERE space_id = ? AND device_id = ?').run(admin.spaceId, admin.deviceId);
    }
    return origBatch(stmts);
  };
  let unsub;
  try {
    unsub = await unsubscribeDevicePush(DB, adminActor, { generation: v1.generation }, fixedClock(t0 + 30));
  } finally {
    DB.batch = origBatch;
  }
  assert.equal(unsub.prefRev, 7, '必须基于 SQL 当前值原子 +1 到 7，绝不能回退到 4');

  // 重新订阅并确认后 pref_rev 必须严格大于 7，旧 settings(prefRev=6) 必须返回 409
  const v2 = await subscribeDevicePush(DB, env, adminActor, { subscription: sub }, deps(t0 + 40));
  const c2 = await confirmDevicePush(DB, env, adminActor, { challenge: sent[1].challenge, generation: v2.generation }, fixedClock(t0 + 50));
  assert.ok(c2.prefRev > 7);
  await assert.rejects(
    () => updateDevicePushSettings(DB, env, adminActor, { enabled: false, prefRev: 6 }, fixedClock(t0 + 60)),
    (e) => e instanceof DomainError && e.httpStatus === 409 && e.code === 'pref_rev_conflict'
  );
  assert.equal(db.prepare('SELECT enabled FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId).enabled, 1);
});

test('P2-2 & P2-3：过期 verifying 占坑可被另一设备回收；发送期间被退订不再返回 verifying', async (t) => {
  const { db, DB, env, admin, adminActor, editor, editorActor } = await setup(t);
  const sharedSub = await makeSub('https://web.push.apple.com/v1/reclaim', 8);
  const sent = [];
  const t0 = Date.UTC(2027, 0, 1, 6, 0);
  const deps = (ms, fn) => ({ clock: () => ms, sendVerification: fn ?? (async (m) => { sent.push(m); }) });

  // P2-2：admin 占坑 verifying，过期前 editor 被拒 409；过期后 editor 成功回收，admin 变 expired 且清空密文
  const vAdmin = await subscribeDevicePush(DB, env, adminActor, { subscription: sharedSub }, deps(t0));
  await assert.rejects(
    () => subscribeDevicePush(DB, env, editorActor, { subscription: sharedSub }, deps(t0 + CHALLENGE_TTL_MS - 1)),
    (e) => e instanceof DomainError && e.httpStatus === 409 && e.code === 'endpoint_conflict'
  );
  const vEditor = await subscribeDevicePush(DB, env, editorActor, { subscription: sharedSub }, deps(t0 + CHALLENGE_TTL_MS));
  assert.equal(vEditor.state, 'verifying');
  const oldAdmin = db.prepare('SELECT state, endpoint_hash, sub_box, challenge_hash FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId);
  assert.deepEqual({ ...oldAdmin }, { state: 'expired', endpoint_hash: null, sub_box: null, challenge_hash: null });
  const cEditor = await confirmDevicePush(DB, env, editorActor, {
    challenge: sent[1].challenge,
    generation: vEditor.generation,
  }, fixedClock(t0 + CHALLENGE_TTL_MS + 100));
  assert.equal(cEditor.state, 'active');

  // P2-3：发送期间另一请求完成退订，旧 subscribe 返回前复查最新状态并报 409 generation_conflict
  const freshSub = await makeSub('https://web.push.apple.com/v1/concurrent-unsub', 12);
  await assert.rejects(
    () => subscribeDevicePush(DB, env, adminActor, { subscription: freshSub }, deps(t0 + 1000, async (msg) => {
      await unsubscribeDevicePush(DB, adminActor, { generation: msg.generation }, fixedClock(t0 + 1001));
    })),
    (e) => e instanceof DomainError && e.httpStatus === 409 && e.code === 'generation_conflict'
  );
  assert.equal(db.prepare('SELECT state FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId).state, 'disabled');
});

test('撤销设备联动吊销推送订阅、清密文与作废未出网投递；last_admin 失败不影响订阅', async (t) => {
  const { db, DB, env, admin, adminActor, editor, editorActor } = await setup(t);
  const sent = [];
  const t0 = Date.UTC(2027, 0, 1, 3, 0);
  const deps = { clock: () => t0, sendVerification: async (msg) => { sent.push(msg); } };

  const vAdmin = await subscribeDevicePush(DB, env, adminActor, { subscription: await makeSub('https://web.push.apple.com/v1/adm', 3) }, deps);
  await confirmDevicePush(DB, env, adminActor, { challenge: sent[0].challenge, generation: vAdmin.generation }, fixedClock(t0 + 100));

  const vEditor = await subscribeDevicePush(DB, env, editorActor, { subscription: await makeSub('https://web.push.apple.com/v1/edt', 4) }, deps);
  await confirmDevicePush(DB, env, editorActor, { challenge: sent[1].challenge, generation: vEditor.generation }, fixedClock(t0 + 100));

  const ev = await createEvents(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'push-rev-ev1', title: '缴物业费', date: '2027-01-20', time: '10:00', now: t0,
  });
  const eid = ev.eventIds[0];
  db.prepare(`INSERT INTO push_deliveries
    (space_id, event_id, trigger_at, device_id, event_revision, generation, state, next_at, dispatch_at, updated_at)
    VALUES
    (?, ?, 100, ?, 1, ?, 'pending', 100, NULL, ?),
    (?, ?, 200, ?, 1, ?, 'sending', 200, NULL, ?),
    (?, ?, 300, ?, 1, ?, 'sending', 300, 305, ?)`
  ).run(
    admin.spaceId, eid, editor.deviceId, vEditor.generation, t0,
    admin.spaceId, eid, editor.deviceId, vEditor.generation, t0,
    admin.spaceId, eid, editor.deviceId, vEditor.generation, t0
  );

  await assert.rejects(() => revokeDevice(DB, adminActor, { deviceId: admin.deviceId, nowMs: t0 + 500 }), (e) => e.httpStatus === 409);
  assert.equal(db.prepare('SELECT state, enabled FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId).state, 'active');

  await revokeDevice(DB, adminActor, { deviceId: editor.deviceId, nowMs: t0 + 600 });
  const revSub = db.prepare('SELECT state, enabled, endpoint_hash, sub_box, key_id, vapid_id, challenge_hash FROM push_subscriptions WHERE device_id = ?').get(editor.deviceId);
  assert.deepEqual({ ...revSub }, {
    state: 'revoked', enabled: 0, endpoint_hash: null, sub_box: null, key_id: null, vapid_id: null, challenge_hash: null,
  });
  const rows = db.prepare('SELECT trigger_at, state, error_code FROM push_deliveries WHERE device_id = ? ORDER BY trigger_at').all(editor.deviceId);
  assert.deepEqual(rows.map((r) => [r.trigger_at, r.state, r.error_code]), [
    [100, 'skipped', 'device_revoked'],
    [200, 'skipped', 'device_revoked'],
    [300, 'sending', null],
  ]);
});

test('events.push_at 全生命周期投影（关闭态仍维护、改期/完成/取消/软删/旧审计无 push_at 撤销）', async (t) => {
  const { db, DB, admin, adminActor } = await setup(t, { CLOUD_PUSH_ENABLED: 'false' });
  const t0 = Date.UTC(2027, 0, 1, 4, 0);

  const c1 = await createEvents(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'proj-timed-1', title: '取快递', date: '2027-01-15', time: '15:00', now: t0,
  });
  const eid1 = c1.eventIds[0];
  const expected1 = Date.parse('2027-01-15T07:00:00Z');
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(eid1).push_at, expected1);

  const c2 = await createEvents(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'proj-allday-1', title: '买水果', date: '2027-01-16', time: '', now: t0,
  });
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(c2.eventIds[0]).push_at, Date.parse('2027-01-16T00:00:00Z'));

  const c3 = await createEvents(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'proj-empty-1', title: '随手记', date: '2027-01-17', time: '10:00', reminders: [], now: t0,
  });
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(c3.eventIds[0]).push_at, null);

  db.prepare(`INSERT INTO push_subscriptions (space_id, device_id, generation, state, enabled, updated_at)
    VALUES (?, ?, 'g_test', 'disabled', 0, ?)`).run(admin.spaceId, admin.deviceId, t0);
  db.prepare(`INSERT INTO push_deliveries
    (space_id, event_id, trigger_at, device_id, event_revision, generation, state, next_at, dispatch_at, updated_at)
    VALUES (?, ?, ?, ?, 1, 'g_test', 'pending', ?, NULL, ?)`).run(
    admin.spaceId, eid1, expected1, admin.deviceId, expected1, t0
  );

  const uTitle = await updateEvent(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'proj-title-1', eventId: eid1, expectedVersion: 1,
    title: '去驿站取快递', date: '2027-01-15', time: '15:00', now: t0 + 100,
  });
  assert.equal(uTitle.ok, true);
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(eid1).push_at, expected1);
  assert.equal(db.prepare('SELECT state FROM push_deliveries WHERE event_id = ? AND trigger_at = ?').get(eid1, expected1).state, 'pending');

  const uMove = await updateEvent(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'proj-move-1', eventId: eid1, expectedVersion: 2,
    title: '去驿站取快递', date: '2027-01-15', time: '17:00', now: t0 + 200,
  });
  assert.equal(uMove.ok, true);
  const expectedMoved = Date.parse('2027-01-15T09:00:00Z');
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(eid1).push_at, expectedMoved);
  assert.equal(db.prepare('SELECT state, error_code FROM push_deliveries WHERE event_id = ? AND trigger_at = ?').get(eid1, expected1).state, 'skipped');

  const moveAudit = (await listAudit(DB, { spaceId: admin.spaceId })).items.find((a) => a.requestId === 'proj-move-1');
  assert.equal('push_at' in moveAudit.before, false);
  const undoMove = await undoAudit(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    auditId: moveAudit.auditId, requestId: 'proj-undo-move', now: t0 + 300,
  });
  assert.equal(undoMove.ok, true);
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(eid1).push_at, expected1);

  db.prepare(`INSERT INTO push_deliveries
    (space_id, event_id, trigger_at, device_id, event_revision, generation, state, next_at, dispatch_at, updated_at)
    VALUES (?, ?, ?, ?, 4, 'g_test', 'sending', ?, NULL, ?)`).run(
    admin.spaceId, eid1, expected1 + 1, admin.deviceId, expected1 + 1, t0 + 350
  );
  const uDone = await updateEvent(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'proj-done-1', eventId: eid1, expectedVersion: 4,
    title: '去驿站取快递', date: '2027-01-15', time: '15:00', status: 'done', now: t0 + 400,
  });
  assert.equal(uDone.ok, true);
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(eid1).push_at, null);
  assert.equal(db.prepare('SELECT state, error_code FROM push_deliveries WHERE event_id = ? AND trigger_at = ?').get(eid1, expected1 + 1).state, 'skipped');

  const doneAudit = (await listAudit(DB, { spaceId: admin.spaceId })).items.find((a) => a.requestId === 'proj-done-1');
  const undoDone = await undoAudit(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    auditId: doneAudit.auditId, requestId: 'proj-undo-done', now: t0 + 500,
  });
  assert.equal(undoDone.ok, true);
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(eid1).push_at, expected1);

  const del = await deleteEvent(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    requestId: 'proj-del-1', eventId: eid1, expectedVersion: 6, now: t0 + 600,
  });
  assert.equal(del.ok, true);
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(eid1).push_at, null);
  const delAudit = (await listAudit(DB, { spaceId: admin.spaceId })).items.find((a) => a.requestId === 'proj-del-1');
  const undoDel = await undoAudit(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    auditId: delAudit.auditId, requestId: 'proj-undo-del', now: t0 + 700,
  });
  assert.equal(undoDel.ok, true);
  assert.equal(db.prepare('SELECT push_at FROM events WHERE event_id = ?').get(eid1).push_at, expected1);

  const createAudit = (await listAudit(DB, { spaceId: admin.spaceId })).items.find((a) => a.requestId === 'proj-allday-1');
  const undoCreate = await undoAudit(DB, {
    spaceId: admin.spaceId, actorType: 'device', actorId: admin.deviceId,
    auditId: createAudit.auditId, requestId: 'proj-undo-create', now: t0 + 800,
  });
  assert.equal(undoCreate.ok, true);
  assert.equal(db.prepare('SELECT push_at, deleted_at FROM events WHERE event_id = ?').get(c2.eventIds[0]).push_at, null);
  assert.equal((await getDevicePushStatus(DB, { CLOUD_PUSH_ENABLED: 'false' }, adminActor)).pushEnabled, false);
});

test('P1-3 & HTTP 路由：默认关闭拦截、保留 me/unsubscribe、拒 nowMs 伪造、权限越权与 4KiB 限流', async (t) => {
  const { db, env, admin, editor, viewer, grant, req } = await setup(t, { CLOUD_PUSH_ENABLED: 'false' });
  const sub = await makeSub('https://web.push.apple.com/v1/http-test', 9);
  const sent = [];
  const serverNow = Date.UTC(2027, 0, 1, 7, 0);
  const deps = { clock: () => serverNow, sendVerification: async (msg) => { sent.push(msg); } };

  for (const path of ['push/subscribe', 'push/confirm', 'push/settings']) {
    for (const method of ['OPTIONS', 'POST']) {
      const res = await req(path, { method, token: admin.token, body: {} });
      assert.equal(res.status, 404, `${method} ${path} 关闭态应 404`);
      assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
      assert.equal(res.headers.get('Cache-Control'), 'no-store');
    }
  }
  const closedMe = await req('push/me', { method: 'GET', token: admin.token });
  assert.equal(closedMe.status, 200);
  assert.equal(closedMe.headers.get('Cache-Control'), 'no-store');
  assert.equal((await closedMe.json()).pushEnabled, false);
  const closedUnsub = await req('push/unsubscribe', { method: 'POST', token: editor.token });
  assert.equal(closedUnsub.status, 200);

  const onEnv = { ...env, CLOUD_PUSH_ENABLED: 'true' };
  for (const path of ['push/me', 'push/subscribe', 'push/confirm', 'push/settings', 'push/unsubscribe']) {
    const method = path === 'push/me' ? 'GET' : 'POST';
    assert.equal((await req(path, { method, token: viewer.token, customEnv: onEnv, body: method === 'POST' ? {} : undefined })).status, 403);
    for (const badToken of [grant.token, 'agenda1_' + 'A'.repeat(43), 'brs1_' + 'A'.repeat(43), undefined]) {
      assert.equal((await req(path, { method, token: badToken, customEnv: onEnv, body: method === 'POST' ? {} : undefined })).status, 401);
    }
  }

  assert.equal((await req('push/me', { method: 'GET', token: admin.token, origin: 'https://evil.example', customEnv: onEnv })).status, 403);
  // P2-2：GET push/me 拒绝任何 query 参数
  assert.equal((await req('push/me?foo=1', { method: 'GET', token: admin.token, customEnv: onEnv })).status, 400);
  assert.equal((await req('push/me?deviceId=' + editor.deviceId, { method: 'GET', token: admin.token, customEnv: onEnv })).status, 400);

  for (const override of [{ spaceId: admin.spaceId }, { deviceId: admin.deviceId }, { spaceId: 'sp_other' }, { deviceId: 'dev_other' }]) {
    const res = await req('push/subscribe', { token: admin.token, customEnv: onEnv, deps, body: { subscription: sub, ...override } });
    assert.equal(res.status, 403);
  }

  // P1-3 & P2-2：所有 push POST 路由及嵌套 subscription/keys 严禁未知字段或 nowMs 伪造
  assert.equal((await req('push/subscribe', { token: admin.token, customEnv: onEnv, deps, body: { subscription: sub, nowMs: 42 } })).status, 400);
  assert.equal((await req('push/subscribe', { token: admin.token, customEnv: onEnv, deps, body: { subscription: { ...sub, expirationTime: null } } })).status, 400);
  assert.equal((await req('push/subscribe', { token: admin.token, customEnv: onEnv, deps, body: { subscription: { ...sub, keys: { ...sub.keys, extra: 1 } } } })).status, 400);
  assert.equal((await req('push/subscribe', { token: admin.token, customEnv: onEnv, deps, body: { subscription: sub, endpoint: sub.endpoint } })).status, 400);
  assert.equal((await req('push/confirm', { token: admin.token, customEnv: onEnv, deps, body: { challenge: 'x', generation: 'g', nowMs: 42 } })).status, 400);
  assert.equal((await req('push/settings', { token: admin.token, customEnv: onEnv, deps, body: { enabled: false, prefRev: 1, nowMs: 42 } })).status, 400);
  assert.equal((await req('push/unsubscribe', { token: admin.token, customEnv: onEnv, deps, body: { nowMs: 42 } })).status, 400);

  // 直接服务调用也拒绝任何未知字段（含 nowMs）
  const { DB, adminActor } = await setup(t);
  await assert.rejects(
    () => subscribeDevicePush(DB, onEnv, adminActor, /** @type {any} */ ({ subscription: sub, nowMs: 42 }), deps),
    (e) => e instanceof DomainError && e.httpStatus === 400 && e.code === 'invalid_subscription'
  );
  await assert.rejects(
    () => confirmDevicePush(DB, onEnv, adminActor, /** @type {any} */ ({ challenge: 'x', generation: 'g', nowMs: 42 }), deps),
    (e) => e instanceof DomainError && e.httpStatus === 400 && e.code === 'invalid_challenge'
  );
  await assert.rejects(
    () => unsubscribeDevicePush(DB, adminActor, /** @type {any} */ ({ nowMs: 42 }), deps),
    (e) => e instanceof DomainError && e.httpStatus === 400 && e.code === 'invalid_request'
  );

  const tooBig = await req('push/subscribe', {
    token: admin.token, customEnv: onEnv, deps, rawBody: JSON.stringify({ subscription: { endpoint: 'https://web.push.apple.com/' + 'a'.repeat(5000) } }),
  });
  assert.equal(tooBig.status, 413);

  const subRes = await req('push/subscribe', { token: admin.token, customEnv: onEnv, deps, body: { subscription: sub } });
  assert.equal(subRes.status, 200);
  const subBody = await subRes.json();
  assert.equal(subBody.state, 'verifying');
  assert.equal(sent.length, 1);

  const confirmRes = await req('push/confirm', {
    token: admin.token, customEnv: onEnv, deps, body: { challenge: sent[0].challenge, generation: subBody.generation },
  });
  assert.equal(confirmRes.status, 200);
  const confirmBody = await confirmRes.json();
  assert.equal(confirmBody.state, 'active');
  assert.equal(confirmBody.enabledAt, serverNow);

  const setRes = await req('push/settings', {
    token: admin.token, customEnv: onEnv, deps, body: { enabled: false, prefRev: confirmBody.prefRev },
  });
  assert.equal(setRes.status, 200);
  assert.equal((await setRes.json()).enabled, false);
  const stored = db.prepare('SELECT updated_at, enabled_at FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId);
  assert.equal(stored.updated_at, serverNow);
  assert.equal(stored.enabled_at, serverNow);

  const meRes = await req('push/me', { method: 'GET', token: admin.token, customEnv: onEnv });
  const meBody = await meRes.json();
  assert.equal(meBody.state, 'active');
  assert.equal(meBody.enabled, false);
  assert.doesNotMatch(JSON.stringify(meBody), /endpoint|sub_box|challenge_hash|p256dh|auth|token|secret/i);

  const safeUnsub = await req('push/unsubscribe', {
    token: admin.token, customEnv: { ...env, CLOUD_PUSH_ENABLED: 'false' }, deps, body: { generation: subBody.generation },
  });
  assert.equal(safeUnsub.status, 200);
  assert.equal((await safeUnsub.json()).state, 'disabled');
});

test('P2-1：confirm / settings / unsubscribe 批次提交后若回读不到本 mutId 行则严格返回 409', async (t) => {
  const { db, DB, env, admin, adminActor } = await setup(t);
  const sub = await makeSub('https://web.push.apple.com/v1/readback-race', 21);
  const sent = [];
  const t0 = Date.UTC(2027, 0, 1, 8, 0);
  const deps = (ms) => ({ clock: () => ms, sendVerification: async (m) => { sent.push(m); } });

  const interceptMutId = async (fn) => {
    const origBatch = DB.batch;
    DB.batch = async (stmts) => {
      const res = await origBatch(stmts);
      db.prepare("UPDATE push_subscriptions SET last_mutation_id = 'overwritten-by-concurrent' WHERE space_id = ? AND device_id = ?")
        .run(admin.spaceId, admin.deviceId);
      return res;
    };
    try {
      await assert.rejects(fn, (e) => e instanceof DomainError && e.httpStatus === 409);
    } finally {
      DB.batch = origBatch;
    }
  };

  // confirm 回读丢失 mutId -> 409
  const v1 = await subscribeDevicePush(DB, env, adminActor, { subscription: sub }, deps(t0));
  await interceptMutId(() => confirmDevicePush(DB, env, adminActor, { challenge: sent[0].challenge, generation: v1.generation }, fixedClock(t0 + 10)));
  assert.equal(db.prepare('SELECT state FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId).state, 'active');

  // settings 回读丢失 mutId -> 409
  const cur1 = db.prepare('SELECT pref_rev FROM push_subscriptions WHERE device_id = ?').get(admin.deviceId);
  await interceptMutId(() => updateDevicePushSettings(DB, env, adminActor, { enabled: false, prefRev: cur1.pref_rev }, fixedClock(t0 + 20)));

  // unsubscribe 回读丢失 mutId -> 409
  await interceptMutId(() => unsubscribeDevicePush(DB, adminActor, { generation: v1.generation }, fixedClock(t0 + 30)));
});

test('三轮 P2：settings 与 unsubscribe 批次后回读前被真实 revokeDevice 撤权，均严格返回 409', async (t) => {
  const { db, DB, env, adminActor, editor, editorActor } = await setup(t);
  const sub = await makeSub('https://web.push.apple.com/v1/revoke-readback-race', 31);
  const sent = [];
  const t0 = Date.UTC(2027, 0, 1, 9, 0);
  const deps = (ms) => ({ clock: () => ms, sendVerification: async (m) => { sent.push(m); } });

  const v1 = await subscribeDevicePush(DB, env, editorActor, { subscription: sub }, deps(t0));
  const c1 = await confirmDevicePush(DB, env, editorActor, { challenge: sent[0].challenge, generation: v1.generation }, fixedClock(t0 + 10));

  // settings 提交后、回读前真实 revokeDevice -> 409，不返回 200 revoked
  const origBatch = DB.batch;
  let injected = false;
  DB.batch = async (stmts) => {
    const res = await origBatch(stmts);
    if (!injected) {
      injected = true;
      DB.batch = origBatch;
      await revokeDevice(DB, adminActor, { deviceId: editor.deviceId, nowMs: t0 + 25 });
    }
    return res;
  };
  await assert.rejects(
    () => updateDevicePushSettings(DB, env, editorActor, { enabled: false, prefRev: c1.prefRev }, fixedClock(t0 + 20)),
    (e) => e instanceof DomainError && e.httpStatus === 409
  );
  assert.equal(db.prepare('SELECT state FROM push_subscriptions WHERE device_id = ?').get(editor.deviceId).state, 'revoked');

  // 新 editor 设备：unsubscribe 提交后、回读前真实 revokeDevice -> 409，不返回 200 disabled
  const inv2 = await createDeviceInvite(DB, adminActor, { role: 'editor' });
  const editor2 = await joinDeviceWithInvite(DB, { code: inv2.code, label: '妈妈新手机' });
  const editor2Actor = await authenticateDevice(DB, editor2.token);
  const sub2 = await makeSub('https://web.push.apple.com/v1/revoke-readback-unsub', 32);
  const v2 = await subscribeDevicePush(DB, env, editor2Actor, { subscription: sub2 }, deps(t0 + 30));
  await confirmDevicePush(DB, env, editor2Actor, { challenge: sent[1].challenge, generation: v2.generation }, fixedClock(t0 + 40));

  let injected2 = false;
  DB.batch = async (stmts) => {
    const res = await origBatch(stmts);
    if (!injected2) {
      injected2 = true;
      DB.batch = origBatch;
      await revokeDevice(DB, adminActor, { deviceId: editor2.deviceId, nowMs: t0 + 55 });
    }
    return res;
  };
  await assert.rejects(
    () => unsubscribeDevicePush(DB, editor2Actor, { generation: v2.generation }, fixedClock(t0 + 50)),
    (e) => e instanceof DomainError && e.httpStatus === 409
  );
  assert.equal(db.prepare('SELECT state FROM push_subscriptions WHERE device_id = ?').get(editor2.deviceId).state, 'revoked');
});
