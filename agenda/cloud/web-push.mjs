// @ts-check
// 纯 WebCrypto Web Push 发送器（RFC 8291 aes128gcm / RFC 8292 VAPID ES256 / RFC 8030 HTTP POST）。
// 使用 Workers 与 Node 24 共有的 Web API。

import { DomainError, sha256Hex } from './domain.mjs';
import { decodeBase64UrlStrict, importReceiverKey, validateApplePushEndpoint } from './push-subscriptions.mjs';

/**
 * @typedef {import('./push-subscriptions.mjs').PushEnv & {
 *   CLOUD_PUSH_SEND?: string,
 *   CLOUD_PUSH_SLOTS_SEND?: string,
 *   CLOUD_PUSH_SLOTS_SEND_FROM?: string,
 *   PUSH_VAPID_PRIVATE_JWK?: string | JsonWebKey,
 *   PUSH_VAPID_SUBJECT?: string,
 * }} WebPushEnv
 * @typedef {{ endpoint: string, keys: { p256dh: string, auth: string } }} WebPushSubscription
 * @typedef {{
 *   kind: 'sent' | 'gone' | 'auth_error' | 'bad_request' | 'retry' | 'unknown',
 *   status?: number,
 *   errorCode?: string,
 *   retryAfter?: string | null,
 * }} PushSendResult
 * @typedef {{
 *   authorization: string,
 *   jwt: string,
 *   publicKey: string,
 *   expSec: number,
 *   cached: boolean,
 * }} VapidAuthResult
 * @typedef {{
 *   asKeyPair?: CryptoKeyPair,
 *   salt?: Uint8Array,
 * }} EncryptOptions
 * @typedef {{
 *   privateJwk: string | JsonWebKey,
 *   subject: string,
 *   expectedPublicKey?: string,
 * }} VapidConfig
 * @typedef {{
 *   signingKey: CryptoKey,
 *   publicKey: string,
 *   subject: string,
 * }} ImportedVapidConfig
 * @typedef {{
 *   subscription: WebPushSubscription,
 *   payload: unknown,
 *   env?: WebPushEnv,
 *   vapid?: ImportedVapidConfig | VapidConfig,
 *   ttlSeconds?: number,
 *   topicSeed?: string,
 *   timeoutMs?: number,
 *   nowMs?: number,
 *   fetchImpl?: typeof fetch,
 *   vapidCache?: Map<string, VapidCacheEntry>,
 * }} SendWebPushInput
 * @typedef {{
 *   authorization: string,
 *   jwt: string,
 *   publicKey: string,
 *   expSec: number,
 *   cachedAtMs: number,
 * }} VapidCacheEntry
 */

export const MAX_PUSH_PAYLOAD_BYTES = 1024;
export const DEFAULT_RECORD_SIZE = 4096;
export const MAX_TTL_SECONDS = 300;
export const VAPID_JWT_TTL_SECONDS = 3600;
export const VAPID_JWT_MAX_TTL_SECONDS = 86400;
export const VAPID_JWT_CACHE_TTL_MS = 30 * 60 * 1000;
export const VAPID_JWT_MIN_REMAINING_SECONDS = 600;
export const DEFAULT_FETCH_TIMEOUT_MS = 8000;
export const BACKOFF_STEPS_MS = Object.freeze([60_000, 120_000, 240_000]);

