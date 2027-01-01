// @ts-check
// 云端普通日程独立本地存储（严格隔离于 babyrecord.v1）。
// 键名：
//   babyrecord.cloudAgenda.auth
//   babyrecord.cloudAgenda.cache.<spaceId>
//   babyrecord.cloudAgenda.outbox.<spaceId>
import { isValidDateStr, isValidTimeStr, publicPushPlan } from './cloud-agenda-rules.js';
import { store } from './store.js';

export const CLOUD_KEY_PREFIX = 'babyrecord.cloudAgenda.';
export const CLOUD_AUTH_KEY = CLOUD_KEY_PREFIX + 'auth';

/** @typedef {'admin' | 'editor' | 'viewer'} CloudRole */
/** @typedef {'pending_sync' | 'sync_conflict' | 'sync_failed'} CloudOutboxStatus */
/** @typedef {'create' | 'update' | 'delete'} CloudOutboxOp */

/**
 * @typedef {Object} CloudAgendaAuth
 * @property {string} spaceId
 * @property {string} deviceId
 * @property {CloudRole} role
 * @property {string} [label]
 * @property {string} token
 * @property {number} [updatedAt]
 */

/**
 * @typedef {Object} CloudAgendaEvent
 * @property {string} id
 * @property {string} title
 * @property {string} date
 * @property {string} time
 * @property {string} [timezone]
 * @property {string} [category]
 * @property {string} [note]
 * @property {any[]} [reminders]
 * @property {import('./cloud-agenda-rules.js').PushPlan|null} [pushPlan]
 * @property {'active' | 'done' | 'cancelled'} status
 * @property {number | null} [completedAt]
 * @property {string} [sourceType]
 * @property {string} [sourceId]
 * @property {string} [sourceLabel]
 * @property {number} revision
 * @property {number} [createdAt]
 * @property {number} updatedAt
 * @property {string} [updatedByType]
 * @property {string} [updatedById]
 * @property {number | null} [deletedAt]
 */

/**
 * @typedef {Object} CloudAgendaCache
 * @property {1} version
 * @property {string} spaceId
 * @property {number} cursor
 * @property {Record<string, CloudAgendaEvent>} events
 * @property {number} serverTime
 * @property {number} syncedAt
 */

/**
 * @typedef {Object} CloudOutboxItem
 * @property {string} requestId
 * @property {CloudOutboxOp} op
 * @property {string} [eventId]
 * @property {number} [expectedVersion]
 * @property {Record<string, any>} payload
 * @property {CloudOutboxStatus} status
 * @property {string} [errorCode]
 * @property {string} [message]
 * @property {number | null} [currentVersion]
 * @property {number} attempts
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} [nextRetryAt]
 * @property {boolean} [terminal]
 */

/**
 * @typedef {Object} CloudAgendaOutbox
 * @property {1} version
 * @property {string} spaceId
 * @property {CloudOutboxItem[]} items
 */

/**
 * @typedef {Object} CloudSyncChange
 * @property {number} seq
 * @property {'upsert' | 'delete'} changeType
 * @property {string} entityId
 * @property {number} revision
 * @property {number} [createdAt]
 * @property {CloudAgendaEvent | null} event
 */

/**
 * @typedef {Object} CloudSyncPage
 * @property {number} cursor
 * @property {boolean} [more]
 * @property {boolean} [cursorExpired]
 * @property {CloudSyncChange[]} changes
 * @property {number} [serverTime]
 */

const SPACE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const VALID_ROLES = new Set(['admin', 'editor', 'viewer']);
const VALID_OPS = new Set(['create', 'update', 'delete']);
const VALID_OUTBOX_STATUSES = new Set(['pending_sync', 'sync_conflict', 'sync_failed']);
const VALID_EVENT_STATUSES = new Set(['active', 'done', 'cancelled']);

