// @ts-check
// 只读双域合并视图层：将 babyrecord.v1（family）与 babyrecord.cloudAgenda（cloud + outbox 预览）合并展示。
// 默认开关关闭时零开销直通 store.displayEvents()，不读取任何云端存储键。
import { isCloudAgendaEnabled } from './cloud-agenda-client.js';
import { normalizeTitle } from './cloud-agenda-rules.js';
import { getCloudAuth, getCloudCache, getCloudOutbox } from './cloud-agenda-store.js';
import { store } from './store.js';

/**
 * @typedef {import('./cloud-agenda-store.js').CloudAgendaEvent} CloudAgendaEvent
 * @typedef {import('./cloud-agenda-store.js').CloudOutboxItem} CloudOutboxItem
 * @typedef {import('./cloud-agenda-store.js').CloudOutboxStatus} CloudOutboxStatus
 */

/**
 * 判断事件是否来自独立云端日程域。
 * @param {any} event
 * @returns {boolean}
 */
export function isCloudEvent(event) {
  return !!event && event._source === 'cloud';
}

/**
 * 返回同步状态微标文案。
 * @param {any} event
 * @returns {string}
 */
export function cloudSyncBadge(event) {
  const st = event?._syncState;
  if (st === 'pending_sync') return '⏳ 待同步';
  if (st === 'sync_conflict') return '⚠️ 同步冲突';
  if (st === 'sync_failed') return '⚠️ 同步失败';
  return '';
}

/**
 * 将缓存中的云端日程映射为视图兼容结构（绝不写入 babyrecord.v1）。
 * @param {CloudAgendaEvent} ev
 * @param {string} spaceId
 * @returns {Record<string, any>}
 */
function toDisplayCloudEvent(ev, spaceId) {
  return {
    id: ev.id,
    title: ev.title,
    date: ev.date,
    time: ev.time || '',
    category: 'other',
    note: ev.note || '',
    reminders: Array.isArray(ev.reminders) ? ev.reminders : [],
    pushPlan: ev.pushPlan ?? null,
    done: ev.status === 'done',
    cancelled: ev.status === 'cancelled',
    ...(ev.completedAt != null ? { completedAt: ev.completedAt } : {}),
    createdAt: ev.createdAt ?? ev.updatedAt ?? 0,
    updatedAt: ev.updatedAt ?? 0,
    revision: ev.revision,
    sourceType: ev.sourceType,
    sourceLabel: ev.sourceLabel || '',
    _source: 'cloud',
    _spaceId: spaceId,
    _syncState: null,
    _dupHint: false,
  };
}

/**
 * 按同日 + 同刻 + 规范化同名检测可能重复的 family / cloud 日程（仅提醒，绝不自动删除或合并）。
 * @param {any[]} events
 * @returns {{ key: string, familyIds: string[], cloudIds: string[] }[]}
 */
export function findPossibleDuplicates(events) {
  /** @type {Map<string, { familyIds: string[], cloudIds: string[] }>} */
  const groups = new Map();
  for (const e of events) {
    if (!e || e.done || e.cancelled || e.deleted || !e.date) continue;
    const key = `${e.date}|${e.time || ''}|${normalizeTitle(e.title)}`;
    let g = groups.get(key);
    if (!g) {
      g = { familyIds: [], cloudIds: [] };
      groups.set(key, g);
    }
    if (e._source === 'cloud') g.cloudIds.push(e.id);
    else g.familyIds.push(e.id);
  }
  /** @type {{ key: string, familyIds: string[], cloudIds: string[] }[]} */
  const out = [];
  for (const [key, g] of groups) {
    if (g.familyIds.length && g.cloudIds.length) {
      out.push({ key, familyIds: g.familyIds, cloudIds: g.cloudIds });
    }
  }
  return out;
}

/**
 * 合并只读展示列表：family + cloud cache + outbox 预览。
 * 开关关闭时零开销直通 store.displayEvents()。
 * @returns {any[]}
 */
