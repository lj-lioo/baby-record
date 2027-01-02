// @ts-check
// 设备 Web Push 订阅加密存储、严格校验、一次性验证挑战与安全退订（纯 WebCrypto，零 Node 专用 API）。

import { DomainError, sha256Hex } from './domain.mjs';

/**
 * @typedef {import('./repo.mjs').D1Like} DB
 * @typedef {import('./repo.mjs').D1BoundStatement} Statement
 * @typedef {import('./auth.mjs').DeviceActor} DeviceActor
 * @typedef {import('./auth.mjs').Env & {
 *   CLOUD_PUSH_ENABLED?: string,
 *   PUSH_SUBSCRIPTION_KEK?: string,
 *   PUSH_KEY_ID?: string,
 *   PUSH_VAPID_ID?: string,
 *   PUSH_VAPID_PUBLIC_KEY?: string,
 * }} PushEnv
 * @typedef {{ endpoint: string, keys: { p256dh: string, auth: string } }} PushSubscriptionPayload
 * @typedef {{
 *   endpoint: string,
 *   keys: { p256dh: string, auth: string },
 *   challenge: string,
 *   generation: string,
 *   expiresAt: number,
 *   spaceId: string,
 *   deviceId: string,
 * }} VerificationSendRequest
 * @typedef {{ sendVerification?: (req: VerificationSendRequest) => Promise<void> | void, clock?: () => number }} PushDeps
 * @typedef {{ spaceId: string, deviceId: string, generation: string, keyId: string }} SubBoxAad
 */

export const MAX_SUBSCRIPTION_BYTES = 4096;
export const MAX_ENDPOINT_LENGTH = 2048;
export const CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const RATE_LIMIT_MAX_ATTEMPTS = 3;
export const DEFAULT_KEY_ID = 'kek-1';
export const DEFAULT_VAPID_ID = 'vapid-1';

const SUBDOMAIN_APPLE_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+web\.push\.apple\.com$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const UNSAFE_ENDPOINT_RE = /[\x00-\x20\x7f\\]/;
const FORBIDDEN_SETTINGS_KEYS = new Set([
  'quietStart',
  'quietEnd',
  'muteUntil',
  'quiet_start',
  'quiet_end',
  'mute_until',
  'display',
]);
const ACTIVE_WRITER_SQL = `SELECT 1 FROM devices d JOIN spaces s ON s.space_id = d.space_id
  WHERE d.space_id = ? AND d.device_id = ? AND s.status = 'active'
    AND d.status = 'active' AND d.role IN ('admin', 'editor')`;
const AUDIT_GATE_RE = /NOT NULL constraint failed: audit\.space_id/i;
const ENDPOINT_UNIQUE_RE = /UNIQUE constraint failed: push_subscriptions\.endpoint_hash/i;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

/** @param {PushEnv | null | undefined} env */
export function isCloudPushEnabled(env) {
  return env?.CLOUD_PUSH_ENABLED === 'true';
}

/** @param {number} byteLength */
function randomBase64Url(byteLength) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** @param {Uint8Array} bytes */
function encodeBase64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 严格解码 base64url（拒绝非法字符、错误填充和非零尾位）。
 * @param {unknown} input
 * @returns {Uint8Array | null}
 */
export function decodeBase64UrlStrict(input) {
  if (typeof input !== 'string' || !input || !BASE64URL_RE.test(input)) return null;
  const padMatch = /=+$/.exec(input);
  const padLen = padMatch ? padMatch[0].length : 0;
  const body = padLen ? input.slice(0, -padLen) : input;
  if (!body || body.length % 4 === 1) return null;
  if (padLen > 0 && (body.length + padLen) % 4 !== 0) return null;
  const padded = body.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (body.length % 4)) % 4);
  let bin;
  try {
    bin = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (encodeBase64Url(bytes) !== body) return null;
  return bytes;
}

/**
 * 解码 32 字节 AES-256-GCM KEK（支持 base64url 或标准 base64）。
 * @param {unknown} rawKek
 * @returns {Promise<CryptoKey>}
 */
async function importKek(rawKek) {
  if (typeof rawKek !== 'string' || !rawKek.trim()) {
    throw new DomainError('push_not_configured', '推送加密密钥未配置', 503);
  }
  const normalized = rawKek.trim().replace(/\+/g, '-').replace(/\//g, '_');
  const bytes = decodeBase64UrlStrict(normalized);
  if (!bytes || bytes.byteLength !== 32) {
    throw new DomainError('push_not_configured', '推送加密密钥格式无效', 503);
  }
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * 构造绑定 space_id | device_id | generation | key_id 的 AAD。
 * @param {SubBoxAad} parts
 * @returns {Uint8Array}
 */
function buildAad(parts) {
  const fields = [parts.spaceId, parts.deviceId, parts.generation, parts.keyId];
  for (const field of fields) {
    if (typeof field !== 'string' || !field || field.includes('|')) {
      throw new DomainError('invalid_aad', '加密绑定参数无效', 400);
    }
  }
  return textEncoder.encode(fields.join('|'));
}

/**
 * 使用 AES-256-GCM 封装订阅三元组（12 字节随机 IV || 密文 || 16 字节认证标签）。
 * @param {string} rawKek
 * @param {SubBoxAad} aadParts
 * @param {PushSubscriptionPayload} subscription
 * @returns {Promise<Uint8Array>}
 */
export async function encryptSubscription(rawKek, aadParts, subscription) {
  const key = await importKek(rawKek);
  const additionalData = buildAad(aadParts);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = textEncoder.encode(
    JSON.stringify({
      endpoint: subscription.endpoint,
      keys: {
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
      },
    })
  );
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData },
    key,
    plaintext
  );
  const cipherBytes = new Uint8Array(cipherBuffer);
  const box = new Uint8Array(iv.byteLength + cipherBytes.byteLength);
  box.set(iv, 0);
  box.set(cipherBytes, iv.byteLength);
  return box;
}

