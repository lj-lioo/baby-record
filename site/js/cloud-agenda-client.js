// @ts-check
// 云端普通日程设备 HTTP 客户端、增量同步与离线 FIFO 冲刷状态机。
// 严格遵守默认关闭零副作用：cloudAgendaEnabled !== true 或 cloudAgendaApi 为空时，
// 零 fetch、零 localStorage 写入。
import { canEditRole } from './role-policy.js';
import { sha256Hex, isValidDateStr, isValidRequestId, isValidTimeStr, validateTitle } from './cloud-agenda-rules.js';
import {
  appendOutboxItem,
  applySyncPage,
  getCloudAuth,
  getCloudCache,
  getCloudOutbox,
  removeOutboxItem,
  replaceCacheFromSync,
  updateOutboxItem,
} from './cloud-agenda-store.js';
import { store } from './store.js';

/**
 * @typedef {import('./cloud-agenda-store.js').CloudAgendaEvent} CloudAgendaEvent
 * @typedef {import('./cloud-agenda-store.js').CloudOutboxItem} CloudOutboxItem
 * @typedef {import('./cloud-agenda-store.js').CloudOutboxOp} CloudOutboxOp
 */

const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const MAX_SYNC_PAGES = 20;
const DEFAULT_SYNC_LIMIT = 100;

let syncInFlight = false;
let flushInFlight = false;
let authRevoked = false;
let consecutiveFailures = 0;
let nextRetryAt = 0;
let sessionEpoch = 0;
// 仅在当前设备本次会话内有效。旧服务、未同步、撤权一律按关闭处理。
/** @type {string | null} */
let pushDevice = null;
let reminderDevice = '';

export function reminderPageEnabled() {
  const cfg = /** @type {any} */ (readConfig());
  return isCloudAgendaEnabled() && cfg.cloudPushEnabled === true && cfg.cloudPushSlotsEnabled === true;
}

export function reminderPlansEnabled() {
  return reminderPageEnabled() && !authRevoked && !!reminderDevice && reminderDevice === getCloudAuth()?.token;
}

/** @param {import('./cloud-agenda-store.js').CloudAgendaAuth} auth */
export async function refreshReminderCapabilities(auth) {
  if (!reminderPageEnabled() || store.loadError || auth.role === 'viewer') return false;
  const epoch = sessionEpoch;
  let caps;
  try {
    const { ok, data } = await requestCloudAgenda('me', { token: auth.token, signal: AbortSignal.timeout(5000) });
    if (ok && data?.spaceId === auth.spaceId && data.deviceId === auth.deviceId &&
        ['admin', 'editor'].includes(data.role)) caps = data.capabilities;
  } catch { /* 旧服务或断网时不启用 */ }
  if (epoch !== sessionEpoch || auth.token !== getCloudAuth()?.token || !reminderPageEnabled()) return false;
  reminderDevice = caps?.pushSlots === true && caps.pushSlotsSend === true ? auth.token : '';
  return caps?.pushClickLookup === true;
}

/** @param {string} token */
export function hasPushCapability(token) {
  return isCloudAgendaEnabled() && !authRevoked && pushDevice === token &&
    /** @type {any} */ (globalThis.window)?.BABY_CONFIG?.cloudPushEnabled === true;
}

/** @param {string} token @param {boolean} available */
function updatePushCapability(token, available) {
  if (getCloudAuth()?.token !== token) return;
  const next = available ? token : '';
  if (next === pushDevice) return;
  pushDevice = next;
  globalThis.window?.dispatchEvent?.(new Event('cloud-push-changed'));
}

// 切换家庭 / 隔离 / 保护态时重置内存重试状态并递增 epoch，丢弃在途旧响应。
store.subscribe((_, reason) => {
  if (reason === 'isolate' || reason === 'detached' || reason === 'protected') {
    sessionEpoch++;
    reminderDevice = '';
    pushDevice = null;
    authRevoked = false;
    consecutiveFailures = 0;
    nextRetryAt = 0;
  }
});

/**
 * 读取当前运行配置。
 * @returns {{ cloudAgendaEnabled?: unknown, cloudAgendaApi?: unknown }}
 */
