// Service Worker：离线缓存 + Web Push + 通知点击 + 生成 .ics（真实 URL，text/calendar）
// 安装时直接从网络取齐同一版本的页面和静态文件，再启用该版本的缓存。
// 已安装的 App 直接从版本缓存启动，Service Worker 更新独立进行。
const VERSION = 'v1.23.0';
// 发布时写入 site 目录的 Git 树哈希，确保只改静态资源的发布也能触发更新。
const REVISION = '';
const CACHE = 'baby-record-' + VERSION + (REVISION ? '-' + REVISION : '');
const ASSETS = [
  './index.html', './alarm-callback.html', './manifest.json', './config.js', './css/app.css', './css/vaxplan.css', './css/care.css', './css/appearance.css', './js/theme.js',
  './js/agent-pair.js', './js/agent-owner.js', './js/agent-channel.js', './js/views/agents.js',
  './js/cloud-agenda-rules.js', './js/cloud-agenda-store.js', './js/cloud-agenda-client.js', './js/cloud-push.js', './js/agenda-merged.js', './js/views/cloud-agenda.js',
  './js/app.js', './js/store.js', './js/bath.js', './js/dates.js', './js/categories.js', './js/reminders.js', './js/ics.js',
  './js/care.js', './js/care-voice.js', './js/views/care.js', './js/views/care-trend.js', './js/views/care-import.js', './js/views/care-voice.js', './js/views/care-listen.js', './js/views/freevax.js',
  './js/views/care-analysis.js', './js/views/care-schedule.js', './js/infant-growth-reference.js',
  './js/push.js', './js/shortcuts.js', './js/alarm-callback.js', './js/alarm-batch.js', './js/ui.js', './js/sound.js', './js/vaccines.js', './js/checkups.js', './js/paidvax.js', './js/windows.js', './js/sync-core.js', './js/sync.js', './js/photos.js', './js/thumbs.js', './js/growth.js', './js/roles.js', './js/role-policy.js',
  './js/views/home.js', './js/views/editor.js', './js/views/actions.js', './js/views/alarm.js', './js/views/settings.js', './js/views/help.js', './js/views/vaxplan.js', './js/views/planned.js', './js/views/paidcat.js', './js/views/album.js', './js/views/album-viewer.js', './js/views/growth.js',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png', './icons/badge-72.png', './icons/icon-maskable-512.png',
];
const scope = new URL(self.registration.scope);
const assetURLs = new Map(ASSETS.map((asset) => {
  const url = new URL(asset, scope);
  return [url.pathname, url.href];
}));

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const fresh = await Promise.all(ASSETS.map(async (u) => {
      const req = new Request(u, { cache: 'reload' });
      const res = await fetch(req);
      if (!res.ok) throw new Error(`${u} → ${res.status}`);
      return [req, res];
    }));
    const c = await caches.open(CACHE);
    await Promise.all(fresh.map(([req, res]) => c.put(req, res)));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('baby-record-v') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'version' && e.ports && e.ports[0]) e.ports[0].postMessage({ version: VERSION });
});

function b64urlDecodeUtf8(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // 仅拦截仍受本 SW 控制的过期页面访问原公开临时隧道。不能按 /api/sync 等通用路径跨站拦截。
  if (url.origin === 'https://dod-reno-routers-button.trycloudflare.com' &&
      /^\/api\/(health|vapid-public-key|subscribe|unsubscribe|sync|test)$/.test(url.pathname)) {
    e.respondWith(new Response(JSON.stringify({ ok: false, error: 'legacy_push_disabled' }), {
      status: 410, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    }));
    return;
  }
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  // /ics/xxx.ics?d=<base64url>：返回 text/calendar，iOS Safari 会弹出“添加到日历”
  if (url.pathname.includes('/ics/') && url.pathname.endsWith('.ics') && url.searchParams.get('d')) {
    try {
      const body = b64urlDecodeUtf8(url.searchParams.get('d'));
      const name = url.pathname.split('/').pop();
      e.respondWith(new Response(body, { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `inline; filename="${name}"`, 'Cache-Control': 'no-store' } }));
    } catch (err) { /* 交给网络 */ }
    return;
  }
  const isAppNavigation = e.request.mode === 'navigate' && url.pathname === scope.pathname;
  const cacheKey = isAppNavigation ? new URL('index.html', scope).href : assetURLs.get(url.pathname);
  if (!cacheKey) return;
  e.respondWith(caches.match(cacheKey, { cacheName: CACHE }).then((hit) => hit || fetch(e.request)));
});