/**
 * 将 Web/D1 BLOB 返回值统一转为 Uint8Array（兼容 Cloudflare D1 返回普通 number[]）。
 * @param {unknown} value
 * @returns {Uint8Array | null}
 */
export function toUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) {
    const out = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const n = value[i];
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 255) return null;
      out[i] = n;
    }
    return out;
  }
  return null;
}

/**
 * 解封订阅三元组并校验 AAD。
 * @param {string} rawKek
 * @param {SubBoxAad} aadParts
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | number[]} subBox
 * @returns {Promise<PushSubscriptionPayload>}
 */
export async function decryptSubscription(rawKek, aadParts, subBox) {
  return decryptWithKey(await importKek(rawKek), aadParts, subBox);
}

/**
 * 领取前完成本拍 KEK 导入，仅共享成功导入的键。导入异常不进入单条密文的失败处理。
 * @param {string | undefined} rawKek
 */
export async function createSubscriptionDecryptor(rawKek) {
  const key = await importKek(rawKek);
  /** @param {SubBoxAad} aadParts @param {Uint8Array | ArrayBuffer | ArrayBufferView | number[]} subBox */
  return (aadParts, subBox) => decryptWithKey(key, aadParts, subBox);
}

/**
 * @param {CryptoKey} key
 * @param {SubBoxAad} aadParts
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | number[]} subBox
 */
async function decryptWithKey(key, aadParts, subBox) {
  const additionalData = buildAad(aadParts);
  const bytes = toUint8Array(subBox);
  if (!bytes || bytes.byteLength < 28) {
    throw new DomainError('invalid_sub_box', '订阅密文无效', 500);
  }
  const iv = bytes.slice(0, 12);
  const ciphertext = bytes.slice(12);
  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData },
    key,
    ciphertext
  );
  const parsed = JSON.parse(textDecoder.decode(plainBuffer));
  return validateSubscriptionInput(parsed);
}

/**
 * 严格校验并规范化 Apple Web Push HTTPS 端点。
 * 仅允许 web.push.apple.com 及其明确子域；拒绝凭据、片段、非 443 端口、空白/反斜杠、空路径和任意域名。
 * @param {unknown} raw
 * @returns {string}
 */
export function validateApplePushEndpoint(raw) {
  if (
    typeof raw !== 'string' ||
    !raw ||
    raw.length > MAX_ENDPOINT_LENGTH ||
    UNSAFE_ENDPOINT_RE.test(raw)
  ) {
    throw new DomainError('invalid_endpoint', '推送端点无效', 400);
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new DomainError('invalid_endpoint', '推送端点无效', 400);
  }
  if (url.protocol !== 'https:') {
    throw new DomainError('invalid_endpoint', '推送端点必须使用 HTTPS', 400);
  }
  if (url.username || url.password || url.hash) {
    throw new DomainError('invalid_endpoint', '推送端点包含不允许的凭据或片段', 400);
  }
  if (url.port !== '') {
    throw new DomainError('invalid_endpoint', '推送端点仅允许默认 443 端口', 400);
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'web.push.apple.com' && !SUBDOMAIN_APPLE_RE.test(host)) {
    throw new DomainError('invalid_endpoint', '暂仅支持 Apple Web Push 官方端点', 400);
  }
  if (!url.pathname || url.pathname === '/' || !url.pathname.startsWith('/')) {
    throw new DomainError('invalid_endpoint', '推送端点路径无效', 400);
  }
  return url.origin + url.pathname + url.search;
}

// 仅保存已通过 WebCrypto 点校验的接收端公钥。以完整未压缩公钥编码为键，不按设备或代次复用。
/** @type {Map<string, CryptoKey>} */
const receiverKeys = new Map();
const MAX_RECEIVER_KEYS = 8;

/**
 * 校验与加密共用导入结果，拒绝全零或非曲线点。
 * @param {Uint8Array | null} p256dhBytes
 */
export async function importReceiverKey(p256dhBytes) {
  if (!p256dhBytes || p256dhBytes.byteLength !== 65 || p256dhBytes[0] !== 0x04) {
    throw new DomainError('invalid_subscription', '订阅公钥无效', 400);
  }
  const encoded = encodeBase64Url(p256dhBytes);
  const hit = receiverKeys.get(encoded);
  if (hit) return hit;
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      p256dhBytes.slice(),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
    if (receiverKeys.size >= MAX_RECEIVER_KEYS) receiverKeys.delete(receiverKeys.keys().next().value);
    receiverKeys.set(encoded, key);
    return key;
  } catch {
    throw new DomainError('invalid_subscription', '订阅公钥无效', 400);
  }
}

const SUBSCRIPTION_ALLOWED_KEYS = new Set(['endpoint', 'keys']);
const SUBSCRIPTION_KEYS_ALLOWED = new Set(['p256dh', 'auth']);
const SUBSCRIBE_INPUT_KEYS = new Set(['subscription']);
const CONFIRM_INPUT_KEYS = new Set(['challenge', 'generation']);
const SETTINGS_INPUT_KEYS = new Set(['enabled', 'prefRev']);
const UNSUBSCRIBE_INPUT_KEYS = new Set(['generation']);

/**
 * 严格检查对象仅包含白名单键，拒绝任何未知字段（如 nowMs 等）。
 * @param {Record<string, unknown>} obj
 * @param {Set<string>} allowed
 * @param {string} code
 */
function assertAllowedKeys(obj, allowed, code) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SETTINGS_KEYS.has(key) || !allowed.has(key)) {
      throw new DomainError(code, '存在不支持的字段', 400);
    }
  }
}

/**
 * 严格校验订阅载荷（≤4 KiB、受控 Apple HTTPS 端点、真实 P-256 未压缩公钥点、16 字节 auth、无未知字段）。
 * @param {unknown} raw
 * @returns {Promise<PushSubscriptionPayload>}
 */