function readConfig() {
  return /** @type {any} */ (globalThis.window)?.BABY_CONFIG || {};
}

/**
 * 严格检查功能开关：必须显式为布尔 true 且配置了非空 API 基址。
 * @param {{ cloudAgendaEnabled?: unknown, cloudAgendaApi?: unknown }} [cfg]
 * @returns {boolean}
 */
export function isCloudAgendaEnabled(cfg = readConfig()) {
  return cfg?.cloudAgendaEnabled === true && typeof cfg?.cloudAgendaApi === 'string' && cfg.cloudAgendaApi.trim().length > 0;
}

/** @returns {string} */
function apiBase() {
  const cfg = readConfig();
  if (!isCloudAgendaEnabled(cfg)) return '';
  return String(cfg.cloudAgendaApi).trim().replace(/\/+$/, '');
}

/** @returns {string} */
export function newCloudRequestId() {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return 'crq_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 重置指数退避与 401 暂停标记（例如重新绑定设备后调用）。 */
export function resetCloudAgendaClientState() {
  reminderDevice = '';
  pushDevice = null;
  authRevoked = false;
  consecutiveFailures = 0;
  nextRetryAt = 0;
}

/** @returns {{ authRevoked: boolean, consecutiveFailures: number, nextRetryAt: number, syncInFlight: boolean, flushInFlight: boolean }} */
export function getCloudClientStatus() {
  return { authRevoked, consecutiveFailures, nextRetryAt, syncInFlight, flushInFlight };
}

/** @param {number} [now] */
function recordFailure(now = Date.now()) {
  consecutiveFailures++;
  const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, Math.min(consecutiveFailures - 1, 10)));
  nextRetryAt = now + delay;
}

function recordSuccess() {
  consecutiveFailures = 0;
  nextRetryAt = 0;
}

/**
 * 发起带设备令牌的 HTTP 请求（关闭态直接拒绝，零 fetch）。
 * @param {string} path
 * @param {{ method?: 'GET' | 'POST', body?: Record<string, any> | null, token?: string, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ ok: boolean, status: number, data: any }>}
 */
