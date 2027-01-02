import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_PUSH_PAYLOAD_BYTES,
  MAX_TTL_SECONDS,
  VAPID_JWT_CACHE_TTL_MS,
  VAPID_JWT_TTL_SECONDS,
  classifyPushStatus,
  computeRetryAtMs,
  createVapidAuthorization,
  createVerificationSender,
  deriveTopic,
  encodeBase64Url,
  encryptWebPushPayload,
  importVapidConfig,
  parseRetryAfterMs,
  sendWebPush,
  validateVapidSubject,
} from '../agenda/cloud/web-push.mjs';
import {
  createSubscriptionDecryptor, decodeBase64UrlStrict, encryptSubscription, importReceiverKey,
} from '../agenda/cloud/push-subscriptions.mjs';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * 独立 WebCrypto 解密实现（用于交叉验证 RFC 8291 aes128gcm 密文往返）。
 */
async function decryptAes128Gcm(body, uaKeyPair, authSecretBytes) {
  assert.ok(body.byteLength > 86 + 17, '密文长度应大于头部 + 分隔符 + tag');
  const salt = body.slice(0, 16);
  const recordSize = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(16, false);
  assert.equal(recordSize, 4096);
  const idLen = body[20];
  assert.equal(idLen, 65);
  const asPublicBytes = body.slice(21, 21 + idLen);
  const ciphertext = body.slice(21 + idLen);

  const uaPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey));
  const asPublicKey = await crypto.subtle.importKey(
    'raw',
    asPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const ecdhBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: asPublicKey },
    uaKeyPair.privateKey,
    256
  );

  const keyInfo = new Uint8Array(14 + uaPublicBytes.byteLength + asPublicBytes.byteLength);
  keyInfo.set(textEncoder.encode('WebPush: info\0'), 0);
  keyInfo.set(uaPublicBytes, 14);
  keyInfo.set(asPublicBytes, 14 + uaPublicBytes.byteLength);

  const ecdhKey = await crypto.subtle.importKey('raw', ecdhBits, 'HKDF', false, ['deriveBits']);
  const ikmBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: authSecretBytes, info: keyInfo },
    ecdhKey,
    256
  );

  const prkKey = await crypto.subtle.importKey('raw', ikmBits, 'HKDF', false, ['deriveBits']);
  const cekBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: textEncoder.encode('Content-Encoding: aes128gcm\0') },
    prkKey,
    128
  );
  const nonceBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: textEncoder.encode('Content-Encoding: nonce\0') },
    prkKey,
    96
  );

  const aesKey = await crypto.subtle.importKey('raw', cekBits, { name: 'AES-GCM' }, false, ['decrypt']);
  const plainPadded = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(nonceBits) }, aesKey, ciphertext)
  );
  assert.equal(plainPadded[plainPadded.byteLength - 1], 0x02, '终末记录分隔符必须为 0x02');
  return plainPadded.slice(0, -1);
}

async function makeVapidJwkPair() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    pair,
    privateJwk,
    privateJwkJson: JSON.stringify(privateJwk),
    publicKeyB64u: encodeBase64Url(publicRaw),
  };
}

async function makeReceiverSub() {
  const uaKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    uaKeyPair,
    auth,
    subscription: {
      endpoint: 'https://web.push.apple.com/v1/sub/' + crypto.randomUUID(),
      keys: {
        p256dh: encodeBase64Url(uaPub),
        auth: encodeBase64Url(auth),
      },
    },
  };
}