export async function validateSubscriptionInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('invalid_subscription', '订阅参数无效', 400);
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  assertAllowedKeys(obj, SUBSCRIPTION_ALLOWED_KEYS, 'invalid_subscription');
  if (!obj.keys || typeof obj.keys !== 'object' || Array.isArray(obj.keys)) {
    throw new DomainError('invalid_subscription', '订阅密钥参数无效', 400);
  }
  const keys = /** @type {Record<string, unknown>} */ (obj.keys);
  assertAllowedKeys(keys, SUBSCRIPTION_KEYS_ALLOWED, 'invalid_subscription');
  const endpoint = validateApplePushEndpoint(obj.endpoint);
  const p256dhBytes = decodeBase64UrlStrict(keys.p256dh);
  await importReceiverKey(p256dhBytes);
  const authBytes = decodeBase64UrlStrict(keys.auth);
  if (!authBytes || authBytes.byteLength !== 16) {
    throw new DomainError('invalid_subscription', '订阅认证密钥无效', 400);
  }
  const canonical = {
    endpoint,
    keys: {
      p256dh: encodeBase64Url(/** @type {Uint8Array} */ (p256dhBytes)),
      auth: encodeBase64Url(authBytes),
    },
  };
  if (textEncoder.encode(JSON.stringify(canonical)).byteLength > MAX_SUBSCRIPTION_BYTES) {
    throw new DomainError('invalid_subscription', '订阅数据过大', 413);
  }
  return canonical;
}

/** @param {DeviceActor | null | undefined} actor */
function assertWriterActor(actor) {
  if (
    !actor ||
    actor.actorType !== 'device' ||
    !actor.spaceId ||
    !actor.deviceId ||
    (actor.role !== 'admin' && actor.role !== 'editor')
  ) {
    throw new DomainError('forbidden', '没有操作权限', 403);
  }
}

/** @param {unknown} err @param {RegExp} pattern */
function matchesError(err, pattern) {
  if (!(err instanceof Error)) return false;
  if (pattern.test(err.message)) return true;
  return err.cause instanceof Error && pattern.test(err.cause.message);
}

/** @param {DB} db @param {string} spaceId @param {string} deviceId */
async function isActiveWriter(db, spaceId, deviceId) {
  return Boolean(await db.prepare(ACTIVE_WRITER_SQL).bind(spaceId, deviceId).first());
}

/**
 * 供 auth.mjs 的 revokeDevice 事务复用：同步吊销订阅、清除密文与挑战，并作废该设备所有未出网投递。
 * @param {DB} db
 * @param {{ spaceId: string, deviceId: string, lastMutationId: string, nowMs: number }} input
 * @returns {Statement[]}
 */
export function revokePushForDeviceStatements(db, { spaceId, deviceId, lastMutationId, nowMs }) {
  return [
    db
      .prepare(
        `UPDATE push_subscriptions
         SET state = 'revoked', enabled = 0, endpoint_hash = NULL, sub_box = NULL,
             key_id = NULL, vapid_id = NULL, challenge_hash = NULL, challenge_until = NULL,
             next_allowed_at = NULL, last_mutation_id = ?, updated_at = ?
         WHERE space_id = ? AND device_id = ?
           AND EXISTS (
             SELECT 1 FROM devices WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
           )`
      )
      .bind(lastMutationId, nowMs, spaceId, deviceId, spaceId, deviceId, lastMutationId),
    db
      .prepare(
        `UPDATE push_deliveries
         SET state = 'skipped', error_code = 'device_revoked', claim_id = NULL,
             lease_until = NULL, updated_at = ?
         WHERE space_id = ? AND device_id = ?
           AND state IN ('pending', 'sending')
           AND (state = 'pending' OR dispatch_at IS NULL)
           AND EXISTS (
             SELECT 1 FROM devices WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
           )`
      )
      .bind(nowMs, spaceId, deviceId, spaceId, deviceId, lastMutationId),
  ];
}

/**
 * 获取当前设备的脱敏推送订阅状态（关闭态仍可用）。
 * @param {DB} db
 * @param {PushEnv | undefined} env
 * @param {DeviceActor} actor
 */
export async function getDevicePushStatus(db, env, actor) {
  assertWriterActor(actor);
  const row = await db
    .prepare(
      `SELECT ps.state, ps.enabled, ps.enabled_at, ps.generation, ps.pref_rev,
              ps.challenge_until, ps.failures, ps.last_success_at, ps.last_error, ps.vapid_id
       FROM (${ACTIVE_WRITER_SQL}) a
       LEFT JOIN push_subscriptions ps ON ps.space_id = ? AND ps.device_id = ?`
    )
    .bind(actor.spaceId, actor.deviceId, actor.spaceId, actor.deviceId)
    .first();
  if (!row) throw new DomainError('forbidden', '没有操作权限', 403);
  const hasRow = row.state != null;
  return {
    pushEnabled: isCloudPushEnabled(env),
    subscribed: hasRow && (row.state === 'active' || row.state === 'verifying'),
    state: hasRow ? String(row.state) : 'disabled',
    enabled: hasRow ? row.enabled === 1 : false,
    enabledAt: hasRow ? (row.enabled_at ?? null) : null,
    generation: hasRow ? String(row.generation) : null,
    prefRev: hasRow ? Number(row.pref_rev) : 0,
    challengeUntil: hasRow && row.state === 'verifying' ? (row.challenge_until ?? null) : null,
    failures: hasRow ? Number(row.failures) : 0,
    lastSuccessAt: hasRow ? (row.last_success_at ?? null) : null,
    lastError: hasRow ? (row.last_error ?? null) : null,
    vapidId: hasRow && row.vapid_id ? String(row.vapid_id) : (env?.PUSH_VAPID_ID || DEFAULT_VAPID_ID),
    vapidPublicKey: env?.PUSH_VAPID_PUBLIC_KEY || null,
  };
}

