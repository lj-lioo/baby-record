import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asCloudAgendaD1, cloudAgendaD1 } from './support/cloud-agenda-d1.mjs';
import {
  authenticateDevice,
  consumeBootstrapCode,
  createDeviceInvite,
  issueBootstrapCode,
  joinDeviceWithInvite,
  revokeDevice,
} from '../agenda/cloud/auth.mjs';
import {
  confirmDevicePush,
  subscribeDevicePush,
  unsubscribeDevicePush,
  updateDevicePushSettings,
} from '../agenda/cloud/push-subscriptions.mjs';
import { routeCloudAgenda } from '../agenda/cloud/router.mjs';
import { changeReminder, createEvents, deleteEvent, undoAudit, updateEvent } from '../agenda/cloud/repo.mjs';
import {
  GC_RETENTION_MS,
  MAX_SEND_ATTEMPTS,
  runPushScheduler,
} from '../agenda/cloud/push-scheduler.mjs';
import { encodeBase64Url } from '../agenda/cloud/web-push.mjs';

// 仅替代 OAuthProvider 以便加载真实 agenda/worker.mjs 测试 scheduled() 与 sendVerification 注入
class OAuthProvider {
  constructor(options) {
    this.options = options;
  }
  fetch(req, env, ctx) {
    return this.options.defaultHandler.fetch(req, env, ctx);
  }
}
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== '@cloudflare/workers-oauth-provider') return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export ' + OAuthProvider) };
  },
});
const { default: worker } = await import('../agenda/worker.mjs').finally(() => hook.deregister());

const ORIGIN = 'https://lj-lioo.github.io';
const ADMIN_SECRET = 'synthetic-scheduler-admin-secret';
// 2027-01-15 15:00 北京时间 = 2027-01-15T07:00:00.000Z
const T_BASE = Date.UTC(2027, 0, 15, 7, 0, 0);

async function makeVapidMaterial() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    privateJwkJson: JSON.stringify(privateJwk),
    publicKeyB64u: encodeBase64Url(pubRaw),
  };
}

async function makeSub(endpoint = 'https://web.push.apple.com/v1/sub/' + crypto.randomUUID()) {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    endpoint,
    keys: {
      p256dh: encodeBase64Url(pub),
      auth: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    },
  };
}

async function setupEnv(t, envOverrides = {}) {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  const vapid = await makeVapidMaterial();
  const kek = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const env = {
    CLOUD_AGENDA_ENABLED: 'true',
    CLOUD_AGENDA_ADMIN_SECRET: ADMIN_SECRET,
    CLOUD_PUSH_ENABLED: 'true',
    CLOUD_PUSH_SEND: 'true',
    PUSH_SUBSCRIPTION_KEK: kek,
    PUSH_KEY_ID: 'kek-1',
    PUSH_VAPID_ID: 'vapid-1',
    PUSH_VAPID_PRIVATE_JWK: vapid.privateJwkJson,
    PUSH_VAPID_PUBLIC_KEY: vapid.publicKeyB64u,
    PUSH_VAPID_SUBJECT: 'mailto:push@example.com',
    ALLOWED_ORIGINS: ORIGIN,
    AGENDA_DB: DB,
    ...envOverrides,
  };

  const { code } = await issueBootstrapCode(DB, env, { adminSecret: ADMIN_SECRET });
  const admin = await consumeBootstrapCode(DB, { code, spaceName: '测试家', deviceLabel: '爸爸' });
  const adminActor = await authenticateDevice(DB, admin.token);

  const editorInv = await createDeviceInvite(DB, adminActor, { role: 'editor' });
  const editor = await joinDeviceWithInvite(DB, { code: editorInv.code, label: '妈妈' });
  const editorActor = await authenticateDevice(DB, editor.token);

  const viewerInv = await createDeviceInvite(DB, adminActor, { role: 'viewer' });
  const viewer = await joinDeviceWithInvite(DB, { code: viewerInv.code, label: '长辈' });
  const viewerActor = await authenticateDevice(DB, viewer.token);

  async function bindAndConfirm(actor, enabledAtMs) {
    let challenge = null;
    const sub = await makeSub();
    const res = await subscribeDevicePush(
      DB,
      env,
      actor,
      { subscription: sub },
      {
        clock: () => enabledAtMs,
        sendVerification: async (req) => {
          challenge = req.challenge;
        },
      }
    );
    const confirmed = await confirmDevicePush(
      DB,
      env,
      actor,
      { challenge, generation: res.generation },
      { clock: () => enabledAtMs }
    );
    return { sub, generation: confirmed.generation, prefRev: confirmed.prefRev };
  }

  return { db, DB, env, admin, adminActor, editor, editorActor, viewer, viewerActor, bindAndConfirm };
}

async function createSampleEvent(DB, actor, overrides = {}) {
  const res = await createEvents(DB, {
    spaceId: actor.spaceId,
    actorType: 'device',
    actorId: actor.deviceId,
    requestId: 'req_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
    title: overrides.title ?? '取快递',
    date: overrides.date ?? '2027-01-15',
    time: overrides.time ?? '15:00',
    note: overrides.note ?? '不能出现在推送里',
    reminders: overrides.reminders ?? [{ kind: 'preset', preset: 'm0' }],
    slotsEnabled: true, pushPlan: overrides.pushPlan,
    now: overrides.now ?? T_BASE - 3600_000,
  });
  assert.equal(res.ok, true);
  return { eventId: res.eventIds[0], version: res.versions[res.eventIds[0]] };
}

test('阶段 5 仅显式开启醒目标题，普通提醒字段和 1 KiB 预算不变', async (t) => {
  const toml = readFileSync(new URL('../agenda/wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /^CLOUD_PUSH_TITLE_HEADLINE = "true"$/m);
  for (const flag of [undefined, 'false', 'TRUE', 'true']) {
    const { DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
    if (flag !== undefined) env.CLOUD_PUSH_TITLE_HEADLINE = flag;
    await bindAndConfirm(adminActor, T_BASE - 60_000);
    const title = '📦'.repeat(20) + '取'.repeat(20);
    await createSampleEvent(DB, adminActor, { title });
    await createSampleEvent(DB, adminActor, { title: '验血' });
    const sent = [];
    const stats = await runPushScheduler(env, {
      clock: () => T_BASE,
      sendPush: async ({ payload }) => { sent.push(payload); return { kind: 'sent' }; },
    });
    assert.equal(stats.sent, 2);
    for (const payload of sent) {
      assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 1024);
      assert.match(payload.tag, /^ca-[\w-]{22}$/);
      assert.deepEqual(payload, { type: 'cloud_agenda_reminder', title: payload.title,
        body: payload.body, tag: payload.tag, url: './' });
    }
    const expected = flag === 'true'
      ? ['⏰ ' + '📦'.repeat(20) + '取'.repeat(17) + '…', '2027-01-15 15:00（北京时间）']
      : ['家有朝朝', title + ' · 2027-01-15 15:00'];
    assert.deepEqual(sent.map(p => [p.title, p.body]).sort(),
      [expected, ['家有朝朝', '北京时间 15:00 日程提醒（点开查看）']].sort());
  }
});

test('三重门控关闭态与缺失 Secret 零动作', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE - 60_000);
  await createSampleEvent(DB, adminActor);

  for (const overrides of [
    { CLOUD_AGENDA_ENABLED: 'false' },
    { CLOUD_PUSH_ENABLED: 'false' },
    { CLOUD_PUSH_SEND: 'false' },
    { CLOUD_PUSH_SEND: undefined },
  ]) {
    let called = 0;
    const res = await runPushScheduler(
      { ...env, ...overrides },
      {
        clock: () => T_BASE,
        sendPush: async () => {
          called += 1;
          return { kind: 'sent', status: 201 };
        },
      }
    );
    assert.deepEqual(res, { skipped: true, reason: 'disabled' });
    assert.equal(called, 0);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_deliveries').get().n, 0);

  const missingSecret = await runPushScheduler(
    { ...env, PUSH_VAPID_PRIVATE_JWK: '' },
    { clock: () => T_BASE }
  );
  assert.equal(missingSecret.skipped, true);
  assert.equal(missingSecret.reason, 'not_configured');
});

test('剩余 1 秒才到窗口上限，允许一次 TTL=1 的投递', async (t) => {
  const { DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  await createSampleEvent(DB, adminActor);
  let ttl;
  const res = await runPushScheduler(env, {
    clock: () => T_BASE + 599_000,
    fetchImpl: async (_url, init) => {
      ttl = init.headers.TTL;
      return new Response(null, { status: 202 });
    },
  });
  assert.equal(res.sent, 1);
  assert.equal(ttl, '1');
});

for (const scenario of [
  { name: '默认 20×5 页，前一空间 100 条旧 VAPID', old: 100, short: 0 },
  { name: '默认 20×5 页，前 100 条只剩 500ms', old: 0, short: 100 },
  { name: '缩为 1×1 页，旧 VAPID 与不足整秒同时在前', old: 1, short: 1,
    limits: { scanLimit: 1, maxScanPages: 1 } },
]) {
  test('入队 LIMIT 前过滤，首轮发出有效项：' + scenario.name, async (t) => {
    const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
    let current = adminActor;
    if (scenario.old) {
      const { code } = await issueBootstrapCode(DB, env, { adminSecret: ADMIN_SECRET });
      const second = await consumeBootstrapCode(DB, { code, spaceName: '另一空间', deviceLabel: '设备' });
      const other = await authenticateDevice(DB, second.token);
      // 同一触发时刻按 space_id 排序，固定旧密钥空间在前，避免依赖随机 ID。
      const [old, active] = adminActor.spaceId < other.spaceId ? [adminActor, other] : [other, adminActor];
      current = active;
      await bindAndConfirm(old, T_BASE);
      db.prepare("UPDATE push_subscriptions SET vapid_id='old' WHERE space_id=?").run(old.spaceId);
      for (let i = 0; i < scenario.old; i++) {
        await createSampleEvent(DB, old, { title: '旧密钥' + i, time: scenario.short ? '15:01' : '15:00' });
      }
    }
    await bindAndConfirm(current, T_BASE);
    for (let i = 0; i < scenario.short; i++) {
      await createSampleEvent(DB, current, { title: '即将过期' + i });
    }
    const due = await createSampleEvent(DB, current, { title: '本轮有效', time: scenario.short ? '15:01' : '15:00' });
    const now = T_BASE + (scenario.short ? 599_500 : 570_000);
    const ttls = [];
    const opts = {
      ...scenario.limits,
      clock: () => now,
      fetchImpl: async (_url, init) => {
        ttls.push(init.headers.TTL);
        return new Response(null, { status: 201 });
      },
    };
    const first = await runPushScheduler(env, opts);
    assert.deepEqual([first.enqueued, first.claimed, first.sent], [1, 1, 1]);
    assert.deepEqual(db.prepare("SELECT event_id FROM push_deliveries WHERE state='sent'").all()
      .map(row => row.event_id), [due.eventId]);
    const second = await runPushScheduler(env, { ...opts, clock: () => now + 60_000 });
    assert.equal(second.enqueued, 0);
    assert.deepEqual(ttls, [scenario.short ? '60' : '30']);
  });
}

test('缩页跨过最后一整秒时，第二页跳过刚失效的同刻任务', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  for (const title of ['先到甲', '先到乙']) await createSampleEvent(DB, adminActor, { title });
  const valid = await createSampleEvent(DB, adminActor, { title: '下一分钟', time: '15:01' });
  let now = T_BASE + 599_000;
  const prepare = DB.prepare;
  DB.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.includes('INSERT INTO push_deliveries')) return statement;
    return { bind(...args) {
      const bound = statement.bind(...args);
      return { ...bound, all() {
        const page = bound.all();
        now = T_BASE + 599_500;
        return page;
      } };
    } };
  };
  const stats = await runPushScheduler(env, {
    clock: () => now, scanLimit: 1, maxScanPages: 2, sendPush: async () => ({ kind: 'sent' }),
  });
  assert.deepEqual([stats.enqueued, stats.expired, stats.sent], [2, 1, 1]);
  assert.equal(db.prepare("SELECT event_id FROM push_deliveries WHERE state='sent'").get().event_id, valid.eventId);
});