test('RFC 8291 Section 5 & Appendix A 公开测试向量逐字节精确比对', async () => {
  const plaintext = 'When I grow up, I want to be a watermelon';
  const authSecret = 'BTBZMqHH6r4Tts7J_aSIgg';
  const uaPublicB64u =
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  const uaPrivateB64u = 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94';
  const asPublicB64u =
    'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
  const asPrivateB64u = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
  const saltBytes = decodeBase64UrlStrict('DGv6ra1nlYgDCS1FRnbzlw');
  const expectedBodyB64u =
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';

  const asPubBytes = decodeBase64UrlStrict(asPublicB64u);
  const asPublicKey = await crypto.subtle.importKey(
    'raw',
    asPubBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    []
  );
  const asPrivateKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: encodeBase64Url(asPubBytes.slice(1, 33)),
      y: encodeBase64Url(asPubBytes.slice(33, 65)),
      d: asPrivateB64u,
      ext: true,
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );

  const encrypted = await encryptWebPushPayload(
    plaintext,
    { p256dh: uaPublicB64u, auth: authSecret },
    {
      asKeyPair: { publicKey: asPublicKey, privateKey: asPrivateKey },
      salt: saltBytes,
    }
  );

  const expectedBody = decodeBase64UrlStrict(expectedBodyB64u);
  // RFC 8291 §5 正文 base64url 解码为 144 字节（86B header + 41B plaintext + 1B 0x02 + 16B tag）
  assert.equal(encrypted.byteLength, 144);
  assert.equal(encrypted.byteLength, expectedBody.byteLength);
  assert.deepEqual(encrypted, expectedBody, '加密输出必须与 RFC 8291 Appendix A 逐字节完全一致');
  assert.equal(encodeBase64Url(encrypted), expectedBodyB64u);

  // 另以接收端私钥独立解密还原验证
  const uaPubBytes = decodeBase64UrlStrict(uaPublicB64u);
  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPubBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    []
  );
  const uaPrivateKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: encodeBase64Url(uaPubBytes.slice(1, 33)),
      y: encodeBase64Url(uaPubBytes.slice(33, 65)),
      d: uaPrivateB64u,
      ext: true,
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const recovered = await decryptAes128Gcm(
    encrypted,
    { publicKey: uaPublicKey, privateKey: uaPrivateKey },
    decodeBase64UrlStrict(authSecret)
  );
  assert.equal(textDecoder.decode(recovered), plaintext);
});

test('随机临时密钥与 salt 往返解密 + 中文 JSON + 载荷上限保护', async () => {
  const { uaKeyPair, auth, subscription } = await makeReceiverSub();
  const payload = JSON.stringify({
    type: 'cloud_agenda_reminder',
    title: '家有朝朝',
    body: '取快递 · 2027-01-15 15:00',
    tag: 'ca-synthetic-opaque-tag',
    url: './',
  });

  const c1 = await encryptWebPushPayload(payload, subscription.keys);
  const c2 = await encryptWebPushPayload(payload, subscription.keys);
  assert.notDeepEqual(c1.slice(0, 16), c2.slice(0, 16));
  assert.notDeepEqual(c1.slice(21, 86), c2.slice(21, 86));

  const dec1 = await decryptAes128Gcm(c1, uaKeyPair, auth);
  const dec2 = await decryptAes128Gcm(c2, uaKeyPair, auth);
  assert.equal(textDecoder.decode(dec1), payload);
  assert.equal(textDecoder.decode(dec2), payload);

  // 恰好 1024 字节允许通过
  const exactMax = new Uint8Array(MAX_PUSH_PAYLOAD_BYTES).fill(0x61);
  const encMax = await encryptWebPushPayload(exactMax, subscription.keys);
  assert.equal(encMax.byteLength, 86 + MAX_PUSH_PAYLOAD_BYTES + 1 + 16);

  // 超 1024 字节拒绝
  const tooLong = 'a'.repeat(MAX_PUSH_PAYLOAD_BYTES + 1);
  await assert.rejects(
    () => encryptWebPushPayload(tooLong, subscription.keys),
    (err) => err.code === 'payload_too_large' && err.httpStatus === 413
  );

  // 非法 p256dh（非曲线点 / 全零）与非法 auth 长度拒绝
  await assert.rejects(
    () =>
      encryptWebPushPayload('hi', {
        p256dh: encodeBase64Url(new Uint8Array([0x04, ...new Uint8Array(64)])),
        auth: subscription.keys.auth,
      }),
    (err) => err.code === 'invalid_subscription'
  );
  await assert.rejects(
    () =>
      encryptWebPushPayload('hi', {
        p256dh: subscription.keys.p256dh,
        auth: encodeBase64Url(new Uint8Array(15)),
      }),
    (err) => err.code === 'invalid_subscription'
  );
});