/** @type {CloudAgendaAuth | null | undefined} */
let memAuth;
/** @type {Map<string, CloudAgendaCache>} */
const memCaches = new Map();
/** @type {Map<string, CloudAgendaOutbox>} */
const memOutboxes = new Map();
/** @type {Set<string>} */
const corruptKeys = new Set();
/** @type {Set<(reason: string) => void>} */
const listeners = new Set();

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} spaceId @returns {spaceId is string} */
export function isValidSpaceId(spaceId) {
  return typeof spaceId === 'string' && SPACE_ID_RE.test(spaceId);
}

/** @param {string} spaceId @returns {string} */
export function cacheKeyOf(spaceId) {
  if (!isValidSpaceId(spaceId)) throw new Error('云端空间编号无效');
  return CLOUD_KEY_PREFIX + 'cache.' + spaceId;
}

/** @param {string} spaceId @returns {string} */
export function outboxKeyOf(spaceId) {
  if (!isValidSpaceId(spaceId)) throw new Error('云端空间编号无效');
  return CLOUD_KEY_PREFIX + 'outbox.' + spaceId;
}

/** @returns {Storage | null} */
function storage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** @param {string} reason */
function emit(reason) {
  for (const fn of listeners) {
    try { fn(reason); } catch { /* ignore listener errors */ }
  }
  try {
    globalThis.window?.dispatchEvent?.(new CustomEvent('cloud-agenda-changed', { detail: { reason } }));
  } catch { /* ignore */ }
}

/**
 * 订阅云端日程本地状态变化。
 * @param {(reason: string) => void} fn
 * @returns {() => void}
 */
export function subscribeCloudAgenda(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 清空内存态（不触碰 localStorage）。 */
export function clearCloudAgendaMemory() {
  memAuth = undefined;
  memCaches.clear();
  memOutboxes.clear();
  corruptKeys.clear();
}

// 监听主库隔离/换家庭/保护态，立即清空内存态防止串户。
store.subscribe((_, reason) => {
  if (reason === 'isolate' || reason === 'detached' || reason === 'protected') {
    clearCloudAgendaMemory();
  }
});

/** @param {unknown} raw @returns {CloudAgendaAuth | null} */
function validateAuth(raw) {
  if (!isPlainObject(raw)) return null;
  if (!isValidSpaceId(raw.spaceId)) return null;
  if (typeof raw.deviceId !== 'string' || !raw.deviceId.trim()) return null;
  if (!VALID_ROLES.has(String(raw.role))) return null;
  if (typeof raw.token !== 'string' || !raw.token.startsWith('cdev1_')) return null;
  return {
    spaceId: raw.spaceId,
    deviceId: raw.deviceId,
    role: /** @type {CloudRole} */ (raw.role),
    ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
    token: raw.token,
    ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
  };
}

/** @param {unknown} ev @returns {CloudAgendaEvent | null} */
function validateCloudEvent(ev) {
  if (!isPlainObject(ev)) return null;
  if (typeof ev.id !== 'string' || !ev.id) return null;
  if (typeof ev.title !== 'string') return null;
  if (typeof ev.date !== 'string' || !isValidDateStr(ev.date)) return null;
  if (typeof ev.time !== 'string' || !isValidTimeStr(ev.time)) return null;
  if (!VALID_EVENT_STATUSES.has(String(ev.status))) return null;
  if (!Number.isSafeInteger(ev.revision) || ev.revision < 1) return null;
  return {
    timezone: ev.timezone,
    sourceType: ev.sourceType,
    sourceId: ev.sourceId,
    sourceLabel: ev.sourceLabel,
    createdAt: ev.createdAt,
    updatedByType: ev.updatedByType,
    updatedById: ev.updatedById,
    pushPlan: publicPushPlan(ev.pushPlan),
    id: ev.id,
    title: ev.title,
    date: ev.date,
    time: ev.time,
    category: 'other',
    note: typeof ev.note === 'string' ? ev.note : '',
    reminders: Array.isArray(ev.reminders) ? ev.reminders : [],
    status: /** @type {'active' | 'done' | 'cancelled'} */ (ev.status),
    revision: ev.revision,
    updatedAt: typeof ev.updatedAt === 'number' && Number.isFinite(ev.updatedAt) ? ev.updatedAt : 0,
    deletedAt: ev.deletedAt ?? null,
    completedAt: ev.completedAt ?? null,
  };
}

/** @param {string} spaceId @returns {CloudAgendaCache} */
function emptyCache(spaceId) {
  return { version: 1, spaceId, cursor: 0, events: {}, serverTime: 0, syncedAt: 0 };
}

/** @param {string} spaceId @returns {CloudAgendaOutbox} */
function emptyOutbox(spaceId) {
  return { version: 1, spaceId, items: [] };
}

/**
 * 严格读取并校验缓存对象；未写入时返回 null。
 * @param {string} spaceId
 * @param {string | null} raw
 * @returns {{ data: CloudAgendaCache, corrupt: boolean }}
 */
function parseCacheRaw(spaceId, raw) {
  if (raw == null) return { data: emptyCache(spaceId), corrupt: false };
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { data: emptyCache(spaceId), corrupt: true };
    if (parsed.version !== 1 || parsed.spaceId !== spaceId) return { data: emptyCache(spaceId), corrupt: true };
    if (!Number.isSafeInteger(parsed.cursor) || parsed.cursor < 0) return { data: emptyCache(spaceId), corrupt: true };
    if (!isPlainObject(parsed.events)) return { data: emptyCache(spaceId), corrupt: true };
    /** @type {Record<string, CloudAgendaEvent>} */
    const events = {};
    for (const [id, ev] of Object.entries(parsed.events)) {
      const valid = validateCloudEvent(ev);
      if (!valid || valid.id !== id) return { data: emptyCache(spaceId), corrupt: true };
      events[id] = valid;
    }
    return {
      data: {
        version: 1,
        spaceId,
        cursor: parsed.cursor,
        events,
        serverTime: typeof parsed.serverTime === 'number' && Number.isFinite(parsed.serverTime) ? parsed.serverTime : 0,
        syncedAt: typeof parsed.syncedAt === 'number' && Number.isFinite(parsed.syncedAt) ? parsed.syncedAt : 0,
      },
      corrupt: false,
    };
  } catch {
    return { data: emptyCache(spaceId), corrupt: true };
  }
}

