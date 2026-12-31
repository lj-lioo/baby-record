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