test('RFC 8292 VAPID ES256 JWT 验签、subject 校验与按 origin 短缓存复用', async () => {
  const vapidKeys = await makeVapidJwkPair();
  assert.equal(validateVapidSubject('mailto:push@example.com'), 'mailto:push@example.com');
  assert.equal(validateVapidSubject('https://example.com/contact'), 'https://example.com/contact');
  assert.throws(() => validateVapidSubject('http://example.com'), /invalid_subject|无效/);
  assert.throws(() => validateVapidSubject('mailto:bad\r\n@example.com'), /无效/);
  assert.throws(() => validateVapidSubject('https://u:p@example.com'), /无效/);

  // expectedPublicKey 不匹配必须拒绝
  await assert.rejects(
    () =>
      importVapidConfig({
        privateJwk: vapidKeys.privateJwkJson,
        subject: 'mailto:push@example.com',
        expectedPublicKey: encodeBase64Url(new Uint8Array(65).fill(4)),
      }),
    (err) => err.code === 'vapid_key_mismatch'
  );

  const vapid = await importVapidConfig({
    privateJwk: vapidKeys.privateJwkJson,
    subject: 'mailto:push@example.com',
    expectedPublicKey: vapidKeys.publicKeyB64u,
  });

  const cache = new Map();
  const t0 = Date.UTC(2027, 0, 15, 7, 0, 0);
  const auth1 = await createVapidAuthorization('https://web.push.apple.com/v1/abc', vapid, {
    nowMs: t0,
    cache,
  });
  assert.equal(auth1.cached, false);
  assert.match(auth1.authorization, /^vapid t=[^,]+, k=/);
  assert.equal(auth1.publicKey, vapidKeys.publicKeyB64u);

  // 独立 WebCrypto 验签 JWT
  const [hB64, pB64, sB64] = auth1.jwt.split('.');
  const header = JSON.parse(textDecoder.decode(decodeBase64UrlStrict(hB64)));
  const claims = JSON.parse(textDecoder.decode(decodeBase64UrlStrict(pB64)));
  assert.deepEqual(header, { typ: 'JWT', alg: 'ES256' });
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'mailto:push@example.com');
  assert.equal(claims.exp, Math.floor(t0 / 1000) + VAPID_JWT_TTL_SECONDS);

  const verified = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    vapidKeys.pair.publicKey,
    decodeBase64UrlStrict(sB64),
    textEncoder.encode(`${hB64}.${pB64}`)
  );
  assert.equal(verified, true);

  // 同 origin 29 分钟内命中缓存
  const auth2 = await createVapidAuthorization('https://web.push.apple.com/v1/other-path', vapid, {
    nowMs: t0 + VAPID_JWT_CACHE_TTL_MS - 1000,
    cache,
  });
  assert.equal(auth2.cached, true);
  assert.equal(auth2.jwt, auth1.jwt);

  // 不同 Apple 子域 origin 不共享缓存，aud 各自匹配
  const authSub = await createVapidAuthorization('https://p53.web.push.apple.com/v1/xyz', vapid, {
    nowMs: t0 + 5000,
    cache,
  });
  assert.equal(authSub.cached, false);
  assert.notEqual(authSub.jwt, auth1.jwt);
  const subClaims = JSON.parse(textDecoder.decode(decodeBase64UrlStrict(authSub.jwt.split('.')[1])));
  assert.equal(subClaims.aud, 'https://p53.web.push.apple.com');

  // 超过 30 分钟后刷新签名
  const auth3 = await createVapidAuthorization('https://web.push.apple.com/v1/abc', vapid, {
    nowMs: t0 + VAPID_JWT_CACHE_TTL_MS,
    cache,
  });
  assert.equal(auth3.cached, false);
  assert.notEqual(auth3.jwt, auth1.jwt);
});