/**
 * @param {string} spaceId
 * @param {string | null} raw
 * @returns {{ data: CloudAgendaOutbox, corrupt: boolean }}
 */
function parseOutboxRaw(spaceId, raw) {
  if (raw == null) return { data: emptyOutbox(spaceId), corrupt: false };
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { data: emptyOutbox(spaceId), corrupt: true };
    if (parsed.version !== 1 || parsed.spaceId !== spaceId) return { data: emptyOutbox(spaceId), corrupt: true };
    if (!Array.isArray(parsed.items)) return { data: emptyOutbox(spaceId), corrupt: true };
    /** @type {CloudOutboxItem[]} */
    const items = [];
    for (const item of parsed.items) {
      if (
        !isPlainObject(item) ||
        typeof item.requestId !== 'string' ||
        !item.requestId ||
        !VALID_OPS.has(String(item.op)) ||
        !VALID_OUTBOX_STATUSES.has(String(item.status)) ||
        !isPlainObject(item.payload)
      ) {
        return { data: emptyOutbox(spaceId), corrupt: true };
      }
      if (item.op === 'create' && (!isValidDateStr(item.payload.date) || !isValidTimeStr(item.payload.time ?? ''))) {
        return { data: emptyOutbox(spaceId), corrupt: true };
      }
      if (
        item.op === 'update' &&
        ((item.payload.date !== undefined && !isValidDateStr(item.payload.date)) ||
          (item.payload.time !== undefined && !isValidTimeStr(item.payload.time)))
      ) {
        return { data: emptyOutbox(spaceId), corrupt: true };
      }
      items.push({
        requestId: item.requestId,
        op: /** @type {CloudOutboxOp} */ (item.op),
        ...(typeof item.eventId === 'string' ? { eventId: item.eventId } : {}),
        ...(typeof item.expectedVersion === 'number' && Number.isSafeInteger(item.expectedVersion)
          ? { expectedVersion: item.expectedVersion }
          : {}),
        payload: { ...item.payload },
        status: /** @type {CloudOutboxStatus} */ (item.status),
        ...(typeof item.errorCode === 'string' ? { errorCode: item.errorCode } : {}),
        ...(typeof item.message === 'string' ? { message: item.message } : {}),
        ...(item.currentVersion === null || (typeof item.currentVersion === 'number' && Number.isSafeInteger(item.currentVersion))
          ? { currentVersion: item.currentVersion }
          : {}),
        attempts: typeof item.attempts === 'number' && Number.isFinite(item.attempts) && item.attempts >= 0 ? item.attempts : 0,
        createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
        updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
        ...(typeof item.nextRetryAt === 'number' && Number.isFinite(item.nextRetryAt) ? { nextRetryAt: item.nextRetryAt } : {}),
        ...(typeof item.terminal === 'boolean' ? { terminal: item.terminal } : {}),
      });
    }
    return { data: { version: 1, spaceId, items }, corrupt: false };
  } catch {
    return { data: emptyOutbox(spaceId), corrupt: true };
  }
}

