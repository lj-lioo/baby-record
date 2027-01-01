import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DomainError,
  addDaysUtc,
  canonicalPayloadHash,
  daysBetweenUtc,
  defaultReminders,
  expandRepeatDates,
  isValidDateStr,
  isValidTimeStr,
  normalizeTitle,
  rebaseRemindersOnUpdate,
  sha256Hex,
  shanghaiTodayStr,
  validateTitle,
} from '../agenda/cloud/domain.mjs';
import {
  createEvents,
  deleteEvent,
  getRequestStatus,
  listAudit,
  listGrantEvents,
  syncChanges,
  undoAudit,
  updateEvent,
} from '../agenda/cloud/repo.mjs';
import { cloudAgendaD1 } from './support/cloud-agenda-d1.mjs';

const NOW = Date.parse('2026-12-30T04:00:00Z');

async function seedSpace(db, { spaceId = 'sp_1', maxEvents = 64, maxWrites = 250 } = {}) {
  const hash = (s) => sha256Hex(s);
  db.prepare(
    `INSERT INTO spaces (space_id, name, status, timezone, min_seq, created_at, updated_at)
     VALUES (?, '朝朝家', 'active', 'Asia/Shanghai', 1, ?, ?)`
  ).run(spaceId, NOW, NOW);

  db.prepare(
    `INSERT INTO devices (space_id, device_id, label, role, token_hash, status, created_at, last_mutation_id)
     VALUES (?, 'dev_admin', '爸爸手机', 'admin', ?, 'active', ?, 'seed-admin')`
  ).run(spaceId, await hash('cdev1_admin_' + spaceId), NOW);
  db.prepare(
    `INSERT INTO devices (space_id, device_id, label, role, token_hash, status, created_at, last_mutation_id)
     VALUES (?, 'dev_editor', '妈妈手机', 'editor', ?, 'active', ?, 'seed-editor')`
  ).run(spaceId, await hash('cdev1_editor_' + spaceId), NOW);
  db.prepare(
    `INSERT INTO devices (space_id, device_id, label, role, token_hash, status, created_at, last_mutation_id)
     VALUES (?, 'dev_viewer', '爷爷手机', 'viewer', ?, 'active', ?, 'seed-viewer')`
  ).run(spaceId, await hash('cdev1_viewer_' + spaceId), NOW);

  db.prepare(
    `INSERT INTO grants (
       space_id, grant_id, agent_name, token_hash, can_write, can_create, can_update, status,
       max_events, max_writes, write_count, created_by_device_id, created_at, updated_at, last_mutation_id
     ) VALUES (?, 'gr_gemini', 'Gemini', ?, 1, 1, 1, 'active', ?, ?, 0, 'dev_admin', ?, ?, 'seed-gr1')`
  ).run(spaceId, await hash('cag1_gemini_' + spaceId), maxEvents, maxWrites, NOW, NOW);
  db.prepare(
    `INSERT INTO grants (
       space_id, grant_id, agent_name, token_hash, can_write, can_create, can_update, status,
       max_events, max_writes, write_count, created_by_device_id, created_at, updated_at, last_mutation_id
     ) VALUES (?, 'gr_dot', 'Dot', ?, 1, 1, 1, 'active', 64, 250, 0, 'dev_admin', ?, ?, 'seed-gr2')`
  ).run(spaceId, await hash('cag1_dot_' + spaceId), NOW, NOW);
  db.prepare(
    `INSERT INTO grants (
       space_id, grant_id, agent_name, token_hash, can_write, can_create, can_update, status,
       max_events, max_writes, write_count, created_by_device_id, created_at, updated_at, last_mutation_id
     ) VALUES (?, 'gr_ro', '只读助手', ?, 0, 0, 0, 'active', 64, 250, 0, 'dev_admin', ?, ?, 'seed-gr3')`
  ).run(spaceId, await hash('cag1_ro_' + spaceId), NOW, NOW);
}

test('0001 → 0002 存量授权保留查询、额度和外键，原读写仅继承新增修改，均不开删除', async t => {
  const { db } = await cloudAgendaD1({ afterMigration(db, file) {
    if (file !== '0001_cloud_agenda.sql') return;
    db.exec(`
      INSERT INTO spaces(space_id,name,created_at,updated_at) VALUES ('s','测试',1,1);
      INSERT INTO devices(space_id,device_id,label,role,token_hash,created_at,last_mutation_id)
        VALUES ('s','d','测试设备','admin','device',1,'seed');
      INSERT INTO grants(space_id,grant_id,agent_name,token_hash,can_write,write_count,created_by_device_id,created_at,updated_at,last_mutation_id)
        VALUES ('s','r','只读','r',0,0,'d',1,1,'seed'), ('s','w','读写','w',1,7,'d',1,1,'seed');
    `);
  } });
  t.after(() => db.close());
  assert.deepEqual(db.prepare(`SELECT token_hash, can_write, can_read, can_create, can_update, can_delete, write_count
    FROM grants ORDER BY grant_id`).all().map(Object.values), [
    ['r', 0, 1, 0, 0, 0, 0], ['w', 1, 1, 1, 1, 0, 7],
  ]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  for (const column of ['can_read', 'can_create', 'can_update', 'can_delete']) {
    assert.throws(() => db.exec(`UPDATE grants SET ${column} = 2`), /CHECK/);
  }
});

const countOf = (db, table, where = '1=1', ...args) =>
  Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args).n);

test('UTC 时区边界：shanghaiTodayStr 在北京时间 00:30 不偏前一天', () => {
  // 北京时间 2026-12-30 00:30:00 = UTC 2026-12-29T16:30:00Z
  assert.equal(shanghaiTodayStr(Date.parse('2026-12-29T16:30:00Z')), '2026-12-30');
  // 北京时间 2026-12-29 23:59:59 = UTC 2026-12-29T15:59:59Z
  assert.equal(shanghaiTodayStr(Date.parse('2026-12-29T15:59:59Z')), '2026-12-29');
  // 跨年 2027-01-01 00:05:00 = UTC 2026-12-31T16:05:00Z
  assert.equal(shanghaiTodayStr(Date.parse('2026-12-31T16:05:00Z')), '2027-01-01');
  assert.equal(daysBetweenUtc('2026-12-30', '2027-01-02'), 3);
  assert.equal(addDaysUtc('2028-02-28', 1), '2028-02-29');
  assert.equal(addDaysUtc('2027-02-28', 1), '2027-03-01');
  assert.equal(isValidDateStr('2028-02-29'), true);
  assert.equal(isValidDateStr('2027-02-29'), false);
  assert.equal(isValidDateStr('2027-13-01'), false);
  assert.equal(isValidTimeStr(''), true);
  assert.equal(isValidTimeStr('09:05'), true);
  assert.equal(isValidTimeStr('24:00'), false);
  assert.equal(isValidTimeStr('9:05'), false);
});