const isChallenge = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const isGeneration = value => typeof value === 'string' && /^gen_[\w-]{22}$/.test(value);
const reminderFields = new Set(['type', 'title', 'body', 'tag', 'url']);
const verifyFields = new Set(['type', 'title', 'body', 'confirmToken', 'generation']);
// 与发送端 push-time.mjs 一致，识别协议时保留时间前的空格。
const URI_SCHEME_RE = /\b[a-z][a-z0-9+.-]*\s*:/i;
function validText(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) return false;
  const normalized = value.normalize('NFKC');
  const cleaned = normalized.replace(/[\p{Cc}\p{Cf}]/gu, '');
  // 发送端已清洗。仍带控制或格式字符（含所有双向控制符）的载荷直接兜底。
  if (cleaned !== normalized || /[<>\u2028\u2029]/.test(cleaned) || URI_SCHEME_RE.test(cleaned)) return false;
  const compact = cleaned.replace(/\s/g, '');
  return !/(?:\/\/|www\.|(?:https?|mailto|javascript|data|tel|file):|[a-z0-9-]+\.[a-z]{2,}\b)/i.test(compact) &&
    !/(?:cdev1|cag1|brs1|agenda1|gen)_|[a-z0-9_+/=-]{24,}/i.test(compact);
}

// 与发送器的两种格式对齐。显示不依赖网络、存储或页面是否打开。
self.addEventListener('push', (e) => {
  let title = '家有朝朝';
  const options = {
    body: '你有一条提醒，点开查看',
    icon: './icons/icon-192.png',
    badge: './icons/badge-72.png',
  };
  try {
    const p = e.data?.json();
    if (validText(p?.title) && validText(p.body)) {
      if (p.type === 'cloud_agenda_reminder' && Object.keys(p).every(k => reminderFields.has(k))
          && typeof p.tag === 'string' && /^ca-[\w-]{22}$/.test(p.tag)
          && (p.url === undefined || p.url === './')) {
        title = [...p.title.trim()].slice(0, 40).join('');
        options.body = [...p.body.trim()].slice(0, 100).join('');
        options.tag = p.tag;
      } else if (p.type === 'cloud_agenda_push_verify' && Object.keys(p).every(k => verifyFields.has(k))
          && isChallenge(p.confirmToken) && isGeneration(p.generation)) {
        title = '确认开启锁屏提醒';
        options.body = '点此完成开启';
        options.data = { confirmToken: p.confirmToken, generation: p.generation };
      }
    }
  } catch { /* 非 JSON、旧消息一律显示固定提示 */ }
  e.waitUntil(self.registration.showNotification(title, options));
});

function appWindow(client) {
  try {
    const page = new URL(client.url);
    page.search = page.hash = '';
    return page.href === scope.href || page.href === new URL('index.html', scope).href;
  } catch { return false; }
}

async function notifyPage(client, data) {
  if (!appWindow(client)) return;
  if (!isChallenge(data?.confirmToken) || !isGeneration(data?.generation)) {
    client.postMessage({ type: 'notification-focus' });
    return;
  }
  // 冷启动时 openWindow 可能早于入口模块执行。等页面确认已经接收，不把挑战写入缓存或网址。
  for (let i = 0; i < 20; i++) {
    const { port1, port2 } = new MessageChannel();
    const ack = new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 400);
      port1.onmessage = () => { clearTimeout(timer); resolve(true); };
    });
    client.postMessage({ type: 'cloud-push-confirm', confirmToken: data.confirmToken, generation: data.generation }, [port2]);
    const received = await ack;
    port1.close();
    if (received) return;
  }
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const data = e.notification.data;
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (!appWindow(c)) continue;
      try { await c.focus(); } catch { continue; }
      await notifyPage(c, data).catch(() => {});
      return;
    }
    const opened = await self.clients.openWindow(scope.href);
    await notifyPage(opened, data).catch(() => {});
  })());
});
