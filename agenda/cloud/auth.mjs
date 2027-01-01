// @ts-check
// 独立日程身份。路由须从可信环境传入 db、env 和时钟，管理操作只接受本次鉴权返回的设备对象。
import { DomainError, MAX_GRANT_EVENTS, MAX_GRANT_WRITES, sha256Hex } from './domain.mjs';
import { revokePushForDeviceStatements } from './push-subscriptions.mjs';

/**
 * @typedef {import('./repo.mjs').D1Like} DB
 * @typedef {import('./repo.mjs').D1BoundStatement} Statement
 * @typedef {{ CLOUD_AGENDA_ENABLED?: string, AGENDA_DB?: DB, CLOUD_AGENDA_ADMIN_SECRET?: string }} Env
 * @typedef {'admin' | 'editor' | 'viewer'} Role
 * @typedef {'brs1_' | 'agenda1_' | 'cdev1_' | 'cag1_' | 'unknown'} Prefix
 * @typedef {Readonly<{spaceId: string, actorType: 'device', actorId: string, deviceId: string, role: Role, label: string}>} DeviceActor
 * @typedef {{read: boolean, create: boolean, update: boolean, delete: boolean}} Permissions
 * @typedef {{permissions?: Partial<Permissions>, canWrite?: boolean}} PermissionInput
 * @typedef {Readonly<{spaceId: string, actorType: 'grant', actorId: string, grantId: string, agentName: string, canWrite: boolean, permissions: Permissions}>} GrantActor
 * @typedef {{adminSecret?: string, spaceId?: string, ttlMs?: number, nowMs?: number}} BootstrapInput
 * @typedef {{code: string, spaceName?: string, deviceLabel: string, nowMs?: number}} ConsumeInput
 * @typedef {{role: Role, ttlMs?: number, nowMs?: number}} InviteInput
 * @typedef {{code: string, label: string, nowMs?: number}} JoinInput
 * @typedef {PermissionInput & {agentName: string, maxEvents?: number, maxWrites?: number, sharedEventIds?: string[], nowMs?: number}} GrantInput
 * @typedef {{spaceId: string, actor?: DeviceActor, action: string, targetId: string, now: number, condition: string, binds: (string | number)[]}} Audit
 */

const DEFAULT_TTL = 10 * 60 * 1000;
const ADMIN_SQL = `SELECT d.space_id FROM devices d JOIN spaces s ON s.space_id = d.space_id
  WHERE d.space_id = ? AND d.device_id = ? AND s.status = 'active' AND d.status = 'active' AND d.role = 'admin'`;

// 设备 ID 可见，不能单凭一组 ID 或请求体内的 role 获得管理权限。
/** @type {WeakMap<DeviceActor, DB>} */
const authenticated = new WeakMap();

/** @param {Env | null} [env] */
export function isCloudAgendaEnabled(env) {
  return env?.CLOUD_AGENDA_ENABLED === 'true' && Boolean(env.AGENDA_DB);
}

/** @param {unknown} token @returns {Prefix} */
export function parseTokenPrefix(token) {
  const match = typeof token === 'string' && /^(brs1_|agenda1_|cdev1_|cag1_)[A-Za-z0-9_-]{43}$/.exec(token);
  return match ? /** @type {Prefix} */ (match[1]) : 'unknown';
}

/** 32 字节，去掉 base64 末尾填充。 */
function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');
}

/**
 * 使用 Web Crypto 的原生 HMAC 校验比较定长标签，不在 JS 中逐字符提前返回。
 * JSON 编码保留孤立代理项，避免不同输入被 UTF-8 编码为同一个替代字符。
 * @param {unknown} a @param {unknown} b
 */
export async function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const encoder = new TextEncoder();
  const tag = await crypto.subtle.sign('HMAC', key, encoder.encode(JSON.stringify(a)));
  return crypto.subtle.verify('HMAC', key, tag, encoder.encode(JSON.stringify(b)));
}