const MAX_VAPID_CACHE_ENTRIES = 32;
const MAX_JITTER_MS = 9_000;
const textEncoder = new TextEncoder();
const WEBPUSH_INFO_PREFIX = textEncoder.encode('WebPush: info\0');
const CEK_INFO = textEncoder.encode('Content-Encoding: aes128gcm\0');
const NONCE_INFO = textEncoder.encode('Content-Encoding: nonce\0');
const MAILTO_RE = /^mailto:[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const UNSAFE_SUBJECT_RE = /[\x00-\x20\x7f]/;

/** @type {Map<string, VapidCacheEntry>} */
const defaultVapidCache = new Map();

// 仅留最近一次成功导入的不可导出签名键和完整 JWK 材料摘要，不保留私钥原文或异步任务。
/** @type {{ fingerprint: string, signingKey: CryptoKey } | undefined} */
let lastVapidKey;

/**
 * 将 Uint8Array 编码为无填充 base64url 字符串。
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function encodeBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 拼接多个 Uint8Array。
 * @param {...Uint8Array} parts
 * @returns {Uint8Array}
 */
function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/**
 * 将 Uint8Array 复制为独立 ArrayBuffer，满足严格 TypeScript BufferSource 检查。
 * @param {Uint8Array} bytes
 * @returns {ArrayBuffer}
 */
function toArrayBuffer(bytes) {
  return /** @type {ArrayBuffer} */ (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

/**
 * 校验并规范化 RFC 8292 `sub`（仅允许有效 mailto: 或 https:// 地址）。
 * @param {unknown} raw
 * @returns {string}
 */
export function validateVapidSubject(raw) {
  if (typeof raw !== 'string') {
    throw new DomainError('vapid_not_configured', 'VAPID 联系地址未配置', 503);
  }
  const sub = raw.trim();
  if (!sub || UNSAFE_SUBJECT_RE.test(sub)) {
    throw new DomainError('vapid_invalid_subject', 'VAPID 联系地址无效', 503);
  }
  if (MAILTO_RE.test(sub)) return sub;
  let url;
  try {
    url = new URL(sub);
  } catch {
    throw new DomainError('vapid_invalid_subject', 'VAPID 联系地址无效', 503);
  }
  if (!/^https:\/\/[^/\\]/i.test(sub) || sub.includes('\\') || url.protocol !== 'https:' || url.username || url.password) {
    throw new DomainError('vapid_invalid_subject', 'VAPID 联系地址无效', 503);
  }
  return sub;
}

/**
 * 解析并导入 VAPID ES256 私钥 JWK 与公开坐标。
 * @param {VapidConfig} config
 * @returns {Promise<ImportedVapidConfig>}
 */
export async function importVapidConfig(config) {
  const subject = validateVapidSubject(config?.subject);
  if (config?.privateJwk === undefined || config?.privateJwk === null || config?.privateJwk === '') {
    throw new DomainError('vapid_not_configured', 'VAPID 私钥未配置', 503);
  }
  /** @type {unknown} */
  let jwk = config.privateJwk;
  if (typeof jwk === 'string') {
    try {
      jwk = JSON.parse(jwk);
    } catch {
      throw new DomainError('vapid_invalid_key', 'VAPID 私钥格式无效', 503);
    }
  }
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) {
    throw new DomainError('vapid_invalid_key', 'VAPID 私钥格式无效', 503);
  }
  const obj = /** @type {JsonWebKey} */ (jwk);
  if (
    obj.kty !== 'EC' ||
    obj.crv !== 'P-256' ||
    typeof obj.x !== 'string' ||
    typeof obj.y !== 'string' ||
    typeof obj.d !== 'string'
  ) {
    throw new DomainError('vapid_invalid_key', 'VAPID 私钥必须是 P-256 EC JWK', 503);
  }
  const xBytes = decodeBase64UrlStrict(obj.x);
  const yBytes = decodeBase64UrlStrict(obj.y);
  const dBytes = decodeBase64UrlStrict(obj.d);
  if (!xBytes || xBytes.byteLength !== 32 || !yBytes || yBytes.byteLength !== 32 || !dBytes || dBytes.byteLength !== 32) {
    throw new DomainError('vapid_invalid_key', 'VAPID 私钥坐标长度无效', 503);
  }

  const rawPub = new Uint8Array(65);
  rawPub[0] = 0x04;
  rawPub.set(xBytes, 1);
  rawPub.set(yBytes, 33);
  const publicKey = encodeBase64Url(rawPub);

  if (config.expectedPublicKey && config.expectedPublicKey.trim() && config.expectedPublicKey.trim() !== publicKey) {
    throw new DomainError('vapid_key_mismatch', 'VAPID 公钥与私钥不匹配', 503);
  }

  /** @type {CryptoKey} */
  let signingKey;
  try {
    const material = { kty: 'EC', crv: 'P-256', x: obj.x, y: obj.y, d: obj.d, key_ops: ['sign'], ext: false };
    const fingerprint = await sha256Hex(JSON.stringify(material));
    if (lastVapidKey?.fingerprint === fingerprint) {
      return { signingKey: lastVapidKey.signingKey, publicKey, subject };
    }
    signingKey = await crypto.subtle.importKey(
      'jwk',
      material,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    );
    lastVapidKey = { fingerprint, signingKey };
  } catch {
    throw new DomainError('vapid_invalid_key', 'VAPID 私钥导入失败', 503);
  }

  return { signingKey, publicKey, subject };
}

/** @param {WebPushEnv | null | undefined} env */
export function isCloudPushSendEnabled(env) {
  return env?.CLOUD_AGENDA_ENABLED === 'true' &&
    env.CLOUD_PUSH_ENABLED === 'true' && env.CLOUD_PUSH_SEND === 'true';
}

/**
 * 首次及每次重开都须显式设置启用时刻。缺失或误填秒级时间时绑定 NULL，只禁发新槽。
 * @param {WebPushEnv} env
 */
export function slotSendFrom(env) {
  if (!isCloudPushSendEnabled(env) || env.CLOUD_PUSH_SLOTS_SEND !== 'true') return null;
  const start = env.CLOUD_PUSH_SLOTS_SEND_FROM;
  return typeof start === 'string' && /^[1-9]\d{12}$/.test(start) ? Number(start) : null;
}

/**
 * 判断 env 中 VAPID 与订阅 KEK 是否齐全。
 * @param {WebPushEnv | null | undefined} env
 * @returns {boolean}
 */
export function hasWebPushSecrets(env) {
  return Boolean(
    typeof env?.PUSH_SUBSCRIPTION_KEK === 'string' &&
      decodeBase64UrlStrict(env.PUSH_SUBSCRIPTION_KEK.trim().replace(/\+/g, '-').replace(/\//g, '_'))?.length === 32 &&
      env?.PUSH_VAPID_SUBJECT?.trim() &&
      (typeof env?.PUSH_VAPID_PRIVATE_JWK === 'string'
        ? env.PUSH_VAPID_PRIVATE_JWK.trim()
        : env?.PUSH_VAPID_PRIVATE_JWK)
  );
}

/**
 * 从 Worker env 构造已导入的 VAPID 配置。
 * @param {WebPushEnv | null | undefined} env
 * @returns {Promise<ImportedVapidConfig>}
 */
export async function loadVapidConfigFromEnv(env) {
  if (!hasWebPushSecrets(env)) {
    throw new DomainError('vapid_not_configured', 'VAPID 配置不完整', 503);
  }
  return importVapidConfig({
    privateJwk: /** @type {string | JsonWebKey} */ (env?.PUSH_VAPID_PRIVATE_JWK),
    subject: /** @type {string} */ (env?.PUSH_VAPID_SUBJECT),
    expectedPublicKey: env?.PUSH_VAPID_PUBLIC_KEY,
  });
}

/**
 * 根据投递键派生稳定短 RFC 8030 Topic（base64url，固定 32 字符，不含原始事件 ID）。
 * @param {string} seed
 * @returns {Promise<string>}
 */
export async function deriveTopic(seed) {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(seed));
  return encodeBase64Url(new Uint8Array(digest, 0, 24));
}

/**
 * 按 RFC 8291（`aes128gcm` 单记录）加密 Web Push 载荷。
 * 支持通过 `options.asKeyPair` 与 `options.salt` 注入固定参数以逐字节验证 RFC 8291 Appendix A 向量。
 * @param {string | Uint8Array} plaintext
 * @param {{ p256dh: string, auth: string }} subscriptionKeys
 * @param {EncryptOptions} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function encryptWebPushPayload(plaintext, subscriptionKeys, options = {}) {
  const plainBytes =
    typeof plaintext === 'string'
      ? textEncoder.encode(plaintext)
      : plaintext instanceof Uint8Array
        ? plaintext
        : null;
  if (!plainBytes) {
    throw new DomainError('invalid_payload', '推送载荷类型无效', 400);
  }
  if (plainBytes.byteLength > MAX_PUSH_PAYLOAD_BYTES) {
    throw new DomainError('payload_too_large', '推送载荷超过 1 KiB 上限', 413);
  }

  const uaPublicBytes = decodeBase64UrlStrict(subscriptionKeys?.p256dh);
  if (!uaPublicBytes || uaPublicBytes.byteLength !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new DomainError('invalid_subscription', '订阅公钥无效', 400);
  }
  const authBytes = decodeBase64UrlStrict(subscriptionKeys?.auth);
  if (!authBytes || authBytes.byteLength !== 16) {
    throw new DomainError('invalid_subscription', '订阅认证密钥无效', 400);
  }

  const uaPublicKey = await importReceiverKey(uaPublicBytes);

  const asKeyPair =
    options.asKeyPair ??
    (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']));

  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
  if (asPublicBytes.byteLength !== 65 || asPublicBytes[0] !== 0x04) {
    throw new DomainError('invalid_ephemeral_key', '临时公钥格式无效', 500);
  }

  let salt;
  if (options.salt !== undefined) {
    if (!(options.salt instanceof Uint8Array) || options.salt.byteLength !== 16) {
      throw new DomainError('invalid_salt', 'salt 必须是 16 字节', 400);
    }
    salt = options.salt;
  } else {
    salt = crypto.getRandomValues(new Uint8Array(16));
  }

  const recordSize = DEFAULT_RECORD_SIZE;

  // RFC 8291 §3.3：ECDH 共享密钥 -> auth_secret 作 salt 的 HKDF-SHA256 派生 IKM
  const ecdhBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaPublicKey },
    asKeyPair.privateKey,
    256
  );
  const ecdhHkdfKey = await crypto.subtle.importKey('raw', ecdhBits, 'HKDF', false, ['deriveBits']);
  const keyInfo = concatBytes(WEBPUSH_INFO_PREFIX, uaPublicBytes, asPublicBytes);
  const ikmBits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(authBytes),
      info: toArrayBuffer(keyInfo),
    },
    ecdhHkdfKey,
    256
  );

  // RFC 8291 §3.4 / RFC 8188：随机 16 字节 salt + IKM 派生 CEK (16B) 与 NONCE (12B)
  const prkHkdfKey = await crypto.subtle.importKey('raw', ikmBits, 'HKDF', false, ['deriveBits']);
  const [cekBits, nonceBits] = await Promise.all([
    crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(CEK_INFO),
      },
      prkHkdfKey,
      128
    ),
    crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(NONCE_INFO),
      },
      prkHkdfKey,
      96
    ),
  ]);

  // 单条终末记录：plaintext || 0x02
  const padded = new Uint8Array(plainBytes.byteLength + 1);
  padded.set(plainBytes, 0);
  padded[plainBytes.byteLength] = 0x02;

  const aesKey = await crypto.subtle.importKey('raw', cekBits, { name: 'AES-GCM' }, false, ['encrypt']);
  const cipherBits = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: new Uint8Array(nonceBits) },
    aesKey,
    toArrayBuffer(padded)
  );
  const ciphertext = new Uint8Array(cipherBits);

  // aes128gcm 头：salt[16] + rs[4BE] + idlen[1=65] + keyid[65=as_public]
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.byteLength);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, recordSize, false);
  header[20] = asPublicBytes.byteLength;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

/**
 * 清理并写入 VAPID 短缓存（上限 32 条）。
 * @param {Map<string, VapidCacheEntry>} cache
 * @param {string} key
 * @param {VapidCacheEntry} entry
 */
function setVapidCacheEntry(cache, key, entry) {
  if (cache.has(key)) cache.delete(key);
  while (cache.size >= MAX_VAPID_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, entry);
}

/**
 * 生成 RFC 8292 VAPID `ES256` Authorization 头（按端点 origin 短缓存 30 分钟以内）。
 * @param {string} endpoint
 * @param {ImportedVapidConfig} vapid
 * @param {{ nowMs?: number, ttlSeconds?: number, cache?: Map<string, VapidCacheEntry> | null }} [options]
 * @returns {Promise<VapidAuthResult>}
 */
export async function createVapidAuthorization(endpoint, vapid, options = {}) {
  const canonicalEndpoint = validateApplePushEndpoint(endpoint);
  const aud = new URL(canonicalEndpoint).origin;
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs)) {
    throw new DomainError('invalid_timestamp', '时间戳无效', 400);
  }
  const nowSec = Math.floor(nowMs / 1000);
  const ttlSeconds = options.ttlSeconds ?? VAPID_JWT_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > VAPID_JWT_MAX_TTL_SECONDS) {
    throw new DomainError('vapid_invalid_ttl', 'VAPID JWT 有效期必须在 1 到 86400 秒之间', 400);
  }

  // JWT 缓存只带摘要，不让外部传入的 Map 持有签名能力。轮换中的旧调用仍可签名，但不再写缓存。
  const fingerprint = lastVapidKey?.signingKey === vapid.signingKey ? lastVapidKey.fingerprint : null;
  const cache = fingerprint && (options.cache === undefined ? defaultVapidCache : options.cache);
  const cacheKey = JSON.stringify([aud, vapid.subject, vapid.publicKey, ttlSeconds, fingerprint]);
  if (cache) {
    const hit = cache.get(cacheKey);
    if (
      hit &&
      nowMs >= hit.cachedAtMs &&
      nowMs - hit.cachedAtMs < VAPID_JWT_CACHE_TTL_MS &&
      nowSec < hit.expSec - VAPID_JWT_MIN_REMAINING_SECONDS
    ) {
      return {
        authorization: hit.authorization,
        jwt: hit.jwt,
        publicKey: hit.publicKey,
        expSec: hit.expSec,
        cached: true,
      };
    }
  }

  const expSec = nowSec + ttlSeconds;
  const headerB64 = encodeBase64Url(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = encodeBase64Url(
    textEncoder.encode(JSON.stringify({ aud, exp: expSec, sub: vapid.subject }))
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBits = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    vapid.signingKey,
    textEncoder.encode(signingInput)
  );
  const sigBytes = new Uint8Array(sigBits);
  if (sigBytes.byteLength !== 64) {
    throw new DomainError('vapid_sign_failed', 'VAPID 签名长度异常', 500);
  }
  const jwt = `${signingInput}.${encodeBase64Url(sigBytes)}`;
  const authorization = `vapid t=${jwt}, k=${vapid.publicKey}`;

  if (cache) {
    setVapidCacheEntry(cache, cacheKey, {
      authorization,
      jwt,
      publicKey: vapid.publicKey,
      expSec,
      cachedAtMs: nowMs,
    });
  }

  return { authorization, jwt, publicKey: vapid.publicKey, expSec, cached: false };
}

// RFC 9110 §5.6.7。两种旧式 HTTP-date 先转换成 IMF-fixdate，统一按 UTC 校验。
const RFC850_DATE = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/;
const ASCTIME_DATE = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( [1-9]|[12]\d|3[01]) (\d{2}:\d{2}:\d{2}) (\d{4})$/;

/**
 * 解析 HTTP `Retry-After` 头（支持秒数或 HTTP 日期），返回目标 UTC 毫秒或 null。
 * @param {string | null | undefined} value
 * @param {number} nowMs
 * @returns {number | null}
 */
export function parseRetryAfterMs(value, nowMs) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    // 纯数字即使溢出为 Infinity，也必须保留“超过补发窗口”的含义。
    return nowMs + Math.min(Number(trimmed), 86_400) * 1000;
  }
  let canonical = trimmed;
  const rfc850 = RFC850_DATE.exec(trimmed);
  const asctime = ASCTIME_DATE.exec(trimmed);
  if (rfc850) {
    const [, weekday, day, month, shortYear, time] = rfc850;
    const latest = new Date(nowMs).getUTCFullYear() + 50;
    const year = latest - ((latest - Number(shortYear)) % 100);
    canonical = weekday.slice(0, 3) + ', ' + day + ' ' + month + ' ' + year + ' ' + time + ' GMT';
  } else if (asctime) {
    const [, weekday, month, day, time, year] = asctime;
    canonical = weekday + ', ' + day.replace(' ', '0') + ' ' + month + ' ' + year + ' ' + time + ' GMT';
  }
  // 拒绝宽松日期解析接受的带符号数字、非 GMT 时区、错误星期和自动进位日期。
  if (canonical.length !== 29) return null;
  const parsed = Date.parse(canonical);
  if (!Number.isFinite(parsed) || parsed <= nowMs || new Date(parsed).toUTCString() !== canonical) return null;
  return parsed;
}

