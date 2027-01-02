// @ts-check
// 云端普通日程分钟级 Web Push Cron 调度器（默认严格关闭，双阶段原子领取 + 出网前二次检查 + 宁漏不重）。

import { beijingDayStart, budgetDay, deviceRoom, deviceRoomArgs, hasEventRoom } from './push-budget.mjs';
import { DEFAULT_VAPID_ID, createSubscriptionDecryptor } from './push-subscriptions.mjs';
import { PUSH_RETRY_WINDOW_MS, formatPushMessage } from './push-time.mjs';
import {
  MAX_TTL_SECONDS,
  computeRetryAtMs,
  encodeBase64Url,
  loadVapidConfigFromEnv,
  isCloudPushSendEnabled,
  slotSendFrom,
  prepareWebPush,
} from './web-push.mjs';

/**
 * @typedef {import('./repo.mjs').D1Like} DB
 * @typedef {import('./web-push.mjs').WebPushEnv & {
 *   CLOUD_AGENDA_ENABLED?: string,
 *   CLOUD_PUSH_TITLE_HEADLINE?: string,
 *   AGENDA_DB?: DB,
 * }} SchedulerEnv
 * @typedef {import('./web-push.mjs').PushSendResult} PushSendResult
 * @typedef {import('./web-push.mjs').ImportedVapidConfig} ImportedVapidConfig
 * @typedef {import('./web-push.mjs').VapidCacheEntry} VapidCacheEntry
 * @typedef {{
 *   spaceId: string,
 *   eventId: string,
 *   triggerAt: number,
 *   deviceId: string,
 *   claimId: string,
 *   attempt: number,
 * }} DispatchHookContext
 * @typedef {{
 *   clock?: () => number,
 *   randomFn?: () => number,
 *   maxPerTick?: number,
 *   concurrency?: number,
 *   leaseMs?: number,
 *   scanLimit?: number,
 *   maxScanPages?: number,
 *   recoverLimit?: number,
 *   gcLimit?: number,
 *   fetchImpl?: typeof fetch,
 *   vapidCache?: Map<string, VapidCacheEntry>,
 *   sendPush?: (input: import('./web-push.mjs').SendWebPushInput) => Promise<PushSendResult>,
 *   beforeDispatch?: (ctx: DispatchHookContext) => Promise<void> | void,
 * }} SchedulerOptions
 * @typedef {{
 *   skipped: boolean,
 *   reason?: 'disabled' | 'not_configured' | 'kek_unavailable',
 *   enqueued: number,
 *   refreshed: number,
 *   recovered: number,
 *   unknownMarked: number,
 *   claimed: number,
 *   dispatched: number,
 *   sent: number,
 *   retried: number,
 *   failed: number,
 *   gone: number,
 *   aborted: number,
 *   expired: number,
 *   gcDeleted: number,
 * }} SchedulerResult
 */

export const DEFAULT_MAX_PER_TICK = 2;
export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_LEASE_MS = 90 * 1000;
export const MAX_SEND_ATTEMPTS = 4;
export const GC_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_GC_LIMIT = 20;
export const DEFAULT_SCAN_LIMIT = 20;
export const DEFAULT_MAX_SCAN_PAGES = 5;
export const DEFAULT_RECOVER_LIMIT = 20;

const MAX_PER_TICK_HARD_CAP = 2;
const textEncoder = new TextEncoder();

/**
 * 只排除确定无事可做的一拍。pending 包含退避、过期与待失效项，不能只看 next_at。
 * 槽扫描也覆盖已过清理线的槽，即使发送关闭仍要回收。失租截止与本拍恢复共用 nowMs。
 * @param {DB} db
 * @param {number} nowMs
 */
async function probeWork(db, nowMs) {
  return db.prepare(`SELECT
    EXISTS (SELECT 1 FROM push_deliveries INDEXED BY ix_lease
            WHERE state = 'sending' AND lease_until <= ?) AS lostLease,
    EXISTS (SELECT 1 FROM events INDEXED BY ix_event_due
            WHERE status = 'active' AND deleted_at IS NULL AND push_at IS NOT NULL
              AND push_at BETWEEN ? AND ?)
    OR EXISTS (SELECT 1 FROM event_push_slots INDEXED BY ix_slot_due WHERE trigger_at <= ?)
    OR EXISTS (SELECT 1 FROM push_deliveries INDEXED BY ix_retry WHERE state = 'pending')
    OR EXISTS (SELECT 1 FROM push_deliveries INDEXED BY ix_gc
               WHERE state IN ('sent','failed','skipped') AND updated_at < ?) AS otherWork`)
    .bind(nowMs, nowMs - PUSH_RETRY_WINDOW_MS, nowMs, nowMs, nowMs - GC_RETENTION_MS).first();
}

// 查询与领取复用设备资格条件。两次 SQL 之间可能发生撤权。
const eligibleDevice = `EXISTS (
  SELECT 1 FROM devices d JOIN spaces s ON s.space_id = d.space_id
  JOIN push_subscriptions ps ON ps.space_id = d.space_id AND ps.device_id = d.device_id
  WHERE d.space_id = push_deliveries.space_id AND d.device_id = push_deliveries.device_id
    AND s.status = 'active' AND d.status = 'active' AND d.role IN ('admin','editor')
    AND ps.state = 'active' AND ps.enabled = 1 AND ps.enabled_at <= push_deliveries.trigger_at
    AND ps.generation = push_deliveries.generation AND ps.vapid_id = ?
)`;