test('窗口左端点不再新建投递，缩页时前排已有投递不挡住翻页', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  const boundary = await createSampleEvent(DB, adminActor);
  for (let i = 0; i < 3; i++) {
    await createSampleEvent(DB, adminActor, { title: '分页' + i, time: '15:01' });
  }
  const ttls = [];
  const opts = {
    clock: () => T_BASE + 600_000, scanLimit: 1, maxScanPages: 2,
    fetchImpl: async (_url, init) => {
      ttls.push(init.headers.TTL);
      return new Response(null, { status: 201 });
    },
  };
  assert.equal((await runPushScheduler(env, opts)).enqueued, 2);
  assert.equal(ttls.length, 2);
  assert.equal((await runPushScheduler(env, opts)).enqueued, 1);
  assert.equal(db.prepare('SELECT 1 FROM push_deliveries WHERE event_id=?').get(boundary.eventId), undefined);
  assert.deepEqual(ttls, ['60', '60', '60']);
  assert.equal((await runPushScheduler(env, opts)).enqueued, 0);
});

test('15:10 两条 15:00 过期任务不能挤掉 15:01 的有效提醒', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  for (const title of ['到点甲', '到点乙']) await createSampleEvent(DB, adminActor, { title });
  // 模拟前一轮已入队、但尚未领取的积压。过期任务本轮不会再新建。
  db.exec(`INSERT INTO push_deliveries
    (space_id,event_id,trigger_at,device_id,event_revision,generation,state,next_at,updated_at)
    SELECT e.space_id,e.event_id,e.push_at,ps.device_id,e.revision,ps.generation,'pending',e.push_at,e.push_at
    FROM events e JOIN push_subscriptions ps ON ps.space_id=e.space_id`);
  await createSampleEvent(DB, adminActor, { title: '仍有一分钟', time: '15:01' });
  const sent = [];
  for (const minutes of [10, 11]) {
    await runPushScheduler(env, {
      clock: () => T_BASE + minutes * 60_000,
      recoverLimit: 1, // 一轮只能清一条，不能依赖清完才过滤。
      sendPush: async ({ ttlSeconds }) => { sent.push([minutes, ttlSeconds]); return { kind: 'sent' }; },
    });
  }
  assert.deepEqual(sent, [[10, 60]]);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM push_deliveries
    WHERE state='failed' AND error_code='window_expired' AND attempts=0`).get().n, 2);
});

test('旧 VAPID 的两条重试不占用 LIMIT，分批收尾且不误停订阅', async (t) => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  for (const title of ['重排甲', '重排乙']) await createSampleEvent(DB, adminActor, { title });
  const initial = await runPushScheduler(env, {
    clock: () => T_BASE, randomFn: () => 0, sendPush: async () => ({ kind: 'retry' }),
  });
  assert.equal(initial.retried, 2);
  db.exec("UPDATE push_subscriptions SET vapid_id='old'");
  await bindAndConfirm(editorActor, T_BASE + 60_000);
  await createSampleEvent(DB, adminActor, { title: '新代可投', time: '15:02' });
  const sent = [];
  for (const minutes of [2, 3, 4]) {
    await runPushScheduler(env, {
      clock: () => T_BASE + minutes * 60_000, recoverLimit: 1,
      sendPush: async () => { sent.push(minutes); return { kind: 'sent' }; },
    });
  }
  assert.deepEqual(sent, [2]);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM push_deliveries
    WHERE state='failed' AND error_code='vapid_mismatch'`).get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_deliveries WHERE device_id=?').get(adminActor.deviceId).n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM push_subscriptions WHERE state='active'").get().n, 2);
});

// 在底层语句实际提交后拦截回执，模拟 D1 延迟和不同适配器的返回结构。
function interceptRun(DB, intercept) {
  const prepare = DB.prepare;
  DB.prepare = (sql) => {
    const statement = prepare(sql);
    return { bind(...args) {
      const bound = statement.bind(...args);
      return { ...bound, run: () => intercept(sql, bound.run()) };
    } };
  };
}

test('出网标记提交后才失租或只剩不足一秒，慢调用绝不发请求', async (t) => {
  for (const mode of ['recovered', 'lease', 'ttl']) {
    await t.test(mode, async (st) => {
      const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(st);
      await bindAndConfirm(adminActor, T_BASE);
      await createSampleEvent(DB, adminActor);
      let now = T_BASE + (mode === 'ttl' ? 598_000 : 0);
      let calls = 0;
      const opts = {
        clock: () => now,
        fetchImpl: async () => { calls++; return new Response(null, { status: 201 }); },
      };
      const batch = DB.batch;
      DB.batch = async statements => {
        const result = batch(statements);
        if (statements.length === 2 && db.prepare("SELECT 1 FROM push_deliveries WHERE state='sending' AND dispatch_at IS NOT NULL").get()) {
          assert.equal(result[0].meta.changes, 1);
          now += mode === 'ttl' ? 1 : 1001;
          if (mode === 'recovered') assert.equal((await runPushScheduler(env, opts)).unknownMarked, 1);
        }
        return result;
      };
      const stats = await runPushScheduler(env, {
        ...opts, beforeDispatch: () => { now += mode === 'ttl' ? 1000 : 89_999; },
      });
      assert.equal(calls, 0);
      assert.equal(stats.dispatched, 0);
      const row = db.prepare('SELECT * FROM push_deliveries').get();
      assert.equal(row.state, 'failed');
      assert.equal(row.claim_id, null);
      assert.equal(row.lease_until, null);
      assert.equal(row.error_code, { recovered: 'dispatch_unknown', lease: 'lease_expired', ttl: 'window_expired' }[mode]);
      assert.equal(db.prepare('SELECT failures FROM push_subscriptions').get().failures, 0);
    });
  }
});

test('仅有顶层 changes 的适配器可领取、标记出网并完成回写', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  await createSampleEvent(DB, adminActor);
  interceptRun(DB, (_sql, result) => ({ results: result.results, changes: result.meta.changes }));
  const stats = await runPushScheduler(env, {
    clock: () => T_BASE, sendPush: async () => ({ kind: 'sent' }),
  });
  assert.deepEqual([stats.claimed, stats.dispatched, stats.sent], [1, 1, 1]);
  assert.equal(db.prepare('SELECT state FROM push_deliveries').get().state, 'sent');
});

test('加密后复查租约、代次、角色、空间和偏好，未通过时不提交出网', async (t) => {
  for (const sql of [
    "UPDATE push_deliveries SET lease_until = 1",
    "UPDATE push_subscriptions SET generation = 'replacement'",
    "UPDATE push_subscriptions SET pref_rev = pref_rev + 1",
    "UPDATE devices SET role = 'viewer' WHERE role = 'editor'",
    "UPDATE spaces SET status = 'disabled'",
  ]) {
    const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t);
    await bindAndConfirm(editorActor, T_BASE);
    await createSampleEvent(DB, adminActor);
    let requests = 0;
    const stats = await runPushScheduler(env, {
      clock: () => T_BASE,
      beforeDispatch: () => db.exec(sql),
      fetchImpl: async () => { requests++; return new Response(null, { status: 201 }); },
    });
    assert.equal(requests, 0);
    assert.equal(stats.aborted, 1);
    assert.deepEqual({ ...db.prepare('SELECT state, attempts, claim_id, lease_until FROM push_deliveries').get() },
      { state: 'skipped', attempts: 0, claim_id: null, lease_until: null });
  }
});