/**
 * 计算下一次重试时间戳：在 `Retry-After` 与 `1/2/4 分钟` 退避中取较晚者，并加少量抖动。
 * @param {number} attemptCount 已尝试次数（1 表示首次发送失败）
 * @param {string | null | undefined} retryAfterHeader
 * @param {number} nowMs
 * @param {() => number} [randomFn]
 * @returns {number}
 */
export function computeRetryAtMs(attemptCount, retryAfterHeader, nowMs, randomFn = Math.random) {
  const index = Math.min(Math.max(Math.floor(attemptCount) - 1, 0), BACKOFF_STEPS_MS.length - 1);
  const backoffAt = nowMs + BACKOFF_STEPS_MS[index];
  const headerAt = parseRetryAfterMs(retryAfterHeader, nowMs);
  const baseAt = headerAt !== null ? Math.max(backoffAt, headerAt) : backoffAt;
  const rawRand = Number(randomFn());
  const clampedRand = Number.isFinite(rawRand) ? Math.min(Math.max(rawRand, 0), 0.999999) : 0;
  const jitterMs = Math.floor(clampedRand * MAX_JITTER_MS);
  return Math.ceil(baseAt + jitterMs);
}

/**
 * 分类 Web Push HTTP 状态码（严格不记录或回显响应体/endpoint/密钥）。
 * @param {number} status
 * @returns {PushSendResult}
 */