const slotKind = `CASE WHEN json_valid(e.push_plan_json) THEN
  (json_extract(e.push_plan_json, '$.mode') = 'slots'
    AND json_extract(e.push_plan_json, '$.follow') IN ('none','follow10','follow10_30')
    AND (t.kind IN ('base','onTime') OR
      (t.kind = 'follow' AND json_extract(e.push_plan_json, '$.follow') <> 'none')))
  OR (json_extract(e.push_plan_json, '$.mode') = 'snooze' AND t.kind = 'snooze'
    AND json_extract(e.push_plan_json, '$.at') = t.trigger_at)
  ELSE 0 END`;
const validSlot = `((e.push_plan_json IS NULL AND e.push_at IS NOT NULL AND e.push_at = push_deliveries.trigger_at)
  OR (push_deliveries.trigger_at >= ? AND e.push_plan_json IS NOT NULL AND e.push_at IS NULL AND EXISTS (
    SELECT 1 FROM event_push_slots t
    WHERE t.space_id = e.space_id AND t.event_id = e.event_id AND t.event_revision = e.revision
      AND t.trigger_at = push_deliveries.trigger_at AND ${slotKind}
  )))`;

// 只有未出网的旧单次允许领取时刷新版本。已出网重试和已领取租约严格锁原版。
/** @param {boolean} refresh */
function validEvent(refresh) {
  const newer = refresh ? `OR (e.push_plan_json IS NULL AND push_deliveries.attempts = 0
    AND e.revision > push_deliveries.event_revision)` : '';
  return `EXISTS (SELECT 1 FROM events e
    WHERE e.space_id = push_deliveries.space_id AND e.event_id = push_deliveries.event_id
      AND e.status = 'active' AND e.deleted_at IS NULL
      AND (e.revision = push_deliveries.event_revision ${newer})
      AND ${validSlot} AND ${hasEventRoom('push_deliveries.trigger_at')})`;
}

/** @param {SchedulerEnv} env */
function currentVapidId(env) {
  return env.PUSH_VAPID_ID?.trim() || DEFAULT_VAPID_ID;
}

/** @returns {string} */
function randomClaimId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return 'clm_' + encodeBase64Url(bytes);
}

/**
 * 由投递键派生不透明短 tag（不含 event_id、备注、令牌或 URL）。
 * @param {string} spaceId
 * @param {string} eventId
 * @param {number} triggerAt
 * @param {string} deviceId
 * @returns {Promise<string>}
 */
async function derivePushTag(spaceId, eventId, triggerAt, deviceId) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(`tag|${spaceId}|${eventId}|${triggerAt}|${deviceId}`)
  );
  return 'ca-' + encodeBase64Url(new Uint8Array(digest, 0, 16));
}

/** @param {{meta?: {changes?: number}, changes?: number} | null | undefined} res */
function changesOf(res) {
  return Number(res?.meta?.changes ?? res?.changes ?? 0);
}