test('迟到的 404 回执不能停用重订阅的新代', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  const old = await bindAndConfirm(adminActor, T_BASE);
  await createSampleEvent(DB, adminActor);
  let replacement;
  await runPushScheduler(env, {
    clock: () => T_BASE,
    fetchImpl: async () => {
      await unsubscribeDevicePush(DB, adminActor, { generation: old.generation }, { clock: () => T_BASE });
      replacement = await bindAndConfirm(adminActor, T_BASE + 1);
      return new Response(null, { status: 404 });
    },
  });
  const row = db.prepare('SELECT * FROM push_subscriptions').get();
  assert.notEqual(row.generation, old.generation);
  assert.equal(row.generation, replacement.generation);
  assert.equal(row.state, 'active');
  assert.ok(row.sub_box);
  assert.equal(row.failures, 0);
});

test('410 回写故障整批回滚，失租后标结果不明，不再请求服务', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  await createSampleEvent(DB, adminActor);
  db.exec(`CREATE TEMP TRIGGER inject_failure BEFORE UPDATE ON push_deliveries
    WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
  let requests = 0;
  const fetchImpl = async () => { requests++; return new Response(null, { status: 410 }); };
  await assert.rejects(runPushScheduler(env, { clock: () => T_BASE, fetchImpl }), /test rollback/);
  db.exec('DROP TRIGGER inject_failure');
  assert.equal(db.prepare('SELECT state FROM push_subscriptions').get().state, 'active');
  assert.equal(db.prepare('SELECT state FROM push_deliveries').get().state, 'sending');
  const result = await runPushScheduler(env, { clock: () => T_BASE + 90_000, fetchImpl });
  assert.equal(result.unknownMarked, 1);
  assert.equal(requests, 1);
});

test('10 分钟窗口边界、enabled_at 不追旧、INSERT 幂等、隐私载荷与预算限流', async (t) => {
  const { db, DB, env, adminActor, editorActor, viewerActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE - 60_000);
  await bindAndConfirm(editorActor, T_BASE + 1); // 触发后才开启，不追旧
  // viewer 不可能通过 subscribeDevicePush 绑定，验证 SQL 索引计划
  const plan = (sql) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail).join(' | ');
  assert.match(
    plan("SELECT space_id, event_id, revision, push_at FROM events WHERE status='active' AND deleted_at IS NULL AND push_at BETWEEN 100 AND 200 ORDER BY push_at, space_id, event_id LIMIT 20"),
    /ix_event_due/
  );
  assert.match(plan("SELECT space_id FROM push_deliveries WHERE state='pending' AND next_at <= 100 ORDER BY next_at LIMIT 8"), /ix_retry/);
  assert.match(plan("SELECT space_id FROM push_deliveries WHERE state='sending' AND lease_until <= 100 ORDER BY lease_until LIMIT 20"), /ix_lease/);
  assert.match(plan("DELETE FROM push_deliveries WHERE rowid IN (SELECT rowid FROM push_deliveries WHERE state IN ('sent','failed','skipped') AND updated_at < 100 ORDER BY updated_at LIMIT 20)"), /ix_gc/);

  const ev = await createSampleEvent(DB, adminActor, { title: '取快递', note: '敏感备注不能泄漏' });
  const evSensitive = await createSampleEvent(DB, adminActor, {
    title: '宝宝发烧复诊 https://evil.example',
    time: '15:00',
  });
  const evPast = await createSampleEvent(DB, adminActor, {
    title: '已过窗口',
    time: '14:49', // 15:00 - 11min
  });
  const evThird = await createSampleEvent(DB, adminActor, {
    title: '第三条超出单轮预算',
    time: '15:00',
  });

  // 提前 1ms 不入队、不发送
  const early = await runPushScheduler(env, {
    clock: () => T_BASE - 1,
    sendPush: async () => {
      throw new Error('不应提前发送');
    },
  });
  assert.equal(early.enqueued, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ?').get(ev.eventId).n, 0);

  // 在 T_BASE（15:00）：admin 入队 3 条（ev, evSensitive, evThird），evPast 超窗不入队，editor 不追旧
  // 单轮默认预算 maxPerTick = 2，因此只发 2 条！
  const sentPayloads = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const tick1 = await runPushScheduler(env, {
    clock: () => T_BASE,
    sendPush: async (input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      sentPayloads.push(input.payload);
      inFlight -= 1;
      return { kind: 'sent', status: 201 };
    },
  });
  assert.equal(tick1.skipped, false);
  assert.equal(tick1.enqueued, 3);
  assert.equal(tick1.sent, 2);
  assert.ok(maxInFlight <= 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ?').get(evPast.eventId).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE device_id = ?').get(editorActor.deviceId).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE device_id = ?').get(viewerActor.deviceId).n, 0);

  // 载荷隐私核验：无 event_id、无 note、无令牌、敏感标题回退兜底
  for (const p of sentPayloads) {
    assert.deepEqual(Object.keys(p).sort(), ['body', 'tag', 'title', 'type', 'url']);
    assert.equal(p.type, 'cloud_agenda_reminder');
    assert.equal(p.url, './');
    assert.match(p.tag, /^ca-[A-Za-z0-9_-]{22}$/);
    const serialized = JSON.stringify(p);
    assert.ok(!serialized.includes(ev.eventId));
    assert.ok(!serialized.includes(evSensitive.eventId));
    assert.ok(!serialized.includes('敏感备注'));
    assert.ok(!serialized.includes('发烧'));
    assert.ok(!serialized.includes('evil.example'));
  }

  // 第二轮发完剩余第 3 条，且重复扫描幂等（不重复入队）
  const tick2 = await runPushScheduler(env, {
    clock: () => T_BASE + 1000,
    sendPush: async (input) => {
      sentPayloads.push(input.payload);
      return { kind: 'sent', status: 201 };
    },
  });
  assert.equal(tick2.enqueued, 0);
  assert.equal(tick2.sent, 1);
  assert.ok(sentPayloads.some((p) => p.body === '取快递 · 2027-01-15 15:00'));
  assert.ok(sentPayloads.some((p) => p.body === '第三条超出单轮预算 · 2027-01-15 15:00'));
  assert.ok(sentPayloads.some((p) => p.body === '北京时间 15:00 日程提醒（点开查看）'));

  // 确认订阅 last_success_at / failures 已更新
  const subRow = db
    .prepare('SELECT failures, last_success_at, last_error FROM push_subscriptions WHERE space_id = ? AND device_id = ?')
    .get(adminActor.spaceId, adminActor.deviceId);
  assert.equal(subRow.failures, 0);
  assert.equal(subRow.last_error, null);
  assert.equal(subRow.last_success_at, T_BASE + 1000);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ? AND state = ?').get(evThird.eventId, 'sent').n === 1);
});

test('并发领取单胜 + 纯改标题刷新 revision + D1 BLOB 普通数组兼容', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE - 60_000);
  const ev = await createSampleEvent(DB, adminActor, { title: '旧标题' });

  // 把 sub_box 替换为普通 number[]，模拟 Cloudflare D1 BLOB 返回格式
  const rawBox = db
    .prepare('SELECT sub_box FROM push_subscriptions WHERE space_id = ? AND device_id = ?')
    .get(adminActor.spaceId, adminActor.deviceId).sub_box;
  const origPrepare = DB.prepare.bind(DB);
  const arrayBlobDb = {
    prepare(sql) {
      const p = origPrepare(sql);
      return {
        bind(...args) {
          const b = p.bind(...args);
          return {
            async first() {
              const row = await b.first();
              if (row && row.sub_box instanceof Uint8Array) {
                return { ...row, sub_box: Array.from(rawBox) };
              }
              return row;
            },
            all: () => b.all(),
            run: () => b.run(),
          };
        },
      };
    },
    batch: (stmts) => DB.batch(stmts),
  };
  const testEnv = { ...env, AGENDA_DB: arrayBlobDb };

  // 走完整的解密、加密、JWT 签名和模拟 HTTP 路径。
  let requests = 0;
  const first = await runPushScheduler(testEnv, {
    clock: () => T_BASE,
    fetchImpl: async () => {
      requests++;
      return new Response(null, { status: 201 });
    },
  });
  assert.equal(first.sent, 1);
  assert.equal(requests, 1);
  assert.equal(db.prepare('SELECT state FROM push_deliveries WHERE event_id=?').get(ev.eventId).state, 'sent');

  // 另建事件：手动先插入 pending(rev=1)，再改标题到 rev=2，然后运行 scheduler 刷新 revision 并发送新标题
  const ev2 = await createSampleEvent(DB, adminActor, { title: '改前标题' });
  const subGen = db
    .prepare('SELECT generation FROM push_subscriptions WHERE space_id = ? AND device_id = ?')
    .get(adminActor.spaceId, adminActor.deviceId).generation;
  db.prepare(
    `INSERT INTO push_deliveries (space_id, event_id, trigger_at, device_id, event_revision, generation, state, attempts, next_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, 'pending', 0, ?, ?)`
  ).run(adminActor.spaceId, ev2.eventId, T_BASE, adminActor.deviceId, subGen, T_BASE, T_BASE);
  await updateEvent(DB, {
    spaceId: adminActor.spaceId,
    actorType: 'device',
    actorId: adminActor.deviceId,
    requestId: 'upd_title_1',
    eventId: ev2.eventId,
    expectedVersion: ev2.version,
    title: '改后标题',
    date: '2027-01-15',
    time: '15:00',
    reminders: [{ kind: 'preset', preset: 'm0' }],
    now: T_BASE,
  });

  // 两个独立 SQLite 连接均读到同一候选后，同时尝试条件 UPDATE。
  const dir = mkdtempSync(join(tmpdir(), 'agenda-push-'));
  const path = join(dir, 'race.db');
  const connections = [];
  t.after(() => {
    for (const conn of connections) conn.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await backup(db, path);
  const ready = Promise.withResolvers();
  let readers = 0;
  const bodies = [];
  const results = await Promise.all([0, 1].map(async () => {
    const conn = new DatabaseSync(path);
    connections.push(conn);
    const adapter = asCloudAgendaD1(conn);
    const batch = adapter.batch;
    adapter.batch = async statements => {
      const snapshot = batch(statements);
      if (statements.length === 3 && snapshot[2].results?.length) {
        if (++readers === 2) ready.resolve();
        await ready.promise;
      }
      return snapshot;
    };
    return runPushScheduler({ ...env, AGENDA_DB: adapter }, {
      clock: () => T_BASE,
      sendPush: async (input) => {
        bodies.push(input.payload.body);
        return { kind: 'sent', status: 201 };
      },
    });
  }));
  assert.equal(readers, 2);
  assert.equal(results[0].claimed + results[1].claimed, 1);
  assert.equal(results[0].refreshed + results[1].refreshed, 1);
  assert.deepEqual(bodies, ['改后标题 · 2027-01-15 15:00']);
});

test('失租恢复（未出网重领 vs 已出网标 dispatch_unknown 宁漏不重 vs 超窗）', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  const { generation } = await bindAndConfirm(adminActor, T_BASE - 600_000);
  const evRecover = await createSampleEvent(DB, adminActor, { title: '未出网回收' });
  const evUnknown = await createSampleEvent(DB, adminActor, { title: '已出网不明' });
  const evExpired = await createSampleEvent(DB, adminActor, { title: '失租已超窗', time: '14:40' });

  const ins = db.prepare(
    `INSERT INTO push_deliveries (space_id, event_id, trigger_at, device_id, event_revision, generation, state, attempts, next_at, claim_id, lease_until, dispatch_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, 'sending', ?, ?, ?, ?, ?, ?)`
  );
  ins.run(adminActor.spaceId, evRecover.eventId, T_BASE, adminActor.deviceId, generation, 0, T_BASE, 'clm_a', T_BASE - 1, null, T_BASE - 90_000);
  ins.run(adminActor.spaceId, evUnknown.eventId, T_BASE, adminActor.deviceId, generation, 1, T_BASE, 'clm_b', T_BASE - 1, T_BASE - 80_000, T_BASE - 80_000);
  ins.run(adminActor.spaceId, evExpired.eventId, T_BASE - 20 * 60_000, adminActor.deviceId, generation, 0, T_BASE - 20 * 60_000, 'clm_c', T_BASE - 1, null, T_BASE - 90_000);

  const sentBodies = [];
  const res = await runPushScheduler(env, {
    clock: () => T_BASE,
    sendPush: async (input) => {
      sentBodies.push(input.payload.body);
      return { kind: 'sent', status: 201 };
    },
  });
  assert.equal(res.recovered, 1);
  assert.equal(res.unknownMarked, 1);
  assert.equal(res.expired, 1);
  assert.deepEqual(sentBodies, ['未出网回收 · 2027-01-15 15:00']);

  const unknownRow = db.prepare('SELECT state, error_code, claim_id FROM push_deliveries WHERE event_id = ?').get(evUnknown.eventId);
  assert.equal(unknownRow.state, 'failed');
  assert.equal(unknownRow.error_code, 'dispatch_unknown');
  assert.equal(unknownRow.claim_id, null);

  const expRow = db.prepare('SELECT state, error_code FROM push_deliveries WHERE event_id = ?').get(evExpired.eventId);
  assert.equal(expRow.state, 'failed');
  assert.equal(expRow.error_code, 'window_expired');
});

test('出网前二次检查拦截：改期 / 完成 / 删除 / 改标题 / 关开关 / 撤权', async (t) => {
  const cases = ['reschedule', 'complete', 'delete', 'edit_title', 'disable', 'revoke'];
  for (const kind of cases) {
    await t.test(kind, async (st) => {
      const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(st);
      const targetActor = kind === 'revoke' ? editorActor : adminActor;
      const bound = await bindAndConfirm(targetActor, T_BASE - 60_000);
      const ev = await createSampleEvent(DB, adminActor, { title: '测试拦截' });

      let sent = 0;
      const res = await runPushScheduler(env, {
        clock: () => T_BASE,
        beforeDispatch: async () => {
          if (kind === 'reschedule') {
            await updateEvent(DB, {
              spaceId: adminActor.spaceId, actorType: 'device', actorId: adminActor.deviceId,
              requestId: 'r_' + kind, eventId: ev.eventId, expectedVersion: ev.version,
              title: '测试拦截', date: '2027-01-15', time: '16:00', now: T_BASE,
            });
          } else if (kind === 'complete') {
            await updateEvent(DB, {
              spaceId: adminActor.spaceId, actorType: 'device', actorId: adminActor.deviceId,
              requestId: 'r_' + kind, eventId: ev.eventId, expectedVersion: ev.version,
              title: '测试拦截', date: '2027-01-15', time: '15:00', status: 'done', now: T_BASE,
            });
          } else if (kind === 'delete') {
            await deleteEvent(DB, {
              spaceId: adminActor.spaceId, actorType: 'device', actorId: adminActor.deviceId,
              requestId: 'r_' + kind, eventId: ev.eventId, expectedVersion: ev.version, now: T_BASE,
            });
          } else if (kind === 'edit_title') {
            await updateEvent(DB, {
              spaceId: adminActor.spaceId, actorType: 'device', actorId: adminActor.deviceId,
              requestId: 'r_' + kind, eventId: ev.eventId, expectedVersion: ev.version,
              title: '并发改标题', date: '2027-01-15', time: '15:00',
              reminders: [{ kind: 'preset', preset: 'm0' }], now: T_BASE,
            });
          } else if (kind === 'disable') {
            await updateDevicePushSettings(
              DB, env, targetActor,
              { enabled: false, prefRev: bound.prefRev },
              { clock: () => T_BASE }
            );
          } else if (kind === 'revoke') {
            st.mock.method(Date, 'now', () => T_BASE);
            await revokeDevice(DB, adminActor, { deviceId: editorActor.deviceId });
          }
        },
        sendPush: async () => {
          sent += 1;
          return { kind: 'sent', status: 201 };
        },
      });
      assert.equal(sent, 0, `${kind} 场景绝不能出网`);
      assert.equal(res.aborted, 1);
      const row = db
        .prepare('SELECT state, dispatch_at, claim_id FROM push_deliveries WHERE event_id = ? AND device_id = ?')
        .get(ev.eventId, targetActor.deviceId);
      assert.equal(row.state, 'skipped');
      assert.equal(row.dispatch_at, null);
      assert.equal(row.claim_id, null);
    });
  }
});

test('404/410 死订阅原子清理（含 ix_device_open 且不误伤新代）与 401/400 不误删订阅', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  const { generation } = await bindAndConfirm(adminActor, T_BASE - 60_000);
  const ev1 = await createSampleEvent(DB, adminActor, { title: '触发410', time: '15:00' });
  const ev2 = await createSampleEvent(DB, adminActor, { title: '同代待作废', time: '15:01' });

  const plans = [];
  const prepare = DB.prepare;
  DB.prepare = sql => {
    if (sql.includes('INDEXED BY ix_device_open')) {
      plans.push(...db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail));
    }
    return prepare(sql);
  };
  // 触发 410：maxPerTick=1 保证 ev1 先出网触发 410，ev2 留 pending 态验证 ix_device_open 级联作废
  const goneRes = await runPushScheduler(env, {
    clock: () => T_BASE + 60_000,
    maxPerTick: 1,
    fetchImpl: async () => new Response(null, { status: 410 }),
  });
  assert.match(plans.join(' '), /SEARCH push_deliveries USING INDEX ix_device_open/);
  assert.equal(goneRes.gone, 1);
  assert.equal(goneRes.failed, 1);
  const subAfterGone = db
    .prepare('SELECT state, enabled, endpoint_hash, sub_box, challenge_hash, generation, last_error FROM push_subscriptions WHERE space_id = ? AND device_id = ?')
    .get(adminActor.spaceId, adminActor.deviceId);
  assert.equal(subAfterGone.state, 'expired');
  assert.equal(subAfterGone.enabled, 0);
  assert.equal(subAfterGone.endpoint_hash, null);
  assert.equal(subAfterGone.sub_box, null);
  assert.equal(subAfterGone.challenge_hash, null);
  assert.equal(subAfterGone.generation, generation);
  assert.equal(subAfterGone.last_error, 'endpoint_gone');

  const d1 = db.prepare('SELECT state, error_code FROM push_deliveries WHERE event_id = ?').get(ev1.eventId);
  const d2 = db.prepare('SELECT state, error_code FROM push_deliveries WHERE event_id = ?').get(ev2.eventId);
  assert.equal(d1.state, 'failed');
  assert.equal(d1.error_code, 'endpoint_gone');
  assert.equal(d2.state, 'skipped');
  assert.equal(d2.error_code, 'endpoint_gone');

  // 重新绑定新代，验证 401/403/400/413 不误删订阅
  const bound2 = await bindAndConfirm(adminActor, T_BASE + 1000);
  for (const errResult of [
    { kind: 'auth_error', status: 401, errorCode: 'vapid_unauthorized' },
    { kind: 'auth_error', status: 403, errorCode: 'vapid_forbidden' },
    { kind: 'bad_request', status: 400, errorCode: 'push_bad_request' },
    { kind: 'bad_request', status: 413, errorCode: 'push_payload_too_large' },
  ]) {
    const evErr = await createSampleEvent(DB, adminActor, { title: '配置错误不删订' + errResult.status, time: '15:01' });
    await runPushScheduler(env, {
      clock: () => T_BASE + 60_000,
      fetchImpl: async () => new Response(null, { status: errResult.status }),
    });
    const subStillActive = db
      .prepare('SELECT state, enabled, generation, last_error FROM push_subscriptions WHERE space_id = ? AND device_id = ?')
      .get(adminActor.spaceId, adminActor.deviceId);
    assert.equal(subStillActive.state, 'active');
    assert.equal(subStillActive.enabled, 1);
    assert.equal(subStillActive.generation, bound2.generation);
    assert.equal(subStillActive.last_error, errResult.errorCode);
    const deliv = db.prepare('SELECT state, error_code FROM push_deliveries WHERE event_id = ?').get(evErr.eventId);
    assert.equal(deliv.state, 'failed');
    assert.equal(deliv.error_code, errResult.errorCode);
  }
});

test('503 非法负数退避，507 按 HTTP 日期重排，520 巨大秒数超窗终止', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  await createSampleEvent(DB, adminActor);
  const row = () => db.prepare('SELECT state, next_at, attempts, error_code FROM push_deliveries').get();
  const tick = (offset, status, retryAfter) => runPushScheduler(env, {
    clock: () => T_BASE + offset, randomFn: () => 0,
    fetchImpl: async () => new Response(null, { status, headers: { 'Retry-After': retryAfter } }),
  });
  assert.equal((await tick(0, 503, '-45')).retried, 1);
  assert.equal(row().next_at, T_BASE + 60_000);
  assert.equal((await tick(60_000, 507, new Date(T_BASE + 200_000).toUTCString())).retried, 1);
  assert.equal(row().next_at, T_BASE + 200_000);
  assert.equal((await tick(200_000, 520, '9'.repeat(500))).expired, 1);
  assert.equal(row().state, 'failed');
  assert.equal(row().attempts, 3);
  assert.equal(row().error_code, 'window_expired');
});

test('429 Retry-After 与 1/2/4 分钟退避、最大 4 次尝试及超窗放弃', async (t) => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE - 60_000);
  const ev = await createSampleEvent(DB, adminActor, { title: '重试事件' });

  // 第 1 次：429 无 Retry-After -> 1 分钟退避
  const r1 = await runPushScheduler(env, {
    clock: () => T_BASE,
    randomFn: () => 0,
    sendPush: async () => ({ kind: 'retry', status: 429, errorCode: 'rate_limited', retryAfter: null }),
  });
  assert.equal(r1.retried, 1);
  let row = db.prepare('SELECT state, attempts, next_at, dispatch_at, claim_id FROM push_deliveries WHERE event_id = ?').get(ev.eventId);
  assert.equal(row.state, 'pending');
  assert.equal(row.attempts, 1);
  assert.equal(row.next_at, T_BASE + 60_000);
  assert.equal(row.dispatch_at, null);
  assert.equal(row.claim_id, null);

  // 第 2 次：503 Retry-After=150s（晚于 2min 退避）-> 取 150s
  const r2 = await runPushScheduler(env, {
    clock: () => T_BASE + 60_000,
    randomFn: () => 0,
    sendPush: async () => ({ kind: 'retry', status: 503, errorCode: 'push_service_503', retryAfter: '150' }),
  });
  assert.equal(r2.retried, 1);
  row = db.prepare('SELECT state, attempts, next_at FROM push_deliveries WHERE event_id = ?').get(ev.eventId);
  assert.equal(row.attempts, 2);
  assert.equal(row.next_at, T_BASE + 210_000);

  // 第 3 次：429 -> 4 分钟退避（210s + 240s = 450s ≤ 600s 仍在窗口内）
  const r3 = await runPushScheduler(env, {
    clock: () => T_BASE + 210_000,
    randomFn: () => 0,
    sendPush: async () => ({ kind: 'retry', status: 429, errorCode: 'rate_limited', retryAfter: null }),
  });
  assert.equal(r3.retried, 1);
  row = db.prepare('SELECT state, attempts, next_at FROM push_deliveries WHERE event_id = ?').get(ev.eventId);
  assert.equal(row.attempts, 3);
  assert.equal(row.next_at, T_BASE + 450_000);

  // 第 4 次：达到 MAX_SEND_ATTEMPTS = 4，直接 failed，不再重排
  const r4 = await runPushScheduler(env, {
    clock: () => T_BASE + 450_000,
    randomFn: () => 0,
    sendPush: async () => ({ kind: 'retry', status: 429, errorCode: 'rate_limited', retryAfter: null }),
  });
  assert.equal(r4.failed, 1);
  row = db.prepare('SELECT state, attempts, error_code FROM push_deliveries WHERE event_id = ?').get(ev.eventId);
  assert.equal(row.state, 'failed');
  assert.equal(row.attempts, MAX_SEND_ATTEMPTS);
  assert.equal(row.error_code, 'rate_limited');

  // 另建事件验证超窗放弃（window_expired）
  const evLate = await createSampleEvent(DB, adminActor, { title: '超窗放弃' });
  const rLate = await runPushScheduler(env, {
    clock: () => T_BASE + 9 * 60_000 + 30_000,
    randomFn: () => 0,
    sendPush: async () => ({ kind: 'retry', status: 429, errorCode: 'rate_limited', retryAfter: null }),
  });
  assert.equal(rLate.failed, 1);
  assert.equal(rLate.expired, 1);
  const lateRow = db.prepare('SELECT state, error_code FROM push_deliveries WHERE event_id = ?').get(evLate.eventId);
  assert.equal(lateRow.state, 'failed');
  assert.equal(lateRow.error_code, 'window_expired');
});

test('7 天轻量 GC（LIMIT 20）+ worker.scheduled() 与 sendVerification 端到端打通', async (t) => {
  const { db, DB, env, admin, adminActor } = await setupEnv(t, { CLOUD_PUSH_TITLE_HEADLINE: 'true' });

  // 准备旧终态记录（25 条，验证单轮最多清理 20 条）与 1 条近期终态记录
  const sub = await makeSub();
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    return new Response(null, { status: 201 });
  });
  t.mock.method(Date, 'now', () => T_BASE);

  // 通过真实 worker.fetch 调用 /v1/cloud-agenda/push/subscribe（验证 sendVerification 自动注入）
  const subRes = await worker.fetch(
    new Request('https://agenda.example/v1/cloud-agenda/push/subscribe', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Authorization: 'Bearer ' + admin.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ subscription: sub }),
    }),
    env,
    {}
  );
  assert.equal(subRes.status, 200);
  const subBody = await subRes.json();
  assert.equal(subBody.state, 'verifying');
  assert.equal(fetchCalls, 1, 'subscribe 应经由真实 WebCrypto 发送器发送可见确认推送');

  // 关闭 CLOUD_PUSH_SEND 时，worker.fetch 不注入 sendVerification，subscribe 返回 503
  const noSendRes = await worker.fetch(
    new Request('https://agenda.example/v1/cloud-agenda/push/subscribe', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Authorization: 'Bearer ' + admin.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ subscription: await makeSub() }),
    }),
    { ...env, CLOUD_PUSH_SEND: 'false' },
    {}
  );
  assert.equal(noSendRes.status, 503);

  // 退订后再重绑激活，测试 worker.scheduled()
  await unsubscribeDevicePush(DB, adminActor, { generation: subBody.generation }, { clock: () => T_BASE });
  let challenge = null;
  const sub2 = await makeSub();
  const s2 = await subscribeDevicePush(
    DB, env, adminActor, { subscription: sub2 },
    { clock: () => T_BASE - 60_000, sendVerification: async (req) => { challenge = req.challenge; } }
  );
  const conf = await confirmDevicePush(DB, env, adminActor, { challenge, generation: s2.generation }, { clock: () => T_BASE - 60_000 });

  // 插入 25 条超过 7 天的终态投递 + 1 条 1 天前的终态投递
  const oldTs = T_BASE - GC_RETENTION_MS - 1000;
  for (let i = 0; i < 25; i++) {
    const e = await createSampleEvent(DB, adminActor, { title: '旧记录' + i, time: '10:00' });
    db.prepare(
      `INSERT INTO push_deliveries (space_id, event_id, trigger_at, device_id, event_revision, generation, state, attempts, next_at, sent_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, 'sent', 1, ?, ?, ?)`
    ).run(adminActor.spaceId, e.eventId, oldTs, adminActor.deviceId, conf.generation, oldTs, oldTs, oldTs);
  }
  const recentEv = await createSampleEvent(DB, adminActor, { title: '近期记录', time: '11:00' });
  db.prepare(
    `INSERT INTO push_deliveries (space_id, event_id, trigger_at, device_id, event_revision, generation, state, attempts, next_at, sent_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, 'sent', 1, ?, ?, ?)`
  ).run(adminActor.spaceId, recentEv.eventId, T_BASE - 86400_000, adminActor.deviceId, conf.generation, T_BASE - 86400_000, T_BASE - 86400_000, T_BASE - 86400_000);

  // 到点事件，由真实 worker.scheduled() 触发
  const dueEv = await createSampleEvent(DB, adminActor, { title: '准点提醒' });
  const waited = [];
  await worker.scheduled(
    { scheduledTime: T_BASE },
    env,
    { waitUntil: (p) => waited.push(p) }
  );
  assert.equal(waited.length, 1);
  await Promise.all(waited);

  assert.equal(fetchCalls, 2);
  assert.equal(db.prepare('SELECT state FROM push_deliveries WHERE event_id = ?').get(dueEv.eventId).state, 'sent');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE updated_at = ?').get(oldTs).n, 5, '单轮 GC 应最多删 20 条');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ?').get(recentEv.eventId).n, 1, '近期终态记录不得被误删');
});

const slotEnv = {
  CLOUD_PUSH_SLOTS_SEND: 'true', CLOUD_PUSH_SLOTS_ENABLED: 'true', CLOUD_PUSH_SLOTS_SEND_FROM: String(T_BASE),
};
const slotEvent = { pushPlan: { mode: 'slots', follow: 'follow10_30' } };
const tickAt = (env, now, opts = {}) => runPushScheduler(env, {
  clock: () => now, randomFn: () => 0, sendPush: async () => ({ kind: 'sent' }), ...opts,
});
const mutationFor = (actor, eventId, expectedVersion = 1) => ({
  spaceId: actor.spaceId, actorType: 'device', actorId: actor.deviceId, eventId, expectedVersion,
  requestId: crypto.randomUUID(), now: T_BASE,
});

test('PR-2 同刻改期 15:00 m0 → 15:30 m30，旧 503 回执不得重排，改回也不复活', async t => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  const { eventId } = await createSampleEvent(DB, adminActor);
  const edit = (version, time, preset) => updateEvent(DB, { ...mutationFor(adminActor, eventId, version),
    title: '取快递', date: '2027-01-15', time, reminders: [{ kind: 'preset', preset }] });
  let changed;
  const result = await tickAt(env, T_BASE, { sendPush: undefined, fetchImpl: async () => {
    changed = await edit(1, '15:30', 'm30');
    return new Response(null, { status: 503 });
  } });
  assert.equal(changed.ok, true);
  assert.equal(db.prepare('SELECT push_at FROM events').get().push_at, T_BASE);
  assert.equal(result.aborted, 1);
  assert.deepEqual(Object.values(db.prepare('SELECT state,claim_id,lease_until,event_revision,error_code FROM push_deliveries').get()),
    ['skipped', null, null, 1, 'retry_invalidated']);
  assert.equal((await edit(2, '15:00', 'm0')).ok, true);
  assert.equal((await tickAt(env, T_BASE + 60000)).dispatched, 0);
});

test('双机同刻合并、共享第六轮、改期撤销和换代不清零，槽及投递分批 GC 命中索引', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  const first = await bindAndConfirm(adminActor, T_BASE);
  await bindAndConfirm(editorActor, T_BASE);
  const { eventId } = await createSampleEvent(DB, adminActor, { ...slotEvent,
    reminders: [1, 2].map(() => ({ kind: 'preset', preset: 'm0' })) });
  db.exec("UPDATE events SET push_used_json='[1,2,3,4,5]'");
  const plans = [];
  const prepare = DB.prepare;
  DB.prepare = sql => {
    if (/INSERT INTO push_deliveries|SET dispatch_at =|DELETE FROM event_push_slots/.test(sql)) {
      plans.push(db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(x => x.detail).join(' '));
    }
    return prepare(sql);
  };
  const stats = await tickAt(env, T_BASE, { sendPush: undefined,
    fetchImpl: async () => new Response(null, { status: 201 }) });
  assert.deepEqual([stats.enqueued, stats.sent], [2, 2]);
  assert.match(plans[0], /SEARCH .*ix_slot_due/);
  assert.match(plans[0], /SEARCH .*ix_event_due/);
  assert.match(plans[1], /SEARCH .*ix_delivery_budget/);
  assert.match(plans.at(-1), /SEARCH .*ix_slot_due/);
  const used = () => JSON.parse(db.prepare('SELECT push_used_json FROM events').get().push_used_json);
  const slots = () => db.prepare('SELECT trigger_at FROM event_push_slots ORDER BY trigger_at').all().map(x => x.trigger_at);
  assert.deepEqual(used(), [1, 2, 3, 4, 5, T_BASE]);
  assert.equal(db.prepare('SELECT revision FROM events').get().revision, 1);
  await tickAt(env, T_BASE + 599999);
  assert.equal(slots().length, 3);
  assert.equal((await tickAt(env, T_BASE + 600000)).dispatched, 0);
  assert.equal(slots().length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM push_deliveries WHERE state='skipped'").get().n, 2);
  const move = { ...mutationFor(adminActor, eventId), title: '取快递', date: '2027-01-16', time: '15:00' };
  assert.equal((await updateEvent(DB, move)).ok, true);
  const audit = db.prepare('SELECT audit_id FROM audit WHERE request_id=?').get(move.requestId);
  assert.equal((await undoAudit(DB, { ...mutationFor(adminActor, eventId), auditId: audit.audit_id })).ok, true);
  await unsubscribeDevicePush(DB, adminActor, { generation: first.generation }, { clock: () => T_BASE });
  await bindAndConfirm(adminActor, T_BASE + 610000);
  const future = T_BASE + GC_RETENTION_MS + 3600000;
  await tickAt(env, future, { gcLimit: 1 });
  assert.equal(slots().length, 1);
  await tickAt(env, future);
  assert.equal(slots().length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_deliveries').get().n, 0);
  assert.deepEqual(used(), [1, 2, 3, 4, 5, T_BASE]);
});

test('双路径互斥，关闭发送跳过排队槽及新槽，保留旧单次和退订', async t => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  const { generation } = await bindAndConfirm(adminActor, T_BASE);
  for (let i = 0; i < 4; i++) await createSampleEvent(DB, adminActor, { ...slotEvent, title: '槽' + i });
  assert.equal((await tickAt(env, T_BASE)).sent, 2);
  env.CLOUD_PUSH_SLOTS_SEND = 'false';
  const { eventId } = await createSampleEvent(DB, adminActor, { title: '旧单次' });
  await createSampleEvent(DB, adminActor, { ...slotEvent, title: '新增槽' });
  const empty = await createSampleEvent(DB, adminActor, { ...slotEvent, title: '无槽' });
  db.prepare('DELETE FROM event_push_slots WHERE event_id=?').run(empty.eventId);
  assert.equal((await tickAt(env, T_BASE)).sent, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM push_deliveries WHERE state='skipped'").get().n, 2);
  assert.equal(db.prepare('SELECT state FROM push_deliveries WHERE event_id=?').get(eventId).state, 'sent');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_deliveries').get().n, 5);
  assert.equal((await unsubscribeDevicePush(DB, adminActor, { generation }, { clock: () => T_BASE })).enabled, false);
});

for (const kind of ['stop', 'switch', 'lostSlot', 'lateStop', 'lateSwitch']) {
  test('槽出网前复查及已标记旧回执隔离 ' + kind, async t => {
    const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
    await bindAndConfirm(adminActor, T_BASE);
    const { eventId } = await createSampleEvent(DB, adminActor, slotEvent);
    const late = kind.startsWith('late');
    let stopped;
    async function invalidate() {
      if (/switch/i.test(kind)) env.CLOUD_PUSH_SLOTS_SEND = 'false';
      else if (kind === 'lostSlot') db.exec('DELETE FROM event_push_slots');
      else stopped = await changeReminder(DB, { ...mutationFor(adminActor, eventId), action: 'stop' });
    }
    const stats = await tickAt(env, T_BASE, { beforeDispatch: late ? undefined : invalidate,
      sendPush: async () => { await invalidate(); return { kind: 'retry', status: 429 }; } });
    if (/stop/i.test(kind)) {
      assert.equal(stopped.ok, true);
      assert.equal(db.prepare('SELECT 1 FROM event_push_slots').get(), undefined);
    }
    assert.equal(stats.dispatched, Number(late));
    assert.deepEqual(Object.values(db.prepare('SELECT state,claim_id,lease_until,budget_at FROM push_deliveries').get()),
      ['skipped', null, null, late ? T_BASE : null]);
  });
}

test('legacy 设备日预算最后一轮并发单胜，未知保守占额，清理积压不挡另一台', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  for (let i = 0; i < 11; i++) await createSampleEvent(DB, adminActor, { title: '占额' + i });
  for (let i = 0; i < 6; i++) await tickAt(env, T_BASE + i * 60000);
  for (let i = 0; i < 5; i++) await createSampleEvent(DB, adminActor, { title: '争抢' + i, time: '15:06' });
  const stats = await tickAt(env, T_BASE + 360000, { sendPush: async () => ({ kind: 'unknown' }) });
  assert.equal(stats.claimed, 2);
  assert.equal(stats.dispatched, 1);
  assert.equal(db.prepare('SELECT COUNT(budget_at) n FROM push_deliveries').get().n, 12);
  await bindAndConfirm(editorActor, T_BASE + 420000);
  const { eventId } = await createSampleEvent(DB, adminActor, { ...slotEvent, title: '另一台', time: '15:07' });
  assert.equal((await tickAt(env, T_BASE + 420000, { recoverLimit: 1 })).sent, 1);
  assert.equal(db.prepare("SELECT device_id FROM push_deliveries WHERE event_id=? AND state='sent'").get(eventId).device_id,
    editorActor.deviceId);
  assert.equal((await changeReminder(DB, { ...mutationFor(adminActor, eventId), action: 'snooze', preset: '10m',
    slotsEnabled: true, now: T_BASE + 420000 })).warning, 'device_daily_limit');
});

test('同事项冷却含 legacy，429 重试复用 budget_at，跨北京时间午夜不重排', async t => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  const { eventId } = await createSampleEvent(DB, adminActor);
  const retry = { sendPush: async () => ({ kind: 'retry', status: 429 }) };
  assert.equal((await tickAt(env, T_BASE, retry)).retried, 1);
  assert.equal((await tickAt(env, T_BASE + 60000)).sent, 1);
  assert.deepEqual(Object.values(db.prepare('SELECT budget_at,attempts FROM push_deliveries').get()), [T_BASE, 2]);
  const edit = (time, version) => updateEvent(DB, { ...mutationFor(adminActor, eventId, version),
    date: '2027-01-15', time, title: '取快递' });
  assert.equal((await edit('15:04', 1)).ok, true);
  assert.equal((await tickAt(env, T_BASE + 240000)).sent, 0);
  assert.equal((await edit('15:05', 2)).ok, true);
  assert.equal((await tickAt(env, T_BASE + 300000)).sent, 1);
  assert.equal((await edit('23:59', 3)).ok, true);
  const last = Date.parse('2027-01-15T15:59Z');
  assert.equal((await tickAt(env, last, retry)).retried, 0);
  assert.equal((await tickAt(env, last + 60000)).dispatched, 0);
  assert.deepEqual(JSON.parse(db.prepare('SELECT push_used_json FROM events').get().push_used_json),
    [T_BASE, T_BASE + 300000, last]);
});

test('偏斜队列优先最老一条并留一位给另一台', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  await bindAndConfirm(editorActor, T_BASE + 60000);
  for (let i = 0; i < 8; i++) await createSampleEvent(DB, adminActor, { title: '积压' + i });
  await createSampleEvent(DB, adminActor, { ...slotEvent, title: '新到', time: '15:01' });
  assert.equal((await tickAt(env, T_BASE + 60000)).sent, 2);
  assert.deepEqual(db.prepare("SELECT trigger_at,device_id FROM push_deliveries WHERE state='sent' ORDER BY trigger_at")
    .all().map(Object.values), [[T_BASE, adminActor.deviceId], [T_BASE + 60000, editorActor.deviceId]]);
});

test('点击只允许七天内本机本代活跃版本，跨空间、过期、变版和撤权安全失败', async t => {
  const { db, DB, env, admin, adminActor, editor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(editorActor, T_BASE);
  const { eventId } = await createSampleEvent(DB, adminActor, slotEvent);
  let tag;
  await tickAt(env, T_BASE, { sendPush: async input => { tag = input.payload.tag; return { kind: 'sent' }; } });
  assert.match(tag, /^ca-[\w-]{22}$/);
  const lookup = async (token, value = tag, now = T_BASE, status = 200) => {
    const response = await routeCloudAgenda(new Request('https://example.test/v1/cloud-agenda/push/click-lookup', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: value }),
    }), env, { clock: () => now });
    assert.equal(response.status, status);
    return response.json();
  };
  const missing = { status: 'unavailable' };
  assert.deepEqual(await lookup(editor.token), { status: 'found', eventId, revision: 1 });
  assert.deepEqual(await lookup(editor.token, tag + 'x'), missing);
  assert.deepEqual(await lookup(admin.token), missing);
  const { code } = await issueBootstrapCode(DB, env, { adminSecret: ADMIN_SECRET });
  const other = await consumeBootstrapCode(DB, { code, spaceName: '另一家', deviceLabel: '合成' });
  assert.deepEqual(await lookup(other.token), missing);
  assert.deepEqual(await lookup(editor.token, tag, T_BASE + GC_RETENTION_MS + 1), missing);
  for (const sql of ["UPDATE push_subscriptions SET generation='other'", "UPDATE events SET status='done'",
    'UPDATE events SET revision=2', "UPDATE push_subscriptions SET enabled=0"]) {
    db.exec('SAVEPOINT simulated; ' + sql);
    assert.deepEqual(await lookup(editor.token), missing);
    db.exec('ROLLBACK TO simulated; RELEASE simulated');
  }
  await revokeDevice(DB, adminActor, { deviceId: editorActor.deviceId });
  await lookup(editor.token, tag, T_BASE, 401);
});

test('稍后替换全部追提醒，两台仅响一次，窗口后无槽不回退', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  await bindAndConfirm(editorActor, T_BASE);
  const { eventId } = await createSampleEvent(DB, adminActor, slotEvent);
  const acted = await changeReminder(DB, { ...mutationFor(editorActor, eventId), slotsEnabled: true,
    action: 'snooze', preset: '10m', now: T_BASE + 1 });
  assert.equal(acted.snoozeAt, T_BASE + 660000);
  assert.equal((await tickAt(env, T_BASE + 600000)).sent, 0);
  assert.equal((await tickAt(env, acted.snoozeAt)).sent, 2);
  assert.equal((await tickAt(env, acted.snoozeAt + 60000)).dispatched, 0);
  assert.equal((await tickAt(env, T_BASE + 1800000)).enqueued, 0);
  assert.equal(db.prepare('SELECT 1 FROM event_push_slots').get(), undefined);
  assert.deepEqual(Object.values(db.prepare('SELECT push_at, push_used_json, status FROM events').get()),
    [null, JSON.stringify([acted.snoozeAt]), 'active']);
});

test('恢复下界过滤停发期的槽和在退避的旧任务，重新开启不补投', async t => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  await createSampleEvent(DB, adminActor, slotEvent);
  assert.equal((await tickAt(env, T_BASE, { sendPush: async () => ({ kind: 'retry' }) })).retried, 1);
  await createSampleEvent(DB, adminActor, { ...slotEvent, title: '停发期', time: '15:01' });
  await createSampleEvent(DB, adminActor, { ...slotEvent, title: '重新开启', time: '15:02' });
  env.CLOUD_PUSH_SLOTS_SEND_FROM = String(T_BASE + 120000);
  const stats = await tickAt(env, T_BASE + 120000);
  assert.deepEqual([stats.enqueued, stats.sent], [1, 1]);
  assert.deepEqual(db.prepare('SELECT state,trigger_at FROM push_deliveries ORDER BY trigger_at').all().map(Object.values),
    [['skipped', T_BASE], ['sent', T_BASE + 120000]]);
});

test('标记与事项占额同批回滚，失租时已关闭槽发送不得重领', async t => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  await createSampleEvent(DB, adminActor, slotEvent);
  db.exec(`CREATE TEMP TRIGGER fail_occupy BEFORE UPDATE OF push_used_json ON events
    BEGIN SELECT RAISE(ABORT,'occupy fault'); END`);
  let sent = 0;
  await assert.rejects(tickAt(env, T_BASE, { sendPush: async () => { sent++; return { kind: 'sent' }; } }), /occupy fault/);
  assert.equal(sent, 0);
  assert.deepEqual(Object.values(db.prepare('SELECT state,budget_at,dispatch_at,click_tag,attempts FROM push_deliveries').get()),
    ['sending', null, null, null, 0]);
  db.exec('DROP TRIGGER fail_occupy');
  delete env.CLOUD_PUSH_SLOTS_SEND;
  assert.equal((await tickAt(env, T_BASE + 90000)).recovered, 0);
  assert.deepEqual(Object.values(db.prepare('SELECT state,claim_id,lease_until FROM push_deliveries').get()),
    ['skipped', null, null]);
});

test('出网前两轮争同事项最后一额，另一轮被原子拦截', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  await bindAndConfirm(editorActor, T_BASE + 60000);
  const { eventId } = await createSampleEvent(DB, adminActor, slotEvent);
  db.exec("UPDATE events SET push_used_json='[1,2,3,4,5]'");
  // 合成两条窗口内的不同轮，分别由不同设备领取，排除设备冷却的影响。
  db.prepare("INSERT INTO event_push_slots VALUES (?,?,?,1,'base')").run(adminActor.spaceId, eventId, T_BASE + 60000);
  const stats = await tickAt(env, T_BASE + 60000);
  assert.deepEqual([stats.claimed, stats.dispatched, stats.aborted], [2, 1, 1]);
  const used = JSON.parse(db.prepare('SELECT push_used_json FROM events').get().push_used_json);
  assert.equal(used.length, 6);
  assert.equal(used[5], db.prepare("SELECT trigger_at FROM push_deliveries WHERE state='sent'").get().trigger_at);
});

test('重试已在队中，原版失效或跨日积压均不得再领', async t => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  const now = Date.parse('2027-01-15T15:57Z');
  await bindAndConfirm(adminActor, now);
  const { eventId } = await createSampleEvent(DB, adminActor, { ...slotEvent, time: '23:57' });
  await createSampleEvent(DB, adminActor, { title: '积压到明天', time: '23:57' });
  const stats = await tickAt(env, now, { sendPush: async () => ({ kind: 'retry', status: 503 }) });
  assert.equal(stats.retried, 2);
  assert.equal((await updateEvent(DB, { ...mutationFor(adminActor, eventId), now, title: '新标题',
    date: '2027-01-15', time: '23:57' })).ok, true);
  assert.equal(db.prepare('SELECT state FROM push_deliveries WHERE event_id=?').get(eventId).state, 'skipped');
  assert.equal((await tickAt(env, now + 180000)).dispatched, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM push_deliveries WHERE state='skipped' AND attempts=1").get().n, 2);
});

test('偏斜超过一页，旧单次与新槽共用入队页数和发送上限', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  await bindAndConfirm(editorActor, T_BASE + 60000);
  for (let i = 0; i < 105; i++) {
    await createSampleEvent(DB, adminActor, { ...(i % 2 ? slotEvent : {}), title: '偏斜' + i });
  }
  await createSampleEvent(DB, adminActor, { ...slotEvent, title: '另一台', time: '15:01' });
  const first = await tickAt(env, T_BASE + 60000);
  assert.deepEqual([first.enqueued, first.sent], [100, 2]);
  const second = await tickAt(env, T_BASE + 120000);
  assert.deepEqual([second.enqueued, second.sent], [7, 2]);
  assert.equal(db.prepare("SELECT state FROM push_deliveries WHERE device_id=?").get(editorActor.deviceId).state, 'sent');
});

test('首轮盲审 23:59:59.999 重试标记后慢 2ms，跨日不出网且保留首次额度', async t => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  const first = Date.parse('2027-01-15T15:57Z');
  await bindAndConfirm(adminActor, first);
  await createSampleEvent(DB, adminActor, { ...slotEvent, time: '23:57' });
  assert.equal((await tickAt(env, first, { sendPush: async () => ({ kind: 'retry', status: 503 }) })).retried, 1);
  let now = Date.parse('2027-01-15T15:59:59.999Z');
  const batch = DB.batch;
  DB.batch = statements => {
    const result = batch(statements);
    if (db.prepare("SELECT 1 FROM push_deliveries WHERE state='sending' AND attempts=2").get()) now += 2;
    return result;
  };
  let calls = 0;
  const stats = await runPushScheduler(env, { clock: () => now,
    fetchImpl: async () => { calls++; return new Response(null, { status: 201 }); } });
  assert.equal(now, Date.parse('2027-01-15T16:00:00.001Z'));
  assert.equal(calls, 0);
  assert.equal(stats.dispatched, 0);
  assert.deepEqual(Object.values(db.prepare('SELECT state,error_code,budget_at,claim_id,lease_until FROM push_deliveries').get()),
    ['failed', 'budget_day_changed', first, null, null]);
  assert.deepEqual(JSON.parse(db.prepare('SELECT push_used_json FROM events').get().push_used_json), [first]);
});

test('首轮盲审 未设恢复下界不补投停发期槽，保留 legacy', async t => {
  const { db, DB, env, adminActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  const old = await createSampleEvent(DB, adminActor, slotEvent);
  env.CLOUD_PUSH_SLOTS_SEND = 'false';
  await tickAt(env, T_BASE);
  await createSampleEvent(DB, adminActor, { title: '旧单次', time: '15:01' });
  env.CLOUD_PUSH_SLOTS_SEND = 'true';
  delete env.CLOUD_PUSH_SLOTS_SEND_FROM;
  assert.equal((await tickAt(env, T_BASE + 60000)).sent, 1);
  assert.equal(db.prepare('SELECT 1 FROM push_deliveries WHERE event_id=?').get(old.eventId), undefined);
});

for (const concurrency of [1, 2]) {
  test(`Free KEK：首次异步导入拒绝不连坐双机，并发 ${concurrency}`, async t => {
    const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
    await bindAndConfirm(adminActor, T_BASE);
    await bindAndConfirm(editorActor, T_BASE);
    await createSampleEvent(DB, adminActor, slotEvent);
    const imports = rejectKekImports(t, 1);
    const first = await tickAt(env, T_BASE, { concurrency });
    const next = await tickAt(env, T_BASE + 60_000, { concurrency });
    const permanent = db.prepare("SELECT COUNT(*) n FROM push_deliveries WHERE error_code='decrypt_failed'").get().n;
    assert.deepEqual([first.sent, next.sent, permanent], [2, 0, 0]);
    assert.equal(imports(), 2, '导入仅重试一次，两台共用成功的键');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM push_deliveries WHERE attempts=1 AND budget_at IS NOT NULL').get().n, 2);
  });
}

function rejectKekImports(t, count) {
  const original = crypto.subtle.importKey.bind(crypto.subtle);
  let imports = 0;
  t.mock.method(crypto.subtle, 'importKey', async (...args) => {
    if (args[2]?.name === 'AES-GCM' && args[4].includes('decrypt') && ++imports <= count) {
      await Promise.resolve();
      throw new Error('synthetic KEK import failure');
    }
    return original(...args);
  });
  return () => imports;
}

test('Free KEK：持续导入失败不领取、不占额，下拍重新导入并恢复双机', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  await bindAndConfirm(editorActor, T_BASE);
  await createSampleEvent(DB, adminActor);
  const imports = rejectKekImports(t, 2);
  const first = await tickAt(env, T_BASE);
  assert.deepEqual([first.reason, first.claimed, first.failed, first.sent], ['kek_unavailable', 0, 0, 0]);
  assert.equal(imports(), 2);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM push_deliveries WHERE state='pending'
    AND claim_id IS NULL AND lease_until IS NULL AND dispatch_at IS NULL AND budget_at IS NULL
    AND attempts=0 AND error_code IS NULL`).get().n, 2);
  assert.equal(db.prepare('SELECT push_used_json FROM events').get().push_used_json, null);
  assert.equal((await tickAt(env, T_BASE + 60_000)).sent, 2);
  assert.equal(imports(), 3);
});