/** @returns {CloudAgendaAuth | null} */
export function getCloudAuth() {
  const ls = storage();
  if (!ls) return memAuth ?? null;
  const raw = ls.getItem(CLOUD_AUTH_KEY);
  if (raw == null) {
    corruptKeys.delete(CLOUD_AUTH_KEY);
    memAuth = null;
    return null;
  }
  try {
    const auth = validateAuth(JSON.parse(raw));
    if (!auth) {
      corruptKeys.add(CLOUD_AUTH_KEY);
      return memAuth ?? null;
    }
    corruptKeys.delete(CLOUD_AUTH_KEY);
    memAuth = auth;
    return auth;
  } catch {
    corruptKeys.add(CLOUD_AUTH_KEY);
    return memAuth ?? null;
  }
}

/**
 * 写入云端设备鉴权信息（独立键，不写入 babyrecord.v1）。
 * @param {CloudAgendaAuth} auth
 * @returns {CloudAgendaAuth}
 */
export function setCloudAuth(auth) {
  const valid = validateAuth({ ...auth, updatedAt: auth.updatedAt ?? Date.now() });
  if (!valid) throw new Error('云端设备凭据格式无效');
  const ls = storage();
  if (!ls) throw new Error('本机存储不可用');
  const serialized = JSON.stringify(valid);
  ls.setItem(CLOUD_AUTH_KEY, serialized);
  corruptKeys.delete(CLOUD_AUTH_KEY);
  memAuth = valid;
  emit('auth');
  return valid;
}

/** 仅清除设备鉴权键（不触碰其他键）。 */
export function clearCloudAuth() {
  const ls = storage();
  ls?.removeItem(CLOUD_AUTH_KEY);
  corruptKeys.delete(CLOUD_AUTH_KEY);
  memAuth = null;
  emit('auth');
}

/**
 * 读取指定空间的云端事件缓存（只读，不落盘，不静默清空损坏原文）。
 * @param {string} spaceId
 * @returns {CloudAgendaCache}
 */
export function getCloudCache(spaceId) {
  if (!isValidSpaceId(spaceId)) return emptyCache('');
  const key = cacheKeyOf(spaceId);
  const ls = storage();
  if (!ls) return memCaches.get(spaceId) ?? emptyCache(spaceId);
  const raw = ls.getItem(key);
  const { data, corrupt } = parseCacheRaw(spaceId, raw);
  if (corrupt) {
    corruptKeys.add(key);
    // 损坏时不清空磁盘原文，保留最近一次健康内存快照或空视图。
    return memCaches.get(spaceId) ?? emptyCache(spaceId);
  }
  corruptKeys.delete(key);
  memCaches.set(spaceId, data);
  return data;
}

/**
 * @param {string} spaceId
 * @returns {boolean}
 */
export function isCacheCorrupt(spaceId) {
  if (!isValidSpaceId(spaceId)) return false;
  return corruptKeys.has(cacheKeyOf(spaceId));
}

