// @ts-check
// 云端普通日程原子仓储层（D1 batch() + last_mutation_id + requests CHECK 闸门，零 TRIGGER）。

import {
  DomainError,
  MAX_GRANT_EVENTS,
  MAX_GRANT_WRITES,
  canonicalPayloadHash,
  defaultReminders,
  expandRepeatDates,
  isValidDateStr,
  isValidRequestId,
  isValidTimeStr,
  normalizeTitle,
  rebaseRemindersOnUpdate,
  validateTitle,
} from './domain.mjs';

/**
 * @typedef {'device' | 'grant'} ActorType
 */

/**
 * @typedef {'active' | 'done' | 'cancelled'} EventStatus
 */

/**
 * @typedef {{ first: () => Promise<any> | any, all: () => Promise<{ results: any[] }> | { results: any[] }, run: () => Promise<{ meta?: { changes?: number } }> | { meta?: { changes?: number } } }} D1BoundStatement
 */

/**
 * @typedef {{ prepare: (sql: string) => { bind: (...args: any[]) => D1BoundStatement }, batch: (statements: D1BoundStatement[]) => Promise<any[]> | any[] }} D1Like
 */

/**
 * @typedef {Object} RepoOkWriteResult
 * @property {true} ok
 * @property {200} httpStatus
 * @property {string} requestId
 * @property {'applied' | 'undone'} status
 * @property {'cloud'} mode
 * @property {string[]} eventIds
 * @property {Record<string, number>} versions
 * @property {number} committedAt
 * @property {boolean} [idempotent]
 */

/**
 * @typedef {Object} RepoErrResult
 * @property {false} ok
 * @property {number} httpStatus
 * @property {'rejected' | 'conflict' | 'error'} status
 * @property {string} code
 * @property {string} message
 * @property {string} [requestId]
 * @property {number} [currentVersion]
 */

/**
 * @typedef {RepoOkWriteResult | RepoErrResult} RepoWriteResult
 */

/**
 * @typedef {Object} CreateEventsInput
 * @property {string} spaceId
 * @property {ActorType} actorType
 * @property {string} actorId
 * @property {string} requestId
 * @property {string} title
 * @property {string} date
 * @property {string} [time]
 * @property {string | null} [repeat]
 * @property {number} [count]
 * @property {string} [note]
 * @property {import('./domain.mjs').ReminderItem[]} [reminders]
 * @property {number} [now]
 */

/**
 * @typedef {Object} UpdateEventInput
 * @property {string} spaceId
 * @property {ActorType} actorType
 * @property {string} actorId
 * @property {string} requestId
 * @property {string} eventId
 * @property {number} expectedVersion
 * @property {string} title
 * @property {string} date
 * @property {string} [time]
 * @property {string} [note]
 * @property {import('./domain.mjs').ReminderItem[]} [reminders]
 * @property {EventStatus} [status]
 * @property {number} [now]
 */

/**
 * @typedef {Object} DeleteEventInput
 * @property {string} spaceId
 * @property {ActorType} actorType
 * @property {string} actorId
 * @property {string} requestId
 * @property {string} eventId
 * @property {number} expectedVersion
 * @property {number} [now]
 */

/**
 * @typedef {Object} UndoAuditInput
 * @property {string} spaceId
 * @property {ActorType} actorType
 * @property {string} actorId
 * @property {string} auditId
 * @property {string} [requestId]
 * @property {number} [now]
 */

const MAX_NOTE_LENGTH = 1000;
const VALID_STATUSES = /** @type {const} */ (['active', 'done', 'cancelled']);
const UNDOABLE_ACTIONS = new Set(['event_create', 'event_update', 'event_delete']);

/** @type {Set<number>} */
const SQLITE_CONSTRAINT_ERRCODES = new Set([19, 275, 787, 1299, 1555, 2067, 2579]);

/**
 * 判断异常是否为 SQLite/D1 约束冲突（CHECK / UNIQUE / PRIMARY KEY / FOREIGN KEY）。
 * 暂态 DB 故障绝不能被误判为业务拒绝。
 * @param {any} err
 * @returns {boolean}
 */
function isConstraintError(err) {
  if (!err) return false;
  if (typeof err.errcode === 'number' && SQLITE_CONSTRAINT_ERRCODES.has(err.errcode)) {
    return true;
  }
  const msg = String(err.message || '');
  return /SQLITE_CONSTRAINT|CHECK constraint failed|UNIQUE constraint failed|PRIMARY KEY constraint failed|FOREIGN KEY constraint failed|NOT NULL constraint failed/i.test(
    msg
  );
}

/**
 * @param {number} httpStatus
 * @param {'rejected' | 'conflict' | 'error'} status
 * @param {string} code
 * @param {string} message
 * @param {{ requestId?: string, currentVersion?: number }} [extra]
 * @returns {RepoErrResult}
 */
function fail(httpStatus, status, code, message, extra = {}) {
  return { ok: false, httpStatus, status, code, message, ...extra };
}

/**
 * @param {string} raw
 * @returns {import('./domain.mjs').ReminderItem[]}
 */