export function classifyPushStatus(status) {
  if (status === 200 || status === 201 || status === 202 || status === 204) {
    return { kind: 'sent', status };
  }
  if (status === 404 || status === 410) {
    return {
      kind: 'gone',
      status,
      errorCode: status === 404 ? 'endpoint_not_found' : 'endpoint_gone',
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: 'auth_error',
      status,
      errorCode: status === 401 ? 'vapid_unauthorized' : 'vapid_forbidden',
    };
  }
  if (status === 400 || status === 413) {
    return {
      kind: 'bad_request',
      status,
      errorCode: status === 400 ? 'push_bad_request' : 'push_payload_too_large',
    };
  }
  if (status === 429) {
    return { kind: 'retry', status, errorCode: 'rate_limited' };
  }
  if (status >= 500 && status <= 599) {
    return { kind: 'retry', status, errorCode: `push_service_${status}` };
  }
  if (status >= 300 && status < 400) {
    return { kind: 'unknown', status, errorCode: 'redirect_blocked' };
  }
  return { kind: 'unknown', status, errorCode: 'unexpected_status' };
}

/**
 * 通过 RFC 8030 HTTP POST 发送一条已加密的 Web Push 通知。
 * 复查 Apple 主机白名单、禁用重定向、限制载荷 ≤1 KiB、绝不记录敏感信息。
 * @param {SendWebPushInput} input
 * @returns {Promise<PushSendResult>}
 */