/** @param {PushDeps | undefined} deps */
function resolveNowMs(deps) {
  const nowMs = deps?.clock ? deps.clock() : Date.now();
  if (!Number.isSafeInteger(nowMs)) {
    throw new DomainError('invalid_timestamp', '时间戳无效', 400);
  }
  return nowMs;
}

/**
 * 发起设备推送订阅登记（verifying + 一次性随机挑战）。
 * 未配置真实/测试 sendVerification 发送器时拒绝启用登记。
 * @param {DB} db
 * @param {PushEnv | undefined} env
 * @param {DeviceActor} actor
 * @param {{ subscription: unknown }} input
 * @param {PushDeps} [deps]
 */
export async function subscribeDevicePush(db, env, actor, input, deps = {}) {
  assertWriterActor(actor);
  if (!isCloudPushEnabled(env)) {
    throw new DomainError('push_disabled', '云端推送尚未开启', 404);
  }
  const sendVerification = deps?.sendVerification;
  if (typeof sendVerification !== 'function') {
    throw new DomainError('push_sender_unavailable', '推送发送器未配置', 503);
  }
  const rawKek = env?.PUSH_SUBSCRIPTION_KEK;
  // 先校验密钥格式，避免无效配置消耗限流额度或留下脏状态。
  await importKek(rawKek);

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DomainError('invalid_subscription', '订阅参数无效', 400);
  }
  assertAllowedKeys(/** @type {Record<string, unknown>} */ (input), SUBSCRIBE_INPUT_KEYS, 'invalid_subscription');

  const subscription = await validateSubscriptionInput(input.subscription);
  const nowMs = resolveNowMs(deps);

  const keyId = env?.PUSH_KEY_ID?.trim() || DEFAULT_KEY_ID;
  const vapidId = env?.PUSH_VAPID_ID?.trim() || DEFAULT_VAPID_ID;
  const endpointHash = await sha256Hex(subscription.endpoint);
  const rateWindowStart = nowMs - RATE_LIMIT_WINDOW_MS;

  // 若本设备已 active 且端点相同：校验完整三元组（endpoint + p256dh + auth）。
  // 完全一致才幂等返回 active（不覆写、不发挑战）；密钥变更返回 409。
  const currentActive = await db
    .prepare(
      `SELECT generation, pref_rev, enabled, enabled_at, sub_box, key_id, vapid_id
       FROM push_subscriptions
       WHERE space_id = ? AND device_id = ? AND state = 'active' AND endpoint_hash = ?`
    )
    .bind(actor.spaceId, actor.deviceId, endpointHash)
    .first();

  if (currentActive) {
    const activeGen = String(currentActive.generation);
    let existingSub;
    try {
      existingSub = await decryptSubscription(
        /** @type {string} */ (rawKek),
        {
          spaceId: actor.spaceId,
          deviceId: actor.deviceId,
          generation: activeGen,
          keyId: String(currentActive.key_id),
        },
        currentActive.sub_box
      );
    } catch {
      throw new DomainError(
        'endpoint_keys_changed',
        '该订阅密钥已变更，请先停用旧提醒后重新开启',
        409
      );
    }
    const tupleMatches =
      existingSub.endpoint === subscription.endpoint &&
      existingSub.keys.p256dh === subscription.keys.p256dh &&
      existingSub.keys.auth === subscription.keys.auth;
    if (!tupleMatches) {
      throw new DomainError(
        'endpoint_keys_changed',
        '该订阅密钥已变更，请先停用旧提醒后重新开启',
        409
      );
    }
    return {
      state: /** @type {const} */ ('active'),
      enabled: currentActive.enabled === 1,
      enabledAt: currentActive.enabled_at ?? null,
      generation: activeGen,
      prefRev: Number(currentActive.pref_rev),
      challengeUntil: null,
      vapidId: currentActive.vapid_id ? String(currentActive.vapid_id) : vapidId,
      vapidPublicKey: env?.PUSH_VAPID_PUBLIC_KEY || null,
    };
  }

  const generation = 'gen_' + randomBase64Url(16);
  const mutId = crypto.randomUUID();
  const expireMutId = crypto.randomUUID();
  const challenge = randomBase64Url(32);
  const challengeHash = await sha256Hex(challenge);
  const challengeUntil = nowMs + CHALLENGE_TTL_MS;

  const subBox = await encryptSubscription(
    /** @type {string} */ (rawKek),
    { spaceId: actor.spaceId, deviceId: actor.deviceId, generation, keyId },
    subscription
  );

  // 在冲突检查与写入前，安全回收其他设备上已过期（challenge_until <= nowMs）的 verifying 占坑行。
  const reclaimExpired = db
    .prepare(
      `UPDATE push_subscriptions
       SET state = 'expired', enabled = 0, endpoint_hash = NULL, sub_box = NULL,
           key_id = NULL, vapid_id = NULL, challenge_hash = NULL, challenge_until = NULL,
           next_allowed_at = NULL, last_error = 'challenge_expired',
           last_mutation_id = ?, updated_at = ?
       WHERE endpoint_hash = ?
         AND state = 'verifying'
         AND challenge_until IS NOT NULL
         AND challenge_until <= ?
         AND (space_id <> ? OR device_id <> ?)
         AND EXISTS (${ACTIVE_WRITER_SQL})
         AND (
           SELECT COUNT(*) FROM audit
           WHERE space_id = ? AND actor_type = 'device' AND actor_id = ?
             AND action = 'push_subscribe' AND created_at > ?
         ) < ?
         AND NOT EXISTS (
           SELECT 1 FROM push_subscriptions
           WHERE space_id = ? AND device_id = ? AND state = 'active'
         )`
    )
    .bind(
      expireMutId,
      nowMs,
      endpointHash,
      nowMs,
      actor.spaceId,
      actor.deviceId,
      actor.spaceId,
      actor.deviceId,
      actor.spaceId,
      actor.deviceId,
      rateWindowStart,
      RATE_LIMIT_MAX_ATTEMPTS,
      actor.spaceId,
      actor.deviceId
    );

  const upsert = db
    .prepare(
      `INSERT INTO push_subscriptions (
         space_id, device_id, endpoint_hash, sub_box, key_id, vapid_id,
         generation, pref_rev, state, enabled, enabled_at,
         challenge_hash, challenge_until, failures, next_allowed_at,
         last_success_at, last_error, last_mutation_id, updated_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, 'verifying', 0, NULL, ?, ?, 0, NULL, NULL, NULL, ?, ?
       WHERE EXISTS (${ACTIVE_WRITER_SQL})
         AND (
           SELECT COUNT(*) FROM audit
           WHERE space_id = ? AND actor_type = 'device' AND actor_id = ?
             AND action = 'push_subscribe' AND created_at > ?
         ) < ?
         AND NOT EXISTS (
           SELECT 1 FROM push_subscriptions
           WHERE endpoint_hash = ? AND (space_id <> ? OR device_id <> ?)
         )
       ON CONFLICT (space_id, device_id) DO UPDATE SET
         endpoint_hash    = excluded.endpoint_hash,
         sub_box          = excluded.sub_box,
         key_id           = excluded.key_id,
         vapid_id         = excluded.vapid_id,
         generation       = excluded.generation,
         pref_rev         = push_subscriptions.pref_rev + 1,
         state            = 'verifying',
         enabled          = 0,
         enabled_at       = NULL,
         challenge_hash   = excluded.challenge_hash,
         challenge_until  = excluded.challenge_until,
         failures         = 0,
         next_allowed_at  = NULL,
         last_error       = NULL,
         last_mutation_id = excluded.last_mutation_id,
         updated_at       = excluded.updated_at
       WHERE push_subscriptions.state <> 'active'`
    )
    .bind(
      actor.spaceId,
      actor.deviceId,
      endpointHash,
      subBox,
      keyId,
      vapidId,
      generation,
      challengeHash,
      challengeUntil,
      mutId,
      nowMs,
      actor.spaceId,
      actor.deviceId,
      actor.spaceId,
      actor.deviceId,
      rateWindowStart,
      RATE_LIMIT_MAX_ATTEMPTS,
      endpointHash,
      actor.spaceId,
      actor.deviceId
    );

  const cancelOpenDeliveries = db
    .prepare(
      `UPDATE push_deliveries
       SET state = 'skipped', error_code = 'resubscribed', claim_id = NULL,
           lease_until = NULL, updated_at = ?
       WHERE space_id = ? AND device_id = ?
         AND state IN ('pending', 'sending')
         AND (state = 'pending' OR dispatch_at IS NULL)
         AND EXISTS (
           SELECT 1 FROM push_subscriptions
           WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
         )`
    )
    .bind(nowMs, actor.spaceId, actor.deviceId, actor.spaceId, actor.deviceId, mutId);

  const auditGate = db
    .prepare(
      `INSERT INTO audit (
         space_id, audit_id, actor_type, actor_id, action, target_ids_json, created_at
       )
       VALUES (
         CASE WHEN EXISTS (
           SELECT 1 FROM push_subscriptions
           WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
         ) THEN ? END,
         ?, 'device', ?, 'push_subscribe', ?, ?
       )`
    )
    .bind(
      actor.spaceId,
      actor.deviceId,
      mutId,
      actor.spaceId,
      'aud_' + crypto.randomUUID(),
      actor.deviceId,
      JSON.stringify([actor.deviceId]),
      nowMs
    );

  try {
    await db.batch([reclaimExpired, upsert, cancelOpenDeliveries, auditGate]);
  } catch (err) {
    if (matchesError(err, ENDPOINT_UNIQUE_RE)) {
      throw new DomainError('endpoint_conflict', '该推送端点已被其他设备占用', 409);
    }
    if (!matchesError(err, AUDIT_GATE_RE)) throw err;
    if (!(await isActiveWriter(db, actor.spaceId, actor.deviceId))) {
      throw new DomainError('forbidden', '没有操作权限', 403);
    }
    const attempts = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM audit
         WHERE space_id = ? AND actor_type = 'device' AND actor_id = ?
           AND action = 'push_subscribe' AND created_at > ?`
      )
      .bind(actor.spaceId, actor.deviceId, rateWindowStart)
      .first();
    if (Number(attempts?.n || 0) >= RATE_LIMIT_MAX_ATTEMPTS) {
      throw new DomainError('rate_limited', '验证发送过于频繁，请稍后再试', 429);
    }
    const taken = await db
      .prepare(
        `SELECT 1 FROM push_subscriptions
         WHERE endpoint_hash = ? AND (space_id <> ? OR device_id <> ?)`
      )
      .bind(endpointHash, actor.spaceId, actor.deviceId)
      .first();
    if (taken) {
      throw new DomainError('endpoint_conflict', '该推送端点已被其他设备占用', 409);
    }
    const existing = await db
      .prepare(
        `SELECT state, endpoint_hash FROM push_subscriptions WHERE space_id = ? AND device_id = ?`
      )
      .bind(actor.spaceId, actor.deviceId)
      .first();
    if (existing && existing.state === 'active' && existing.endpoint_hash !== endpointHash) {
      throw new DomainError('endpoint_already_bound', '请先停用现有订阅后再绑定新端点', 409);
    }
    throw new DomainError('endpoint_conflict', '订阅登记冲突，请重试', 409);
  }

  try {
    await sendVerification({
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
      challenge,
      generation,
      expiresAt: challengeUntil,
      spaceId: actor.spaceId,
      deviceId: actor.deviceId,
    });
  } catch {
    await db
      .prepare(
        `UPDATE push_subscriptions
         SET state = 'disabled', enabled = 0, endpoint_hash = NULL, sub_box = NULL,
             key_id = NULL, vapid_id = NULL, challenge_hash = NULL, challenge_until = NULL,
             last_error = 'verification_send_failed', updated_at = ?
         WHERE space_id = ? AND device_id = ? AND generation = ? AND state = 'verifying'`
      )
      .bind(nowMs, actor.spaceId, actor.deviceId, generation)
      .run();
    throw new DomainError('verification_send_failed', '确认推送发送失败', 502);
  }

  // 发送期间可能发生退订、撤权或新订阅，返回前复查最新 generation 与 state。
  const saved = await db
    .prepare(
      `SELECT state, enabled, enabled_at, pref_rev, challenge_until
       FROM push_subscriptions WHERE space_id = ? AND device_id = ? AND generation = ?`
    )
    .bind(actor.spaceId, actor.deviceId, generation)
    .first();
  if (!saved || (saved.state !== 'verifying' && saved.state !== 'active')) {
    throw new DomainError('generation_conflict', '订阅状态已变化，请刷新后再试', 409);
  }

  // 绝不在响应中返回 challenge、endpoint 或订阅密钥。
  return {
    state: /** @type {'verifying' | 'active'} */ (String(saved.state)),
    enabled: saved.enabled === 1,
    ...(saved.state === 'active' && { enabledAt: saved.enabled_at ?? null }),
    generation,
    prefRev: Number(saved.pref_rev),
    challengeUntil: saved.state === 'verifying' ? (saved.challenge_until ?? challengeUntil) : null,
    vapidId,
    vapidPublicKey: env?.PUSH_VAPID_PUBLIC_KEY || null,
  };
}

/**
 * 原子校验一次性挑战摘要、有效期、设备与 generation，激活设备订阅。
 * @param {DB} db
 * @param {PushEnv | undefined} env
 * @param {DeviceActor} actor
 * @param {{ challenge: unknown, generation: unknown }} input
 * @param {PushDeps} [deps]
 */
export async function confirmDevicePush(db, env, actor, input, deps = {}) {
  assertWriterActor(actor);
  if (!isCloudPushEnabled(env)) {
    throw new DomainError('push_disabled', '云端推送尚未开启', 404);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DomainError('invalid_challenge', '验证凭据无效或已过期', 400);
  }
  assertAllowedKeys(/** @type {Record<string, unknown>} */ (input), CONFIRM_INPUT_KEYS, 'invalid_challenge');
  if (typeof input.challenge !== 'string' || !input.challenge || input.challenge.length > 256) {
    throw new DomainError('invalid_challenge', '验证凭据无效或已过期', 401);
  }
  if (typeof input.generation !== 'string' || !input.generation || input.generation.length > 128) {
    throw new DomainError('invalid_challenge', '验证凭据无效或已过期', 401);
  }
  const nowMs = resolveNowMs(deps);
  const challengeHash = await sha256Hex(input.challenge);
  const mutId = crypto.randomUUID();

  const activate = db
    .prepare(
      `UPDATE push_subscriptions
       SET state = 'active', enabled = 1, enabled_at = ?, pref_rev = pref_rev + 1,
           challenge_hash = NULL, challenge_until = NULL,
           failures = 0, next_allowed_at = NULL, last_error = NULL,
           last_mutation_id = ?, updated_at = ?
       WHERE space_id = ? AND device_id = ? AND generation = ?
         AND state = 'verifying' AND challenge_hash = ? AND challenge_until > ?
         AND EXISTS (${ACTIVE_WRITER_SQL})`
    )
    .bind(
      nowMs,
      mutId,
      nowMs,
      actor.spaceId,
      actor.deviceId,
      input.generation,
      challengeHash,
      nowMs,
      actor.spaceId,
      actor.deviceId
    );

  const auditGate = db
    .prepare(
      `INSERT INTO audit (
         space_id, audit_id, actor_type, actor_id, action, target_ids_json, created_at
       )
       VALUES (
         CASE WHEN EXISTS (
           SELECT 1 FROM push_subscriptions
           WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
         ) THEN ? END,
         ?, 'device', ?, 'push_confirm', ?, ?
       )`
    )
    .bind(
      actor.spaceId,
      actor.deviceId,
      mutId,
      actor.spaceId,
      'aud_' + crypto.randomUUID(),
      actor.deviceId,
      JSON.stringify([actor.deviceId]),
      nowMs
    );

  try {
    await db.batch([activate, auditGate]);
  } catch (err) {
    if (!matchesError(err, AUDIT_GATE_RE)) throw err;
    if (!(await isActiveWriter(db, actor.spaceId, actor.deviceId))) {
      throw new DomainError('forbidden', '没有操作权限', 403);
    }
    const row = await db
      .prepare(
        `SELECT state, generation, challenge_until FROM push_subscriptions
         WHERE space_id = ? AND device_id = ?`
      )
      .bind(actor.spaceId, actor.deviceId)
      .first();
    if (row && row.state === 'verifying' && row.generation === input.generation && row.challenge_until <= nowMs) {
      throw new DomainError('challenge_expired', '验证已过期，请重新开启提醒', 401);
    }
    throw new DomainError('invalid_challenge', '验证凭据无效或已使用', 401);
  }

  const saved = await db
    .prepare(
      `SELECT state, enabled, enabled_at, generation, pref_rev
       FROM push_subscriptions
       WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?`
    )
    .bind(actor.spaceId, actor.deviceId, mutId)
    .first();
  if (!saved || saved.state !== 'active' || saved.enabled !== 1) {
    throw new DomainError('generation_conflict', '订阅状态已变化，请刷新后再试', 409);
  }

  return {
    state: /** @type {const} */ ('active'),
    enabled: true,
    enabledAt: Number(saved.enabled_at),
    generation: String(saved.generation),
    prefRev: Number(saved.pref_rev),
  };
}

/**
 * 更新设备级提醒总开关（仅 enabled + prefRev 乐观锁；拒绝已移除的免打扰字段与未知字段）。
 * @param {DB} db
 * @param {PushEnv | undefined} env
 * @param {DeviceActor} actor
 * @param {{ enabled?: unknown, prefRev?: unknown }} input
 * @param {PushDeps} [deps]
 */
export async function updateDevicePushSettings(db, env, actor, input, deps = {}) {
  assertWriterActor(actor);
  if (!isCloudPushEnabled(env)) {
    throw new DomainError('push_disabled', '云端推送尚未开启', 404);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DomainError('invalid_settings', '设置参数无效', 400);
  }
  assertAllowedKeys(/** @type {Record<string, unknown>} */ (input), SETTINGS_INPUT_KEYS, 'invalid_settings');
  if (typeof input.enabled !== 'boolean') {
    throw new DomainError('invalid_settings', '开关参数无效', 400);
  }
  const expectedPrefRev = input.prefRev;
  if (typeof expectedPrefRev !== 'number' || !Number.isSafeInteger(expectedPrefRev) || expectedPrefRev < 1) {
    throw new DomainError('invalid_settings', '设置版本号无效', 400);
  }
  const nowMs = resolveNowMs(deps);
  const nextEnabled = input.enabled ? 1 : 0;
  const mutId = crypto.randomUUID();

  const update = db
    .prepare(
      `UPDATE push_subscriptions
       SET enabled = ?,
           enabled_at = CASE WHEN ? = 1 AND enabled = 0 THEN ? ELSE enabled_at END,
           pref_rev = pref_rev + 1,
           last_mutation_id = ?,
           updated_at = ?
       WHERE space_id = ? AND device_id = ? AND state = 'active' AND pref_rev = ?
         AND EXISTS (${ACTIVE_WRITER_SQL})`
    )
    .bind(
      nextEnabled,
      nextEnabled,
      nowMs,
      mutId,
      nowMs,
      actor.spaceId,
      actor.deviceId,
      expectedPrefRev,
      actor.spaceId,
      actor.deviceId
    );

  /** @type {Statement[]} */
  const stmts = [update];
  if (nextEnabled === 0) {
    stmts.push(
      db
        .prepare(
          `UPDATE push_deliveries
           SET state = 'skipped', error_code = 'device_disabled', claim_id = NULL,
               lease_until = NULL, updated_at = ?
           WHERE space_id = ? AND device_id = ?
             AND state IN ('pending', 'sending')
             AND (state = 'pending' OR dispatch_at IS NULL)
             AND EXISTS (
               SELECT 1 FROM push_subscriptions
               WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
             )`
        )
        .bind(nowMs, actor.spaceId, actor.deviceId, actor.spaceId, actor.deviceId, mutId)
    );
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO audit (
           space_id, audit_id, actor_type, actor_id, action, target_ids_json, created_at
         )
         VALUES (
           CASE WHEN EXISTS (
             SELECT 1 FROM push_subscriptions
             WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
           ) THEN ? END,
           ?, 'device', ?, 'push_settings', ?, ?
         )`
      )
      .bind(
        actor.spaceId,
        actor.deviceId,
        mutId,
        actor.spaceId,
        'aud_' + crypto.randomUUID(),
        actor.deviceId,
        JSON.stringify([actor.deviceId]),
        nowMs
      )
  );

  try {
    await db.batch(stmts);
  } catch (err) {
    if (!matchesError(err, AUDIT_GATE_RE)) throw err;
    if (!(await isActiveWriter(db, actor.spaceId, actor.deviceId))) {
      throw new DomainError('forbidden', '没有操作权限', 403);
    }
    const row = await db
      .prepare(`SELECT state, pref_rev FROM push_subscriptions WHERE space_id = ? AND device_id = ?`)
      .bind(actor.spaceId, actor.deviceId)
      .first();
    if (!row || row.state !== 'active') {
      throw new DomainError('push_not_active', '当前设备尚未开启确认订阅', 409);
    }
    throw new DomainError('pref_rev_conflict', '推送设置已变化，请刷新后再试', 409);
  }

  const saved = await db
    .prepare(
      `SELECT state, enabled, enabled_at, generation, pref_rev
       FROM push_subscriptions
       WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?`
    )
    .bind(actor.spaceId, actor.deviceId, mutId)
    .first();
  if (!saved || saved.state !== 'active' || saved.enabled !== nextEnabled) {
    throw new DomainError('pref_rev_conflict', '推送设置已变化，请刷新后再试', 409);
  }

  return {
    state: String(saved.state),
    enabled: saved.enabled === 1,
    enabledAt: saved.enabled_at ?? null,
    generation: String(saved.generation),
    prefRev: Number(saved.pref_rev),
  };
}