test('Free KEK：真实密文损坏只终结损坏设备，不影响另一台且不重发', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t);
  await bindAndConfirm(adminActor, T_BASE);
  await bindAndConfirm(editorActor, T_BASE);
  await createSampleEvent(DB, adminActor);
  db.prepare('UPDATE push_subscriptions SET sub_box=zeroblob(length(sub_box)) WHERE device_id=?')
    .run(adminActor.deviceId);
  const first = await tickAt(env, T_BASE);
  assert.deepEqual([first.sent, first.failed], [1, 1]);
  assert.equal((await tickAt(env, T_BASE + 60_000)).sent, 0);
  const row = db.prepare('SELECT state,error_code,attempts,budget_at FROM push_deliveries WHERE device_id=?');
  assert.deepEqual(Object.values(row.get(adminActor.deviceId)), ['failed', 'decrypt_failed', 0, null]);
  assert.equal(row.get(editorActor.deviceId).state, 'sent');
});

test('Free 探针：无待办只查一次，命中五个索引；双机忙拍共 12 次 D1 调用', async t => {
  const { db, DB, env, adminActor, editorActor, bindAndConfirm } = await setupEnv(t, slotEnv);
  await bindAndConfirm(adminActor, T_BASE);
  await bindAndConfirm(editorActor, T_BASE);
  await createSampleEvent(DB, adminActor, { time: '15:01', title: '未来槽', ...slotEvent });
  await createSampleEvent(DB, adminActor, { time: '15:01' });
  const sql = [], batches = [];
  const counted = {
    prepare(text) { sql.push(text); return DB.prepare(text); },
    batch(stmts) { batches.push(stmts.length); return DB.batch(stmts); },
  };
  const local = { ...env, AGENDA_DB: counted };
  assert.equal((await tickAt(local, T_BASE)).sent, 0);
  assert.deepEqual([sql.length, batches.length], [1, 0]);
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql[0]).all().map(r => r.detail).join(' ');
  for (const index of ['ix_event_due', 'ix_slot_due', 'ix_retry', 'ix_lease', 'ix_gc']) {
    assert.ok(plan.includes(index), plan);
  }
  sql.length = 0;
  await createSampleEvent(DB, adminActor, slotEvent);
  const stats = await tickAt(local, T_BASE);
  assert.deepEqual([stats.enqueued, stats.sent], [2, 2]);
  assert.deepEqual(batches, [3, 2, 2, 2, 2, 2]);
  assert.equal(sql.length - batches.reduce((sum, n) => sum + n - 1, 0), 12);
});