export function mergedDisplayEvents() {
  if (!isCloudAgendaEnabled()) {
    return store.displayEvents();
  }
  const familyEvents = store.displayEvents();
  const auth = getCloudAuth();
  if (!auth?.spaceId) {
    return familyEvents;
  }
  const spaceId = auth.spaceId;
  const cache = getCloudCache(spaceId);
  const outbox = getCloudOutbox(spaceId);

  /** @type {Map<string, Record<string, any>>} */
  const cloudMap = new Map();
  for (const ev of Object.values(cache.events)) {
    if (ev.deletedAt != null || ev.status === 'cancelled') continue;
    cloudMap.set(ev.id, toDisplayCloudEvent(ev, spaceId));
  }

  // 叠加本地 outbox 预览，绝不伪装成服务端已同步。
  // 一旦同一 eventId 命中 sync_conflict 或终态/失败 sync_failed，后续 pending_sync 绝不能掩盖告警或覆盖服务端真值。
  /** @type {Set<string>} */
  const lockedEventIds = new Set();
  for (const item of outbox.items) {
    if (item.op === 'create') {
      const id = item.eventId || 'outbox_' + item.requestId;
      cloudMap.set(id, {
        id,
        title: String(item.payload.title || ''),
        date: String(item.payload.date || ''),
        time: String(item.payload.time || ''),
        category: 'other',
        note: typeof item.payload.note === 'string' ? item.payload.note : '',
        reminders: Array.isArray(item.payload.reminders) ? item.payload.reminders : [],
        done: false,
        cancelled: false,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        revision: 0,
        _source: 'cloud',
        _spaceId: spaceId,
        _syncState: item.status,
        _outboxRequestId: item.requestId,
        _outboxError: item.errorCode || '',
        _preview: true,
        _dupHint: false,
      });
    } else if (item.op === 'update' && item.eventId) {
      const existing = cloudMap.get(item.eventId);
      if (!existing) continue;
      if (item.status === 'sync_conflict') {
        // 冲突时始终以服务端缓存记录为准，绝不静默以本地草稿覆盖服务端真值。
        const rawServer = cache.events[item.eventId];
        const base = rawServer ? toDisplayCloudEvent(rawServer, spaceId) : existing;
        cloudMap.set(item.eventId, {
          ...base,
          _syncState: item.status,
          _outboxRequestId: item.requestId,
          _outboxError: item.errorCode || '',
          _conflictVersion: item.currentVersion ?? null,
          _conflictDraft: { ...item.payload },
        });
        lockedEventIds.add(item.eventId);
      } else if (lockedEventIds.has(item.eventId)) {
        // 已有冲突或失败状态时跳过后续排队项的字段与状态覆盖。
        continue;
      } else if (item.status === 'sync_failed') {
        // 失败项保留服务端缓存真值并锁定状态，避免后续 pending_sync 掩盖失败提示。
        const rawServer = cache.events[item.eventId];
        const base = rawServer ? toDisplayCloudEvent(rawServer, spaceId) : existing;
        cloudMap.set(item.eventId, {
          ...base,
          _syncState: item.status,
          _outboxRequestId: item.requestId,
          _outboxError: item.errorCode || '',
          ...(item.terminal ? { _terminal: true } : {}),
        });
        lockedEventIds.add(item.eventId);
      } else {
        cloudMap.set(item.eventId, {
          ...existing,
          ...(typeof item.payload.title === 'string' ? { title: item.payload.title } : {}),
          ...(typeof item.payload.date === 'string' ? { date: item.payload.date } : {}),
          ...(typeof item.payload.time === 'string' ? { time: item.payload.time } : {}),
          ...(typeof item.payload.note === 'string' ? { note: item.payload.note } : {}),
          ...(Array.isArray(item.payload.reminders) ? { reminders: item.payload.reminders } : {}),
          ...(item.payload.status === 'done' ? { done: true } : item.payload.status === 'active' ? { done: false } : {}),
          _syncState: item.status,
          _outboxRequestId: item.requestId,
          _outboxError: item.errorCode || '',
        });
      }
    } else if (item.op === 'delete' && item.eventId) {
      const existing = cloudMap.get(item.eventId);
      if (!existing || lockedEventIds.has(item.eventId)) continue;
      cloudMap.set(item.eventId, {
        ...existing,
        _syncState: item.status,
        _outboxRequestId: item.requestId,
        _outboxError: item.errorCode || '',
        _pendingDelete: true,
      });
      if (item.status === 'sync_conflict' || item.status === 'sync_failed') {
        lockedEventIds.add(item.eventId);
      }
    }
  }

  const cloudList = [...cloudMap.values()];
  if (!cloudList.length) return familyEvents;

  const combined = [...familyEvents, ...cloudList];
  const dups = findPossibleDuplicates(combined);
  if (!dups.length) return combined;

  const dupIds = new Set();
  for (const d of dups) {
    for (const id of d.familyIds) dupIds.add('f:' + id);
    for (const id of d.cloudIds) dupIds.add('c:' + id);
  }
  return combined.map((e) => {
    const key = (e._source === 'cloud' ? 'c:' : 'f:') + e.id;
    return dupIds.has(key) ? { ...e, _dupHint: true } : e;
  });
}

/**
 * 兼容按 ID 查找 family 或 cloud 事件。
 * @param {string} id
 * @returns {any}
 */
export function getMergedEvent(id) {
  if (!id) return undefined;
  const local = store.getEvent(id);
  if (local) return local;
  if (!isCloudAgendaEnabled()) return undefined;
  return mergedDisplayEvents().find((e) => e._source === 'cloud' && e.id === id);
}