/**
 * 读取指定空间的离线待提交队列（只读，不落盘，不静默清空损坏原文）。
 * @param {string} spaceId
 * @returns {CloudAgendaOutbox}
 */
export function getCloudOutbox(spaceId) {
  if (!isValidSpaceId(spaceId)) return emptyOutbox('');
  const key = outboxKeyOf(spaceId);
  const ls = storage();
  if (!ls) return memOutboxes.get(spaceId) ?? emptyOutbox(spaceId);
  const raw = ls.getItem(key);
  const { data, corrupt } = parseOutboxRaw(spaceId, raw);
  if (corrupt) {
    corruptKeys.add(key);
    return memOutboxes.get(spaceId) ?? emptyOutbox(spaceId);
  }
  corruptKeys.delete(key);
  memOutboxes.set(spaceId, data);
  return data;
}

/**
 * 原子写入一页增量变更并推进 cursor。
 * 读损坏或写失败（如 QuotaExceededError）绝不覆盖旧缓存或误推进 cursor。
 * @param {string} spaceId
 * @param {CloudSyncPage} page
 * @param {number} [now]
 * @returns {CloudAgendaCache}
 */
export function applySyncPage(spaceId, page, now = Date.now()) {
  const key = cacheKeyOf(spaceId);
  const ls = storage();
  if (!ls) throw new Error('本机存储不可用');
  if (!isPlainObject(page) || !Number.isSafeInteger(page.cursor) || page.cursor < 0 || !Array.isArray(page.changes)) {
    throw new Error('云端同步分页格式无效');
  }
  const raw = ls.getItem(key);
  const { data: current, corrupt } = parseCacheRaw(spaceId, raw);
  if (corrupt) {
    corruptKeys.add(key);
    throw new Error('云端缓存已损坏，已保护现场未覆盖');
  }
  /** @type {Record<string, CloudAgendaEvent>} */
  const events = { ...current.events };
  for (const change of page.changes) {
    if (!isPlainObject(change) || typeof change.entityId !== 'string' || !change.entityId) {
      throw new Error('云端增量条目无效');
    }
    if (change.changeType === 'delete' || change.event === null) {
      delete events[change.entityId];
    } else if (change.changeType === 'upsert') {
      const valid = validateCloudEvent(change.event);
      if (!valid) throw new Error('云端日程格式无效');
      if (valid.deletedAt != null || valid.status === 'cancelled') {
        delete events[valid.id];
      } else {
        events[valid.id] = valid;
      }
    } else {
      throw new Error('未知云端变更类型');
    }
  }
  const nextCursor = Math.max(current.cursor, page.cursor);
  /** @type {CloudAgendaCache} */
  const next = {
    version: 1,
    spaceId,
    cursor: nextCursor,
    events,
    serverTime: typeof page.serverTime === 'number' && Number.isFinite(page.serverTime) ? page.serverTime : current.serverTime,
    syncedAt: now,
  };
  const serialized = JSON.stringify(next);
  // 写失败（如 QuotaExceededError）会在此抛出，memCaches 与磁盘旧缓存及 cursor 均保持原样。
  ls.setItem(key, serialized);
  corruptKeys.delete(key);
  memCaches.set(spaceId, next);
  emit('cache');
  return next;
}

/**
 * 游标过期后的全量缓存重建（仅更新 cache 键，严格保留 outbox 队列不丢失）。
 * 写失败绝不损坏旧缓存或推进 cursor。
 * @param {string} spaceId
 * @param {CloudAgendaEvent[]} eventsList
 * @param {number} cursor
 * @param {number} [serverTime]
 * @param {number} [now]
 * @returns {CloudAgendaCache}
 */