async function isolatedWork(t) {
  const state = await setupEnv(t);
  const { db, DB, adminActor: actor, bindAndConfirm } = state;
  const { generation } = await bindAndConfirm(actor, T_BASE - 600_000);
  const { eventId } = await createSampleEvent(DB, actor, { reminders: [] });
  assert.equal(db.prepare('SELECT push_at FROM events').get().push_at, null);
  const addSlot = at => db.prepare("INSERT INTO event_push_slots VALUES (?,?,?,1,'base')")
    .run(actor.spaceId, eventId, at);
  const addDelivery = (status, at, updated = T_BASE) => db.prepare(
    `INSERT INTO push_deliveries
       (space_id,event_id,trigger_at,device_id,event_revision,generation,state,next_at,updated_at,
        lease_until,claim_id,dispatch_at) VALUES (?,?,?,?,1,?,?,?,?,?,?,?)`
  ).run(actor.spaceId, eventId, at, actor.deviceId, generation, status, T_BASE + 60_000, updated,
    status === 'sending' ? T_BASE : null, status === 'sending' ? 'claim' : null,
    status === 'sending' ? T_BASE - 1 : null);
  return { ...state, addSlot, addDelivery };
}

test('Free 探针：旧单次、槽、退避中待清理、失租和两种 GC 各自独立唤醒', async t => {
  for (const kind of ['legacy', 'slot']) await t.test(kind, async st => {
    const { DB, env, adminActor, bindAndConfirm } = await setupEnv(st, kind === 'slot' ? slotEnv : {});
    await bindAndConfirm(adminActor, T_BASE);
    await createSampleEvent(DB, adminActor, kind === 'slot' ? slotEvent : {});
    assert.equal((await tickAt(env, T_BASE + 599_000)).sent, 1);
  });
  await t.test('只有处于退避的失效任务', async st => {
    const { db, env, addDelivery } = await isolatedWork(st);
    addDelivery('pending', T_BASE);
    await tickAt(env, T_BASE);
    assert.equal(db.prepare('SELECT state FROM push_deliveries').get().state, 'skipped');
  });
  await t.test('只有已标记的失租投递', async st => {
    const { env, addDelivery } = await isolatedWork(st);
    addDelivery('sending', T_BASE);
    assert.equal((await tickAt(env, T_BASE - 1)).unknownMarked, 0);
    assert.equal((await tickAt(env, T_BASE)).unknownMarked, 1);
  });
  await t.test('只有过期槽，槽发送关闭也清理', async st => {
    const { db, env, addSlot } = await isolatedWork(st);
    addSlot(T_BASE - 600_000);
    await tickAt(env, T_BASE, { gcLimit: 0 });
    assert.ok(db.prepare('SELECT 1 FROM event_push_slots').get());
    await tickAt(env, T_BASE);
    assert.equal(db.prepare('SELECT 1 FROM event_push_slots').get(), undefined);
  });
  await t.test('只有七天前终态，严格早于界限才清理', async st => {
    const { env, addDelivery } = await isolatedWork(st);
    addDelivery('sent', T_BASE - GC_RETENTION_MS, T_BASE - GC_RETENTION_MS);
    assert.equal((await tickAt(env, T_BASE)).gcDeleted, 0);
    assert.equal((await tickAt(env, T_BASE + 1)).gcDeleted, 1);
  });
});