/** @param {number} value @param {number} min @param {number} max */
function clampInt(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * 创建空统计对象。
 * @returns {SchedulerResult}
 */
function emptyResult() {
  return {
    skipped: false,
    enqueued: 0,
    refreshed: 0,
    recovered: 0,
    unknownMarked: 0,
    claimed: 0,
    dispatched: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    gone: 0,
    aborted: 0,
    expired: 0,
    gcDeleted: 0,
  };
}

/**
 * ① 入队阶段（命中 ix_event_due / ix_slot_due）：键集翻页扫描 [now - 10min, now] 窗口内的有效事件。
 * 每页只为当前 VAPID、至少剩一整秒且尚未入队的投递键分配名额。
 * @param {DB} db
 * @param {number} nowMs
 * @param {() => number} clock
 * @param {string} vapidId
 * @param {number} scanLimit
 * @param {number} maxScanPages
 * @param {SchedulerEnv} env
 */
async function enqueueDueDeliveries(db, nowMs, clock, vapidId, scanLimit, maxScanPages, env) {
  let enqueued = 0;
  let cursor = [nowMs - PUSH_RETRY_WINDOW_MS, '', '', ''];
  const insert = db.prepare(
    `INSERT INTO push_deliveries (
       space_id, event_id, trigger_at, device_id, event_revision, generation,
       state, attempts, next_at, updated_at
     )
     SELECT q.space_id, q.event_id, q.trigger_at, ps.device_id, q.revision, ps.generation,
            'pending', 0, q.trigger_at, ?
     FROM (
       SELECT space_id, event_id, push_at AS trigger_at, revision
       FROM events INDEXED BY ix_event_due
       WHERE status = 'active' AND deleted_at IS NULL AND push_plan_json IS NULL
         AND push_at IS NOT NULL AND push_at BETWEEN ? AND ?
       UNION ALL
       SELECT t.space_id, t.event_id, t.trigger_at, e.revision
       FROM event_push_slots t INDEXED BY ix_slot_due CROSS JOIN events e
       WHERE t.trigger_at >= ? AND t.trigger_at BETWEEN ? AND ?
         AND e.space_id = t.space_id AND e.event_id = t.event_id AND e.revision = t.event_revision
         AND e.status = 'active' AND e.deleted_at IS NULL AND e.push_at IS NULL AND e.push_plan_json IS NOT NULL
         AND ${slotKind}
     ) q
     JOIN spaces s ON s.space_id = q.space_id AND s.status = 'active'
     JOIN push_subscriptions ps ON ps.space_id = q.space_id
     JOIN devices d ON d.space_id = q.space_id AND d.device_id = ps.device_id
     WHERE (q.trigger_at, q.space_id, q.event_id, ps.device_id) > (?, ?, ?, ?)
       AND ps.state = 'active' AND ps.enabled = 1 AND ps.enabled_at <= q.trigger_at AND ps.vapid_id = ?
       AND d.status = 'active' AND d.role IN ('admin','editor')
       AND NOT EXISTS (
         SELECT 1 FROM push_deliveries p WHERE p.space_id = q.space_id AND p.event_id = q.event_id
           AND p.trigger_at = q.trigger_at AND p.device_id = ps.device_id
       )
     ORDER BY q.trigger_at, q.space_id, q.event_id, ps.device_id LIMIT ?
     ON CONFLICT(space_id, event_id, trigger_at, device_id) DO NOTHING
     RETURNING trigger_at, space_id, event_id, device_id`
  );
  for (let page = 0; page < maxScanPages; page++) {
    // 固定本轮上界，每页按实际时钟推进下界。BETWEEN 保留恰好能发 TTL=1 的任务。
    const earliest = clock() - PUSH_RETRY_WINDOW_MS + 1000;
    const { results } = await insert.bind(nowMs, earliest, nowMs, slotSendFrom(env), earliest, nowMs, ...cursor, vapidId, scanLimit).all();
    enqueued += results.length;
    if (results.length < scanLimit) break;
    // SQLite 不保证 RETURNING 顺序。投递键使用毫秒整数和 ASCII 标识。
    for (const row of results) {
      const key = [row.trigger_at, row.space_id, row.event_id, row.device_id];
      const i = key.findIndex((v, j) => v !== cursor[j]);
      if (i >= 0 && key[i] > cursor[i]) cursor = key;
    }
  }
  return enqueued;
}

/**
 * ② 单语句按失租索引限量回收。只有未标记出网且窗口仍有效的任务可重新领取。
 * @param {DB} db
 * @param {number} windowStart
 * @param {number} nowMs
 * @param {number} recoverLimit
 * @param {SchedulerEnv} env
 */
async function recoverExpiredLeases(db, windowStart, nowMs, recoverLimit, env) {
  const { results } = await db.prepare(
    `UPDATE push_deliveries
     SET state = CASE WHEN dispatch_at IS NOT NULL OR trigger_at < ? THEN 'failed'
                      WHEN ${validEvent(false)} AND ${eligibleDevice} AND ${deviceRoom}
                        AND attempts < ${MAX_SEND_ATTEMPTS} THEN 'pending' ELSE 'skipped' END,
         error_code = CASE WHEN dispatch_at IS NOT NULL THEN 'dispatch_unknown'
                           WHEN trigger_at < ? THEN 'window_expired' ELSE NULL END,
         claim_id = NULL, lease_until = NULL, updated_at = ?
     WHERE rowid IN (
       SELECT rowid FROM push_deliveries WHERE state = 'sending' AND lease_until <= ?
       ORDER BY lease_until LIMIT ?
     )
     RETURNING state, error_code`
  ).bind(windowStart, slotSendFrom(env), currentVapidId(env), ...deviceRoomArgs(nowMs),
    windowStart, nowMs, nowMs, recoverLimit).all();
  return {
    recovered: results.filter(r => r.state === 'pending').length,
    unknownMarked: results.filter(r => r.error_code === 'dispatch_unknown').length,
    expired: results.filter(r => r.error_code === 'window_expired').length,
  };
}

/**
 * ⑤ 轻量维护清理（命中 ix_gc）：每轮最多小批量删除超过 7 天的终态投递记录。
 * @param {DB} db
 * @param {number} nowMs
 * @param {number} gcLimit
 * @returns {Promise<number>}
 */
async function gcOldDeliveries(db, nowMs, gcLimit) {
  if (gcLimit <= 0) return 0;
  const slots = db.prepare(`DELETE FROM event_push_slots WHERE rowid IN (
    SELECT rowid FROM event_push_slots INDEXED BY ix_slot_due WHERE trigger_at <= ?
    ORDER BY trigger_at LIMIT ?)`).bind(nowMs - PUSH_RETRY_WINDOW_MS, gcLimit);
  const cutoff = nowMs - GC_RETENTION_MS;
  const deliveries = db
    .prepare(
      `DELETE FROM push_deliveries
       WHERE rowid IN (
         SELECT rowid FROM push_deliveries
         WHERE state IN ('sent', 'failed', 'skipped') AND updated_at < ?
         ORDER BY updated_at
         LIMIT ?
       )`
    )
    .bind(cutoff, gcLimit);
  const [, res] = await db.batch([slots, deliveries]);
  return changesOf(res);
}

/**
 * 中止尚未出网的已领租约（标 skipped 并清租约）。
 * @param {DB} db
 * @param {string} spaceId
 * @param {string} eventId
 * @param {number} triggerAt
 * @param {string} deviceId
 * @param {string} claimId
 * @param {string} generation
 * @param {string} errorCode
 * @param {number} nowMs
 */
async function abortBeforeDispatch(db, spaceId, eventId, triggerAt, deviceId, claimId, generation, errorCode, nowMs) {
  const res = await db
    .prepare(
      `UPDATE push_deliveries
       SET state = 'skipped', error_code = ?, claim_id = NULL, lease_until = NULL, updated_at = ?
       WHERE space_id = ? AND event_id = ? AND trigger_at = ? AND device_id = ?
         AND state = 'sending' AND claim_id = ? AND generation = ? AND dispatch_at IS NULL`
    )
    .bind(errorCode, nowMs, spaceId, eventId, triggerAt, deviceId, claimId, generation)
    .run();
  return changesOf(res) === 1;
}

/**
 * 处理单条候选投递：阶段 1 原子领取 -> 解密构造文案 -> 阶段 2 出网前二次检查 -> 发送 -> 回写结果。
 * @param {DB} db
 * @param {SchedulerEnv} env
 * @param {ImportedVapidConfig} vapid
 * @param {any} candidate
 * @param {{
 *   clock: () => number,
 *   randomFn: () => number,
 *   leaseMs: number,
 *   fetchImpl?: typeof fetch,
 *   vapidCache?: Map<string, VapidCacheEntry>,
 *   sendPush?: (input: import('./web-push.mjs').SendWebPushInput) => Promise<PushSendResult>,
 *   beforeDispatch?: (ctx: DispatchHookContext) => Promise<void> | void,
 *   stats: SchedulerResult,
 *   decrypt: Awaited<ReturnType<typeof createSubscriptionDecryptor>>,
 * }} ctx
 * @returns {Promise<void>}
 */
async function processCandidate(db, env, vapid, candidate, ctx) {
  const { clock, randomFn, leaseMs, fetchImpl, vapidCache, sendPush, beforeDispatch, stats } = ctx;
  const nowMs = clock();
  const windowStart = nowMs - PUSH_RETRY_WINDOW_MS;

  const spaceId = String(candidate.space_id);
  const eventId = String(candidate.event_id);
  const triggerAt = Number(candidate.trigger_at);
  const deviceId = String(candidate.device_id);
  const expectedRevision = Number(candidate.event_revision);
  const expectedGeneration = String(candidate.generation);
  const priorAttempts = Number(candidate.attempts || 0);

  if (triggerAt > nowMs) return;
  if (triggerAt < windowStart + 1000 || priorAttempts >= MAX_SEND_ATTEMPTS) {
    const expRes = await db
      .prepare(
        `UPDATE push_deliveries
         SET state = 'failed', error_code = 'window_expired',
             claim_id = NULL, lease_until = NULL, updated_at = ?
         WHERE space_id = ? AND event_id = ? AND trigger_at = ? AND device_id = ?
           AND state = 'pending' AND event_revision = ? AND generation = ?`
      )
      .bind(nowMs, spaceId, eventId, triggerAt, deviceId, expectedRevision, expectedGeneration)
      .run();
    if (changesOf(expRes) === 1) stats.expired += 1;
    return;
  }

  // 第一步：原子领取（必须改动恰好 1 行）
  const claimId = randomClaimId();
  const leaseUntil = nowMs + leaseMs;
  const claimRes = await db
    .prepare(
      `UPDATE push_deliveries
       SET state = 'sending', claim_id = ?, lease_until = ?, updated_at = ?,
           event_revision = COALESCE((
             SELECT e.revision FROM events e
             WHERE e.space_id = push_deliveries.space_id AND e.event_id = push_deliveries.event_id
               AND e.push_plan_json IS NULL AND e.push_at = push_deliveries.trigger_at AND e.status = 'active' AND e.deleted_at IS NULL
               AND e.revision > push_deliveries.event_revision
           ), event_revision)
       WHERE space_id = ? AND event_id = ? AND trigger_at = ? AND device_id = ?
         AND state = 'pending' AND dispatch_at IS NULL AND attempts = ?
         AND next_at <= ? AND event_revision = ? AND generation = ?
         AND ${eligibleDevice} AND ${validEvent(true)} AND ${deviceRoom}`
    )
    .bind(
      claimId,
      leaseUntil,
      nowMs,
      spaceId,
      eventId,
      triggerAt,
      deviceId,
      priorAttempts,
      nowMs,
      expectedRevision,
      expectedGeneration,
      currentVapidId(env), slotSendFrom(env), ...deviceRoomArgs(nowMs)
    )
    .run();
  if (changesOf(claimRes) !== 1) {
    return;
  }
  stats.claimed += 1;

  // 读取事件与订阅密文
  const detail = await db
    .prepare(
      `SELECT e.title, e.date, e.time, e.status, e.deleted_at, e.category, e.timezone,
              e.revision AS event_revision, e.push_plan_json,
              ps.sub_box, ps.key_id, ps.generation, ps.state AS sub_state,
              ps.enabled, ps.enabled_at, ps.pref_rev, ps.vapid_id,
              push_deliveries.event_revision AS claimed_revision, push_deliveries.budget_at,
              s.status AS space_status,
              d.status AS device_status, d.role AS device_role
       FROM events e
       JOIN push_subscriptions ps ON ps.space_id = e.space_id AND ps.device_id = ?
       JOIN spaces s ON s.space_id = e.space_id
       JOIN devices d ON d.space_id = e.space_id AND d.device_id = ps.device_id
       JOIN push_deliveries ON push_deliveries.space_id = e.space_id AND push_deliveries.event_id = e.event_id
         AND push_deliveries.device_id = ps.device_id AND push_deliveries.trigger_at = ?
         AND push_deliveries.claim_id = ? AND ${validSlot}
       WHERE e.space_id = ? AND e.event_id = ?`
    )
    .bind(deviceId, triggerAt, claimId, slotSendFrom(env), spaceId, eventId)
    .first();

  if (
    !detail ||
    detail.status !== 'active' ||
    detail.deleted_at !== null ||
    detail.event_revision !== detail.claimed_revision ||
    detail.vapid_id !== currentVapidId(env) ||
    detail.space_status !== 'active' ||
    detail.device_status !== 'active' ||
    (detail.device_role !== 'admin' && detail.device_role !== 'editor') ||
    detail.sub_state !== 'active' ||
    detail.enabled !== 1 ||
    detail.generation !== expectedGeneration ||
    detail.enabled_at === null ||
    Number(detail.enabled_at) > triggerAt
  ) {
    await abortBeforeDispatch(
      db,
      spaceId,
      eventId,
      triggerAt,
      deviceId,
      claimId,
      expectedGeneration,
      'pre_dispatch_aborted',
      clock()
    );
    stats.aborted += 1;
    return;
  }

  if (detail.claimed_revision !== expectedRevision) stats.refreshed += 1;

  /** @type {import('./web-push.mjs').WebPushSubscription} */
  let subscription;
  try {
    subscription = await ctx.decrypt(
      {
        spaceId,
        deviceId,
        generation: expectedGeneration,
        keyId: String(detail.key_id),
      },
      detail.sub_box
    );
  } catch {
    const failRes = await db
      .prepare(
        `UPDATE push_deliveries
         SET state = 'failed', error_code = 'decrypt_failed',
             claim_id = NULL, lease_until = NULL, updated_at = ?
         WHERE space_id = ? AND event_id = ? AND trigger_at = ? AND device_id = ?
           AND state = 'sending' AND claim_id = ? AND generation = ? AND dispatch_at IS NULL`
      )
      .bind(clock(), spaceId, eventId, triggerAt, deviceId, claimId, expectedGeneration)
      .run();
    if (changesOf(failRes) === 1) stats.failed += 1;
    return;
  }

  // 只有普通提醒读取标题开关，验证通知始终使用固定文案。
  const formatted = formatPushMessage({
    title: detail.title,
    date: detail.date,
    time: detail.time,
    status: detail.status,
    deletedAt: detail.deleted_at,
    category: detail.category,
    timezone: detail.timezone,
  }, { headlineTitle: env.CLOUD_PUSH_TITLE_HEADLINE === 'true' });
  const tag = await derivePushTag(spaceId, eventId, triggerAt, deviceId);
  const payload = {
    type: 'cloud_agenda_reminder',
    title: formatted.title,
    body: formatted.body,
    tag,
    url: './',
  };

  const input = {
    subscription, payload, vapid, fetchImpl, vapidCache, nowMs: clock(),
    topicSeed: JSON.stringify([spaceId, eventId, triggerAt, deviceId]),
  };
  /** @type {(ttlSeconds: number) => Promise<PushSendResult>} */
  let send;
  try {
    send = sendPush
      ? (ttlSeconds) => sendPush({ ...input, ttlSeconds })
      : await prepareWebPush(input);
  } catch {
    await abortBeforeDispatch(db, spaceId, eventId, triggerAt, deviceId, claimId,
      expectedGeneration, 'prepare_failed', clock());
    stats.aborted += 1;
    return;
  }

  if (typeof beforeDispatch === 'function') {
    await beforeDispatch({
      spaceId,
      eventId,
      triggerAt,
      deviceId,
      claimId,
      attempt: priorAttempts + 1,
    });
  }

  // 第二步（紧邻 fetch 前）：原子标记 dispatch_at 与 attempts+1，并联合复查全部授权与版本条件。
  const preSendNow = clock();
  // 扫描窗口含左端点，但剩余不足整秒时不能构造符合窗口限制的正 TTL。
  const deadline = triggerAt + PUSH_RETRY_WINDOW_MS;
  const preSendWindowStart = preSendNow - PUSH_RETRY_WINDOW_MS + 1000;
  const mark = db
    .prepare(
      `UPDATE push_deliveries
       SET dispatch_at = ?, attempts = attempts + 1, updated_at = ?,
           budget_at = COALESCE(budget_at, ?), click_tag = ?
       WHERE space_id = ? AND event_id = ? AND trigger_at = ? AND device_id = ?
         AND state = 'sending'
         AND claim_id = ?
         AND lease_until > ?
         AND dispatch_at IS NULL
         AND trigger_at BETWEEN ? AND ?
         AND generation = ? AND event_revision = ? AND attempts = ?
         AND ? = 1 AND ${validEvent(false)} AND ${deviceRoom}
         AND ${eligibleDevice}
         AND EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.space_id = push_deliveries.space_id
           AND ps.device_id = push_deliveries.device_id AND ps.pref_rev = ?)`
    ).bind(preSendNow, preSendNow, preSendNow, tag, spaceId, eventId, triggerAt, deviceId,
      claimId, preSendNow, preSendWindowStart, preSendNow, expectedGeneration, detail.claimed_revision,
      priorAttempts, Number(isCloudPushSendEnabled(env)), slotSendFrom(env), ...deviceRoomArgs(preSendNow),
      currentVapidId(env), detail.pref_rev);
  // D1 batch 串行提交，只有刚标记成功的 claim 才能追加一轮，第二台设备复用同刻。
  const occupy = db.prepare(`UPDATE events
    SET push_used_json = json_insert(COALESCE(push_used_json, '[]'), '$[#]', CAST(? AS INTEGER))
    WHERE space_id = ? AND event_id = ? AND revision = ?
      AND NOT EXISTS (SELECT 1 FROM json_each(push_used_json) WHERE value = ?)
      AND EXISTS (SELECT 1 FROM push_deliveries
        WHERE space_id = ? AND event_id = ? AND trigger_at = ? AND device_id = ?
          AND state = 'sending' AND claim_id = ? AND generation = ? AND dispatch_at = ?)`)
    .bind(triggerAt, spaceId, eventId, detail.claimed_revision, triggerAt, spaceId, eventId,
      triggerAt, deviceId, claimId, expectedGeneration, preSendNow);
  const [markRes] = await db.batch([mark, occupy]);

  if (changesOf(markRes) !== 1) {
    await abortBeforeDispatch(
      db,
      spaceId,
      eventId,
      triggerAt,
      deviceId,
      claimId,
      expectedGeneration,
      'pre_dispatch_aborted',
      preSendNow
    );
    stats.aborted += 1;
    return;
  }

  // D1 可能早已提交，但回执晚于租约到期或越过最短 TTL。禁止慢调用继续出网，
  // 仅收尾本次仍持有的标记，不能覆盖另一轮已经写入的 dispatch_unknown。
  const dispatchNow = clock();
  const ttlSeconds = Math.min(MAX_TTL_SECONDS, Math.floor((deadline - dispatchNow) / 1000));
  const disabled = !isCloudPushSendEnabled(env) ||
    (detail.push_plan_json !== null && triggerAt < (slotSendFrom(env) ?? Infinity));
  // 首次占额用标记时刻，重试沿用原 budget_at。batch 回执跨北京时间午夜时只收尾，不退额。
  const dayChanged = beijingDayStart(dispatchNow) !== beijingDayStart(detail.budget_at ?? preSendNow);
  if (disabled || dayChanged || dispatchNow >= leaseUntil || ttlSeconds < 1) {
    const error = disabled ? 'send_disabled' : dayChanged ? 'budget_day_changed'
      : dispatchNow >= leaseUntil ? 'lease_expired' : 'window_expired';
    const stopped = await db.prepare(
      `UPDATE push_deliveries SET state = 'failed', error_code = ?, updated_at = ?,
         claim_id = NULL, lease_until = NULL
       WHERE space_id = ? AND event_id = ? AND trigger_at = ? AND device_id = ?
         AND state = 'sending' AND claim_id = ? AND generation = ? AND dispatch_at = ?`
    ).bind(error, dispatchNow, spaceId, eventId, triggerAt, deviceId,
      claimId, expectedGeneration, preSendNow).run();
    if (changesOf(stopped) === 1) {
      stats.failed += 1;
      if (error === 'window_expired') stats.expired += 1;
    }
    return;
  }
  stats.dispatched += 1;
  const attemptCount = priorAttempts + 1;
  /** @type {PushSendResult} */
  let sendResult;
  try {
    sendResult = await send(ttlSeconds);
  } catch {
    sendResult = { kind: 'unknown', errorCode: 'send_exception' };
  }

  const endNowMs = clock();

  // ④ 同一个 D1 batch 先凭仍持有的 claim 更新对应代次的订阅，再提交投递终态。
  // 迟到的旧 claim 不得影响统计或停用新代，任一语句失败整批回滚。
  const key = [spaceId, eventId, triggerAt, deviceId, claimId, expectedGeneration];
  const owned = `space_id = ? AND event_id = ? AND trigger_at = ? AND device_id = ?
                 AND state = 'sending' AND claim_id = ? AND generation = ? AND dispatch_at IS NOT NULL`;
  const subGuard = `space_id = ? AND device_id = ? AND generation = ? AND state = 'active'
                    AND EXISTS (SELECT 1 FROM push_deliveries WHERE ${owned})`;
  const subArgs = [spaceId, deviceId, expectedGeneration, ...key];
  const { kind } = sendResult;
  const nextAt = kind === 'retry' && attemptCount < MAX_SEND_ATTEMPTS
    ? computeRetryAtMs(attemptCount, sendResult.retryAfter, endNowMs, randomFn)
    : null;
  const expired = nextAt !== null && nextAt > deadline - 1000;
  const retry = nextAt !== null && !expired;
  const errorCode = kind === 'sent' ? null : kind === 'gone' ? 'endpoint_gone'
    : expired ? 'window_expired' : sendResult.errorCode || kind;
  const batch = [];
  if (kind === 'sent') {
    batch.push(db.prepare(
      `UPDATE push_subscriptions
       SET last_success_at = MAX(COALESCE(last_success_at, 0), ?), failures = 0,
           last_error = NULL, updated_at = ? WHERE ${subGuard}`
    ).bind(endNowMs, endNowMs, ...subArgs));
  } else if (kind === 'gone') {
    const mutId = crypto.randomUUID();
    batch.push(db.prepare(
      `UPDATE push_subscriptions
       SET state = 'expired', enabled = 0, enabled_at = NULL, endpoint_hash = NULL, sub_box = NULL,
           key_id = NULL, vapid_id = NULL, challenge_hash = NULL, challenge_until = NULL,
           next_allowed_at = NULL, last_error = 'endpoint_gone', pref_rev = pref_rev + 1,
           last_mutation_id = ?, updated_at = ? WHERE ${subGuard}`
    ).bind(mutId, endNowMs, ...subArgs));
    batch.push(db.prepare(
      `UPDATE push_deliveries INDEXED BY ix_device_open
       SET state = 'skipped', error_code = 'endpoint_gone',
           claim_id = NULL, lease_until = NULL, updated_at = ?
       WHERE space_id = ? AND device_id = ? AND state IN ('pending','sending')
         AND dispatch_at IS NULL AND generation = ?
         AND EXISTS (
           SELECT 1 FROM push_subscriptions WHERE space_id = ? AND device_id = ?
             AND generation = ? AND state = 'expired' AND last_mutation_id = ?
         )`
    ).bind(endNowMs, spaceId, deviceId, expectedGeneration, spaceId, deviceId, expectedGeneration, mutId));
  } else {
    batch.push(db.prepare(
      `UPDATE push_subscriptions SET failures = failures + 1, last_error = ?, updated_at = ?
       WHERE ${subGuard}`
    ).bind(errorCode, endNowMs, ...subArgs));
  }
  // 已出网时发生停用或换代，保留原投递结果，但不为失效订阅重排。
  if (retry) {
    batch.push(db.prepare(
      `UPDATE push_deliveries
       SET state = 'pending', next_at = ?, claim_id = NULL, lease_until = NULL,
           dispatch_at = NULL, error_code = ?, updated_at = ?
       WHERE ${owned} AND event_revision = ? AND ? = 1 AND ${validEvent(false)} AND ${eligibleDevice}
         AND budget_at BETWEEN ? AND ?
         AND EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.space_id = push_deliveries.space_id
           AND ps.device_id = push_deliveries.device_id AND ps.pref_rev = ?)`
    ).bind(nextAt, errorCode, endNowMs, ...key, detail.claimed_revision, Number(isCloudPushSendEnabled(env)), slotSendFrom(env),
      currentVapidId(env), ...budgetDay(nextAt), detail.pref_rev));
    batch.push(db.prepare(
      `UPDATE push_deliveries SET state = 'skipped', claim_id = NULL, lease_until = NULL,
         error_code = 'retry_invalidated', updated_at = ? WHERE ${owned}`
    ).bind(endNowMs, ...key));
  } else {
    batch.push(db.prepare(
      `UPDATE push_deliveries SET state = ?, sent_at = ?, claim_id = NULL, lease_until = NULL,
         error_code = ?, updated_at = ? WHERE ${owned}`
    ).bind(kind === 'sent' ? 'sent' : 'failed', kind === 'sent' ? endNowMs : null,
      errorCode, endNowMs, ...key));
  }
  const results = await db.batch(batch);
  if (retry && changesOf(results.at(-1)) === 1) stats.aborted += 1;
  if (changesOf(results.at(retry ? -2 : -1)) === 1) {
    if (kind === 'sent') stats.sent += 1;
    else if (retry) stats.retried += 1;
    else stats.failed += 1;
    if (kind === 'gone') stats.gone += 1;
    if (expired) stats.expired += 1;
  }
}

/**
 * 执行一轮分钟级云端日程推送调度。
 * @param {SchedulerEnv | null | undefined} env
 * @param {SchedulerOptions} [options]
 * @returns {Promise<SchedulerResult | {skipped: true, reason: 'disabled' | 'not_configured'}>}
 */
export async function runPushScheduler(env, options = {}) {
  if (!isCloudPushSendEnabled(env)) return { skipped: true, reason: 'disabled' };
  if (!env?.AGENDA_DB) {
    return { skipped: true, reason: 'not_configured' };
  }

  /** @type {ImportedVapidConfig} */
  let vapid;
  try {
    vapid = await loadVapidConfigFromEnv(env);
  } catch {
    return { skipped: true, reason: 'not_configured' };
  }

  const db = env.AGENDA_DB;
  const clock = options.clock ?? Date.now;
  const randomFn = options.randomFn ?? Math.random;
  const nowMs = clock();
  const windowStart = nowMs - PUSH_RETRY_WINDOW_MS;
  const maxPerTick = clampInt(options.maxPerTick ?? DEFAULT_MAX_PER_TICK, 1, MAX_PER_TICK_HARD_CAP);
  const concurrency = clampInt(options.concurrency ?? DEFAULT_CONCURRENCY, 1, Math.min(maxPerTick, DEFAULT_CONCURRENCY));
  const leaseMs = Math.max(1000, Math.floor(options.leaseMs ?? DEFAULT_LEASE_MS));
  const scanLimit = clampInt(options.scanLimit ?? DEFAULT_SCAN_LIMIT, 1, 100);
  const maxScanPages = clampInt(options.maxScanPages ?? DEFAULT_MAX_SCAN_PAGES, 1, 20);
  const recoverLimit = clampInt(options.recoverLimit ?? DEFAULT_RECOVER_LIMIT, 1, 100);
  const gcLimit = clampInt(options.gcLimit ?? DEFAULT_GC_LIMIT, 0, DEFAULT_GC_LIMIT);
  const { vapidCache, sendPush } = options;

  const stats = emptyResult();
  const work = await probeWork(db, nowMs);
  if (!work.lostLease && !work.otherWork) return stats;

  // ① 入队
  const vapidId = currentVapidId(env);
  stats.enqueued = await enqueueDueDeliveries(db, nowMs, clock, vapidId, scanLimit, maxScanPages, env);

  // ② 失租恢复
  if (work.lostLease) {
    const recoverRes = await recoverExpiredLeases(db, windowStart + 1000, nowMs, recoverLimit, env);
    stats.recovered = recoverRes.recovered;
    stats.unknownMarked = recoverRes.unknownMarked;
    stats.expired += recoverRes.expired;
  }

  // ③ 查询可领取队列（命中 ix_retry）
  // 过期和旧 VAPID 任务单独限量收尾，包含尚在退避中的重试。
  const cleanupNow = clock();
  const earliest = cleanupNow - PUSH_RETRY_WINDOW_MS + 1000;
  const staleStmt = db.prepare(
    `UPDATE push_deliveries SET state = 'failed', updated_at = ?,
       error_code = CASE WHEN trigger_at < ? THEN 'window_expired' ELSE 'vapid_mismatch' END
     WHERE rowid IN (
       SELECT p.rowid FROM push_deliveries p
       WHERE p.state = 'pending' AND p.trigger_at <= ?
         AND (p.trigger_at < ? OR EXISTS (
           SELECT 1 FROM push_subscriptions ps
           WHERE ps.space_id = p.space_id AND ps.device_id = p.device_id
             AND ps.generation = p.generation AND ps.vapid_id <> ?
         ))
       ORDER BY p.next_at LIMIT ?
     ) RETURNING error_code`
  ).bind(cleanupNow, earliest, cleanupNow, earliest, vapidId, recoverLimit);
  // 独立限量终结停用、无额度及冷却中的轮次，包括尚在退避的旧轮。
  const skipStmt = db.prepare(`UPDATE push_deliveries SET state = 'skipped', error_code = 'ineligible',
      claim_id = NULL, lease_until = NULL, updated_at = ?
    WHERE rowid IN (SELECT rowid FROM push_deliveries
      WHERE state = 'pending' AND trigger_at BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM push_subscriptions ps
          WHERE ps.space_id = push_deliveries.space_id AND ps.device_id = push_deliveries.device_id
            AND ps.generation = push_deliveries.generation AND ps.vapid_id <> ?)
        AND (attempts >= ${MAX_SEND_ATTEMPTS} OR NOT ${validEvent(true)}
          OR NOT ${eligibleDevice} OR NOT ${deviceRoom})
      ORDER BY next_at LIMIT ?)`)
    .bind(cleanupNow, earliest, cleanupNow, vapidId, slotSendFrom(env), vapidId, ...deviceRoomArgs(cleanupNow), recoverLimit);

  // 清理有积压时也在 LIMIT 前独立核对资格。先取最老一条，再优先另一台设备。
  const selectNow = clock();
  const selectStart = selectNow - PUSH_RETRY_WINDOW_MS;
  // 每台设备先取一条，余位再按同一顺序补齐。只返回最多两条，避免极端偏斜超过单页。
  const selectStmt = db.prepare(
    `SELECT * FROM (
       SELECT space_id, event_id, trigger_at, device_id, event_revision, generation, attempts, next_at,
         ROW_NUMBER() OVER (PARTITION BY space_id, device_id ORDER BY trigger_at, next_at, event_id) AS position
       FROM push_deliveries INDEXED BY ix_retry
       WHERE state = 'pending' AND next_at BETWEEN ? AND ? AND trigger_at BETWEEN ? AND ?
         AND attempts < ${MAX_SEND_ATTEMPTS} AND dispatch_at IS NULL
         AND ${eligibleDevice} AND ${validEvent(true)} AND ${deviceRoom}
     ) ORDER BY position, trigger_at, next_at, event_id, device_id, space_id LIMIT ?`
  ).bind(selectStart, selectNow, selectStart + 1000, selectNow, vapidId, slotSendFrom(env),
    ...deviceRoomArgs(selectNow), maxPerTick);
  // D1 按顺序执行，候选看到两次清理的结果。领取与出网仍分别按实时钟重新核验。
  const [{ results: stale }, , { results: candidates }] = await db.batch([staleStmt, skipStmt, selectStmt]);
  stats.expired += stale.filter(row => row.error_code === 'window_expired').length;
  stats.failed += stale.length;

  if (candidates.length > 0) {
    // 先于领取重试一次，避免瞬态导入失败耗尽最后一拍。仍失败则保留原队列、租约与额度。
    const kek = env.PUSH_SUBSCRIPTION_KEK;
    const decrypt = await createSubscriptionDecryptor(kek)
      .catch(() => createSubscriptionDecryptor(kek))
      .catch(() => null);
    if (!decrypt) {
      stats.skipped = true;
      stats.reason = 'kek_unavailable';
      stats.gcDeleted = await gcOldDeliveries(db, clock(), gcLimit);
      return stats;
    }
    let nextIdx = 0;
    const workerCount = Math.min(concurrency, candidates.length);
    const workerLoop = async () => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= candidates.length) return;
        await processCandidate(db, env, vapid, candidates[idx], {
          decrypt,
          clock,
          randomFn,
          leaseMs,
          fetchImpl: options.fetchImpl,
          vapidCache,
          sendPush,
          beforeDispatch: options.beforeDispatch,
          stats,
        });
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));
  }

  // ⑤ 轻量 GC（命中 ix_gc）
  stats.gcDeleted = await gcOldDeliveries(db, clock(), gcLimit);

  return stats;
}