/**
 * 安全退订当前设备推送（关闭态仍可用，保留安全停用通道）。
 * 传入 generation 时严格校验代次，防止旧页面误退新订阅。
 * pref_rev 使用 SQL 原子递增（pref_rev + 1），避免并发回退覆盖新版本。
 * @param {DB} db
 * @param {DeviceActor} actor
 * @param {{ generation?: unknown }} [input]
 * @param {PushDeps} [deps]
 */
export async function unsubscribeDevicePush(db, actor, input = {}, deps = {}) {
  assertWriterActor(actor);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DomainError('invalid_request', '请求参数无效', 400);
  }
  assertAllowedKeys(/** @type {Record<string, unknown>} */ (input), UNSUBSCRIBE_INPUT_KEYS, 'invalid_request');
  const nowMs = resolveNowMs(deps);
  const hasGen = input?.generation !== undefined && input?.generation !== null;
  if (hasGen && (typeof input.generation !== 'string' || !input.generation || input.generation.length > 128)) {
    throw new DomainError('generation_conflict', '订阅代次无效', 409);
  }
  const expectedGen = hasGen ? /** @type {string} */ (input.generation) : null;

  const existing = await db
    .prepare(
      `SELECT ps.generation
       FROM (${ACTIVE_WRITER_SQL}) a
       LEFT JOIN push_subscriptions ps ON ps.space_id = ? AND ps.device_id = ?`
    )
    .bind(actor.spaceId, actor.deviceId, actor.spaceId, actor.deviceId)
    .first();
  if (!existing) throw new DomainError('forbidden', '没有操作权限', 403);
  if (existing.generation == null) {
    if (expectedGen !== null) {
      throw new DomainError('generation_conflict', '订阅代次不匹配', 409);
    }
    return { state: /** @type {const} */ ('disabled'), enabled: false, generation: null, prefRev: 0 };
  }
  if (expectedGen !== null && existing.generation !== expectedGen) {
    throw new DomainError('generation_conflict', '订阅代次已变化，请刷新后再试', 409);
  }

  const mutId = crypto.randomUUID();
  const targetGen = expectedGen ?? String(existing.generation);
  const updateSub = db
    .prepare(
      `UPDATE push_subscriptions
       SET state = 'disabled', enabled = 0, endpoint_hash = NULL, sub_box = NULL,
           key_id = NULL, vapid_id = NULL, challenge_hash = NULL, challenge_until = NULL,
           next_allowed_at = NULL, pref_rev = pref_rev + 1, last_mutation_id = ?, updated_at = ?
       WHERE space_id = ? AND device_id = ? AND generation = ?
         AND EXISTS (${ACTIVE_WRITER_SQL})`
    )
    .bind(
      mutId,
      nowMs,
      actor.spaceId,
      actor.deviceId,
      targetGen,
      actor.spaceId,
      actor.deviceId
    );

  const cancelOpen = db
    .prepare(
      `UPDATE push_deliveries
       SET state = 'skipped', error_code = 'unsubscribed', claim_id = NULL,
           lease_until = NULL, updated_at = ?
       WHERE space_id = ? AND device_id = ?
         AND state IN ('pending', 'sending')
         AND (state = 'pending' OR dispatch_at IS NULL)
         AND EXISTS (
           SELECT 1 FROM push_subscriptions
           WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
         )`
    )
    .bind(nowMs, actor.spaceId, actor.deviceId, actor.spaceId, actor.deviceId, mutId);

  const auditGate = db
    .prepare(
      `INSERT INTO audit (
         space_id, audit_id, actor_type, actor_id, action, target_ids_json, created_at
       )
       VALUES (
         CASE WHEN EXISTS (
           SELECT 1 FROM push_subscriptions
           WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?
         ) THEN ? END,
         ?, 'device', ?, 'push_unsubscribe', ?, ?
       )`
    )
    .bind(
      actor.spaceId,
      actor.deviceId,
      mutId,
      actor.spaceId,
      'aud_' + crypto.randomUUID(),
      actor.deviceId,
      JSON.stringify([actor.deviceId]),
      nowMs
    );

  try {
    await db.batch([updateSub, cancelOpen, auditGate]);
  } catch (err) {
    if (!matchesError(err, AUDIT_GATE_RE)) throw err;
    if (!(await isActiveWriter(db, actor.spaceId, actor.deviceId))) {
      throw new DomainError('forbidden', '没有操作权限', 403);
    }
    throw new DomainError('generation_conflict', '订阅状态已变化，请刷新后再试', 409);
  }

  const saved = await db
    .prepare(
      `SELECT state, enabled, generation, pref_rev FROM push_subscriptions
       WHERE space_id = ? AND device_id = ? AND last_mutation_id = ?`
    )
    .bind(actor.spaceId, actor.deviceId, mutId)
    .first();
  if (!saved || saved.state !== 'disabled' || saved.enabled !== 0) {
    throw new DomainError('generation_conflict', '订阅状态已变化，请刷新后再试', 409);
  }

  return {
    state: /** @type {const} */ ('disabled'),
    enabled: false,
    generation: String(saved.generation),
    prefRev: Number(saved.pref_rev),
  };
}