function parseReminders(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * @param {unknown} reminders
 * @returns {import('./domain.mjs').ReminderItem[]}
 */
function validateReminders(reminders) {
  if (!Array.isArray(reminders) || reminders.length > 10) {
    throw new DomainError('invalid_reminders', '提醒列表格式无效');
  }
  for (const item of reminders) {
    if (!item || typeof item !== 'object' || typeof item.kind !== 'string') {
      throw new DomainError('invalid_reminders', '提醒项格式无效');
    }
  }
  return reminders;
}

/**
 * @param {string} str
 * @returns {string}
 */
function encodeCursor(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * @param {string} cursor
 * @returns {any | null}
 */
function decodeCursor(cursor) {
  try {
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    const bin = atob(b64 + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/**
 * @param {any} row
 */
function formatCloudEvent(row) {
  return {
    id: String(row.entity_id ?? row.event_id),
    title: String(row.title),
    date: String(row.date),
    time: String(row.time),
    timezone: String(row.timezone || 'Asia/Shanghai'),
    category: String(row.category || 'other'),
    note: String(row.note || ''),
    reminders: parseReminders(row.reminders_json),
    status: /** @type {EventStatus} */ (row.status),
    completedAt: row.completed_at ?? null,
    sourceType: /** @type {ActorType} */ (row.source_type),
    sourceId: String(row.source_id),
    sourceLabel: String(row.source_label || ''),
    revision: Number(row.current_revision ?? row.revision),
    createdAt: Number(row.event_created_at ?? row.created_at),
    updatedAt: Number(row.event_updated_at ?? row.updated_at),
    updatedByType: String(row.updated_by_type),
    updatedById: String(row.updated_by_id),
    deletedAt: row.deleted_at ?? null,
  };
}

/**
 * @param {D1Like} db
 * @param {{ spaceId: string, actorType: ActorType, actorId: string, requireWrite: boolean, requireAdmin?: boolean }} params
 * @returns {Promise<{ ok: true, actor: any } | RepoErrResult>}
 */
async function checkActor(db, { spaceId, actorType, actorId, requireWrite, requireAdmin = false }) {
  const space = await db
    .prepare('SELECT space_id, status FROM spaces WHERE space_id = ?')
    .bind(spaceId)
    .first();
  if (!space || space.status !== 'active') {
    return fail(403, 'rejected', 'space_inactive', '空间不存在或已停用');
  }
  if (actorType === 'device') {
    const dev = await db
      .prepare('SELECT device_id, label, role, status FROM devices WHERE space_id = ? AND device_id = ?')
      .bind(spaceId, actorId)
      .first();
    if (!dev || dev.status !== 'active') {
      return fail(401, 'rejected', 'unauthorized', '未授权或设备已撤销');
    }
    if (requireAdmin && dev.role !== 'admin') {
      return fail(403, 'rejected', 'forbidden', '仅管理员设备可执行此操作');
    }
    if (requireWrite && !['admin', 'editor'].includes(dev.role)) {
      return fail(403, 'rejected', 'forbidden', '只读权限');
    }
    return { ok: true, actor: dev };
  }
  if (actorType === 'grant') {
    if (requireAdmin) {
      return fail(403, 'rejected', 'forbidden', '仅管理员设备可执行此操作');
    }
    const grant = await db
      .prepare(
        'SELECT grant_id, agent_name, can_write, status, max_events, max_writes, write_count FROM grants WHERE space_id = ? AND grant_id = ?'
      )
      .bind(spaceId, actorId)
      .first();
    if (!grant || grant.status !== 'active') {
      return fail(401, 'rejected', 'unauthorized', '未授权或授权已撤销');
    }
    if (requireWrite && Number(grant.can_write) !== 1) {
      return fail(403, 'rejected', 'forbidden', '只读权限');
    }
    return { ok: true, actor: grant };
  }
  return fail(401, 'rejected', 'unauthorized', '未授权');
}

/**
 * 核对已存请求，区分幂等重放与 requestId 载荷篡改冲突。
 * @param {D1Like} db
 * @param {{ spaceId: string, actorType: ActorType, actorId: string, requestId: string, payloadHash: string }} params
 * @returns {Promise<RepoWriteResult | null>}
 */
async function checkExistingRequest(db, { spaceId, actorType, actorId, requestId, payloadHash }) {
  const row = await db
    .prepare(
      'SELECT payload_hash, status, result_json FROM requests WHERE space_id = ? AND actor_type = ? AND actor_id = ? AND request_id = ?'
    )
    .bind(spaceId, actorType, actorId, requestId)
    .first();
  if (!row) return null;
  if (row.payload_hash !== payloadHash) {
    return fail(409, 'conflict', 'request_id_reused', '请求编号已被其他内容占用', { requestId });
  }
  let parsed = {};
  if (row.result_json) {
    try {
      parsed = JSON.parse(row.result_json);
    } catch {
      parsed = {};
    }
  }
  if (row.status === 'applied' || row.status === 'undone') {
    return {
      ok: true,
      httpStatus: 200,
      idempotent: true,
      requestId,
      status: row.status,
      mode: 'cloud',
      eventIds: Array.isArray(parsed.eventIds) ? parsed.eventIds : [],
      versions: parsed.versions && typeof parsed.versions === 'object' ? parsed.versions : {},
      committedAt: Number(parsed.committedAt || 0),
    };
  }
  return fail(
    409,
    row.status === 'conflict' ? 'conflict' : 'rejected',
    parsed.code || 'request_rejected',
    parsed.message || '请求已拒绝',
    { requestId }
  );
}

/**
 * @param {D1Like} db
 * @param {string} spaceId
 * @param {string} grantId
 * @param {number} addEventCount
 * @param {any} grant
 * @returns {Promise<RepoErrResult | null>}
 */
async function checkGrantQuota(db, spaceId, grantId, addEventCount, grant) {
  const maxWrites = Math.min(Number(grant.max_writes ?? MAX_GRANT_WRITES), MAX_GRANT_WRITES);
  const maxEvents = Math.min(Number(grant.max_events ?? MAX_GRANT_EVENTS), MAX_GRANT_EVENTS);
  if (Number(grant.write_count) >= maxWrites) {
    return fail(429, 'rejected', 'quota_exceeded', '已达到写入次数上限，请重新授权');
  }
  if (addEventCount > 0) {
    const cnt = await db
      .prepare('SELECT COUNT(*) AS n FROM grant_events WHERE space_id = ? AND grant_id = ?')
      .bind(spaceId, grantId)
      .first();
    if (Number(cnt?.n || 0) + addEventCount > maxEvents) {
      return fail(429, 'rejected', 'quota_exceeded', '已达到共享日程数量上限，请重新授权');
    }
  }
  return null;
}

/**
 * 创建单条或重复普通日程（整批原子，任意第 k 条冲突整批回滚）。
 * @param {D1Like} db
 * @param {CreateEventsInput} input
 * @returns {Promise<RepoWriteResult>}
 */
export async function createEvents(db, input) {
  const { spaceId, actorType, actorId, requestId } = input;
  if (!spaceId || !actorId || !['device', 'grant'].includes(actorType)) {
    return fail(401, 'rejected', 'unauthorized', '未授权');
  }
  if (!isValidRequestId(requestId)) {
    return fail(400, 'rejected', 'invalid_request_id', '请提供有效请求编号', { requestId });
  }
  let title, titleNorm, time, dates, note, reminders;
  const repeat = input.repeat ?? null;
  const count = input.count ?? 1;
  try {
    title = validateTitle(input.title);
    titleNorm = normalizeTitle(title);
    time = input.time ?? '';
    if (!isValidTimeStr(time)) throw new DomainError('invalid_time', '时间格式无效');
    dates = expandRepeatDates(input.date, repeat, count);
    if (actorType === 'device') {
      note = typeof input.note === 'string' ? input.note : '';
      if (note.length > MAX_NOTE_LENGTH) throw new DomainError('invalid_note', '备注过长');
      reminders = input.reminders !== undefined ? validateReminders(input.reminders) : defaultReminders(time);
    } else {
      note = '';
      reminders = defaultReminders(time);
    }
  } catch (err) {
    if (err instanceof DomainError) {
      return fail(err.httpStatus, 'rejected', err.code, err.message, { requestId });
    }
    throw err;
  }

  const payload =
    actorType === 'device'
      ? { action: 'create', title, date: input.date, time, repeat: repeat || 'none', count, note, reminders: input.reminders ?? null }
      : { action: 'create', title, date: input.date, time, repeat: repeat || 'none', count };
  const payloadHash = await canonicalPayloadHash(payload);
  const now = input.now ?? Date.now();
  const mutId = crypto.randomUUID();
  const expectedCount = dates.length;
  const eventIds = dates.map(() => 'ce_' + crypto.randomUUID());
  /** @type {Record<string, number>} */
  const versions = {};
  for (const id of eventIds) versions[id] = 1;
  const resultBody = {
    requestId,
    status: /** @type {const} */ ('applied'),
    mode: /** @type {const} */ ('cloud'),
    eventIds,
    versions,
    committedAt: now,
  };
  const resultJson = JSON.stringify(resultBody);
  const remindersJson = JSON.stringify(reminders);
  const auditId = 'aud_' + crypto.randomUUID();

  /** @type {D1BoundStatement[]} */
  const stmts = [];

  if (actorType === 'grant') {
    stmts.push(
      db
        .prepare(
          `UPDATE grants
           SET write_count = write_count + 1, updated_at = ?, last_mutation_id = ?
           WHERE space_id = ? AND grant_id = ?
             AND status = 'active' AND can_write = 1 AND write_count < max_writes
             AND (SELECT COUNT(*) FROM grant_events WHERE space_id = ? AND grant_id = ?) + ? <= max_events
             AND EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND status = 'active')`
        )
        .bind(now, mutId, spaceId, actorId, spaceId, actorId, expectedCount, spaceId)
    );
  }

  for (let i = 0; i < dates.length; i++) {
    const eid = eventIds[i];
    const date = dates[i];
    const sourceLabelSql =
      actorType === 'device'
        ? `COALESCE((SELECT label FROM devices WHERE space_id = ? AND device_id = ?), '')`
        : `COALESCE((SELECT agent_name FROM grants WHERE space_id = ? AND grant_id = ?), '')`;
    const authClause =
      actorType === 'device'
        ? `EXISTS (SELECT 1 FROM devices WHERE space_id = ? AND device_id = ? AND status = 'active' AND role IN ('admin', 'editor'))`
        : `EXISTS (SELECT 1 FROM grants WHERE space_id = ? AND grant_id = ? AND status = 'active' AND can_write = 1 AND last_mutation_id = ?)`;
    const authBinds = actorType === 'device' ? [spaceId, actorId] : [spaceId, actorId, mutId];
    stmts.push(
      db
        .prepare(
          `INSERT INTO events (
             space_id, event_id, title, title_norm, date, time, timezone, category, note,
             reminders_json, status, completed_at, source_type, source_id, source_label,
             revision, created_at, updated_at, updated_by_type, updated_by_id, deleted_at, last_mutation_id
           )
           SELECT
             ?, ?, ?, ?, ?, ?, 'Asia/Shanghai', 'other', ?,
             ?, 'active', NULL, ?, ?, ${sourceLabelSql},
             1, ?, ?, ?, ?, NULL, ?
           WHERE EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND status = 'active')
             AND ${authClause}
             AND NOT EXISTS (
               SELECT 1 FROM events
               WHERE space_id = ? AND date = ? AND time = ? AND title_norm = ?
                 AND deleted_at IS NULL AND status = 'active'
             )`
        )
        .bind(
          spaceId,
          eid,
          title,
          titleNorm,
          date,
          time,
          note,
          remindersJson,
          actorType,
          actorId,
          spaceId,
          actorId,
          now,
          now,
          actorType,
          actorId,
          mutId,
          spaceId,
          ...authBinds,
          spaceId,
          date,
          time,
          titleNorm
        )
    );
  }

  if (actorType === 'grant') {
    stmts.push(
      db
        .prepare(
          `INSERT INTO grant_events (space_id, grant_id, event_id, added_at, added_by_type, added_by_id)
           SELECT e.space_id, ?, e.event_id, ?, 'grant', ?
           FROM events e
           WHERE e.space_id = ? AND e.last_mutation_id = ?`
        )
        .bind(actorId, now, actorId, spaceId, mutId)
    );
  }

  for (const eid of eventIds) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO changes (space_id, seq, entity_type, entity_id, revision, change_type, created_at)
           SELECT e.space_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM changes WHERE space_id = ?),
                  'event', e.event_id, e.revision, 'upsert', ?
           FROM events e
           WHERE e.space_id = ? AND e.event_id = ? AND e.last_mutation_id = ?`
        )
        .bind(spaceId, now, spaceId, eid, mutId)
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO audit (
           space_id, audit_id, request_id, actor_type, actor_id, action,
           target_ids_json, before_json, after_versions_json, created_at
         )
         SELECT ?, ?, ?, ?, ?, 'event_create', ?, NULL, ?, ?
         WHERE (SELECT COUNT(*) FROM events WHERE space_id = ? AND last_mutation_id = ?) = ?`
      )
      .bind(
        spaceId,
        auditId,
        requestId,
        actorType,
        actorId,
        JSON.stringify(eventIds),
        JSON.stringify(versions),
        now,
        spaceId,
        mutId,
        expectedCount
      )
  );

  // 原子提交闸门：若命中数不等于 expectedCount，触发 requests CHECK 失败整批回滚。
  stmts.push(
    db
      .prepare(
        `INSERT INTO requests (
           space_id, actor_type, actor_id, request_id, action, payload_hash,
           status, expected_count, committed_count, result_json, created_at, updated_at
         )
         SELECT
           ?, ?, ?, ?, 'create', ?,
           'applied', ?,
           CASE
             WHEN ? = 'grant' AND NOT EXISTS (
               SELECT 1 FROM grants WHERE space_id = ? AND grant_id = ? AND last_mutation_id = ?
             ) THEN 0
             WHEN ? = 'grant' AND (
               SELECT COUNT(*) FROM grant_events ge
               JOIN events e ON e.space_id = ge.space_id AND e.event_id = ge.event_id
               WHERE ge.space_id = ? AND ge.grant_id = ? AND e.last_mutation_id = ?
             ) != ? THEN 0
             ELSE (SELECT COUNT(*) FROM events WHERE space_id = ? AND last_mutation_id = ?)
           END,
           ?, ?, ?`
      )
      .bind(
        spaceId,
        actorType,
        actorId,
        requestId,
        payloadHash,
        expectedCount,
        actorType,
        spaceId,
        actorId,
        mutId,
        actorType,
        spaceId,
        actorId,
        mutId,
        expectedCount,
        spaceId,
        mutId,
        resultJson,
        now,
        now
      )
  );

  try {
    await db.batch(stmts);
    return { ok: true, httpStatus: 200, ...resultBody };
  } catch (err) {
    if (!isConstraintError(err)) throw err;
    const auth = await checkActor(db, { spaceId, actorType, actorId, requireWrite: true });
    if (!auth.ok) return auth;
    const existing = await checkExistingRequest(db, { spaceId, actorType, actorId, requestId, payloadHash });
    if (existing) return existing;
    if (actorType === 'grant') {
      const quotaErr = await checkGrantQuota(db, spaceId, actorId, expectedCount, auth.actor);
      if (quotaErr) return { ...quotaErr, requestId };
    }
    for (const date of dates) {
      const dup = await db
        .prepare(
          `SELECT 1 FROM events
           WHERE space_id = ? AND date = ? AND time = ? AND title_norm = ?
             AND deleted_at IS NULL AND status = 'active'
           LIMIT 1`
        )
        .bind(spaceId, date, time, titleNorm)
        .first();
      if (dup) {
        return fail(409, 'rejected', 'duplicate_event', '日程有冲突，请核对后再添加', { requestId });
      }
    }
    throw err;
  }
}

/**
 * @param {D1Like} db
 * @param {string} spaceId
 * @param {ActorType} actorType
 * @param {string} actorId
 * @param {string} eventId
 */
async function readAccessibleEvent(db, spaceId, actorType, actorId, eventId) {
  if (actorType === 'grant') {
    return db
      .prepare(
        `SELECT e.*
         FROM events e
         JOIN grant_events ge ON ge.space_id = e.space_id AND ge.event_id = e.event_id
         WHERE e.space_id = ? AND ge.grant_id = ? AND e.event_id = ? AND e.deleted_at IS NULL`
      )
      .bind(spaceId, actorId, eventId)
      .first();
  }
  return db
    .prepare('SELECT * FROM events WHERE space_id = ? AND event_id = ? AND deleted_at IS NULL')
    .bind(spaceId, eventId)
    .first();
}

/**
 * 更新单条普通日程（强制 expectedVersion 乐观锁 + status='active' + 0 行回滚闸门）。
 * @param {D1Like} db
 * @param {UpdateEventInput} input
 * @returns {Promise<RepoWriteResult>}
 */
export async function updateEvent(db, input) {
  const { spaceId, actorType, actorId, requestId, eventId, expectedVersion } = input;
  if (!spaceId || !actorId || !['device', 'grant'].includes(actorType)) {
    return fail(401, 'rejected', 'unauthorized', '未授权');
  }
  if (!isValidRequestId(requestId)) {
    return fail(400, 'rejected', 'invalid_request_id', '请提供有效请求编号', { requestId });
  }
  if (typeof eventId !== 'string' || !eventId || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    return fail(400, 'rejected', 'invalid_version', '请先查询日程版本', { requestId });
  }
  let title, titleNorm, date, time, noteInput, remindersInput, statusInput;
  try {
    title = validateTitle(input.title);
    titleNorm = normalizeTitle(title);
    date = input.date;
    if (!isValidDateStr(date)) throw new DomainError('invalid_date', '日期无效');
    time = input.time ?? '';
    if (!isValidTimeStr(time)) throw new DomainError('invalid_time', '时间格式无效');
    if (actorType === 'device') {
      if (input.note !== undefined) {
        if (typeof input.note !== 'string' || input.note.length > MAX_NOTE_LENGTH) {
          throw new DomainError('invalid_note', '备注无效或过长');
        }
        noteInput = input.note;
      }
      if (input.reminders !== undefined) {
        remindersInput = validateReminders(input.reminders);
      }
      if (input.status !== undefined) {
        if (!VALID_STATUSES.includes(input.status)) {
          throw new DomainError('invalid_status', '日程状态无效');
        }
        statusInput = input.status;
      }
    }
  } catch (err) {
    if (err instanceof DomainError) {
      return fail(err.httpStatus, 'rejected', err.code, err.message, { requestId });
    }
    throw err;
  }

  const payload =
    actorType === 'device'
      ? {
          action: 'update',
          eventId,
          expectedVersion,
          title,
          date,
          time,
          note: noteInput ?? null,
          reminders: remindersInput ?? null,
          status: statusInput ?? null,
        }
      : { action: 'update', eventId, expectedVersion, title, date, time };
  const payloadHash = await canonicalPayloadHash(payload);

  // 先核对权限与幂等重放（确保已成功但回包丢失的重试在版本已递增/额度已满时仍返回 applied）。
  const authPre = await checkActor(db, { spaceId, actorType, actorId, requireWrite: true });
  if (!authPre.ok) return authPre;
  const existingPre = await checkExistingRequest(db, { spaceId, actorType, actorId, requestId, payloadHash });
  if (existingPre) return existingPre;
  if (actorType === 'grant') {
    const quotaErr = await checkGrantQuota(db, spaceId, actorId, 0, authPre.actor);
    if (quotaErr) return { ...quotaErr, requestId };
  }

  const before = await readAccessibleEvent(db, spaceId, actorType, actorId, eventId);
  if (!before) {
    return fail(404, 'rejected', 'not_found', '未找到可操作的日程', { requestId });
  }
  if (before.status !== 'active') {
    return fail(409, 'rejected', 'event_not_active', '日程已完成或已取消', { requestId });
  }
  if (Number(before.revision) !== expectedVersion) {
    return fail(409, 'conflict', 'version_conflict', '版本已变化，请重新查询', {
      requestId,
      currentVersion: Number(before.revision),
    });
  }

  let nextReminders;
  try {
    if (actorType === 'device' && remindersInput !== undefined) {
      nextReminders = remindersInput;
    } else {
      nextReminders = rebaseRemindersOnUpdate({
        beforeDate: String(before.date),
        beforeTime: String(before.time),
        beforeReminders: parseReminders(before.reminders_json),
        newDate: date,
        newTime: time,
      });
    }
  } catch (err) {
    if (err instanceof DomainError) {
      return fail(err.httpStatus, 'rejected', err.code, err.message, { requestId });
    }
    throw err;
  }

  const now = input.now ?? Date.now();
  const nextNote = actorType === 'device' && noteInput !== undefined ? noteInput : String(before.note || '');
  const nextStatus = actorType === 'device' && statusInput !== undefined ? statusInput : 'active';
  const nextCompletedAt = nextStatus === 'done' ? now : null;
  const nextRevision = expectedVersion + 1;
  const mutId = crypto.randomUUID();
  const auditId = 'aud_' + crypto.randomUUID();
  const resultBody = {
    requestId,
    status: /** @type {const} */ ('applied'),
    mode: /** @type {const} */ ('cloud'),
    eventIds: [eventId],
    versions: { [eventId]: nextRevision },
    committedAt: now,
  };
  const beforeSnapshot = {
    event_id: before.event_id,
    title: before.title,
    title_norm: before.title_norm,
    date: before.date,
    time: before.time,
    note: before.note,
    reminders_json: before.reminders_json,
    status: before.status,
    completed_at: before.completed_at,
    revision: Number(before.revision),
  };

  /** @type {D1BoundStatement[]} */
  const stmts = [
    db
      .prepare(
        `UPDATE events
         SET title = ?, title_norm = ?, date = ?, time = ?, note = ?, reminders_json = ?,
             status = ?, completed_at = ?, revision = revision + 1, updated_at = ?,
             updated_by_type = ?, updated_by_id = ?, last_mutation_id = ?
         WHERE space_id = ? AND event_id = ? AND revision = ?
           AND deleted_at IS NULL AND status = 'active'
           AND EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND status = 'active')
           AND (
             (? = 'device' AND EXISTS (
               SELECT 1 FROM devices WHERE space_id = ? AND device_id = ?
                 AND status = 'active' AND role IN ('admin', 'editor')
             ))
             OR
             (? = 'grant' AND EXISTS (
               SELECT 1 FROM grants WHERE space_id = ? AND grant_id = ?
                 AND status = 'active' AND can_write = 1 AND write_count < max_writes
             ) AND EXISTS (
               SELECT 1 FROM grant_events WHERE space_id = ? AND grant_id = ? AND event_id = ?
             ))
           )`
      )
      .bind(
        title,
        titleNorm,
        date,
        time,
        nextNote,
        JSON.stringify(nextReminders),
        nextStatus,
        nextCompletedAt,
        now,
        actorType,
        actorId,
        mutId,
        spaceId,
        eventId,
        expectedVersion,
        spaceId,
        actorType,
        spaceId,
        actorId,
        actorType,
        spaceId,
        actorId,
        spaceId,
        actorId,
        eventId
      ),
  ];

  if (actorType === 'grant') {
    stmts.push(
      db
        .prepare(
          `UPDATE grants
           SET write_count = write_count + 1, updated_at = ?, last_mutation_id = ?
           WHERE space_id = ? AND grant_id = ?
             AND status = 'active' AND can_write = 1 AND write_count < max_writes
             AND EXISTS (
               SELECT 1 FROM events WHERE space_id = ? AND event_id = ?
                 AND revision = ? AND last_mutation_id = ?
             )`
        )
        .bind(now, mutId, spaceId, actorId, spaceId, eventId, nextRevision, mutId)
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO changes (space_id, seq, entity_type, entity_id, revision, change_type, created_at)
         SELECT e.space_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM changes WHERE space_id = ?),
                'event', e.event_id, e.revision, 'upsert', ?
         FROM events e
         WHERE e.space_id = ? AND e.event_id = ? AND e.last_mutation_id = ?`
      )
      .bind(spaceId, now, spaceId, eventId, mutId),
    db
      .prepare(
        `INSERT INTO audit (
           space_id, audit_id, request_id, actor_type, actor_id, action,
           target_ids_json, before_json, after_versions_json, created_at
         )
         SELECT ?, ?, ?, ?, ?, 'event_update', ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM events WHERE space_id = ? AND event_id = ? AND last_mutation_id = ?)`
      )
      .bind(
        spaceId,
        auditId,
        requestId,
        actorType,
        actorId,
        JSON.stringify([eventId]),
        JSON.stringify(beforeSnapshot),
        JSON.stringify({ [eventId]: nextRevision }),
        now,
        spaceId,
        eventId,
        mutId
      ),
    db
      .prepare(
        `INSERT INTO requests (
           space_id, actor_type, actor_id, request_id, action, payload_hash,
           status, expected_count, committed_count, result_json, created_at, updated_at
         )
         SELECT
           ?, ?, ?, ?, 'update', ?,
           'applied', 1,
           CASE
             WHEN ? = 'grant' AND NOT EXISTS (
               SELECT 1 FROM grants WHERE space_id = ? AND grant_id = ? AND last_mutation_id = ?
             ) THEN 0
             ELSE (SELECT COUNT(*) FROM events WHERE space_id = ? AND event_id = ? AND last_mutation_id = ?)
           END,
           ?, ?, ?`
      )
      .bind(
        spaceId,
        actorType,
        actorId,
        requestId,
        payloadHash,
        actorType,
        spaceId,
        actorId,
        mutId,
        spaceId,
        eventId,
        mutId,
        JSON.stringify(resultBody),
        now,
        now
      )
  );

  try {
    await db.batch(stmts);
    return { ok: true, httpStatus: 200, ...resultBody };
  } catch (err) {
    if (!isConstraintError(err)) throw err;
    const auth = await checkActor(db, { spaceId, actorType, actorId, requireWrite: true });
    if (!auth.ok) return auth;
    const existing = await checkExistingRequest(db, { spaceId, actorType, actorId, requestId, payloadHash });
    if (existing) return existing;
    if (actorType === 'grant') {
      const quotaErr = await checkGrantQuota(db, spaceId, actorId, 0, auth.actor);
      if (quotaErr) return { ...quotaErr, requestId };
    }
    const cur = await readAccessibleEvent(db, spaceId, actorType, actorId, eventId);
    if (!cur) return fail(404, 'rejected', 'not_found', '未找到可操作的日程', { requestId });
    if (cur.status !== 'active') return fail(409, 'rejected', 'event_not_active', '日程已完成或已取消', { requestId });
    if (Number(cur.revision) !== expectedVersion) {
      return fail(409, 'conflict', 'version_conflict', '版本已变化，请重新查询', {
        requestId,
        currentVersion: Number(cur.revision),
      });
    }
    throw err;
  }
}

/**
 * 软删除单条云端日程（仅设备 admin/editor，强制 expectedVersion 与 0 行回滚闸门）。
 * @param {D1Like} db
 * @param {DeleteEventInput} input
 * @returns {Promise<RepoWriteResult>}
 */
export async function deleteEvent(db, input) {
  const { spaceId, actorType, actorId, requestId, eventId, expectedVersion } = input;
  if (actorType !== 'device') {
    return fail(403, 'rejected', 'forbidden', '智能体不能删除日程', { requestId });
  }
  if (!spaceId || !actorId) {
    return fail(401, 'rejected', 'unauthorized', '未授权');
  }
  if (!isValidRequestId(requestId)) {
    return fail(400, 'rejected', 'invalid_request_id', '请提供有效请求编号', { requestId });
  }
  if (typeof eventId !== 'string' || !eventId || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    return fail(400, 'rejected', 'invalid_version', '请先查询日程版本', { requestId });
  }

  const payloadHash = await canonicalPayloadHash({ action: 'delete', eventId, expectedVersion });
  const authPre = await checkActor(db, { spaceId, actorType, actorId, requireWrite: true });
  if (!authPre.ok) return authPre;
  const existingPre = await checkExistingRequest(db, { spaceId, actorType, actorId, requestId, payloadHash });
  if (existingPre) return existingPre;

  const before = await db
    .prepare('SELECT * FROM events WHERE space_id = ? AND event_id = ? AND deleted_at IS NULL')
    .bind(spaceId, eventId)
    .first();
  if (!before) {
    return fail(404, 'rejected', 'not_found', '未找到可操作的日程', { requestId });
  }
  if (Number(before.revision) !== expectedVersion) {
    return fail(409, 'conflict', 'version_conflict', '版本已变化，请重新查询', {
      requestId,
      currentVersion: Number(before.revision),
    });
  }

  const now = input.now ?? Date.now();
  const nextRevision = expectedVersion + 1;
  const mutId = crypto.randomUUID();
  const auditId = 'aud_' + crypto.randomUUID();
  const resultBody = {
    requestId,
    status: /** @type {const} */ ('applied'),
    mode: /** @type {const} */ ('cloud'),
    eventIds: [eventId],
    versions: { [eventId]: nextRevision },
    committedAt: now,
  };
  const beforeSnapshot = {
    event_id: before.event_id,
    title: before.title,
    title_norm: before.title_norm,
    date: before.date,
    time: before.time,
    note: before.note,
    reminders_json: before.reminders_json,
    status: before.status,
    completed_at: before.completed_at,
    deleted_at: before.deleted_at,
    revision: Number(before.revision),
  };

  const stmts = [
    db
      .prepare(
        `UPDATE events
         SET deleted_at = ?, revision = revision + 1, updated_at = ?,
             updated_by_type = 'device', updated_by_id = ?, last_mutation_id = ?
         WHERE space_id = ? AND event_id = ? AND revision = ? AND deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND status = 'active')
           AND EXISTS (
             SELECT 1 FROM devices WHERE space_id = ? AND device_id = ?
               AND status = 'active' AND role IN ('admin', 'editor')
           )`
      )
      .bind(now, now, actorId, mutId, spaceId, eventId, expectedVersion, spaceId, spaceId, actorId),
    db
      .prepare(
        `INSERT INTO changes (space_id, seq, entity_type, entity_id, revision, change_type, created_at)
         SELECT e.space_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM changes WHERE space_id = ?),
                'event', e.event_id, e.revision, 'delete', ?
         FROM events e
         WHERE e.space_id = ? AND e.event_id = ? AND e.last_mutation_id = ?`
      )
      .bind(spaceId, now, spaceId, eventId, mutId),
    db
      .prepare(
        `INSERT INTO audit (
           space_id, audit_id, request_id, actor_type, actor_id, action,
           target_ids_json, before_json, after_versions_json, created_at
         )
         SELECT ?, ?, ?, 'device', ?, 'event_delete', ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM events WHERE space_id = ? AND event_id = ? AND last_mutation_id = ?)`
      )
      .bind(
        spaceId,
        auditId,
        requestId,
        actorId,
        JSON.stringify([eventId]),
        JSON.stringify(beforeSnapshot),
        JSON.stringify({ [eventId]: nextRevision }),
        now,
        spaceId,
        eventId,
        mutId
      ),
    db
      .prepare(
        `INSERT INTO requests (
           space_id, actor_type, actor_id, request_id, action, payload_hash,
           status, expected_count, committed_count, result_json, created_at, updated_at
         )
         SELECT ?, 'device', ?, ?, 'delete', ?, 'applied', 1,
                (SELECT COUNT(*) FROM events WHERE space_id = ? AND event_id = ? AND last_mutation_id = ?),
                ?, ?, ?`
      )
      .bind(
        spaceId,
        actorId,
        requestId,
        payloadHash,
        spaceId,
        eventId,
        mutId,
        JSON.stringify(resultBody),
        now,
        now
      ),
  ];

  try {
    await db.batch(stmts);
    return { ok: true, httpStatus: 200, ...resultBody };
  } catch (err) {
    if (!isConstraintError(err)) throw err;
    const auth = await checkActor(db, { spaceId, actorType, actorId, requireWrite: true });
    if (!auth.ok) return auth;
    const existing = await checkExistingRequest(db, { spaceId, actorType, actorId, requestId, payloadHash });
    if (existing) return existing;
    const cur = await db
      .prepare('SELECT revision, deleted_at FROM events WHERE space_id = ? AND event_id = ?')
      .bind(spaceId, eventId)
      .first();
    if (!cur || cur.deleted_at !== null) return fail(404, 'rejected', 'not_found', '未找到可操作的日程', { requestId });
    if (Number(cur.revision) !== expectedVersion) {
      return fail(409, 'conflict', 'version_conflict', '版本已变化，请重新查询', {
        requestId,
        currentVersion: Number(cur.revision),
      });
    }
    throw err;
  }
}

/**
 * 撤销一条审计记录（仅管理员设备；核验目标事件版本未变，否则 409 回滚）。
 * @param {D1Like} db
 * @param {UndoAuditInput} input
 * @returns {Promise<RepoWriteResult>}
 */
export async function undoAudit(db, input) {
  const { spaceId, actorType, actorId, auditId } = input;
  const requestId = input.requestId || 'undo-' + auditId.slice(0, 40);
  if (actorType !== 'device') {
    return fail(403, 'rejected', 'forbidden', '仅管理员设备可撤销操作', { requestId });
  }
  if (!spaceId || !actorId || !auditId) {
    return fail(400, 'rejected', 'invalid_input', '参数无效', { requestId });
  }
  if (!isValidRequestId(requestId)) {
    return fail(400, 'rejected', 'invalid_request_id', '请提供有效请求编号', { requestId });
  }

  const payloadHash = await canonicalPayloadHash({ action: 'undo', auditId });
  const authPre = await checkActor(db, { spaceId, actorType, actorId, requireWrite: true, requireAdmin: true });
  if (!authPre.ok) return authPre;
  const existingPre = await checkExistingRequest(db, { spaceId, actorType, actorId, requestId, payloadHash });
  if (existingPre) return existingPre;

  const auditRow = await db
    .prepare('SELECT * FROM audit WHERE space_id = ? AND audit_id = ?')
    .bind(spaceId, auditId)
    .first();
  if (!auditRow) {
    return fail(404, 'rejected', 'not_found', '未找到审计记录', { requestId });
  }
  if (!UNDOABLE_ACTIONS.has(auditRow.action)) {
    return fail(409, 'rejected', 'not_undoable', '该操作不支持撤销', { requestId });
  }

  /** @type {string[]} */
  const targetIds = JSON.parse(auditRow.target_ids_json || '[]');
  /** @type {Record<string, number>} */
  const afterVersions = JSON.parse(auditRow.after_versions_json || '{}');
  const before = auditRow.before_json ? JSON.parse(auditRow.before_json) : null;
  if (!targetIds.length) {
    return fail(409, 'rejected', 'not_undoable', '无可撤销目标', { requestId });
  }

  const now = input.now ?? Date.now();
  const mutId = crypto.randomUUID();
  const undoAuditId = 'aud_' + crypto.randomUUID();
  /** @type {Record<string, number>} */
  const nextVersions = {};
  for (const id of targetIds) {
    const rev = Number(afterVersions[id]);
    if (!Number.isSafeInteger(rev) || rev < 1) {
      return fail(409, 'rejected', 'not_undoable', '审计版本信息异常', { requestId });
    }
    nextVersions[id] = rev + 1;
  }

  const resultBody = {
    requestId,
    status: /** @type {const} */ ('applied'),
    mode: /** @type {const} */ ('cloud'),
    eventIds: targetIds,
    versions: nextVersions,
    committedAt: now,
  };
  const changeType = auditRow.action === 'event_create' ? 'delete' : 'upsert';
  /** @type {D1BoundStatement[]} */
  const stmts = [];

  if (auditRow.action === 'event_create') {
    for (const eid of targetIds) {
      stmts.push(
        db
          .prepare(
            `UPDATE events
             SET deleted_at = ?, revision = revision + 1, updated_at = ?,
                 updated_by_type = 'device', updated_by_id = ?, last_mutation_id = ?
             WHERE space_id = ? AND event_id = ? AND revision = ? AND deleted_at IS NULL
               AND EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND status = 'active')
               AND EXISTS (
                 SELECT 1 FROM devices WHERE space_id = ? AND device_id = ?
                   AND status = 'active' AND role = 'admin'
               )`
          )
          .bind(now, now, actorId, mutId, spaceId, eid, Number(afterVersions[eid]), spaceId, spaceId, actorId)
      );
    }
  } else if (auditRow.action === 'event_update') {
    const eid = targetIds[0];
    if (!before) return fail(409, 'rejected', 'not_undoable', '缺少撤销前快照', { requestId });
    stmts.push(
      db
        .prepare(
          `UPDATE events
           SET title = ?, title_norm = ?, date = ?, time = ?, note = ?, reminders_json = ?,
               status = ?, completed_at = ?, revision = revision + 1, updated_at = ?,
               updated_by_type = 'device', updated_by_id = ?, last_mutation_id = ?
           WHERE space_id = ? AND event_id = ? AND revision = ? AND deleted_at IS NULL
             AND EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND status = 'active')
             AND EXISTS (
               SELECT 1 FROM devices WHERE space_id = ? AND device_id = ?
                 AND status = 'active' AND role = 'admin'
             )`
        )
        .bind(
          before.title,
          before.title_norm,
          before.date,
          before.time,
          before.note ?? '',
          before.reminders_json ?? '[]',
          before.status ?? 'active',
          before.completed_at ?? null,
          now,
          actorId,
          mutId,
          spaceId,
          eid,
          Number(afterVersions[eid]),
          spaceId,
          spaceId,
          actorId
        )
    );
  } else {
    const eid = targetIds[0];
    stmts.push(
      db
        .prepare(
          `UPDATE events
           SET deleted_at = NULL, revision = revision + 1, updated_at = ?,
               updated_by_type = 'device', updated_by_id = ?, last_mutation_id = ?
           WHERE space_id = ? AND event_id = ? AND revision = ? AND deleted_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND status = 'active')
             AND EXISTS (
               SELECT 1 FROM devices WHERE space_id = ? AND device_id = ?
                 AND status = 'active' AND role = 'admin'
             )`
        )
        .bind(now, actorId, mutId, spaceId, eid, Number(afterVersions[eid]), spaceId, spaceId, actorId)
    );
  }

  for (const eid of targetIds) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO changes (space_id, seq, entity_type, entity_id, revision, change_type, created_at)
           SELECT e.space_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM changes WHERE space_id = ?),
                  'event', e.event_id, e.revision, ?, ?
           FROM events e
           WHERE e.space_id = ? AND e.event_id = ? AND e.last_mutation_id = ?`
        )
        .bind(spaceId, changeType, now, spaceId, eid, mutId)
    );
  }

  if (auditRow.request_id && (auditRow.actor_type === 'device' || auditRow.actor_type === 'grant')) {
    stmts.push(
      db
        .prepare(
          `UPDATE requests
           SET status = 'undone', updated_at = ?
           WHERE space_id = ? AND actor_type = ? AND actor_id = ? AND request_id = ?
             AND status = 'applied'
             AND (SELECT COUNT(*) FROM events WHERE space_id = ? AND last_mutation_id = ?) = ?`
        )
        .bind(
          now,
          spaceId,
          auditRow.actor_type,
          auditRow.actor_id,
          auditRow.request_id,
          spaceId,
          mutId,
          targetIds.length
        )
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO audit (
           space_id, audit_id, request_id, actor_type, actor_id, action,
           target_ids_json, before_json, after_versions_json, created_at
         )
         SELECT ?, ?, ?, 'device', ?, 'audit_undo', ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM events WHERE space_id = ? AND last_mutation_id = ?) = ?`
      )
      .bind(
        spaceId,
        undoAuditId,
        requestId,
        actorId,
        JSON.stringify(targetIds),
        JSON.stringify({ undoneAuditId: auditId, originalAction: auditRow.action }),
        JSON.stringify(nextVersions),
        now,
        spaceId,
        mutId,
        targetIds.length
      ),
    db
      .prepare(
        `INSERT INTO requests (
           space_id, actor_type, actor_id, request_id, action, payload_hash,
           status, expected_count, committed_count, result_json, created_at, updated_at
         )
         SELECT ?, 'device', ?, ?, 'undo', ?, 'applied', ?,
                (SELECT COUNT(*) FROM events WHERE space_id = ? AND last_mutation_id = ?),
                ?, ?, ?`
      )
      .bind(
        spaceId,
        actorId,
        requestId,
        payloadHash,
        targetIds.length,
        spaceId,
        mutId,
        JSON.stringify(resultBody),
        now,
        now
      )
  );

  try {
    await db.batch(stmts);
    return { ok: true, httpStatus: 200, ...resultBody };
  } catch (err) {
    if (!isConstraintError(err)) throw err;
    const auth = await checkActor(db, { spaceId, actorType, actorId, requireWrite: true, requireAdmin: true });
    if (!auth.ok) return auth;
    const existing = await checkExistingRequest(db, { spaceId, actorType, actorId, requestId, payloadHash });
    if (existing) return existing;
    return fail(409, 'conflict', 'version_conflict', '记录已变化，无法撤销，请在日程中核对', { requestId });
  }
}

/**
 * 列出单个智能体授权可见的活跃普通日程（不含 note，游标分页，上限 64）。
 * @param {D1Like} db
 * @param {{ spaceId: string, grantId: string, cursor?: string | null, limit?: number }} input
 */
export async function listGrantEvents(db, { spaceId, grantId, cursor = null, limit = MAX_GRANT_EVENTS }) {
  const auth = await checkActor(db, { spaceId, actorType: 'grant', actorId: grantId, requireWrite: false });
  if (!auth.ok) return auth;
  const pageSize = Math.max(1, Math.min(MAX_GRANT_EVENTS, Number.isInteger(limit) ? limit : MAX_GRANT_EVENTS));

  let after = null;
  if (cursor) {
    const parsed = decodeCursor(cursor);
    if (!parsed || typeof parsed.d !== 'string' || typeof parsed.t !== 'string' || typeof parsed.i !== 'string') {
      return fail(400, 'rejected', 'invalid_cursor', '分页游标无效');
    }
    after = parsed;
  }

  const sql = after
    ? `SELECT e.event_id, e.title, e.date, e.time, e.revision
       FROM grant_events ge
       JOIN events e ON e.space_id = ge.space_id AND e.event_id = ge.event_id
       WHERE ge.space_id = ? AND ge.grant_id = ?
         AND e.status = 'active' AND e.deleted_at IS NULL
         AND (e.date > ? OR (e.date = ? AND e.time > ?) OR (e.date = ? AND e.time = ? AND e.event_id > ?))
       ORDER BY e.date ASC, e.time ASC, e.event_id ASC
       LIMIT ?`
    : `SELECT e.event_id, e.title, e.date, e.time, e.revision
       FROM grant_events ge
       JOIN events e ON e.space_id = ge.space_id AND e.event_id = ge.event_id
       WHERE ge.space_id = ? AND ge.grant_id = ?
         AND e.status = 'active' AND e.deleted_at IS NULL
       ORDER BY e.date ASC, e.time ASC, e.event_id ASC
       LIMIT ?`;

  const binds = after
    ? [spaceId, grantId, after.d, after.d, after.t, after.d, after.t, after.i, pageSize + 1]
    : [spaceId, grantId, pageSize + 1];
  const res = await db.prepare(sql).bind(...binds).all();
  const rows = res?.results || [];
  const more = rows.length > pageSize;
  const page = more ? rows.slice(0, pageSize) : rows;
  const events = page.map((r) => ({
    id: String(r.event_id),
    title: String(r.title),
    date: String(r.date),
    time: String(r.time),
    version: Number(r.revision),
  }));
  const last = page[page.length - 1];
  const nextCursor = more && last ? encodeCursor(JSON.stringify({ d: last.date, t: last.time, i: last.event_id })) : null;

  return {
    ok: /** @type {const} */ (true),
    mode: /** @type {const} */ ('cloud'),
    write: Number(auth.actor.can_write) === 1,
    events,
    nextCursor,
  };
}

/**
 * 增量游标同步（按 changes(space_id, seq) 范围扫描，绝不从 0 全扫）。
 * @param {D1Like} db
 * @param {string} spaceId
 * @param {number} [since]
 * @param {number} [limit]
 * @param {number} [now]
 */
export async function syncChanges(db, spaceId, since = 0, limit = 100, now = Date.now()) {
  if (!Number.isSafeInteger(since) || since < 0) {
    return fail(400, 'rejected', 'invalid_cursor', '同步游标无效');
  }
  const space = await db
    .prepare('SELECT space_id, status, min_seq FROM spaces WHERE space_id = ?')
    .bind(spaceId)
    .first();
  if (!space || space.status !== 'active') {
    return fail(403, 'rejected', 'space_inactive', '空间不存在或已停用');
  }
  const minSeq = Number(space.min_seq || 1);
  if (since < minSeq - 1) {
    return {
      ok: /** @type {const} */ (true),
      cursor: since,
      more: false,
      cursorExpired: true,
      changes: [],
      serverTime: now,
    };
  }
  const pageSize = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 100));
  const res = await db
    .prepare(
      `SELECT c.seq, c.entity_type, c.entity_id, c.revision, c.change_type, c.created_at,
              e.title, e.date, e.time, e.timezone, e.category, e.note, e.reminders_json,
              e.status, e.completed_at, e.source_type, e.source_id, e.source_label,
              e.revision AS current_revision, e.created_at AS event_created_at,
              e.updated_at AS event_updated_at, e.updated_by_type, e.updated_by_id, e.deleted_at
       FROM changes c
       LEFT JOIN events e ON e.space_id = c.space_id AND e.event_id = c.entity_id
       WHERE c.space_id = ? AND c.seq > ?
       ORDER BY c.seq ASC
       LIMIT ?`
    )
    .bind(spaceId, since, pageSize + 1)
    .all();
  const rows = res?.results || [];
  const more = rows.length > pageSize;
  const page = more ? rows.slice(0, pageSize) : rows;
  const changes = page.map((r) => ({
    seq: Number(r.seq),
    changeType: /** @type {'upsert' | 'delete'} */ (r.change_type),
    entityId: String(r.entity_id),
    revision: Number(r.revision),
    createdAt: Number(r.created_at),
    event: r.change_type === 'delete' || r.title == null ? null : formatCloudEvent(r),
  }));
  const cursor = page.length ? Number(page[page.length - 1].seq) : since;
  return {
    ok: /** @type {const} */ (true),
    cursor,
    more,
    cursorExpired: false,
    changes,
    serverTime: now,
  };
}

/**
 * 查询单笔请求处理状态。
 * @param {D1Like} db
 * @param {{ spaceId: string, actorType: ActorType, actorId: string, requestId: string }} input
 */
export async function getRequestStatus(db, { spaceId, actorType, actorId, requestId }) {
  const auth = await checkActor(db, { spaceId, actorType, actorId, requireWrite: false });
  if (!auth.ok) return auth;
  const row = await db
    .prepare(
      'SELECT status, result_json, updated_at FROM requests WHERE space_id = ? AND actor_type = ? AND actor_id = ? AND request_id = ?'
    )
    .bind(spaceId, actorType, actorId, requestId)
    .first();
  if (!row) {
    return { requestId, status: /** @type {const} */ ('unknown'), mode: /** @type {const} */ ('cloud') };
  }
  let parsed = {};
  if (row.result_json) {
    try {
      parsed = JSON.parse(row.result_json);
    } catch {
      parsed = {};
    }
  }
  return {
    ...parsed,
    requestId,
    status: String(row.status),
    mode: /** @type {const} */ ('cloud'),
  };
}

/**
 * 分页查询审计日志。
 * @param {D1Like} db
 * @param {{ spaceId: string, cursor?: string | null, limit?: number }} input
 */
export async function listAudit(db, { spaceId, cursor = null, limit = 50 }) {
  const space = await db
    .prepare('SELECT space_id, status FROM spaces WHERE space_id = ?')
    .bind(spaceId)
    .first();
  if (!space || space.status !== 'active') {
    return fail(403, 'rejected', 'space_inactive', '空间不存在或已停用');
  }
  const pageSize = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
  let after = null;
  if (cursor) {
    const parsed = decodeCursor(cursor);
    if (!parsed || !Number.isFinite(parsed.t) || typeof parsed.id !== 'string') {
      return fail(400, 'rejected', 'invalid_cursor', '分页游标无效');
    }
    after = parsed;
  }
  const sql = after
    ? `SELECT audit_id, request_id, actor_type, actor_id, action, target_ids_json, before_json, after_versions_json, created_at
       FROM audit
       WHERE space_id = ? AND (created_at < ? OR (created_at = ? AND audit_id < ?))
       ORDER BY created_at DESC, audit_id DESC
       LIMIT ?`
    : `SELECT audit_id, request_id, actor_type, actor_id, action, target_ids_json, before_json, after_versions_json, created_at
       FROM audit
       WHERE space_id = ?
       ORDER BY created_at DESC, audit_id DESC
       LIMIT ?`;
  const binds = after ? [spaceId, after.t, after.t, after.id, pageSize + 1] : [spaceId, pageSize + 1];
  const res = await db.prepare(sql).bind(...binds).all();
  const rows = res?.results || [];
  const more = rows.length > pageSize;
  const page = more ? rows.slice(0, pageSize) : rows;
  const items = page.map((r) => ({
    auditId: String(r.audit_id),
    requestId: r.request_id ?? null,
    actorType: String(r.actor_type),
    actorId: String(r.actor_id),
    action: String(r.action),
    targetIds: JSON.parse(r.target_ids_json || '[]'),
    before: r.before_json ? JSON.parse(r.before_json) : null,
    afterVersions: r.after_versions_json ? JSON.parse(r.after_versions_json) : null,
    createdAt: Number(r.created_at),
  }));
  const last = page[page.length - 1];
  const nextCursor = more && last ? encodeCursor(JSON.stringify({ t: Number(last.created_at), id: String(last.audit_id) })) : null;
  return { ok: /** @type {const} */ (true), items, nextCursor };
}