const unauthorized = () => new DomainError('unauthorized', '凭据无效或已撤销', 401);
const forbidden = () => new DomainError('forbidden', '没有操作权限', 403);
const invalidCode = () => new DomainError('invalid_code', '一次性码无效、已使用或已过期', 401);
const notFound = () => new DomainError('not_found', '未找到可操作的目标', 404);

/** @param {unknown} input @param {'cdev1_' | 'cag1_'} prefix */
async function tokenHash(input, prefix) {
  const token = typeof input === 'string' ? input.replace(/^Bearer +/i, '') : '';
  if (parseTokenPrefix(token) !== prefix) throw unauthorized();
  return sha256Hex(token);
}

/**
 * @param {DB} db @param {unknown} authHeaderOrToken
 * @param {{requiredRoles?: readonly Role[]}} [options]
 * @returns {Promise<DeviceActor>}
 */
export async function authenticateDevice(db, authHeaderOrToken, { requiredRoles } = {}) {
  const hash = await tokenHash(authHeaderOrToken, 'cdev1_');
  const row = await db.prepare(`SELECT d.space_id, d.device_id, d.label, d.role
    FROM devices d JOIN spaces s ON s.space_id = d.space_id
    WHERE d.token_hash = ? AND d.status = 'active' AND s.status = 'active'`).bind(hash).first();
  if (!row) throw unauthorized();
  if (requiredRoles !== undefined && (!Array.isArray(requiredRoles) || !requiredRoles.includes(row.role))) throw forbidden();
  const actor = Object.freeze({
    spaceId: row.space_id, actorType: 'device', actorId: row.device_id,
    deviceId: row.device_id, role: row.role, label: row.label,
  });
  authenticated.set(actor, db);
  return actor;
}

/** 未提供的权限默认为关。仅旧客户端没有 permissions 时才读取 canWrite。
 * @param {PermissionInput} input @returns {Permissions} */
function normalizePermissions({ permissions, canWrite }) {
  if (permissions === undefined && typeof canWrite === 'boolean') {
    return { read: true, create: canWrite, update: canWrite, delete: false };
  }
  if (permissions === undefined && canWrite === undefined) permissions = {};
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions) ||
      Object.entries(permissions).some(([key, value]) =>
        !['read', 'create', 'update', 'delete'].includes(key) || typeof value !== 'boolean')) {
    throw new DomainError('invalid_grant', '授权范围无效');
  }
  const result = {
    read: permissions.read === true, create: permissions.create === true,
    update: permissions.update === true, delete: permissions.delete === true,
  };
  if (!Object.values(result).some(Boolean)) {
    throw new DomainError('empty_permissions', '至少选择一项权限；如需停用该智能体，请点击撤销');
  }
  return result;
}

/** @param {Record<string, any>} row */
function grantAccess(row) {
  const permissions = {
    read: row.can_read === 1, create: row.can_create === 1,
    update: row.can_update === 1, delete: row.can_delete === 1,
  };
  return { permissions, canWrite: permissions.create || permissions.update || permissions.delete };
}

/** @param {Permissions} p */
function permissionValues(p) {
  return [p.create || p.update || p.delete, p.read, p.create, p.update, p.delete].map(Number);
}

/** @param {DB} db @param {unknown} authHeaderOrToken @returns {Promise<GrantActor>} */
export async function authenticateGrant(db, authHeaderOrToken) {
  const hash = await tokenHash(authHeaderOrToken, 'cag1_');
  const row = await db.prepare(`SELECT g.space_id, g.grant_id, g.agent_name, g.can_read, g.can_create, g.can_update, g.can_delete
    FROM grants g JOIN spaces s ON s.space_id = g.space_id
    WHERE g.token_hash = ? AND g.status = 'active' AND s.status = 'active'`).bind(hash).first();
  if (!row) throw unauthorized();
  const access = grantAccess(row);
  if (!access.permissions.read && !access.canWrite) throw unauthorized();
  return Object.freeze({
    spaceId: row.space_id, actorType: 'grant', actorId: row.grant_id,
    grantId: row.grant_id, agentName: row.agent_name, ...access,
  });
}