test('Apple 主机白名单、禁重定向、请求头、载荷超限与全状态码分类', async () => {
  const vapidKeys = await makeVapidJwkPair();
  const vapid = await importVapidConfig({
    privateJwk: vapidKeys.privateJwkJson,
    subject: 'mailto:push@example.com',
  });
  const { uaKeyPair, auth, subscription } = await makeReceiverSub();

  // 非白名单域名/端口/凭据均被 sendWebPush 拦截且不发请求
  let fetchCalled = 0;
  const spyFetch = async () => {
    fetchCalled += 1;
    return new Response(null, { status: 201 });
  };
  for (const badEndpoint of [
    'https://evil.example/push/1',
    'https://web.push.apple.com:8443/push/1',
    'https://user:pass@web.push.apple.com/push/1',
    'http://web.push.apple.com/push/1',
  ]) {
    await assert.rejects(() =>
      sendWebPush({
        subscription: { ...subscription, endpoint: badEndpoint },
        payload: { type: 'cloud_agenda_reminder', title: '家有朝朝', body: 'hi', tag: 't1', url: './' },
        vapid,
        fetchImpl: spyFetch,
      })
    );
  }
  assert.equal(fetchCalled, 0);

  // 超 1 KiB JSON 拒绝且不发请求
  await assert.rejects(
    () =>
      sendWebPush({
        subscription,
        payload: { pad: 'x'.repeat(MAX_PUSH_PAYLOAD_BYTES) },
        vapid,
        fetchImpl: spyFetch,
      }),
    (err) => err.code === 'payload_too_large' && err.httpStatus === 413
  );
  assert.equal(fetchCalled, 0);

  // 正常发送检查 RFC 8030 请求头与 redirect: 'manual' 及 Topic 长度
  let captured = null;
  const okRes = await sendWebPush({
    subscription,
    payload: { type: 'cloud_agenda_reminder', title: '家有朝朝', body: '整理书架 · 2027-01-15 15:00', tag: 'ca-1', url: './' },
    vapid,
    ttlSeconds: 999,
    topicSeed: 'space|event|1234|device',
    nowMs: Date.UTC(2027, 0, 15, 7, 0, 0),
    vapidCache: new Map(),
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return new Response(null, { status: 201 });
    },
  });
  assert.deepEqual(okRes, { kind: 'sent', status: 201 });
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.redirect, 'manual');
  assert.equal(captured.init.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(captured.init.headers['Content-Type'], 'application/octet-stream');
  assert.equal(captured.init.headers.TTL, String(MAX_TTL_SECONDS));
  assert.equal(captured.init.headers.Urgency, 'high');
  assert.match(captured.init.headers.Topic, /^[A-Za-z0-9_-]{1,32}$/);
  assert.equal(captured.init.headers.Topic, await deriveTopic('space|event|1234|device'));
  const bodyDec = await decryptAes128Gcm(new Uint8Array(captured.init.body), uaKeyPair, auth);
  assert.equal(JSON.parse(textDecoder.decode(bodyDec)).body, '整理书架 · 2027-01-15 15:00');

  // 状态码全覆盖
  for (const s of [200, 201, 202, 204]) {
    assert.equal(classifyPushStatus(s).kind, 'sent');
  }
  for (const s of [404, 410]) {
    assert.equal(classifyPushStatus(s).kind, 'gone');
  }
  for (const s of [401, 403]) {
    assert.equal(classifyPushStatus(s).kind, 'auth_error');
  }
  for (const s of [400, 413]) {
    assert.equal(classifyPushStatus(s).kind, 'bad_request');
  }
  for (const s of [429, 500, 502, 503, 504]) {
    assert.equal(classifyPushStatus(s).kind, 'retry');
  }
  for (const s of [301, 302, 307, 308]) {
    assert.equal(classifyPushStatus(s).kind, 'unknown');
    assert.equal(classifyPushStatus(s).errorCode, 'redirect_blocked');
  }

  // 3xx 响应在 sendWebPush 中拦截，不跟随跳转，不回显正文
  const redirRes = await sendWebPush({
    subscription,
    payload: { a: 1 },
    vapid,
    fetchImpl: async () => new Response('secret-location', { status: 302, headers: { Location: 'https://evil.example' } }),
  });
  assert.deepEqual(redirRes, { kind: 'unknown', status: 302, errorCode: 'redirect_blocked' });

  // 429 Retry-After 透传，不回显敏感正文
  const retryRes = await sendWebPush({
    subscription,
    payload: { a: 1 },
    vapid,
    fetchImpl: async () => new Response('sensitive-body-token', { status: 429, headers: { 'Retry-After': '180' } }),
  });
  assert.deepEqual(retryRes, {
    kind: 'retry',
    status: 429,
    errorCode: 'rate_limited',
    retryAfter: '180',
  });

  // 超时与网络异常分类为 unknown 且脱敏
  const timeoutRes = await sendWebPush({
    subscription,
    payload: { a: 1 },
    vapid,
    timeoutMs: 20,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted ' + subscription.endpoint);
          e.name = 'AbortError';
          reject(e);
        });
      }),
  });
  assert.deepEqual(timeoutRes, { kind: 'unknown', errorCode: 'network_timeout' });

  const netErrRes = await sendWebPush({
    subscription,
    payload: { a: 1 },
    vapid,
    fetchImpl: async () => {
      throw new Error('connect failed ' + subscription.endpoint);
    },
  });
  assert.deepEqual(netErrRes, { kind: 'unknown', errorCode: 'network_error' });

  // Retry-After 解析（秒数、HTTP 日期）与 1/2/4 分钟退避取较晚者
  const now = Date.UTC(2027, 0, 15, 7, 0, 0);
  assert.equal(parseRetryAfterMs('120', now), now + 120_000);
  assert.equal(parseRetryAfterMs(new Date(now + 200_000).toUTCString(), now), now + 200_000);
  assert.equal(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now), null);
  assert.equal(parseRetryAfterMs('invalid', now), null);

  assert.equal(computeRetryAtMs(1, null, now, () => 0), now + 60_000);
  assert.equal(computeRetryAtMs(2, null, now, () => 0), now + 120_000);
  assert.equal(computeRetryAtMs(3, null, now, () => 0), now + 240_000);
  assert.equal(computeRetryAtMs(1, '30', now, () => 0), now + 60_000);
  assert.equal(computeRetryAtMs(1, '180', now, () => 0), now + 180_000);
  assert.ok(computeRetryAtMs(1, null, now, () => 0.5) > now + 60_000);
});