test('Free 合批：第二条清理异常回滚第一条，异常透传且不领取', async t => {
  const { db, env, addDelivery } = await isolatedWork(t);
  addDelivery('pending', T_BASE - 600_000);
  addDelivery('pending', T_BASE);
  db.exec(`CREATE TEMP TRIGGER fail_skip BEFORE UPDATE ON push_deliveries
    WHEN NEW.state='skipped' BEGIN SELECT RAISE(ABORT,'skip fault'); END`);
  await assert.rejects(tickAt(env, T_BASE), /skip fault/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM push_deliveries WHERE state='pending'").get().n, 2);
  db.exec('DROP TRIGGER fail_skip');
  const stats = await tickAt(env, T_BASE);
  assert.deepEqual([stats.failed, stats.expired, stats.claimed], [1, 1, 0]);
});

test('Free 合批：投递 GC 故障不留下半批槽删除，下拍可恢复', async t => {
  const { db, env, addSlot, addDelivery } = await isolatedWork(t);
  addSlot(T_BASE - 600_000);
  addDelivery('failed', T_BASE - GC_RETENTION_MS - 1, T_BASE - GC_RETENTION_MS - 1);
  db.exec("CREATE TEMP TRIGGER fail_gc BEFORE DELETE ON push_deliveries BEGIN SELECT RAISE(ABORT,'gc fault'); END");
  await assert.rejects(tickAt(env, T_BASE), /gc fault/);
  assert.ok(db.prepare('SELECT 1 FROM event_push_slots').get());
  assert.ok(db.prepare('SELECT 1 FROM push_deliveries').get());
  db.exec('DROP TRIGGER fail_gc');
  assert.equal((await tickAt(env, T_BASE)).gcDeleted, 1);
  assert.equal(db.prepare('SELECT 1 FROM event_push_slots').get(), undefined);
});