export function replaceCacheFromSync(spaceId, eventsList, cursor, serverTime = 0, now = Date.now()) {
  const key = cacheKeyOf(spaceId);
  const ls = storage();
  if (!ls) throw new Error('本机存储不可用');
  if (!Array.isArray(eventsList) || !Number.isSafeInteger(cursor) || cursor < 0) {
    throw new Error('全量重建数据无效');
  }
  /** @type {Record<string, CloudAgendaEvent>} */
  const events = {};
  for (const ev of eventsList) {
    const valid = validateCloudEvent(ev);
    if (!valid) throw new Error('云端日程格式无效');
    if (valid.deletedAt == null && valid.status !== 'cancelled') {
      events[valid.id] = valid;
    }
  }
  /** @type {CloudAgendaCache} */
  const next = {
    version: 1,
    spaceId,
    cursor,
    events,
    serverTime: Number.isFinite(serverTime) ? serverTime : 0,
    syncedAt: now,
  };
  const serialized = JSON.stringify(next);
  // 严格只写 cache 键；绝不触碰 outbox 键。若抛出 QuotaExceededError，旧缓存与 cursor 不变。
  ls.setItem(key, serialized);
  corruptKeys.delete(key);
  memCaches.set(spaceId, next);
  emit('cache');
  return next;
}

/**
 * 内部安全写入 outbox（读损坏或写失败时抛出且不破坏旧队列）。
 * @param {string} spaceId
 * @param {(current: CloudAgendaOutbox) => CloudOutboxItem[]} updater
 * @returns {CloudAgendaOutbox}
 */
function mutateOutbox(spaceId, updater) {
  const key = outboxKeyOf(spaceId);
  const ls = storage();
  if (!ls) throw new Error('本机存储不可用');
  const raw = ls.getItem(key);
  const { data: current, corrupt } = parseOutboxRaw(spaceId, raw);
  if (corrupt) {
    corruptKeys.add(key);
    throw new Error('离线待提交队列已损坏，已保护现场未覆盖');
  }
  const items = updater(current);
  /** @type {CloudAgendaOutbox} */
  const next = { version: 1, spaceId, items };
  const serialized = JSON.stringify(next);
  ls.setItem(key, serialized);
  corruptKeys.delete(key);
  memOutboxes.set(spaceId, next);
  emit('outbox');
  return next;
}

/**
 * 追加离线待提交操作（FIFO）。
 * @param {string} spaceId
 * @param {CloudOutboxItem} item
 * @returns {CloudAgendaOutbox}
 */
export function appendOutboxItem(spaceId, item) {
  return mutateOutbox(spaceId, (current) => {
    if (current.items.some((x) => x.requestId === item.requestId)) {
      throw new Error('请求编号已存在于待提交队列');
    }
    return [...current.items, { ...item, payload: { ...item.payload } }];
  });
}

/**
 * 更新指定 requestId 的队列项状态。
 * @param {string} spaceId
 * @param {string} requestId
 * @param {Partial<CloudOutboxItem>} patch
 * @returns {CloudAgendaOutbox}
 */
export function updateOutboxItem(spaceId, requestId, patch) {
  return mutateOutbox(spaceId, (current) =>
    current.items.map((item) =>
      item.requestId === requestId ? { ...item, ...patch, updatedAt: patch.updatedAt ?? Date.now() } : item
    )
  );
}

/**
 * 仅在服务端明确确认 applied 后移除队列项。
 * @param {string} spaceId
 * @param {string} requestId
 * @returns {CloudAgendaOutbox}
 */
export function removeOutboxItem(spaceId, requestId) {
  return mutateOutbox(spaceId, (current) => current.items.filter((item) => item.requestId !== requestId));
}

/**
 * 清理全部 babyrecord.cloudAgenda.* 键及内存态。
 */
export function clearCloudAgendaStorage() {
  const ls = storage();
  if (ls) {
    /** @type {string[]} */
    const toRemove = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k && k.startsWith(CLOUD_KEY_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) ls.removeItem(k);
  }
  clearCloudAgendaMemory();
  emit('clear');
}

// 跨标签页监听 cloudAgenda 键变更，刷新内存视图（绝不主动写入）。
globalThis.window?.addEventListener?.('storage', (e) => {
  if (!e.key || e.key.startsWith(CLOUD_KEY_PREFIX)) {
    memAuth = undefined;
    memCaches.clear();
    memOutboxes.clear();
    emit('storage');
  }
});