test('完整 5xx 范围均可重试，包括 507 和 520', () => {
  for (let status = 500; status <= 599; status++) {
    assert.deepEqual(classifyPushStatus(status), { kind: 'retry', status, errorCode: 'push_service_' + status });
  }
  for (const status of [499, 600]) assert.equal(classifyPushStatus(status).kind, 'unknown');
});

test('Retry-After 只接受非负秒数和严格 HTTP 日期，超大秒数饱和', () => {
  const now = Date.UTC(2027, 0, 15, 7);
  for (const invalid of ['-45', '+45', '1.5', '2045-01-01', 'Fri, 31 Feb 2027 07:02:00 GMT',
    'Thu, 15 Jan 2027 07:02:00 GMT', 'Fri, 15 Jan 2027 07:02:00 UTC']) {
    assert.equal(parseRetryAfterMs(invalid, now), null, invalid);
    assert.equal(computeRetryAtMs(1, invalid, now, () => 0), now + 60_000);
  }
  for (const huge of ['86401', '99999999999999999999999', '9'.repeat(500)]) {
    assert.equal(computeRetryAtMs(1, huge, now, () => 0), now + 86_400_000);
  }
  assert.equal(parseRetryAfterMs('000', now), now);
  for (const date of ['Fri, 15 Jan 2027 07:02:00 GMT', 'Friday, 15-Jan-27 07:02:00 GMT',
    'Fri Jan 15 07:02:00 2027']) {
    assert.equal(parseRetryAfterMs(date, now), now + 120_000);
  }
});