export async function requestCloudAgenda(path, opts = {}) {
  const base = apiBase();
  if (!base) throw new Error('云端日程功能未开启');
  const auth = opts.token ? { token: opts.token } : getCloudAuth();
  if (!auth?.token || !auth.token.startsWith('cdev1_')) {
    throw new Error('未绑定云端日程设备');
  }
  const cleanPath = String(path).replace(/^\/+/, '');
  const method = opts.method || (opts.body ? 'POST' : 'GET');
  /** @type {Record<string, string>} */
  const headers = { Authorization: 'Bearer ' + auth.token };
  /** @type {RequestInit} */
  const init = { method, headers, cache: 'no-store' };
  if (opts.signal) { init.signal = opts.signal; init.redirect = 'error'; }
  if (method === 'POST' && opts.body !== undefined && opts.body !== null) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${base}/v1/cloud-agenda/${cleanPath}`, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401 && getCloudAuth()?.token === auth.token) reminderDevice = '';
  if (cleanPath === 'sync' && res.ok) updatePushCapability(auth.token, data?.capabilities?.cloudPush === true);
  if (res.status === 401 && !cleanPath.startsWith('push/') && getCloudAuth()?.token === auth.token) {
    if (cleanPath === 'sync') authRevoked = true;
    updatePushCapability(auth.token, false);
  }
  return { ok: res.ok, status: res.status, data };
}

/**
 * 校验并加入离线待提交队列（FIFO）。
 * 开关关闭时直接返回空结果，零 fetch、零存储写入。
 * @param {{ op: CloudOutboxOp, eventId?: string, expectedVersion?: number, payload?: Record<string, any>, requestId?: string }} input
 */
export function enqueueCloudOp(input) {
  if (!isCloudAgendaEnabled()) {
    return { ok: false, disabled: true, queued: false };
  }
  if (store.loadError) {
    return { ok: false, protected: true, queued: false };
  }
  const auth = getCloudAuth();
  if (!auth) {
    return { ok: false, unauthenticated: true, queued: false };
  }
  if (auth.role === 'viewer') {
    return { ok: false, forbidden: true, queued: false };
  }
  const { op, eventId, expectedVersion } = input || {};
  if (op !== 'create' && op !== 'update' && op !== 'delete') {
    throw new Error('无效的云端操作类型');
  }
  const payload = input.payload ? { ...input.payload } : {};
  if (op === 'create' || op === 'update') {
    payload.title = validateTitle(payload.title);
    if (!isValidDateStr(payload.date)) throw new Error('日期无效');
    const time = payload.time ?? '';
    if (!isValidTimeStr(time)) throw new Error('时间格式无效');
    payload.time = time;
  }
  if (op === 'update' || op === 'delete') {
    if (typeof eventId !== 'string' || !eventId) throw new Error('缺少云端日程编号');
    if (!Number.isSafeInteger(expectedVersion) || /** @type {number} */ (expectedVersion) < 1) {
      throw new Error('缺少有效的日程版本号');
    }
  }
  const requestId = input.requestId && isValidRequestId(input.requestId) ? input.requestId : newCloudRequestId();
  const now = Date.now();
  /** @type {CloudOutboxItem} */
  const item = {
    requestId,
    op,
    ...(eventId ? { eventId } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    payload,
    status: 'pending_sync',
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };
  appendOutboxItem(auth.spaceId, item);
  return { ok: true, queued: true, item };
}

/**
 * 执行单条 outbox 操作的 HTTP 提交。
 * @param {CloudOutboxItem} item
 * @param {string} token
 */
async function sendOutboxItem(item, token) {
  if (item.op === 'create') {
    return requestCloudAgenda('events', {
      method: 'POST',
      token,
      body: { ...item.payload, requestId: item.requestId },
    });
  }
  if (item.op === 'update') {
    return requestCloudAgenda(`events/${encodeURIComponent(item.eventId || '')}/update`, {
      method: 'POST',
      token,
      body: {
        ...item.payload,
        requestId: item.requestId,
        expectedVersion: item.expectedVersion,
      },
    });
  }
  return requestCloudAgenda(`events/${encodeURIComponent(item.eventId || '')}/delete`, {
    method: 'POST',
    token,
    body: {
      requestId: item.requestId,
      expectedVersion: item.expectedVersion,
    },
  });
}

/**
 * FIFO 冲刷离线待提交队列。
 * - 离线/未获服务端 `applied` 确认前绝不伪装已同步。
 * - 遇 401（设备被撤销）暂停冲刷并保留 outbox。
 * - 遇 409（冲突）标记 sync_conflict 且绝不静默覆盖服务端。
 * @param {{ force?: boolean }} [opts]
 */
export async function flushCloudOutbox(opts = {}) {
  if (!isCloudAgendaEnabled()) {
    return { ok: false, disabled: true, flushed: 0, pending: 0, conflicts: 0, failed: 0 };
  }
  if (store.loadError) {
    return { ok: false, protected: true, flushed: 0, pending: 0, conflicts: 0, failed: 0 };
  }
  const auth = getCloudAuth();
  if (!auth) {
    return { ok: false, unauthenticated: true, flushed: 0, pending: 0, conflicts: 0, failed: 0 };
  }
  if (authRevoked && !opts.force) {
    const outbox = getCloudOutbox(auth.spaceId);
    return {
      ok: false,
      unauthorized: true,
      paused: true,
      flushed: 0,
      pending: outbox.items.filter((i) => i.status === 'pending_sync').length,
      conflicts: outbox.items.filter((i) => i.status === 'sync_conflict').length,
      failed: outbox.items.filter((i) => i.status === 'sync_failed').length,
    };
  }
  if (flushInFlight) {
    return { ok: false, busy: true, flushed: 0, pending: 0, conflicts: 0, failed: 0 };
  }
  if (opts.force) authRevoked = false;
  flushInFlight = true;
  const epoch = sessionEpoch;
  let flushed = 0;
  let stoppedOnAuth = false;
  let stoppedOnNetwork = false;
  /** @type {Set<string>} */
  const blockedEventIds = new Set();

  try {
    const snapshot = getCloudOutbox(auth.spaceId).items;
    const now = Date.now();
    for (const item of snapshot) {
      if (epoch !== sessionEpoch) break;
      if (item.status === 'sync_conflict') {
        if (item.eventId) blockedEventIds.add(item.eventId);
        continue;
      }
      if (item.eventId && blockedEventIds.has(item.eventId)) continue;
      if (item.status === 'sync_failed' && !opts.force) {
        // 终态拒绝（400/403/404 或无重试时间戳）自动冲刷时跳过，仅显式 force 时重试。
        if (item.terminal === true || !item.nextRetryAt || now < item.nextRetryAt) {
          if (item.eventId) blockedEventIds.add(item.eventId);
          continue;
        }
      }
      if (item.status === 'pending_sync' && !opts.force && item.nextRetryAt && now < item.nextRetryAt) {
        if (item.eventId) blockedEventIds.add(item.eventId);
        continue;
      }
      let res;
      try {
        res = await sendOutboxItem(item, auth.token);
      } catch {
        if (epoch !== sessionEpoch) break;
        const attempts = (item.attempts || 0) + 1;
        const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, Math.min(attempts - 1, 10)));
        updateOutboxItem(auth.spaceId, item.requestId, {
          status: 'pending_sync',
          attempts,
          errorCode: 'network_error',
          nextRetryAt: Date.now() + delay,
        });
        recordFailure();
        stoppedOnNetwork = true;
        break;
      }
      if (epoch !== sessionEpoch) break;

      if (res.status === 401) {
        // 设备被撤销：暂停冲刷并完整保留 outbox 供提示处理，绝不循环轰炸。
        authRevoked = true;
        stoppedOnAuth = true;
        break;
      }
      if (res.ok && res.data?.status === 'applied') {
        removeOutboxItem(auth.spaceId, item.requestId);
        flushed++;
        recordSuccess();
        continue;
      }
      if (res.status === 409) {
        updateOutboxItem(auth.spaceId, item.requestId, {
          status: 'sync_conflict',
          terminal: false,
          nextRetryAt: undefined,
          attempts: (item.attempts || 0) + 1,
          errorCode: typeof res.data?.code === 'string' ? res.data.code : 'conflict',
          currentVersion: typeof res.data?.currentVersion === 'number' ? res.data.currentVersion : null,
        });
        if (item.eventId) blockedEventIds.add(item.eventId);
        continue;
      }
      if (res.status === 429 || res.status >= 500 || res.status === 0 || (res.ok && res.data?.status !== 'applied')) {
        const attempts = (item.attempts || 0) + 1;
        const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, Math.min(attempts - 1, 10)));
        updateOutboxItem(auth.spaceId, item.requestId, {
          status: 'sync_failed',
          terminal: false,
          attempts,
          errorCode: typeof res.data?.code === 'string' ? res.data.code : res.status === 429 ? 'rate_limited' : 'server_error',
          nextRetryAt: Date.now() + delay,
        });
        recordFailure();
        stoppedOnNetwork = true;
        break;
      }
      // 400 / 403 / 404 等终态业务拒绝：自动冲刷不再重试，仅允许显式手动重试或删除。
      updateOutboxItem(auth.spaceId, item.requestId, {
        status: 'sync_failed',
        terminal: true,
        nextRetryAt: undefined,
        attempts: (item.attempts || 0) + 1,
        errorCode: typeof res.data?.code === 'string' ? res.data.code : 'http_' + res.status,
      });
      if (item.eventId) blockedEventIds.add(item.eventId);
    }

    const after = getCloudOutbox(auth.spaceId).items;
    return {
      ok: !stoppedOnAuth && !stoppedOnNetwork,
      ...(stoppedOnAuth ? { unauthorized: true, paused: true } : {}),
      ...(stoppedOnNetwork ? { networkError: true } : {}),
      flushed,
      pending: after.filter((i) => i.status === 'pending_sync').length,
      conflicts: after.filter((i) => i.status === 'sync_conflict').length,
      failed: after.filter((i) => i.status === 'sync_failed').length,
    };
  } finally {
    flushInFlight = false;
  }
}

/**
 * 游标过期全量重建：
 * 1) 若响应已包含 events 快照，直接原子重建缓存（完整保留 outbox）。
 * 2) 否则尝试从 since=0 分页重建（若服务端返回 cursorExpired:false）。
 * 3) 若 since=0 仍返回 cursorExpired:true（无快照端点），保护旧缓存与 outbox 不丢并返回 rebuildRequired。
 * @param {string} spaceId
 * @param {string} token
 * @param {any} expiredData
 * @param {number} limit
 * @param {number} epoch
 * @param {AbortSignal} [signal]
 */
async function handleCursorExpired(spaceId, token, expiredData, limit, epoch, signal) {
  const preservedOutbox = getCloudOutbox(spaceId).items.length;
  if (Array.isArray(expiredData?.events)) {
    const cursor = Number.isSafeInteger(expiredData.cursor) && expiredData.cursor >= 0 ? expiredData.cursor : 0;
    const cache = replaceCacheFromSync(spaceId, expiredData.events, cursor, expiredData.serverTime || 0);
    return { ok: true, rebuilt: true, cursor: cache.cursor, preservedOutbox };
  }
  /** @type {Map<string, CloudAgendaEvent>} */
  const rebuilt = new Map();
  let since = 0;
  let serverTime = 0;
  for (let pageIdx = 0; pageIdx < MAX_SYNC_PAGES; pageIdx++) {
    let res;
    try {
      res = await requestCloudAgenda('sync', { method: 'POST', token, signal, body: { since, limit } });
    } catch {
      recordFailure();
      return { ok: false, networkError: true, cursorExpired: true, preservedOutbox };
    }
    if (epoch !== sessionEpoch || getCloudAuth()?.token !== token) return { ok: false, aborted: true, preservedOutbox };
    if (res.status === 401) {
      authRevoked = true;
      return { ok: false, unauthorized: true, paused: true, preservedOutbox };
    }
    if (!res.ok || !res.data) {
      recordFailure();
      return { ok: false, status: res.status, cursorExpired: true, preservedOutbox };
    }
    if (res.data.cursorExpired === true) {
      // 保留旧缓存与 outbox，交由上层提示需要全量快照。
      return {
        ok: false,
        cursorExpired: true,
        rebuildRequired: true,
        preservedOutbox,
        cursor: getCloudCache(spaceId).cursor,
      };
    }
    if (Array.isArray(res.data.changes)) {
      for (const ch of res.data.changes) {
        if (ch.changeType === 'delete' || ch.event === null) {
          rebuilt.delete(ch.entityId);
        } else if (ch.changeType === 'upsert' && ch.event) {
          if (ch.event.deletedAt != null || ch.event.status === 'cancelled') rebuilt.delete(ch.event.id);
          else rebuilt.set(ch.event.id, ch.event);
        }
      }
    }
    const nextCursor = Number.isSafeInteger(res.data.cursor) && res.data.cursor >= 0 ? res.data.cursor : since;
    serverTime = typeof res.data.serverTime === 'number' ? res.data.serverTime : serverTime;
    const more = res.data.more === true && nextCursor > since;
    if (signal && res.data.more === true && (!more || pageIdx + 1 === MAX_SYNC_PAGES)) {
      return { ok: false, incomplete: true, preservedOutbox };
    }
    since = nextCursor;
    if (!more) break;
  }
  const cache = replaceCacheFromSync(spaceId, [...rebuilt.values()], since, serverTime);
  return { ok: true, rebuilt: true, cursor: cache.cursor, preservedOutbox };
}

/**
 * 增量拉取云端普通日程（含防重入锁、指数退避、可选先冲刷 outbox）。
 * 关闭态直接安全返回，零 fetch、零存储写入。
 * @param {{ force?: boolean, flush?: boolean, limit?: number, signal?: AbortSignal }} [opts]
 */
export async function syncCloudAgenda(opts = {}) {
  if (!isCloudAgendaEnabled()) {
    return { ok: false, disabled: true, cursor: 0, applied: 0, outboxFlushed: 0 };
  }
  if (store.loadError) {
    return { ok: false, protected: true, cursor: 0, applied: 0, outboxFlushed: 0 };
  }
  const auth = getCloudAuth();
  if (!auth) {
    return { ok: false, unauthenticated: true, cursor: 0, applied: 0, outboxFlushed: 0 };
  }
  if (authRevoked && !opts.force) {
    return { ok: false, unauthorized: true, paused: true, cursor: getCloudCache(auth.spaceId).cursor, applied: 0, outboxFlushed: 0 };
  }
  if (!opts.force && Date.now() < nextRetryAt) {
    return { ok: false, backoff: true, nextRetryAt, cursor: getCloudCache(auth.spaceId).cursor, applied: 0, outboxFlushed: 0 };
  }
  if (syncInFlight) {
    return { ok: false, busy: true, cursor: getCloudCache(auth.spaceId).cursor, applied: 0, outboxFlushed: 0 };
  }
  if (opts.force) authRevoked = false;

  syncInFlight = true;
  const epoch = sessionEpoch;
  const limit = Math.max(1, Math.min(200, Number.isInteger(opts.limit) ? /** @type {number} */ (opts.limit) : DEFAULT_SYNC_LIMIT));
  let outboxFlushed = 0;
  let applied = 0;
  let rebuilt = false;

  try {
    if (opts.flush !== false) {
      const fRes = await flushCloudOutbox({ force: opts.force });
      outboxFlushed = fRes.flushed || 0;
      if (fRes.unauthorized) {
        return {
          ok: false,
          unauthorized: true,
          paused: true,
          cursor: getCloudCache(auth.spaceId).cursor,
          applied,
          outboxFlushed,
        };
      }
      if (fRes.networkError) {
        return {
          ok: false,
          networkError: true,
          cursor: getCloudCache(auth.spaceId).cursor,
          applied,
          outboxFlushed,
        };
      }
    }

    if (reminderPageEnabled()) await refreshReminderCapabilities(auth);
    if (epoch !== sessionEpoch || getCloudAuth()?.token !== auth.token) {
      return { ok: false, aborted: true, cursor: 0, applied, outboxFlushed };
    }
    let cursor = getCloudCache(auth.spaceId).cursor;
    for (let pageIdx = 0; pageIdx < MAX_SYNC_PAGES; pageIdx++) {
      if (epoch !== sessionEpoch || getCloudAuth()?.token !== auth.token) return { ok: false, aborted: true, cursor, applied, outboxFlushed };
      let res;
      try {
        res = await requestCloudAgenda('sync', { method: 'POST', token: auth.token, signal: opts.signal, body: { since: cursor, limit } });
      } catch {
        recordFailure();
        return { ok: false, networkError: true, cursor, applied, outboxFlushed };
      }
      if (epoch !== sessionEpoch || getCloudAuth()?.token !== auth.token) return { ok: false, aborted: true, cursor, applied, outboxFlushed };
      if (res.status === 401) {
        authRevoked = true;
        return { ok: false, unauthorized: true, paused: true, cursor, applied, outboxFlushed };
      }
      if (!res.ok || !res.data) {
        recordFailure();
        return { ok: false, status: res.status, cursor, applied, outboxFlushed };
      }
      if (res.data.cursorExpired === true) {
        const rb = await handleCursorExpired(auth.spaceId, auth.token, res.data, limit, epoch, opts.signal);
        if (!rb.ok) return { ...rb, applied, outboxFlushed };
        rebuilt = true;
        cursor = rb.cursor ?? cursor;
        recordSuccess();
        return { ok: true, rebuilt, cursor, applied, outboxFlushed, preservedOutbox: rb.preservedOutbox };
      }
      const prevCursor = cursor;
      const updated = applySyncPage(auth.spaceId, res.data);
      applied += Array.isArray(res.data.changes) ? res.data.changes.length : 0;
      cursor = updated.cursor;
      recordSuccess();
      if (opts.signal && res.data.more === true && (cursor <= prevCursor || pageIdx + 1 === MAX_SYNC_PAGES)) {
        return { ok: false, incomplete: true, cursor, applied, outboxFlushed };
      }
      if (!(res.data.more === true && cursor > prevCursor)) break;
    }
    return { ok: true, rebuilt, cursor, applied, outboxFlushed };
  } finally {
    syncInFlight = false;
  }
}

// 前台恢复时常有一轮较早的同步，等它释放后再单独拉取新状态。
// 等待和拉取共用超时，期间不得切换到另一台设备的凭据。
/** @param {string} token */
export async function syncReminderState(token) {
  const signal = AbortSignal.timeout(10000);
  while (syncInFlight && !signal.aborted && getCloudAuth()?.token === token) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (signal.aborted || getCloudAuth()?.token !== token) return false;
  return (await syncCloudAgenda({ force: true, flush: false, signal })).ok;
}

// 专用在线动作。每次成功都递增版本，同设备、同版本和相同选择能在丢包或刷新后复用请求号。
// 不保存操作内容，不自动重发，也不进入增删改队列。
const reminderBusy = new Set();

/** @param {any} event @param {'stop'|'snooze'} action @param {string} [preset] */
export async function changeCloudReminder(event, action, preset) {
  const auth = getCloudAuth();
  if (!auth || auth.spaceId !== event._spaceId) return { stale: true };
  if (!['admin', 'editor'].includes(auth.role) ||
      store.loadError || !canEditRole(store.state.settings.memberRole) || !isCloudAgendaEnabled() || authRevoked || event._source !== 'cloud' ||
      event._preview || event._syncState || !['stop', 'snooze'].includes(action)) return null;
  const raw = getCloudCache(auth.spaceId).events[event.id];
  if (raw?.status !== 'active' || raw.revision !== event.revision) return { stale: true };
  if (getCloudOutbox(auth.spaceId).items.some(item => item.eventId === event.id) ||
      (!reminderPlansEnabled() && !(action === 'stop' && raw.pushPlan && raw.pushPlan.mode !== 'stopped')) ||
      (action === 'snooze' && !['10m', '30m', '60m', 'tomorrow8'].includes(preset || ''))) return null;
  const key = JSON.stringify([auth.spaceId, auth.deviceId, event.id]);
  if (reminderBusy.has(key)) return null;
  const retry = JSON.stringify([key, event.revision, action, preset]);
  reminderBusy.add(key);
  const epoch = sessionEpoch;
  const current = () => epoch === sessionEpoch && getCloudAuth()?.token === auth.token &&
    auth.spaceId === getCloudAuth()?.spaceId && canEditRole(store.state.settings.memberRole);
  try {
    const requestId = 'crq_' + (await sha256Hex(retry)).slice(0, 32);
    if (!current()) return { stale: true };
    const { ok, data, status } = await requestCloudAgenda('events/' + encodeURIComponent(event.id) + '/reminder', {
      token: auth.token, signal: AbortSignal.timeout(10000),
      body: { action, ...(action === 'snooze' && { preset }), expectedVersion: event.revision, requestId },
    });
    if (!current()) return { stale: true };
    if (!ok) {
      if (status === 409) await syncReminderState(auth.token).catch(() => false);
      return current() ? { code: data?.code, conflict: status === 409 } : { stale: true };
    }
    if (data?.status !== 'applied' || data.requestId !== requestId || data.versions?.[event.id] !== event.revision + 1 ||
        (action === 'snooze' && (!Number.isSafeInteger(data.snoozeAt) || data.snoozeAt <= 0 || data.snoozeAt % 60000))) return null;
    await syncReminderState(auth.token).catch(() => false);
    if (!current()) return { stale: true };
    const latest = getCloudCache(auth.spaceId).events[event.id];
    // 等待中的同步也可能已取得本次写入。回执与缓存完全一致即可确认。
    if (latest?.revision !== event.revision + 1 ||
        (action === 'stop' ? latest.pushPlan?.mode !== 'stopped'
          : latest.pushPlan?.mode !== 'snooze' || latest.pushPlan.at !== data.snoozeAt)) {
      return { stale: latest?.revision !== event.revision, warning: data.warning };
    }
    return { applied: true, at: data.snoozeAt, warning: data.warning };
  } catch { return null; }
  finally { reminderBusy.delete(key); }
}