/** 旧通知、非本机、换代和日程变版统一回首页，tag 本身不授予访问权。
 * @param {DB} db @param {DeviceActor} actor @param {unknown} tag @param {number} now */
export async function lookupPushClick(db, actor, tag, now) {
  assertWriterActor(actor);
  const missing = { status: 'unavailable' };
  if (typeof tag !== 'string' || !/^ca-[\w-]{22}$/.test(tag)) return missing;
  const row = await db.prepare(`SELECT p.event_id, p.event_revision
    FROM push_deliveries p INDEXED BY ix_delivery_click
    JOIN events e ON e.space_id = p.space_id AND e.event_id = p.event_id
    JOIN push_subscriptions ps ON ps.space_id = p.space_id AND ps.device_id = p.device_id
    WHERE p.click_tag = ? AND p.space_id = ? AND p.device_id = ?
      AND p.dispatch_at BETWEEN ? AND ? AND p.state IN ('sent','sending','failed')
      AND ps.generation = p.generation AND ps.state = 'active' AND ps.enabled = 1
      AND ps.enabled_at <= p.trigger_at AND e.revision = p.event_revision
      AND e.status = 'active' AND e.deleted_at IS NULL AND EXISTS (${ACTIVE_WRITER_SQL})
    LIMIT 1`).bind(tag, actor.spaceId, actor.deviceId, now - 7 * 86400000, now,
      actor.spaceId, actor.deviceId).first();
  return row ? { status: 'found', eventId: row.event_id, revision: row.event_revision } : missing;
}