/** 初筛身份来源。每次读写的 SQL 仍须在同一快照内重新核验权限。
 * @param {DB} db @param {DeviceActor} actor */
function admin(db, actor) {
  if (authenticated.get(actor) !== db || actor.role !== 'admin') throw forbidden();
  return [actor.spaceId, actor.deviceId];
}

/** @param {unknown} value */
function label(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[<>\x00-\x1f\x7f]/.test(value)) {
    throw new DomainError('invalid_label', '名称无效');
  }
  return value.trim();
}

/** @param {number} now @param {number} [ttl] */
function expiry(now, ttl = DEFAULT_TTL) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(ttl) || ttl <= 0 || !Number.isSafeInteger(now + ttl)) {
    throw new DomainError('invalid_ttl', '有效期无效');
  }
  return now + ttl;
}

/**
 * 以审计行为批次的最后一道约束。条件更新命中 0 行、或共享只成功一部分时，
 * 让 audit.space_id 的 NOT NULL 强制整批回滚。其他数据库故障原样上抛。
 * @param {DB} db @param {Statement[]} statements @param {Audit} audit
 * @param {DomainError | (() => Promise<DomainError>)} onMiss
 */
async function auditedBatch(db, statements, audit, onMiss) {
  const { spaceId, actor, action, targetId, now, condition, binds } = audit;
  if (!Number.isSafeInteger(now)) throw new DomainError('invalid_timestamp', '时间戳无效');
  const check = db.prepare(`INSERT INTO audit
    (space_id, audit_id, actor_type, actor_id, action, target_ids_json, created_at)
    VALUES (CASE WHEN ${condition} THEN ? END, ?, ?, ?, ?, ?, ?)`)
    .bind(...binds, spaceId, 'aud_' + crypto.randomUUID(), actor ? 'device' : 'system',
      actor?.deviceId ?? 'system', action, JSON.stringify([targetId]), now);
  try {
    await db.batch([...statements, check]);
  } catch (err) {
    const cause = err instanceof Error ? err.cause : null;
    const gate = /NOT NULL constraint failed: audit\.space_id/i;
    if (!(err instanceof Error && gate.test(err.message)) && !(cause instanceof Error && gate.test(cause.message))) throw err;
    if (actor && !await db.prepare(ADMIN_SQL).bind(...admin(db, actor)).first()) throw forbidden();
    throw typeof onMiss === 'function' ? await onMiss() : onMiss;
  }
}

/** @param {DB} db @param {Env | undefined} env @param {BootstrapInput} [input] */
export async function issueBootstrapCode(db, env, { adminSecret, spaceId, ttlMs, nowMs = Date.now() } = {}) {
  const expected = env?.CLOUD_AGENDA_ADMIN_SECRET;
  if (typeof expected !== 'string' || !expected.trim()) {
    throw new DomainError('bootstrap_disabled', '未配置引导凭据', 503);
  }
  if (!await timingSafeEqualStr(adminSecret, expected)) throw forbidden();
  const expiresAt = expiry(nowMs, ttlMs);
  const code = randomCode();
  const hash = await sha256Hex(code);
  if (spaceId !== undefined && (typeof spaceId !== 'string' || !spaceId)) throw notFound();
  const result = await db.prepare(`INSERT INTO bootstrap_codes (code_hash, space_id, expires_at)
    SELECT ?, ?, ? WHERE ? IS NULL OR EXISTS (
      SELECT 1 FROM spaces s WHERE s.space_id = ? AND s.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.space_id = s.space_id)
    )`).bind(hash, spaceId ?? null, expiresAt, spaceId ?? null, spaceId ?? null).run();
  if (result.meta?.changes !== 1) throw notFound();
  return { code, expiresAt };
}

/** @param {string} code */
async function codeHash(code) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw invalidCode();
  return sha256Hex(code);
}