export async function sendWebPush(input) {
  const send = await prepareWebPush(input);
  return send(input.ttlSeconds);
}

/**
 * 先完成所有异步准备。调度器提交最终授权检查后可直接执行返回的发送函数。
 * @param {SendWebPushInput} input
 * @returns {Promise<(ttl?: number) => Promise<PushSendResult>>}
 */
export async function prepareWebPush(input) {
  const endpoint = validateApplePushEndpoint(input.subscription?.endpoint);
  const rawPayload =
    typeof input.payload === 'string' ? input.payload : JSON.stringify(input.payload);
  const payloadBytes = textEncoder.encode(rawPayload);
  if (payloadBytes.byteLength > MAX_PUSH_PAYLOAD_BYTES) {
    throw new DomainError('payload_too_large', '推送载荷超过 1 KiB 上限', 413);
  }

  /** @type {ImportedVapidConfig} */
  let vapid;
  if (input.vapid && 'signingKey' in input.vapid) {
    vapid = input.vapid;
  } else if (input.vapid) {
    vapid = await importVapidConfig(input.vapid);
  } else {
    vapid = await loadVapidConfigFromEnv(input.env);
  }

  const nowMs = input.nowMs ?? Date.now();
  const body = await encryptWebPushPayload(payloadBytes, input.subscription.keys);
  const vapidAuth = await createVapidAuthorization(endpoint, vapid, {
    nowMs,
    cache: input.vapidCache,
  });

  /** @type {Record<string, string>} */
  const headers = {
    Authorization: vapidAuth.authorization,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    Urgency: 'high',
  };
  if (typeof input.topicSeed === 'string' && input.topicSeed.length > 0) {
    headers.Topic = await deriveTopic(input.topicSeed);
  }

  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const binaryBody = toArrayBuffer(body);
  return (ttl = MAX_TTL_SECONDS) => {
    if (!Number.isFinite(ttl) || ttl < 1) throw new DomainError('invalid_ttl', '推送有效期不足', 400);
    headers.TTL = String(Math.min(MAX_TTL_SECONDS, Math.floor(ttl)));
    return postPush(fetchFn, endpoint, headers, binaryBody, timeoutMs);
  };
}