test('createVerificationSender 门控与无日程内容确认载荷', () => checkVerification({}));
test('醒目标题开启后，解密确认载荷仍只有原固定文案、挑战与代次', () =>
  checkVerification({ CLOUD_PUSH_TITLE_HEADLINE: 'true' }));

async function checkVerification(options) {
  const vapidKeys = await makeVapidJwkPair();
  const { uaKeyPair, auth, subscription } = await makeReceiverSub();
  const baseEnv = {
    ...options,
    CLOUD_AGENDA_ENABLED: 'true',
    CLOUD_PUSH_ENABLED: 'true',
    CLOUD_PUSH_SEND: 'true',
    PUSH_SUBSCRIPTION_KEK: encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    PUSH_VAPID_PRIVATE_JWK: vapidKeys.privateJwkJson,
    PUSH_VAPID_SUBJECT: 'mailto:push@example.com',
  };

  assert.equal(createVerificationSender({ ...baseEnv, CLOUD_AGENDA_ENABLED: 'false' }), undefined);
  assert.equal(createVerificationSender({ ...baseEnv, CLOUD_PUSH_SEND: 'false' }), undefined);
  assert.equal(createVerificationSender({ ...baseEnv, CLOUD_PUSH_ENABLED: 'false' }), undefined);
  assert.equal(createVerificationSender({ ...baseEnv, PUSH_VAPID_PRIVATE_JWK: '' }), undefined);

  let sentBody = null;
  const sender = createVerificationSender(baseEnv, {
    clock: () => Date.UTC(2027, 0, 15, 7, 0, 0),
    vapidCache: new Map(),
    fetchImpl: async (_url, init) => {
      sentBody = new Uint8Array(init.body);
      return new Response(null, { status: 201 });
    },
  });
  assert.equal(typeof sender, 'function');
  await sender({
    endpoint: subscription.endpoint,
    keys: subscription.keys,
    challenge: 'chal_one_time_secret',
    generation: 'gen_1',
    expiresAt: Date.UTC(2027, 0, 15, 7, 10, 0),
    spaceId: 'spc_secret',
    deviceId: 'dev_secret',
  });
  const dec = JSON.parse(textDecoder.decode(await decryptAes128Gcm(sentBody, uaKeyPair, auth)));
  assert.deepEqual(dec, {
    type: 'cloud_agenda_push_verify',
    title: '家有朝朝',
    body: '点此确认开启日程提醒',
    confirmToken: 'chal_one_time_secret',
    generation: 'gen_1',
  });
}