test('C07：危险/特殊标题、控制字符、超长拒绝及 DB CHECK(category=other)', async (t) => {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  await seedSpace(db);

  const blocked = [
    '',
    '   ',
    '吃药',
    '疫苗接种',
    '社区体检',
    '儿保复查',
    '朝朝洗澡',
    '擦脸提醒',
    '维生素K1',
    '维生素\u200bＫ　１',
    '补\u00a0ＡＤ',
    'ａ　ｄ滴剂',
    '钙片',
    '打针',
    '沐浴',
    '包含<script>',
    '换行\n标题',
    '空字节\x00标题',
    '一'.repeat(61),
  ];
  for (const title of blocked) {
    assert.throws(() => validateTitle(title), DomainError, `应拒绝标题: ${JSON.stringify(title)}`);
  }
  assert.equal(validateTitle('  整理书架  '), '整理书架');
  assert.equal(validateTitle('一'.repeat(60)), '一'.repeat(60));
  assert.equal(normalizeTitle(' 家庭　\u200b清洁 '), '家庭清洁');

  // 仓储入口也拒绝危险标题且 0 行落盘
  const res = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'req-danger-01',
    title: '维生素 Ｋ１',
    date: '2027-01-10',
    time: '09:00',
  });
  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 400);
  assert.equal(countOf(db, 'events'), 0);

  // 数据库层 CHECK(category = 'other') 强约束
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO events (
             space_id, event_id, title, title_norm, date, time, category,
             source_type, source_id, created_at, updated_at, updated_by_type, updated_by_id, last_mutation_id
           ) VALUES ('sp_1', 'ce_bad', '测试', '测试', '2027-01-10', '', 'vaccine', 'device', 'dev_admin', ?, ?, 'device', 'dev_admin', 'm1')`
        )
        .run(NOW, NOW),
    /CHECK constraint failed/
  );
  // bootstrap_codes CHECK (used_at IS NULL OR used_by_device_id IS NOT NULL)
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO bootstrap_codes (code_hash, space_id, expires_at, used_at, used_by_device_id)
           VALUES ('h1', 'sp_1', ?, ?, NULL)`
        )
        .run(NOW + 1000, NOW),
    /CHECK constraint failed/
  );
  // requests CHECK (status != 'applied' OR (expected_count > 0 AND committed_count = expected_count))
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO requests (
             space_id, actor_type, actor_id, request_id, action, payload_hash,
             status, expected_count, committed_count, created_at, updated_at
           ) VALUES ('sp_1', 'device', 'dev_admin', 'req-bad-gate', 'update', 'abc', 'applied', 1, 0, ?, ?)`
        )
        .run(NOW, NOW),
    /CHECK constraint failed/
  );
});

test('C08：月末/闰年/跨年展开、count 边界 52/53、提醒默认/禁清定时/abs 平移', async (t) => {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  await seedSpace(db);

  assert.deepEqual(expandRepeatDates('2027-01-31', 'monthly', 3), ['2027-01-31', '2027-02-28', '2027-03-31']);
  assert.deepEqual(expandRepeatDates('2028-01-31', 'monthly', 3), ['2028-01-31', '2028-02-29', '2028-03-31']);
  assert.deepEqual(expandRepeatDates('2026-12-27', 'biweekly', 3), ['2026-12-27', '2027-01-10', '2027-01-24']);
  assert.throws(() => expandRepeatDates('2027-01-01', 'weekly', 53), DomainError);
  assert.throws(() => expandRepeatDates('2027-01-01', 'weekly', 0), DomainError);
  assert.throws(() => expandRepeatDates('2027-01-01', null, 2), DomainError);

  assert.deepEqual(defaultReminders('09:30'), [{ id: 'a', kind: 'preset', preset: 'm0' }]);
  assert.deepEqual(defaultReminders(''), [{ id: 'a', kind: 'preset', preset: 'morning8' }]);

  // 定时提醒禁止清空 time
  assert.throws(
    () =>
      rebaseRemindersOnUpdate({
        beforeDate: '2027-01-10',
        beforeTime: '09:00',
        beforeReminders: [{ id: 'a', kind: 'preset', preset: 'm15' }],
        newDate: '2027-01-10',
        newTime: '',
      }),
    /定时提醒/
  );
  // eve20 / morning8 允许清空 time
  assert.deepEqual(
    rebaseRemindersOnUpdate({
      beforeDate: '2027-01-10',
      beforeTime: '09:00',
      beforeReminders: [{ id: 'a', kind: 'preset', preset: 'morning8' }],
      newDate: '2027-01-12',
      newTime: '',
    }),
    [{ id: 'a', kind: 'preset', preset: 'morning8' }]
  );
  // abs 提醒按天数差平移
  assert.deepEqual(
    rebaseRemindersOnUpdate({
      beforeDate: '2027-01-10',
      beforeTime: '09:00',
      beforeReminders: [
        { id: 'r1', kind: 'abs', at: '2027-01-09T20:00' },
        { id: 'r2', kind: 'preset', preset: 'm0' },
      ],
      newDate: '2027-01-15',
      newTime: '10:00',
    }),
    [
      { id: 'r1', kind: 'abs', at: '2027-01-14T20:00' },
      { id: 'r2', kind: 'preset', preset: 'm0' },
    ]
  );

  // count=52 成功
  const ok52 = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'req-52-events',
    title: '倒垃圾',
    date: '2027-01-01',
    time: '20:00',
    repeat: 'weekly',
    count: 52,
    now: NOW,
  });
  assert.equal(ok52.ok, true);
  assert.equal(ok52.eventIds.length, 52);
  assert.equal(countOf(db, 'events'), 52);
  assert.equal(countOf(db, 'grant_events'), 52);
  assert.equal(countOf(db, 'changes'), 52);
  assert.equal(countOf(db, 'audit'), 1);

  // count=53 拒绝且 0 行新增
  const bad53 = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_admin',
    requestId: 'req-53-events',
    title: '整理书桌',
    date: '2027-01-01',
    time: '20:00',
    repeat: 'weekly',
    count: 53,
    now: NOW,
  });
  assert.equal(bad53.ok, false);
  assert.equal(countOf(db, 'events'), 52);
  assert.equal(countOf(db, 'requests', "request_id = 'req-53-events'"), 0);

  // canonicalPayloadHash 键顺序无关
  const h1 = await canonicalPayloadHash({ b: 2, a: { y: 1, x: undefined, z: 3 } });
  const h2 = await canonicalPayloadHash({ a: { z: 3, y: 1 }, b: 2 });
  assert.equal(h1, h2);
  assert.equal(h1.length, 64);
});

test('C09 & 0 行防误提交：旧版本更新、3次重复第2条冲突整批回滚、并发竞争与幂等', async (t) => {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  await seedSpace(db);

  // 预置 2027-01-10 09:00 家庭清洁（由设备创建，带私密备注）
  const seedEv = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_admin',
    requestId: 'req-seed-clean',
    title: '家庭清洁',
    date: '2027-01-10',
    time: '09:00',
    note: '不要泄漏给AI',
    now: NOW,
  });
  assert.equal(seedEv.ok, true);
  const devEventId = seedEv.eventIds[0];

  // 1) 3 次重复第 2 条冲突 → 整批回滚，零孤立记录，不泄漏设备备注
  const dupBatch = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'req-dup-batch',
    title: ' 家庭　清洁 ',
    date: '2026-12-27',
    time: '09:00',
    repeat: 'biweekly',
    count: 3,
    now: NOW + 10,
  });
  assert.equal(dupBatch.ok, false);
  assert.equal(dupBatch.httpStatus, 409);
  assert.equal(dupBatch.code, 'duplicate_event');
  assert.ok(!JSON.stringify(dupBatch).includes('不要泄漏'));
  assert.equal(countOf(db, 'events'), 1);
  assert.equal(countOf(db, 'grant_events'), 0);
  assert.equal(countOf(db, 'changes'), 1);
  assert.equal(countOf(db, 'audit'), 1);
  assert.equal(countOf(db, 'requests', "status = 'applied'"), 1);
  assert.equal(db.prepare("SELECT write_count FROM grants WHERE grant_id = 'gr_gemini'").get().write_count, 0);

  // 2) Grant 创建 1 条并幂等重放 + 改载荷冲突
  const crPayload = {
    spaceId: 'sp_1',
    actorType: /** @type {const} */ ('grant'),
    actorId: 'gr_gemini',
    requestId: 'req-ai-create-1',
    title: '整理书架',
    date: '2027-01-15',
    time: '15:00',
    now: NOW + 20,
  };
  const cr1 = await createEvents(DB, crPayload);
  const cr2 = await createEvents(DB, crPayload);
  assert.equal(cr1.ok, true);
  assert.equal(cr2.ok, true);
  assert.equal(cr2.idempotent, true);
  assert.deepEqual(cr2.eventIds, cr1.eventIds);
  assert.equal(db.prepare("SELECT write_count FROM grants WHERE grant_id = 'gr_gemini'").get().write_count, 1);
  const crReuse = await createEvents(DB, { ...crPayload, title: '换个标题' });
  assert.equal(crReuse.ok, false);
  assert.equal(crReuse.httpStatus, 409);
  assert.equal(crReuse.code, 'request_id_reused');

  const aiEventId = cr1.eventIds[0];

  // 3) 设备更新至 revision=2，然后用旧 expectedVersion=1 更新 → 0 行不误提交
  const uOk = await updateEvent(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_editor',
    requestId: 'req-upd-ok-1',
    eventId: aiEventId,
    expectedVersion: 1,
    title: '整理书架',
    date: '2027-01-15',
    time: '16:00',
    now: NOW + 30,
  });
  assert.equal(uOk.ok, true);
  assert.equal(uOk.versions[aiEventId], 2);

  const reqsBefore = countOf(db, 'requests');
  const changesBefore = countOf(db, 'changes');
  const auditBefore = countOf(db, 'audit');
  const writesBefore = db.prepare("SELECT write_count FROM grants WHERE grant_id = 'gr_gemini'").get().write_count;

  const uStale = await updateEvent(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'req-upd-stale',
    eventId: aiEventId,
    expectedVersion: 1,
    title: '过期修改',
    date: '2027-01-15',
    time: '17:00',
    now: NOW + 40,
  });
  assert.equal(uStale.ok, false);
  assert.equal(uStale.code, 'version_conflict');
  assert.equal(uStale.currentVersion, 2);
  assert.equal(db.prepare('SELECT revision FROM events WHERE event_id = ?').get(aiEventId).revision, 2);
  assert.equal(countOf(db, 'requests'), reqsBefore);
  assert.equal(countOf(db, 'changes'), changesBefore);
  assert.equal(countOf(db, 'audit'), auditBefore);
  assert.equal(
    db.prepare("SELECT write_count FROM grants WHERE grant_id = 'gr_gemini'").get().write_count,
    writesBefore
  );

  // 4) 真正交错并发双改同一 expectedVersion=2 → 触发 SQL 0 行回滚闸门，恰好 1 胜 1 冲突
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  let paused = 0;
  const racingDB = {
    prepare: DB.prepare.bind(DB),
    async batch(stmts) {
      if (paused === 0) {
        paused++;
        await gate;
      }
      return DB.batch(stmts);
    },
  };
  const p1 = updateEvent(racingDB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'req-race-ai',
    eventId: aiEventId,
    expectedVersion: 2,
    title: 'AI抢写',
    date: '2027-01-15',
    time: '18:00',
    now: NOW + 50,
  });
  // 等 p1 读完 revision=2 并停在 batch 门栓处
  await new Promise((r) => setTimeout(r, 10));
  const p2 = updateEvent(racingDB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_editor',
    requestId: 'req-race-dev',
    eventId: aiEventId,
    expectedVersion: 2,
    title: '设备抢写',
    date: '2027-01-15',
    time: '19:00',
    now: NOW + 51,
  });
  const r2 = await p2;
  releaseGate();
  const r1 = await p1;
  assert.equal(r2.ok, true);
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'version_conflict');
  assert.equal(r1.currentVersion, 3);
  assert.equal(db.prepare('SELECT title, revision FROM events WHERE event_id = ?').get(aiEventId).title, '设备抢写');
  assert.equal(countOf(db, 'changes'), changesBefore + 1);
  assert.equal(countOf(db, 'audit'), auditBefore + 1);
  assert.equal(
    db.prepare("SELECT write_count FROM grants WHERE grant_id = 'gr_gemini'").get().write_count,
    writesBefore
  );

  // 5) 已成功更新后的回包丢失重试（expectedVersion=2，而事件已到 3）仍幂等返回 applied
  const retryRaceWin = await updateEvent(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_editor',
    requestId: 'req-race-dev',
    eventId: aiEventId,
    expectedVersion: 2,
    title: '设备抢写',
    date: '2027-01-15',
    time: '19:00',
    now: NOW + 52,
  });
  assert.equal(retryRaceWin.ok, true);
  assert.equal(retryRaceWin.idempotent, true);
  assert.equal(retryRaceWin.versions[aiEventId], 3);

  // 6) 暂态 DB 故障绝不写入 rejected
  const flakyDB = {
    prepare: DB.prepare.bind(DB),
    async batch() {
      throw new Error('SQLITE_BUSY: database is locked');
    },
  };
  await assert.rejects(
    createEvents(flakyDB, {
      spaceId: 'sp_1',
      actorType: 'device',
      actorId: 'dev_admin',
      requestId: 'req-transient-1',
      title: '暂态测试',
      date: '2027-02-01',
      time: '10:00',
    }),
    /SQLITE_BUSY/
  );
  assert.equal(countOf(db, 'requests', "request_id = 'req-transient-1'"), 0);
  assert.ok(devEventId);
});

test('额度临界：64 事件上限与 250 写入上限', async (t) => {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  await seedSpace(db, { spaceId: 'sp_quota', maxEvents: 64, maxWrites: 250 });

  // 61 条成功 + 4 条重复超 64 回滚 + 3 条恰好 64 成功
  const r52 = await createEvents(DB, {
    spaceId: 'sp_quota',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'q-events-52',
    title: '例行周事',
    date: '2027-01-01',
    time: '08:00',
    repeat: 'weekly',
    count: 52,
    now: NOW,
  });
  assert.equal(r52.ok, true);
  const r9 = await createEvents(DB, {
    spaceId: 'sp_quota',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'q-events-9',
    title: '例行月事',
    date: '2027-01-02',
    time: '08:00',
    repeat: 'monthly',
    count: 9,
    now: NOW + 1,
  });
  assert.equal(r9.ok, true);
  const r4Overflow = await createEvents(DB, {
    spaceId: 'sp_quota',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'q-events-overflow',
    title: '超额四条',
    date: '2027-01-03',
    time: '08:00',
    repeat: 'daily',
    count: 4,
    now: NOW + 2,
  });
  assert.equal(r4Overflow.ok, false);
  assert.equal(r4Overflow.httpStatus, 429);
  assert.equal(r4Overflow.code, 'quota_exceeded');
  assert.equal(countOf(db, 'grant_events'), 61);
  assert.equal(db.prepare("SELECT write_count FROM grants WHERE grant_id = 'gr_gemini'").get().write_count, 2);

  const r3Fit = await createEvents(DB, {
    spaceId: 'sp_quota',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'q-events-fit3',
    title: '恰好三条',
    date: '2027-01-04',
    time: '08:00',
    repeat: 'daily',
    count: 3,
    now: NOW + 3,
  });
  assert.equal(r3Fit.ok, true);
  assert.equal(countOf(db, 'grant_events'), 64);

  // 直接把 write_count 置为 249 验证 250 临界
  db.prepare("UPDATE grants SET write_count = 249 WHERE space_id = 'sp_quota' AND grant_id = 'gr_gemini'").run();
  const targetId = r3Fit.eventIds[0];
  const w250 = await updateEvent(DB, {
    spaceId: 'sp_quota',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'q-write-250',
    eventId: targetId,
    expectedVersion: 1,
    title: '第二百五十次',
    date: '2027-01-04',
    time: '09:00',
    now: NOW + 4,
  });
  assert.equal(w250.ok, true);
  assert.equal(db.prepare("SELECT write_count FROM grants WHERE grant_id = 'gr_gemini'").get().write_count, 250);

  // 251 次被拒 429，且不写 requests
  const w251 = await updateEvent(DB, {
    spaceId: 'sp_quota',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'q-write-251',
    eventId: targetId,
    expectedVersion: 2,
    title: '超额写入',
    date: '2027-01-04',
    time: '10:00',
    now: NOW + 5,
  });
  assert.equal(w251.ok, false);
  assert.equal(w251.httpStatus, 429);
  assert.equal(countOf(db, 'requests', "request_id = 'q-write-251'"), 0);

  // 第 250 次的幂等重试仍成功
  const retry250 = await updateEvent(DB, {
    spaceId: 'sp_quota',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'q-write-250',
    eventId: targetId,
    expectedVersion: 1,
    title: '第二百五十次',
    date: '2027-01-04',
    time: '09:00',
    now: NOW + 6,
  });
  assert.equal(retry250.ok, true);
  assert.equal(retry250.idempotent, true);
});

test('权限边界、撤销审计 undoAudit、增量同步 syncChanges 与 cursorExpired', async (t) => {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  await seedSpace(db);

  // viewer 禁写禁删
  const vw = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_viewer',
    requestId: 'req-viewer-create',
    title: '越权新增',
    date: '2027-01-10',
    time: '10:00',
  });
  assert.equal(vw.ok, false);
  assert.equal(vw.httpStatus, 403);

  // 只读 grant 禁写
  const ro = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_ro',
    requestId: 'req-ro-create',
    title: '只读越权',
    date: '2027-01-10',
    time: '10:00',
  });
  assert.equal(ro.ok, false);
  assert.equal(ro.httpStatus, 403);

  // Gemini 创建事件，Dot 与 Gemini 相互不可见
  const g1 = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'req-g1-create',
    title: 'Gemini事项',
    date: '2027-01-10',
    time: '10:00',
    now: NOW + 1,
  });
  const d1 = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_admin',
    requestId: 'req-dev-priv',
    title: '家庭私密日程',
    date: '2027-01-11',
    time: '11:00',
    note: '绝不返回给grant',
    now: NOW + 2,
  });
  const gList = await listGrantEvents(DB, { spaceId: 'sp_1', grantId: 'gr_gemini' });
  const dotList = await listGrantEvents(DB, { spaceId: 'sp_1', grantId: 'gr_dot' });
  assert.equal(gList.ok, true);
  assert.deepEqual(gList.events.map((e) => e.title), ['Gemini事项']);
  assert.equal('note' in gList.events[0], false);
  assert.deepEqual(dotList.events, []);

  // Dot 跨授权修改 Gemini 事件被拒且不泄漏标题
  const dotCross = await updateEvent(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_dot',
    requestId: 'req-dot-cross',
    eventId: g1.eventIds[0],
    expectedVersion: 1,
    title: '篡改',
    date: '2027-01-10',
    time: '12:00',
  });
  assert.equal(dotCross.ok, false);
  assert.equal(dotCross.httpStatus, 404);
  assert.ok(!JSON.stringify(dotCross).includes('Gemini事项'));

  // 未开删除权限的 grant 禁删、禁 undoAudit；editor 禁 undoAudit
  const gDel = await deleteEvent(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_gemini',
    requestId: 'req-grant-del',
    eventId: g1.eventIds[0],
    expectedVersion: 1,
  });
  assert.equal(gDel.ok, false);
  assert.equal(gDel.httpStatus, 403);

  const audits = await listAudit(DB, { spaceId: 'sp_1' });
  assert.equal(audits.ok, true);
  const gAuditId = audits.items.find((a) => a.requestId === 'req-g1-create').auditId;
  assert.equal(
    (
      await undoAudit(DB, {
        spaceId: 'sp_1',
        actorType: 'grant',
        actorId: 'gr_gemini',
        auditId: gAuditId,
      })
    ).httpStatus,
    403
  );
  assert.equal(
    (
      await undoAudit(DB, {
        spaceId: 'sp_1',
        actorType: 'device',
        actorId: 'dev_editor',
        auditId: gAuditId,
      })
    ).httpStatus,
    403
  );

  // admin 软删除设备事件，viewer 删除被拒
  assert.equal(
    (
      await deleteEvent(DB, {
        spaceId: 'sp_1',
        actorType: 'device',
        actorId: 'dev_viewer',
        requestId: 'req-viewer-del',
        eventId: d1.eventIds[0],
        expectedVersion: 1,
      })
    ).httpStatus,
    403
  );
  const devDel = await deleteEvent(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_editor',
    requestId: 'req-dev-del',
    eventId: d1.eventIds[0],
    expectedVersion: 1,
    now: NOW + 3,
  });
  assert.equal(devDel.ok, true);

  // admin 撤销 Gemini 创建成功，并更新原请求状态为 undone
  const undone = await undoAudit(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_admin',
    auditId: gAuditId,
    now: NOW + 4,
  });
  assert.equal(undone.ok, true);
  assert.equal(
    (
      await getRequestStatus(DB, {
        spaceId: 'sp_1',
        actorType: 'grant',
        actorId: 'gr_gemini',
        requestId: 'req-g1-create',
      })
    ).status,
    'undone'
  );
  // 再次用新 requestId 撤销同一 audit 报 409
  const undoAgain = await undoAudit(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_admin',
    auditId: gAuditId,
    requestId: 'req-undo-again',
    now: NOW + 5,
  });
  assert.equal(undoAgain.ok, false);
  assert.equal(undoAgain.httpStatus, 409);

  // 撤销后再查 listGrantEvents 应为空
  assert.deepEqual((await listGrantEvents(DB, { spaceId: 'sp_1', grantId: 'gr_gemini' })).events, []);

  // 已撤销 grant 拒写且拒读
  db.prepare("UPDATE grants SET status = 'revoked', revoked_at = ? WHERE space_id = 'sp_1' AND grant_id = 'gr_ro'").run(NOW + 5);
  assert.equal((await listGrantEvents(DB, { spaceId: 'sp_1', grantId: 'gr_ro' })).httpStatus, 401);
  assert.equal(
    (
      await createEvents(DB, {
        spaceId: 'sp_1',
        actorType: 'grant',
        actorId: 'gr_ro',
        requestId: 'req-revoked-grant',
        title: '撤销后新增',
        date: '2027-01-10',
        time: '10:00',
      })
    ).httpStatus,
    401
  );

  // undoAudit：event_delete 撤销恢复 + event_update 撤销及版本变化拦截 409
  const delAuditId = (await listAudit(DB, { spaceId: 'sp_1' })).items.find((a) => a.requestId === 'req-dev-del').auditId;
  const restored = await undoAudit(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_admin',
    auditId: delAuditId,
    requestId: 'req-undo-del-1',
    now: NOW + 6,
  });
  assert.equal(restored.ok, true);
  assert.equal(db.prepare('SELECT deleted_at, revision FROM events WHERE event_id = ?').get(d1.eventIds[0]).deleted_at, null);
  const upd1 = await updateEvent(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_editor',
    requestId: 'req-dev-upd-1',
    eventId: d1.eventIds[0],
    expectedVersion: restored.versions[d1.eventIds[0]],
    title: '改后标题',
    date: '2027-01-12',
    time: '12:00',
    now: NOW + 7,
  });
  assert.equal(upd1.ok, true);
  const upd1AuditId = (await listAudit(DB, { spaceId: 'sp_1' })).items.find((a) => a.requestId === 'req-dev-upd-1').auditId;
  const upd2 = await updateEvent(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_editor',
    requestId: 'req-dev-upd-2',
    eventId: d1.eventIds[0],
    expectedVersion: upd1.versions[d1.eventIds[0]],
    title: '再次修改',
    date: '2027-01-13',
    time: '13:00',
    now: NOW + 8,
  });
  assert.equal(upd2.ok, true);
  const undoStale = await undoAudit(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_admin',
    auditId: upd1AuditId,
    requestId: 'req-undo-stale',
    now: NOW + 9,
  });
  assert.equal(undoStale.ok, false);
  assert.equal(undoStale.httpStatus, 409);
  const upd2AuditId = (await listAudit(DB, { spaceId: 'sp_1' })).items.find((a) => a.requestId === 'req-dev-upd-2').auditId;
  const undoUpd2 = await undoAudit(DB, {
    spaceId: 'sp_1',
    actorType: 'device',
    actorId: 'dev_admin',
    auditId: upd2AuditId,
    requestId: 'req-undo-upd2',
    now: NOW + 10,
  });
  assert.equal(undoUpd2.ok, true);
  assert.equal(db.prepare('SELECT title, date, time FROM events WHERE event_id = ?').get(d1.eventIds[0]).title, '改后标题');

  // listGrantEvents 游标分页（limit=2）
  const dotBatch = await createEvents(DB, {
    spaceId: 'sp_1',
    actorType: 'grant',
    actorId: 'gr_dot',
    requestId: 'req-dot-page',
    title: '分页事项',
    date: '2027-03-01',
    time: '09:00',
    repeat: 'daily',
    count: 3,
    now: NOW + 11,
  });
  assert.equal(dotBatch.ok, true);
  const gp1 = await listGrantEvents(DB, { spaceId: 'sp_1', grantId: 'gr_dot', limit: 2 });
  assert.equal(gp1.ok, true);
  assert.equal(gp1.events.length, 2);
  assert.ok(gp1.nextCursor);
  const gp2 = await listGrantEvents(DB, { spaceId: 'sp_1', grantId: 'gr_dot', cursor: gp1.nextCursor, limit: 2 });
  assert.equal(gp2.ok, true);
  assert.equal(gp2.events.length, 1);
  assert.equal(gp2.nextCursor, null);

  // 增量分页 syncChanges(since, limit)（现有 11 条 changes：g1 create、d1 create、d1 del、g1 undo、del undo、upd1、upd2、upd2 undo、dot*3）
  const p1 = await syncChanges(DB, 'sp_1', 0, 2, NOW + 12);
  assert.equal(p1.ok, true);
  assert.equal(p1.cursorExpired, false);
  assert.equal(p1.more, true);
  assert.deepEqual(p1.changes.map((c) => c.seq), [1, 2]);
  const p2 = await syncChanges(DB, 'sp_1', p1.cursor, 2, NOW + 13);
  assert.equal(p2.more, true);
  assert.deepEqual(p2.changes.map((c) => c.seq), [3, 4]);
  assert.equal(p2.changes[0].changeType, 'delete');
  assert.equal(p2.changes[0].event, null);
  const pAll = await syncChanges(DB, 'sp_1', 0, 50, NOW + 14);
  assert.equal(pAll.more, false);
  assert.equal(pAll.cursor, 11);
  const pEmpty = await syncChanges(DB, 'sp_1', pAll.cursor, 2, NOW + 15);
  assert.deepEqual(pEmpty.changes, []);
  assert.equal(pEmpty.cursor, 11);

  // min_seq 压缩后 cursorExpired 检测
  db.prepare("UPDATE spaces SET min_seq = 10 WHERE space_id = 'sp_1'").run();
  const expired = await syncChanges(DB, 'sp_1', 8, 10, NOW + 16);
  assert.equal(expired.cursorExpired, true);
  assert.deepEqual(expired.changes, []);
  const valid = await syncChanges(DB, 'sp_1', 9, 10, NOW + 17);
  assert.equal(valid.cursorExpired, false);
  assert.deepEqual(valid.changes.map((c) => c.seq), [10, 11]);
});

test('0003 → 0004 仅增量，无回填，按时间和事件复合主键查槽', async t => {
  const migrations = [];
  const { db } = await cloudAgendaD1({ afterMigration(db, file) {
    migrations.push(file.slice(0, 4));
    if (!file.startsWith('0003')) return;
    db.exec(`
      INSERT INTO spaces(space_id,name,created_at,updated_at) VALUES ('s','测试',1,1);
      INSERT INTO events(space_id,event_id,title,title_norm,date,source_type,source_id,created_at,updated_at,
        updated_by_type,updated_by_id,last_mutation_id,push_at)
      VALUES ('s','e','测试','测试','2027-01-01','device','d',1,1,'device','d','seed',123)`);
  } });
  t.after(() => db.close());
  assert.deepEqual(migrations.slice(0, 4), ['0001', '0002', '0003', '0004']);
  assert.deepEqual(Object.values(db.prepare('SELECT push_at,push_plan_json,push_used_json FROM events').get()), [123, null, null]);
  assert.equal(countOf(db, 'event_push_slots'), 0);
  assert.throws(() => db.exec("UPDATE events SET push_plan_json='{}'"), /CHECK/);
  assert.throws(() => db.exec("UPDATE events SET push_used_json='[1,2,3,4,5,6,7]'"), /CHECK/);
  const plan = sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(r => r.detail).join(' ');
  const due = plan(`SELECT e.revision FROM event_push_slots s JOIN events e
    ON e.space_id=s.space_id AND e.event_id=s.event_id AND s.event_revision=e.revision
    WHERE s.trigger_at BETWEEN 100 AND 200 ORDER BY s.trigger_at,s.space_id,s.event_id`);
  assert.match(due, /ix_slot_due/);
  assert.match(due, /sqlite_autoindex_events_1/);
  assert.match(plan("SELECT event_id FROM push_deliveries WHERE click_tag='t'"), /ix_delivery_click/);
  assert.match(plan("SELECT event_id FROM push_deliveries WHERE space_id='s' AND device_id='d' AND budget_at>0"), /ix_delivery_budget/);
  assert.throws(() => db.exec("INSERT INTO event_push_slots VALUES ('other','e',123,1,'base')"), /FOREIGN KEY/);
  db.exec("INSERT INTO event_push_slots VALUES ('s','e',123,1,'base'); DELETE FROM events");
  assert.equal(countOf(db, 'event_push_slots'), 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

const admin = { spaceId: 'sp_1', actorType: 'device', actorId: 'dev_admin', now: NOW };
const scheduled = { title: '取包裹', date: '2027-01-02', time: '15:00' };
const anchor = Date.parse('2027-01-02T07:00:00Z');
const multi = {
  slotsEnabled: true, pushPlan: { mode: 'slots', follow: 'follow10_30' },
  reminders: ['d1', 'm15', 'm0'].map(preset => ({ kind: 'preset', preset })),
};

async function slotFixture(t) {
  const { db, DB } = await cloudAgendaD1();
  t.after(() => db.close());
  await seedSpace(db);
  const create = async (extra = {}) => {
    const r = await createEvents(DB, { ...admin, ...scheduled, ...multi, requestId: 'create_slots', ...extra });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.eventIds[0];
  };
  const row = () => db.prepare('SELECT * FROM events').get();
  const slots = () => db.prepare('SELECT trigger_at,event_revision,kind FROM event_push_slots ORDER BY trigger_at').all();
  const undo = (requestId, now = NOW) => undoAudit(DB, {
    ...admin, now, auditId: db.prepare('SELECT audit_id FROM audit WHERE request_id=?').get(requestId).audit_id,
  });
  function deliveries() {
    db.exec(`INSERT OR IGNORE INTO push_subscriptions(space_id, device_id, generation, state, updated_at)
      VALUES ('sp_1','dev_admin','g','disabled',1)`);
    for (const [offset, state, dispatch] of [[0, 'pending', null], [10, 'sending', null], [30, 'sending', 1]]) {
      db.prepare(`INSERT INTO push_deliveries(space_id,event_id,trigger_at,device_id,event_revision,generation,
        state,next_at,claim_id,lease_until,dispatch_at,updated_at)
        VALUES ('sp_1',?,?,'dev_admin',?,'g',?,1,'claim',123,?,1)`)
        .run(row().event_id, anchor + offset * 60000, row().revision, state, dispatch);
    }
  }
  return { db, DB, create, row, slots, undo, deliveries };
}

test('52 项各五槽，单句 ≤100 参数，整批撤销与第 k 项失败回滚', async t => {
  const { db, DB, create, slots, undo, deliveries } = await slotFixture(t);
  const prepare = DB.prepare;
  DB.prepare = sql => ({ bind(...args) {
    assert.ok(args.length <= 100);
    return prepare(sql).bind(...args);
  } });
  await create({ repeat: 'daily', count: 52 });
  assert.equal(slots().length, 260);
  deliveries();
  assert.equal((await undo('create_slots')).ok, true);
  assert.equal(slots().length, 0);
  assert.equal(countOf(db, 'events', 'deleted_at IS NOT NULL'), 52);
  assert.equal(countOf(db, 'push_deliveries', "state='skipped'"), 2);
  await create({ date: '2027-01-03', requestId: 'conflict_seed' });
  const conflict = await createEvents(DB, { ...admin, ...scheduled, ...multi, requestId: 'series_again', repeat: 'daily', count: 52 });
  assert.equal(conflict.httpStatus, 409);
  assert.equal(slots().length, 5);
  assert.equal(countOf(db, 'events'), 53);
});

test('标题和备注仅刷新存量槽，未出网领取失效，显式清空不降级，旧载荷哈希不变', async t => {
  const { db, DB, create, slots, row, undo, deliveries } = await slotFixture(t);
  const eventId = await create();
  deliveries();
  db.exec("DELETE FROM event_push_slots WHERE kind='base'");
  const edit = { ...admin, ...scheduled, eventId, expectedVersion: 1, title: '取衣服', note: '门口', requestId: 'title_edit' };
  assert.equal((await updateEvent(DB, edit)).ok, true);
  assert.deepEqual(slots().map(s => s.event_revision), [2, 2, 2]);
  assert.deepEqual(db.prepare('SELECT state,event_revision,claim_id,lease_until FROM push_deliveries ORDER BY trigger_at').all().map(Object.values),
    [['pending', 2, 'claim', 123], ['skipped', 1, null, null], ['sending', 1, 'claim', 123]]);
  assert.equal(db.prepare("SELECT payload_hash FROM requests WHERE request_id='title_edit'").get().payload_hash,
    await canonicalPayloadHash({ action: 'update', ...scheduled, title: edit.title, note: edit.note, eventId,
      expectedVersion: 1, reminders: null, status: null }));
  assert.equal((await undo('title_edit')).ok, true);
  assert.equal(slots().length, 3);
  assert.equal((await updateEvent(DB, { ...edit, expectedVersion: 3, requestId: 'clear_slots', reminders: [] })).ok, true);
  assert.equal(slots().length, 0);
  assert.equal(row().push_at, null);
  assert.deepEqual(JSON.parse(row().push_plan_json), { mode: 'slots', follow: 'none' });
  assert.equal(countOf(db, 'push_deliveries', "state='skipped'"), 2);
});

for (const action of ['done', 'cancelled', 'delete', 'move', 'grant']) {
  test('关闭新写入后仍失效及撤销，只恢复未来槽并保留用量：' + action, async t => {
    const { db, DB, create, row, slots, undo, deliveries } = await slotFixture(t);
    const eventId = await create();
    deliveries();
    db.exec("UPDATE events SET push_used_json='[1234567890123]'");
    db.prepare("INSERT INTO grant_events VALUES ('sp_1','gr_gemini',?,1,'device','dev_admin')").run(eventId);
    const change = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'change_slots' };
    if (action === 'grant') Object.assign(change, { actorType: 'grant', actorId: 'gr_gemini' });
    const move = ['move', 'grant'].includes(action);
    const result = action === 'delete' ? await deleteEvent(DB, change) :
      await updateEvent(DB, { ...change, ...(move ? { date: '2027-01-03' } : { status: action }) });
    assert.equal(result.ok, true);
    assert.equal(row().push_at, null);
    assert.equal(slots().length, move ? 3 : 0);
    assert.ok(slots().every(s => s.kind !== 'follow' && s.event_revision === 2));
    assert.equal(countOf(db, 'push_deliveries', "state='skipped' AND claim_id IS NULL AND lease_until IS NULL"), 2);
    assert.equal((await undo('change_slots', anchor)).ok, true);
    assert.deepEqual(slots().map(Object.values), [[anchor + 600000, 3, 'follow'], [anchor + 1800000, 3, 'follow']]);
    assert.equal(row().push_used_json, '[1234567890123]');
    assert.equal(countOf(db, 'push_deliveries', "state='skipped'"), 2);
    assert.doesNotMatch(JSON.stringify(await listGrantEvents(DB, { spaceId: 'sp_1', grantId: 'gr_gemini' })), /push_used|pushUsed|1234567890123/);
  });
}

test('停止跨 AI 改期、撤销、删除保持，稍后只恢复单一未来替代项', async t => {
  const { db, DB, create, row, slots, undo } = await slotFixture(t);
  const eventId = await create();
  db.prepare("INSERT INTO grant_events VALUES ('sp_1','gr_gemini',?,1,'device','dev_admin')").run(eventId);
  db.exec(`DELETE FROM event_push_slots; UPDATE events SET push_plan_json='{"mode":"stopped"}', push_used_json='[1,2]'`);
  const edit = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'grant_move', date: '2027-01-03' };
  assert.equal((await updateEvent(DB, { ...edit, actorType: 'grant', actorId: 'gr_gemini' })).ok, true);
  assert.equal(slots().length, 0);
  assert.equal((await undo(edit.requestId)).ok, true);
  assert.equal((await deleteEvent(DB, { ...edit, expectedVersion: 3, requestId: 'delete_stop' })).ok, true);
  assert.equal((await undo('delete_stop')).ok, true);
  assert.equal(row().push_at, null);
  assert.equal(row().push_used_json, '[1,2]');
  assert.deepEqual(JSON.parse(row().push_plan_json), { mode: 'stopped' });
  assert.equal(slots().length, 0);
  const at = anchor + 3600000;
  db.prepare('UPDATE events SET push_plan_json=?').run(JSON.stringify({ mode: 'snooze', at }));
  db.prepare("INSERT INTO event_push_slots VALUES ('sp_1',?,?,5,'snooze')").run(eventId, at);
  assert.equal((await updateEvent(DB, { ...edit, expectedVersion: 5, requestId: 'move_snooze' })).ok, true);
  assert.equal(slots().length, 3);
  assert.equal((await undo('move_snooze', anchor)).ok, true);
  assert.deepEqual(slots().map(Object.values), [[at, 7, 'snooze']]);
  assert.equal(row().date, scheduled.date);
  assert.equal(row().time, scheduled.time);
  assert.equal(row().status, 'active');
  assert.deepEqual(JSON.parse(row().reminders_json), multi.reminders);
});

test('CAS 读后撞版：逐句确认守卫零写入，CHECK 回滚，槽插入故障也整批回滚', async t => {
  const { db, DB, create, row, slots, deliveries } = await slotFixture(t);
  const eventId = await create();
  deliveries();
  const edit = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'race_move', time: '16:00' };
  const original = slots();
  const batch = DB.batch;
  let checked = 0;
  DB.batch = stmts => {
    db.exec("UPDATE events SET revision=2,last_mutation_id='other'");
    return batch(stmts.map(stmt => ({ run() {
      const result = stmt.run();
      assert.equal(result.meta.changes, 0);
      checked++;
      return result;
    } })));
  };
  assert.equal((await updateEvent(DB, edit)).httpStatus, 409);
  assert.equal(checked, 6);
  DB.batch = stmts => batch(stmts.map((stmt, i) => i !== 2 ? stmt : { run() { throw Error('slot fault'); } }));
  await assert.rejects(updateEvent(DB, { ...edit, expectedVersion: 2 }), /slot fault/);
  assert.deepEqual(slots(), original);
  assert.equal(row().revision, 2);
  assert.equal(row().time, scheduled.time);
  assert.equal(countOf(db, 'push_deliveries', "state='skipped'"), 0);
  for (const table of ['requests', 'changes', 'audit']) assert.equal(countOf(db, table), 1);
});

test('未传计划保持旧单次与旧哈希，纯改文案不回填，显式转换才建槽并作废旧投递', async t => {
  const { db, DB, create, row, slots, undo, deliveries } = await slotFixture(t);
  const eventId = await create({ pushPlan: undefined });
  assert.equal(row().push_at, anchor);
  assert.equal(row().push_plan_json, null);
  assert.equal(slots().length, 0);
  assert.equal(db.prepare('SELECT payload_hash FROM requests').get().payload_hash, await canonicalPayloadHash({
    action: 'create', ...scheduled, count: 1, repeat: 'none', note: '', reminders: multi.reminders,
  }));
  const edit = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'old_title', title: '取包裹和信' };
  db.exec('UPDATE events SET push_at=NULL');
  assert.equal((await updateEvent(DB, edit)).ok, true);
  assert.equal(row().push_at, null);
  assert.equal((await undo(edit.requestId)).ok, true);
  assert.equal(row().push_at, null);
  db.prepare('UPDATE events SET push_at=?').run(anchor);
  deliveries();
  assert.equal((await updateEvent(DB, { ...edit, ...multi, expectedVersion: 3, requestId: 'convert_plan' })).ok, true);
  assert.equal(row().push_at, null);
  assert.equal(slots().length, 5);
  assert.equal(countOf(db, 'push_deliveries', "state='skipped'"), 2);
});

test('盲审 P1① 首次转换并清空后撤销，旧准点只还原为未来槽，保留消耗', async t => {
  const { db, DB, create, row, slots, undo } = await slotFixture(t);
  const eventId = await create({ pushPlan: undefined, reminders: defaultReminders(scheduled.time) });
  assert.equal(row().push_at, anchor);
  db.exec("UPDATE events SET push_used_json='[1234567890123]'");
  const change = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'convert_clear',
    slotsEnabled: true, pushPlan: { mode: 'slots', follow: 'none' }, reminders: [] };
  assert.equal((await updateEvent(DB, change)).ok, true);
  assert.equal(slots().length, 0);
  assert.equal((await undo(change.requestId)).ok, true);
  assert.equal(row().push_at, null);
  assert.deepEqual(JSON.parse(row().push_plan_json), { ...change.pushPlan, legacySingle: true });
  assert.deepEqual(slots().map(Object.values), [[anchor, 3, 'onTime']]);
  assert.equal(row().push_used_json, '[1234567890123]');
});

for (const [scenario, patch] of [
  ['A 改文案', { title: '取包裹和信', note: '门口' }],
  ['B 加 h1 保留 m0', { reminders: ['h1', 'm0'].map(preset => ({ kind: 'preset', preset })) }],
]) {
  test('盲审 P1② 到期窗口内 legacy 更新及撤销保留同轮 pending：' + scenario, async t => {
    const { db, DB, create, row, undo, deliveries } = await slotFixture(t);
    const eventId = await create({ slotsEnabled: false, pushPlan: undefined, reminders: defaultReminders(scheduled.time) });
    deliveries();
    const change = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'edit_old_due', ...patch, now: anchor + 60000 };
    const check = () => {
      assert.equal(row().push_plan_json, null);
      assert.equal(row().push_at, anchor);
      assert.deepEqual(db.prepare('SELECT state,event_revision FROM push_deliveries ORDER BY trigger_at').all().map(Object.values),
        [['pending', 1], ['skipped', 1], ['sending', 1]]);
    };
    assert.equal((await updateEvent(DB, change)).ok, true);
    check();
    assert.equal((await undo(change.requestId, change.now + 1000)).ok, true);
    check();
  });
}

test('盲审 P2① daily 系列按每项日期平移 abs，存储与槽一致，原请求不变', async t => {
  const { db, create } = await slotFixture(t);
  const reminders = [{ kind: 'abs', at: '2027-01-01T23:50' }];
  await create({ repeat: 'daily', count: 3, pushPlan: { mode: 'slots', follow: 'none' }, reminders });
  const rows = db.prepare(`SELECT date, json_extract(reminders_json,'$[0].at'), trigger_at
    FROM events JOIN event_push_slots USING(space_id,event_id) ORDER BY date`).all();
  assert.deepEqual(rows.map(Object.values), [1, 2, 3].map(i =>
    ['2027-01-0' + (i + 1), '2027-01-0' + i + 'T23:50', Date.UTC(2027, 0, i, 15, 50)]));
  assert.equal(reminders[0].at, '2027-01-01T23:50');
});

test('旧审计无 refresh 字段，撤销同一单次仍保留窗口内 pending', async t => {
  const { db, DB, create, row, undo, deliveries } = await slotFixture(t);
  const eventId = await create({ pushPlan: undefined, reminders: defaultReminders(scheduled.time) });
  deliveries();
  const change = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'old_snapshot', note: '门口', now: anchor };
  assert.equal((await updateEvent(DB, change)).ok, true);
  db.exec(`UPDATE audit SET before_json=json_remove(before_json,'$.refresh','$.pushPlan') WHERE action='event_update'`);
  assert.equal((await undo(change.requestId, anchor + 60000)).ok, true);
  assert.equal(row().push_at, anchor);
  assert.equal(countOf(db, 'push_deliveries', "state='pending'"), 1);
});

for (const [name, reminders, mode] of [
  ['多选', multi.reminders, 'stopped'],
  ['未知规则', [{ kind: 'preset', preset: 'other' }], 'stopped'],
  ['过点', defaultReminders(scheduled.time), 'slots'],
]) {
  test('撤销首次转换不得扩发、补发或退回单次：' + name, async t => {
    const { DB, create, row, slots, undo } = await slotFixture(t);
    const eventId = await create({ pushPlan: undefined, reminders });
    const change = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'unsafe_conversion',
      slotsEnabled: true, pushPlan: { mode: 'slots', follow: 'none' }, reminders: [] };
    assert.equal((await updateEvent(DB, change)).ok, true);
    assert.equal((await undo(change.requestId, name === '过点' ? anchor : NOW)).ok, true);
    assert.equal(row().push_at, null);
    assert.equal(JSON.parse(row().push_plan_json).mode, mode);
    assert.deepEqual(JSON.parse(row().reminders_json), reminders);
    assert.equal(slots().length, 0);
  });
}

for (const [name, presets, expectedMode] of [
  ['同分钟不同语义', ['morning8', 'm0'], 'stopped'],
  ['仅 id 不同的重复准点', ['m0', 'm0'], 'slots'],
]) {
  test('二轮 P1 旧规则撤销转换后关开关改期：' + name, async t => {
    const { DB, create, row, slots, undo } = await slotFixture(t);
    const reminders = presets.map((preset, i) => ({ id: String(i), kind: 'preset', preset }));
    const eventId = await create({ time: '08:00', pushPlan: undefined, reminders });
    const edit = { ...admin, ...scheduled, eventId, time: '08:00', expectedVersion: 1, requestId: 'convert_eight',
      slotsEnabled: true, pushPlan: { mode: 'slots', follow: 'none' }, reminders: [] };
    assert.equal((await updateEvent(DB, edit)).ok, true);
    assert.equal((await undo(edit.requestId)).ok, true);
    const restored = [JSON.parse(row().push_plan_json)?.mode, row().push_at, slots().length];
    assert.equal((await updateEvent(DB, { ...admin, ...scheduled, eventId, expectedVersion: 3,
      requestId: 'move_nine', slotsEnabled: false, time: '09:00' })).ok, true);
    assert.deepEqual(slots().map(s => s.trigger_at), expectedMode === 'slots' ? [Date.parse('2027-01-02T01:00Z')] : []);
    assert.deepEqual(restored, [expectedMode, null, Number(expectedMode === 'slots')]);
    assert.equal(JSON.parse(row().push_plan_json).mode, expectedMode);
    assert.equal(row().push_at, null);
    assert.deepEqual(JSON.parse(row().reminders_json), reminders);
  });
}

test('二轮 P2a 旧审计纯备注撤销保留从未投影的 NULL', async t => {
  const { db, DB, create, row, undo, slots } = await slotFixture(t);
  const eventId = await create({ pushPlan: undefined, reminders: defaultReminders(scheduled.time) });
  db.exec('UPDATE events SET push_at=NULL');
  const change = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'old_silent_note', note: '门口' };
  assert.equal((await updateEvent(DB, change)).ok, true);
  db.exec(`UPDATE audit SET before_json=json_remove(before_json,'$.refresh','$.pushPlan','$.legacySilent')
    WHERE action='event_update'`);
  assert.equal(row().push_at, null);
  assert.equal((await undo(change.requestId)).ok, true);
  assert.equal(row().note, '');
  assert.equal(row().push_at, null);
  assert.equal(row().push_plan_json, null);
  assert.equal(slots().length, 0);
});

for (const undoOld of [false, true]) {
  test('二轮 P2b 原约变动但触发同刻，作废旧 pending：' + (undoOld ? '撤销旧改期' : '直接改期'), async t => {
    const { db, DB, create, row, undo, deliveries } = await slotFixture(t);
    const eventId = await create({ pushPlan: undefined, reminders: defaultReminders(scheduled.time) });
    if (!undoOld) deliveries();
    const change = { ...admin, ...scheduled, eventId, expectedVersion: 1, requestId: 'move_same_trigger',
      time: '15:30', reminders: [{ kind: 'preset', preset: 'm30' }] };
    assert.equal((await updateEvent(DB, change)).ok, true);
    if (undoOld) {
      db.exec(`UPDATE audit SET before_json=json_remove(before_json,'$.refresh','$.pushPlan') WHERE action='event_update'`);
      deliveries();
      assert.equal((await undo(change.requestId)).ok, true);
    }
    assert.equal(row().push_at, anchor);
    assert.deepEqual(Object.values(db.prepare('SELECT state,claim_id,lease_until FROM push_deliveries WHERE trigger_at=?').get(anchor)),
      ['skipped', null, null]);
    assert.equal(countOf(db, 'push_deliveries', "state='sending' AND dispatch_at IS NOT NULL"), 1);
  });
}