/**
 * @param {typeof fetch} fetchFn
 * @param {string} endpoint
 * @param {Record<string,string>} headers
 * @param {ArrayBuffer} body
 * @param {number} timeoutMs
 * @returns {Promise<PushSendResult>}
 */
async function postPush(fetchFn, endpoint, headers, body, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: controller.signal,
    });
    void res.body?.cancel?.().catch(() => {});

    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      return { kind: 'unknown', status: res.status || 302, errorCode: 'redirect_blocked' };
    }
    const classified = classifyPushStatus(res.status);
    if (classified.kind === 'retry') {
      return {
        ...classified,
        retryAfter: res.headers.get('retry-after'),
      };
    }
    return classified;
  } catch (err) {
    const aborted =
      timedOut || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'));
    return {
      kind: 'unknown',
      errorCode: aborted ? 'network_timeout' : 'network_error',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 为 PR-2 的 `subscribeDevicePush` 创建可见确认推送发送回调。
 * 仅在三重开关与 Secret 齐全时返回函数；
 * 载荷仅含确认提示与一次性 confirmToken，不包含任何日程内容。
 * @param {WebPushEnv | null | undefined} env
 * @param {{ fetchImpl?: typeof fetch, clock?: () => number, vapidCache?: Map<string, VapidCacheEntry>, timeoutMs?: number }} [options]
 * @returns {import('./push-subscriptions.mjs').PushDeps['sendVerification']}
 */
export function createVerificationSender(env, options = {}) {
  if (
    !isCloudPushSendEnabled(env) ||
    !hasWebPushSecrets(env)
  ) {
    return undefined;
  }
  return async ({ endpoint, keys, challenge, generation, expiresAt }) => {
    const nowMs = options.clock ? options.clock() : Date.now();
    const send = await prepareWebPush({
      subscription: { endpoint, keys },
      payload: {
        type: 'cloud_agenda_push_verify',
        title: '家有朝朝',
        body: '点此确认开启日程提醒',
        confirmToken: challenge,
        generation,
      },
      env: env ?? undefined,
      topicSeed: `verify|${generation}`,
      nowMs,
      fetchImpl: options.fetchImpl,
      vapidCache: options.vapidCache,
      timeoutMs: options.timeoutMs,
    });
    const result = await send(Math.floor((expiresAt - (options.clock ?? Date.now)()) / 1000));
    if (result.kind !== 'sent') {
      throw new DomainError('verification_send_failed', '确认推送发送失败', 502);
    }
  };
}