test('Free 缓存：VAPID 同材料命中，换键、换联系地址与公钥不符不串用', async () => {
  const a = await makeVapidJwkPair(), b = await makeVapidJwkPair();
  const config = { subject: 'mailto:push@example.com', privateJwk: a.privateJwkJson };
  const first = await importVapidConfig(config);
  const hit = await importVapidConfig({ ...config, privateJwk: a.privateJwk, subject: 'mailto:new@example.com' });
  assert.equal(hit.signingKey, first.signingKey);
  assert.equal(hit.subject, 'mailto:new@example.com');
  assert.equal(hit.signingKey.extractable, false);
  await assert.rejects(importVapidConfig({ ...config, expectedPublicKey: b.publicKeyB64u }),
    { code: 'vapid_key_mismatch' });
  const endpoint = 'https://web.push.apple.com/v1/test';
  const cache = new Map();
  const jwt = await createVapidAuthorization(endpoint, first, { cache });
  const changed = await createVapidAuthorization(endpoint, hit, { cache });
  assert.equal(changed.cached, false);
  assert.notEqual(jwt.jwt, changed.jwt);
  const rotated = await importVapidConfig({ ...config, privateJwk: b.privateJwkJson });
  assert.notEqual(rotated.signingKey, first.signingKey);
  const next = await createVapidAuthorization(endpoint, rotated, { cache });
  assert.equal(next.cached, false);
  for (const entry of cache.values()) {
    assert.ok(!Object.values(entry).some(value => value instanceof CryptoKey));
  }
  assert.equal((await createVapidAuthorization(endpoint, first, { cache })).cached, false);
  assert.equal((await createVapidAuthorization(endpoint, rotated, { cache })).cached, true);
  const [h, p, sig] = next.jwt.split('.');
  for (const pair of [a, b]) {
    assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.pair.publicKey,
      decodeBase64UrlStrict(sig), textEncoder.encode(h + '.' + p)), pair === b);
  }
  assert.notEqual((await importVapidConfig(config)).signingKey, first.signingKey, '只保留最近一次导入');
});

test('Free 缓存：拍内并发共用一次 KEK，轮换隔离；同设备每次发送仍生成新临时公钥和盐', async t => {
  const key = () => encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const kekA = key(), kekB = key();
  const aad = { spaceId: 's', deviceId: 'd', generation: 'g', keyId: 'same-id' };
  const a = await makeReceiverSub(), b = await makeReceiverSub();
  const boxA = await encryptSubscription(kekA, aad, a.subscription);
  const boxB = await encryptSubscription(kekB, aad, b.subscription);
  const imports = t.mock.method(crypto.subtle, 'importKey');
  const decryptA = await createSubscriptionDecryptor(kekA);
  const [one, two] = await Promise.all([decryptA(aad, boxA), decryptA(aad, boxA)]);
  const count = algorithm => imports.mock.calls.filter(c => c.arguments[2].name === algorithm).length;
  assert.equal(count('AES-GCM'), 1, '共用一次解封 KEK');
  const validated = count('ECDH');
  assert.ok(validated === 1 || validated === 2, '并发验证可能同时未命中');
  const bodies = await Promise.all([one, two].map(s => encryptWebPushPayload('ok', s.keys)));
  assert.equal(count('AES-GCM'), 3, '额外两次分别导入消息密钥');
  assert.equal(count('ECDH'), validated, '加密命中已验证公钥');
  assert.notDeepEqual(bodies[0].slice(0, 16), bodies[1].slice(0, 16));
  assert.notDeepEqual(bodies[0].slice(21, 86), bodies[1].slice(21, 86));
  const decryptB = await createSubscriptionDecryptor(kekB);
  await assert.rejects(decryptB(aad, boxA));
  assert.deepEqual(await decryptB(aad, boxB), b.subscription);
  await assert.rejects(decryptA(aad, boxB));
  const bodyB = await encryptWebPushPayload('ok', b.subscription.keys);
  assert.equal(textDecoder.decode(await decryptAes128Gcm(bodyB, b.uaKeyPair, b.auth)), 'ok');
  await assert.rejects(decryptAes128Gcm(bodyB, a.uaKeyPair, a.auth));
});

test('Free 缓存：接收端按完整公钥区分，超出八项淘汰，坏点不复用', async () => {
  const bytes = async () => decodeBase64UrlStrict((await makeReceiverSub()).subscription.keys.p256dh);
  const first = await bytes();
  const key = await importReceiverKey(first);
  assert.equal(await importReceiverKey(first.slice()), key);
  const invalid = new Uint8Array(65);
  invalid[0] = 4;
  await assert.rejects(importReceiverKey(invalid), { code: 'invalid_subscription' });
  for (let i = 0; i < 8; i++) assert.notEqual(await importReceiverKey(await bytes()), key);
  assert.notEqual(await importReceiverKey(first), key);
});