/** @param {DB} db @param {ConsumeInput} input */
export async function consumeBootstrapCode(db, { code, spaceName, deviceLabel, nowMs = Date.now() }) {
  const hash = await codeHash(code);
  const row = await db.prepare('SELECT space_id FROM bootstrap_codes WHERE code_hash = ?').bind(hash).first();
  if (!row) throw invalidCode();
  const spaceId = row.space_id ?? 'sp_' + crypto.randomUUID();
  const deviceId = 'dev_' + crypto.randomUUID();
  const mutation = crypto.randomUUID();
  const token = 'cdev1_' + randomCode();
  const statements = [];
  // 新空间先在同一事务中创建，以满足 bootstrap_codes.space_id 外键；失败随整批回滚。
  if (row.space_id === null) {
    statements.push(db.prepare('INSERT INTO spaces (space_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .bind(spaceId, label(spaceName), nowMs, nowMs));
  }
  statements.push(db.prepare(`UPDATE bootstrap_codes
    SET space_id = ?, used_at = ?, used_by_device_id = ?, last_mutation_id = ?
    WHERE code_hash = ? AND space_id IS ? AND used_at IS NULL AND expires_at > ?
      AND EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND status = 'active')
      AND NOT EXISTS (SELECT 1 FROM devices WHERE space_id = ?)`)
    .bind(spaceId, nowMs, deviceId, mutation, hash, row.space_id, nowMs, spaceId, spaceId));
  statements.push(db.prepare(`INSERT INTO devices (space_id, device_id, label, role, token_hash, created_at, last_mutation_id)
    SELECT space_id, used_by_device_id, ?, 'admin', ?, ?, ? FROM bootstrap_codes
    WHERE code_hash = ? AND last_mutation_id = ?`)
    .bind(label(deviceLabel), await sha256Hex(token), nowMs, mutation, hash, mutation));
  await auditedBatch(db, statements, {
    spaceId, action: 'bootstrap', targetId: deviceId, now: nowMs,
    condition: 'EXISTS (SELECT 1 FROM devices WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?)',
    binds: [spaceId, deviceId, mutation],
  }, invalidCode());
  return { spaceId, deviceId, role: /** @type {const} */ ('admin'), token };
}

/** @param {DB} db @param {DeviceActor} actor @param {InviteInput} input */
export async function createDeviceInvite(db, actor, { role, ttlMs, nowMs = Date.now() }) {
  const auth = admin(db, actor);
  if (!['admin', 'editor', 'viewer'].includes(role)) throw new DomainError('invalid_role', '角色无效');
  const expiresAt = expiry(nowMs, ttlMs);
  const code = randomCode();
  const inviteId = 'inv_' + crypto.randomUUID();
  const insert = db.prepare(`INSERT INTO device_invites
    (invite_id, space_id, code_hash, role, created_by_device_id, expires_at, last_mutation_id)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${ADMIN_SQL})`)
    .bind(inviteId, actor.spaceId, await sha256Hex(code), role, actor.deviceId, expiresAt, crypto.randomUUID(), ...auth);
  await auditedBatch(db, [insert], {
    spaceId: actor.spaceId, actor, action: 'device_invite', targetId: inviteId, now: nowMs,
    condition: 'EXISTS (SELECT 1 FROM device_invites WHERE invite_id = ? AND space_id = ?)',
    binds: [inviteId, actor.spaceId],
  }, forbidden());
  return { inviteId, role, code, expiresAt };
}

/** @param {DB} db @param {JoinInput} input */
export async function joinDeviceWithInvite(db, { code, label: deviceLabel, nowMs = Date.now() }) {
  const hash = await codeHash(code);
  const row = await db.prepare('SELECT space_id, role, created_by_device_id FROM device_invites WHERE code_hash = ?')
    .bind(hash).first();
  if (!row) throw invalidCode();
  const spaceId = row.space_id;
  const deviceId = 'dev_' + crypto.randomUUID();
  const token = 'cdev1_' + randomCode();
  const mutation = crypto.randomUUID();
  // 即使邀请码尚未过期，也必须在消费时确认签发者仍是同空间活跃管理员。
  const consume = db.prepare(`UPDATE device_invites SET used_at = ?, used_by_device_id = ?, last_mutation_id = ?
    WHERE code_hash = ? AND space_id = ? AND role = ? AND created_by_device_id = ?
      AND used_at IS NULL AND expires_at > ? AND EXISTS (${ADMIN_SQL})`)
    .bind(nowMs, deviceId, mutation, hash, spaceId, row.role, row.created_by_device_id, nowMs, spaceId, row.created_by_device_id);
  const insert = db.prepare(`INSERT INTO devices
    (space_id, device_id, label, role, token_hash, created_by_device_id, created_at, last_mutation_id)
    SELECT space_id, used_by_device_id, ?, role, ?, created_by_device_id, ?, ? FROM device_invites
    WHERE code_hash = ? AND last_mutation_id = ?`)
    .bind(label(deviceLabel), await sha256Hex(token), nowMs, mutation, hash, mutation);
  await auditedBatch(db, [consume, insert], {
    spaceId, action: 'device_join', targetId: deviceId, now: nowMs,
    condition: 'EXISTS (SELECT 1 FROM devices WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?)',
    binds: [spaceId, deviceId, mutation],
  }, invalidCode());
  return { spaceId, deviceId, role: /** @type {Role} */ (row.role), token };
}

/** @param {DB} db @param {DeviceActor} actor */
export async function listDevices(db, actor) {
  const auth = admin(db, actor);
  const { results } = await db.prepare(`SELECT d.device_id AS deviceId, d.label, d.role, d.status,
      d.created_at AS createdAt, d.last_seen_at AS lastSeenAt, d.revoked_at AS revokedAt,
      d.created_by_device_id AS createdByDeviceId, d.revoked_by_device_id AS revokedByDeviceId
    FROM devices d WHERE d.space_id = ? AND EXISTS (${ADMIN_SQL})
    ORDER BY d.created_at, d.device_id`).bind(actor.spaceId, ...auth).all();
  if (!results.length) throw forbidden();
  return results;
}

/** @param {DB} db @param {DeviceActor} actor @param {{deviceId: string, nowMs?: number}} input */
export async function revokeDevice(db, actor, { deviceId, nowMs = Date.now() }) {
  const auth = admin(db, actor);
  if (typeof deviceId !== 'string' || !deviceId) throw notFound();
  const mutation = crypto.randomUUID();
  const update = db.prepare(`UPDATE devices SET status = 'revoked', revoked_at = ?, revoked_by_device_id = ?, last_mutation_id = ?
    WHERE space_id = ? AND device_id = ? AND status = 'active' AND EXISTS (${ADMIN_SQL})
      AND (role <> 'admin' OR EXISTS (
        SELECT 1 FROM devices WHERE space_id = ? AND status = 'active' AND role = 'admin' AND device_id <> ?
      ))`).bind(nowMs, actor.deviceId, mutation, actor.spaceId, deviceId, ...auth, actor.spaceId, deviceId);
  await auditedBatch(db, [update, ...revokePushForDeviceStatements(db, {
    spaceId: actor.spaceId, deviceId, lastMutationId: mutation, nowMs,
  })], {
    spaceId: actor.spaceId, actor, action: 'device_revoke', targetId: deviceId, now: nowMs,
    condition: 'EXISTS (SELECT 1 FROM devices WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?)',
    binds: [actor.spaceId, deviceId, mutation],
  }, deviceId === actor.deviceId ? new DomainError('last_admin', '必须保留一台活跃管理员设备', 409) : notFound());
  return { deviceId, status: 'revoked', revokedAt: nowMs };
}

/** @param {DB} db @param {DeviceActor} actor @param {GrantInput} input */
export async function createGrant(db, actor, {
  agentName, permissions: input, canWrite, maxEvents = MAX_GRANT_EVENTS, maxWrites = MAX_GRANT_WRITES,
  sharedEventIds = [], nowMs = Date.now(),
}) {
  const auth = admin(db, actor);
  const { spaceId, deviceId } = actor;
  const permissions = normalizePermissions({ permissions: input, canWrite });
  const values = permissionValues(permissions);
  if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > MAX_GRANT_EVENTS ||
      !Number.isInteger(maxWrites) || maxWrites < 1 || maxWrites > MAX_GRANT_WRITES ||
      !Array.isArray(sharedEventIds) || sharedEventIds.length > maxEvents ||
      sharedEventIds.some(id => typeof id !== 'string' || !id) ||
      new Set(sharedEventIds).size !== sharedEventIds.length) {
    throw new DomainError('invalid_grant', '授权范围或额度无效');
  }
  const ids = [...sharedEventIds];
  const grantId = 'gr_' + crypto.randomUUID();
  const token = 'cag1_' + randomCode();
  const mutation = crypto.randomUUID();
  const statements = [db.prepare(`INSERT INTO grants
    (space_id, grant_id, agent_name, token_hash, can_write, can_read, can_create, can_update, can_delete, max_events, max_writes,
     created_by_device_id, created_at, updated_at, last_mutation_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${ADMIN_SQL})`)
    .bind(spaceId, grantId, label(agentName), await sha256Hex(token), ...values, maxEvents,
      maxWrites, deviceId, nowMs, nowMs, mutation, ...auth)];
  if (ids.length) {
    statements.push(db.prepare(`INSERT INTO grant_events
      (space_id, grant_id, event_id, added_at, added_by_type, added_by_id)
      SELECT e.space_id, g.grant_id, e.event_id, ?, 'device', ? FROM events e
      JOIN grants g ON g.space_id = e.space_id AND g.grant_id = ? AND g.last_mutation_id = ?
      WHERE e.space_id = ? AND e.status = 'active' AND e.deleted_at IS NULL
        AND e.event_id IN (SELECT value FROM json_each(?))`)
      .bind(nowMs, deviceId, grantId, mutation, spaceId, JSON.stringify(ids)));
  }
  await auditedBatch(db, statements, {
    spaceId, actor, action: 'grant_create', targetId: grantId, now: nowMs,
    condition: `EXISTS (SELECT 1 FROM grants WHERE space_id = ? AND grant_id = ? AND last_mutation_id = ?)
      AND (SELECT COUNT(*) FROM grant_events WHERE space_id = ? AND grant_id = ?) = ?`,
    binds: [spaceId, grantId, mutation, spaceId, grantId, ids.length],
  }, notFound());
  return { spaceId, grantId, token, permissions, canWrite: Boolean(values[0]), maxEvents, maxWrites };
}

/** 调权不改变 token_hash、共享范围、已有写入计数或 OAuth 连接。
 * @param {DB} db @param {DeviceActor} actor
 * @param {PermissionInput & {grantId: string, expectedPermissions: Permissions}} input */
export async function updateGrantPermissions(db, actor, input) {
  const auth = admin(db, actor);
  const { grantId, expectedPermissions } = input;
  if (typeof grantId !== 'string' || !grantId) throw notFound();
  const permissions = normalizePermissions(input);
  // 仅对新权限做缺项补全。原基准必须完整，不能从旧 canWrite 推断。
  if (!expectedPermissions || typeof expectedPermissions !== 'object' || Array.isArray(expectedPermissions) ||
      Object.keys(expectedPermissions).length !== 4 ||
      !['read', 'create', 'update', 'delete'].every(key =>
        Object.hasOwn(expectedPermissions, key) && typeof expectedPermissions[key] === 'boolean')) {
    throw new DomainError('invalid_grant', '请提供完整的原权限');
  }
  const values = permissionValues(permissions);
  const mutation = crypto.randomUUID();
  const now = Date.now();
  const update = db.prepare(`UPDATE grants SET can_write = ?, can_read = ?, can_create = ?,
      can_update = ?, can_delete = ?, updated_at = ?, last_mutation_id = ?
    WHERE space_id = ? AND grant_id = ? AND status = 'active'
      AND can_read = ? AND can_create = ? AND can_update = ? AND can_delete = ?
      AND EXISTS (${ADMIN_SQL})`)
    .bind(...values, now, mutation, actor.spaceId, grantId, ...permissionValues(expectedPermissions).slice(1), ...auth);
  await auditedBatch(db, [update], {
    spaceId: actor.spaceId, actor, action: 'grant_permissions', targetId: grantId, now,
    condition: 'EXISTS (SELECT 1 FROM grants WHERE space_id = ? AND grant_id = ? AND last_mutation_id = ?)',
    binds: [actor.spaceId, grantId, mutation],
  }, async () => {
    // 零行写入已整批回滚，只有本空间仍有效的授权才报告并发冲突。
    const active = await db.prepare("SELECT 1 FROM grants WHERE space_id = ? AND grant_id = ? AND status = 'active'")
      .bind(actor.spaceId, grantId).first();
    return active ? new DomainError('permissions_conflict', '该智能体权限已被其他设备修改，已刷新，请确认后再保存', 409) : notFound();
  });
  return { grantId, status: 'active', permissions, canWrite: Boolean(values[0]) };
}

/** @param {DB} db @param {DeviceActor} actor */
export async function listGrants(db, actor) {
  const auth = admin(db, actor);
  // LEFT JOIN 区分管理员尚无授权（返回空数组）和无管理权限（拒绝）。
  const { results } = await db.prepare(`SELECT g.grant_id AS grantId, g.agent_name AS agentName,
      g.can_read, g.can_create, g.can_update, g.can_delete, g.status, g.max_events AS maxEvents, g.max_writes AS maxWrites,
      g.write_count AS writeCount, g.created_at AS createdAt, g.revoked_at AS revokedAt,
      g.created_by_device_id AS createdByDeviceId, g.revoked_by_device_id AS revokedByDeviceId,
      (SELECT COUNT(*) FROM grant_events ge WHERE ge.space_id = g.space_id AND ge.grant_id = g.grant_id) AS eventCount
    FROM (${ADMIN_SQL}) a LEFT JOIN grants g ON g.space_id = a.space_id
    ORDER BY g.created_at, g.grant_id`).bind(...auth).all();
  if (!results.length) throw forbidden();
  return results.filter(row => row.grantId !== null).map(row => {
    const { can_read, can_create, can_update, can_delete, ...fields } = row;
    return { ...fields, ...grantAccess(row) };
  });
}

/** @param {DB} db @param {DeviceActor} actor @param {{grantId: string, nowMs?: number}} input */
export async function revokeGrant(db, actor, { grantId, nowMs = Date.now() }) {
  const auth = admin(db, actor);
  if (typeof grantId !== 'string' || !grantId) throw notFound();
  const mutation = crypto.randomUUID();
  const update = db.prepare(`UPDATE grants SET status = 'revoked', revoked_at = ?, revoked_by_device_id = ?,
      updated_at = ?, last_mutation_id = ?
    WHERE space_id = ? AND grant_id = ? AND status = 'active' AND EXISTS (${ADMIN_SQL})`)
    .bind(nowMs, actor.deviceId, nowMs, mutation, actor.spaceId, grantId, ...auth);
  await auditedBatch(db, [update], {
    spaceId: actor.spaceId, actor, action: 'grant_revoke', targetId: grantId, now: nowMs,
    condition: 'EXISTS (SELECT 1 FROM grants WHERE space_id = ? AND grant_id = ? AND last_mutation_id = ?)',
    binds: [actor.spaceId, grantId, mutation],
  }, notFound());
  return { grantId, status: 'revoked', revokedAt: nowMs };
}
