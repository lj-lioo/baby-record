// @ts-check
// 推送仅管理本机。设备令牌仍只存于原鉴权键，挑战只随通知点击进入内存。
import { getCloudAuth, CLOUD_KEY_PREFIX } from './cloud-agenda-store.js';
import { refreshReminderCapabilities, reminderPageEnabled, syncReminderState, hasPushCapability, requestCloudAgenda, getCloudClientStatus } from './cloud-agenda-client.js';
import { appBaseUrl, disableLegacySubscription, getSubscription, isIOS, isStandalone, pushSupported } from './push.js';
import { isAdmin } from './roles.js';
import { store } from './store.js';

/** @typedef {import('./cloud-agenda-store.js').CloudAgendaAuth} Auth */
/** @typedef {{spaceId:string, deviceId:string, fingerprint:string, generation:string, until:number, stopping?:boolean}} Marker */
/** @typedef {{label:string, run:()=>Promise<string>, checked?:boolean}} Action */
/** @typedef {{status:string, detail?:string, last?:number, actions:Action[], until?:number}} Panel */
const KEY = CLOUD_KEY_PREFIX + 'push';
const RETRY = '状态已变化，请刷新后重试';
const UNCONFIRMED = '本机已停用，云端尚未确认，联网后再试或请管理员撤销';
export class PushStopError extends Error {}
let changing = false;

/** @param {Auth} auth */
function check(auth, requireCapability = true) {
  const now = getCloudAuth();
  if (store.loadError || !isAdmin() || now?.token !== auth.token || now.deviceId !== auth.deviceId ||
      now.spaceId !== auth.spaceId || !['admin', 'editor'].includes(now.role) ||
      (requireCapability && !hasPushCapability(auth.token))) throw Error(RETRY);
}

/** @param {Auth} auth @returns {Marker | null} */
function marker(auth) {
  const raw = localStorage.getItem(KEY);
  if (!raw) return null;
  const m = JSON.parse(raw);
  if (m.spaceId !== auth.spaceId || m.deviceId !== auth.deviceId ||
      typeof m.generation !== 'string' || !m.fingerprint || !Number.isSafeInteger(m.until)) throw Error(RETRY);
  return m;
}

export function hasLocalPush() {
  return !!localStorage.getItem(KEY);
}

/** @param {Auth} auth @param {Marker|null} expected @param {Marker|null} next */
function replace(auth, expected, next) {
  check(auth, false);
  if (JSON.stringify(marker(auth)) !== JSON.stringify(expected)) throw Error(RETRY);
  if (next) localStorage.setItem(KEY, JSON.stringify(next));
  else localStorage.removeItem(KEY);
}

/** @param {PushSubscription} sub */
async function fingerprint(sub) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub.endpoint));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

/** @param {string} raw */
function publicKey(raw) {
  if (typeof raw !== 'string' || !/^[\w-]{87}$/.test(raw)) return null;
  const bytes = Uint8Array.from(atob(raw.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  return bytes[0] === 4 && bytes.length === 65 ? bytes : null;
}

/** @param {PushSubscription} sub @param {Uint8Array} key */
function sameKey(sub, key) {
  const bytes = new Uint8Array(sub.options?.applicationServerKey || new ArrayBuffer(0));
  return bytes.length === key.length && bytes.every((b, i) => b === key[i]);
}

/** @param {Auth} auth @param {string} path @param {Record<string, any>} [body] */
async function request(auth, path, body) {
  check(auth, path !== 'unsubscribe');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    return await requestCloudAgenda('push/' + path, { token: auth.token, body, signal: controller.signal });
  } finally { clearTimeout(timer); }
}

/** 同一页防重入，调用用户手势 API 前不跨异步边界。
 * @template T @param {()=>Promise<T>} run */
async function change(run) {
  if (changing) throw Error(RETRY);
  changing = true;
  try { return await run(); }
  finally { changing = false; }
}

/** @param {Auth} auth @param {ServiceWorkerRegistration} reg @param {Uint8Array<ArrayBuffer>} key */
async function subscribe(auth, reg, key) {
  check(auth);
  if (marker(auth)) throw Error(RETRY);
  if (Notification.permission !== 'granted') {
    if (await Notification.requestPermission() !== 'granted') return '请先在系统设置中允许通知';
    check(auth);
    if (marker(auth)) throw Error(RETRY);
  }
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
    .catch(() => null);
  if (!sub) return '未能订阅，请从主屏幕再点一次开启锁屏提醒';
  check(auth);
  if (!sameKey(sub, key)) return '请先停用旧提醒';
  const pending = { spaceId: auth.spaceId, deviceId: auth.deviceId, fingerprint: await fingerprint(sub),
    generation: '', until: Date.now() + 30000 };
  replace(auth, null, pending);
  const { endpoint, keys } = sub.toJSON();
  const response = await request(auth, 'subscribe', { subscription: { endpoint, keys } }).catch(() => null);
  const data = response?.data;
  if (!response?.ok || !data?.generation || !['verifying', 'active'].includes(data.state)) {
    replace(auth, pending, { ...pending, until: 0 });
    return '开启未完成，请停用提醒后重试';
  }
  replace(auth, pending, { ...pending, generation: data.generation,
    until: data.state === 'verifying' ? data.challengeUntil : 0 });
  return data.state === 'active' ? '已登记' : '请点开刚收到的确认通知';
}

/** 只停面板读取到的那一代，离线保留待重试标记，不再接受挑战。
 * @param {Auth} auth @param {Marker|null} local @param {string} generation */
async function stop(auth, local, generation, alreadyOff = false) {
  check(auth, false);
  if (JSON.stringify(marker(auth)) !== JSON.stringify(local)) throw Error(RETRY);
  if (local && !local.generation && local.until > Date.now()) throw Error(RETRY);
  const stopping = local && { ...local, stopping: true, until: 0 };
  if (stopping) replace(auth, local, stopping);
  let confirmed = alreadyOff;
  if (!confirmed && generation) {
    const res = await request(auth, 'unsubscribe', { generation }).catch(() => null);
    if (res?.status === 409) throw Error(RETRY);
    confirmed = !!res?.ok && res.data?.state === 'disabled' && res.data.generation === generation;
  }
  if (stopping) {
    try {
      if (!pushSupported()) throw Error(RETRY);
      const sub = await getSubscription();
      if (sub && await fingerprint(sub) === stopping.fingerprint) {
        check(auth, false);
        if (JSON.stringify(marker(auth)) !== JSON.stringify(stopping)) throw Error(RETRY);
        if (!await sub.unsubscribe() && await getSubscription()) throw Error(RETRY);
      }
    } catch {
      // 保留 stopping 标记。无法读到订阅不等于已成功退订。
      throw new PushStopError(confirmed ? '云端已停用，本机提醒状态未知，请重试' :
        '云端尚未确认，本机提醒状态未知，请联网后重试');
    }
    replace(auth, stopping, confirmed ? null : stopping);
  }
  if (confirmed) return '';
  return stopping ? UNCONFIRMED : '云端尚未确认，联网后再试或请管理员撤销';
}

/** 断开、换家庭、仅恢复本机或重置之前调用。旧订阅无本机标识，绝不自动退。
 * @param {Auth | null} [auth] */
export async function beforeCloudDisconnect(auth = getCloudAuth()) {
  if (changing) throw Error('正在处理锁屏提醒，请稍后重试');
  if (!hasLocalPush()) return;
  if (!auth) throw Error(RETRY);
  await change(async () => {
    const local = marker(auth);
    if (!local) return;
    const warning = await stop(auth, local, local.generation);
    if (warning) {
      window.alert(warning);
      replace(auth, { ...local, stopping: true, until: 0 }, null);
    }
  });
}

/** @param {Auth} auth @param {string} token @param {string} generation @param {Marker} pending */
async function confirmPush(auth, token, generation, pending) {
  check(auth);
  if (!generation || generation !== pending.generation) return '';
  const sub = await getSubscription();
  if (!sub || await fingerprint(sub) !== pending.fingerprint || !pending.generation ||
      pending.stopping || !(pending.until > Date.now()) ||
      JSON.stringify(marker(auth)) !== JSON.stringify(pending)) return '';
  const { ok, data } = await request(auth, 'confirm', { challenge: token, generation: pending.generation });
  if (!ok || data?.state !== 'active' || data.enabled !== true || data.generation !== pending.generation)
    return '确认未完成，请到云端普通日程重新开启';
  replace(auth, pending, { ...pending, until: 0 });
  return '锁屏提醒已开启';
}

/** 冷启动等首轮同步，热启动等发起登记的请求返回。无发起记录时不排队。
 * @param {(message:string, ms:number)=>void} toast */
export function listenForPushConfirmation(toast) {
  navigator.serviceWorker.addEventListener('message', async e => {
    if (e.source !== navigator.serviceWorker.controller || !e.source || e.origin !== location.origin ||
        e.data?.type !== 'cloud-push-confirm' || typeof e.data.confirmToken !== 'string' ||
        !/^[\w-]{43}$/.test(e.data.confirmToken) || typeof e.data.generation !== 'string' ||
        !/^gen_[\w-]{22}$/.test(e.data.generation)) return;
    e.ports[0]?.postMessage(true);
    const { confirmToken, generation } = e.data;
    try {
      const auth = getCloudAuth();
      if (!auth) return;
      const initial = marker(auth);
      if (!initial || initial.stopping || initial.until <= Date.now() ||
          (initial.generation ? initial.generation !== generation : !changing)) return;
      for (let i = 0; i < 150; i++) {
        check(auth, false);
        const m = marker(auth);
        if (!m || m.fingerprint !== initial.fingerprint || m.stopping || m.until <= Date.now() ||
            (m.generation && m.generation !== generation) || (!m.generation && !changing)) return;
        if (hasPushCapability(auth.token) && m.generation === generation && !changing) {
          const message = await change(() => confirmPush(auth, confirmToken, generation, m));
          if (message) toast(message, 4500);
          window.dispatchEvent(new Event('cloud-push-changed'));
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      toast('暂时无法确认，请联网后重新开启', 4500);
    } catch { toast('确认未完成，请到云端普通日程查看', 4500); }
  });
}

/** @param {Auth} auth @returns {Promise<Panel>} */
export async function pushPanel(auth) {
  check(auth, false);
  const local = marker(auth);
  /** @type {Action[]} */
  const actions = [];
  /** @param {string} generation */
  function offerStop(generation) {
    actions.push({ label: '停用提醒', run: () => change(() => stop(auth, local, generation)) });
  }
  if (local) offerStop(local.generation);
  if (getCloudClientStatus().authRevoked) return { status: '已撤销', actions };
  if (!hasPushCapability(auth.token)) return { status: '服务端尚未开启', actions };
  if (isIOS() && !isStandalone()) return { status: '未开启', detail: '请点分享 → 添加到主屏幕，再从主屏幕打开', actions };
  if (!pushSupported()) return { status: '未开启', detail: '此设备暂不支持通知，请用更新后的 iPhone 从主屏幕打开', actions };
  const response = await request(auth, 'me').catch(() => null);
  if (response?.status === 401 || response?.status === 403) return { status: '已撤销', actions };
  if (!response?.ok || !response.data) return { status: '暂时无法核对，请联网后重试', actions };
  const info = response.data;
  if (!info.pushEnabled) return { status: '服务端尚未开启', actions };
  const key = publicKey(info.vapidPublicKey);
  const permission = Notification.permission;
  const detail = permission === 'denied' ? '系统通知已关闭，请在设置 → 通知中允许' :
    permission === 'granted' ? '系统通知已允许' : '开启时请允许系统通知';
  const panel = { actions, detail, last: info.lastSuccessAt };
  const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
  if (reg?.scope !== appBaseUrl() || !reg?.active) return { ...panel, status: '正在准备，请稍后重新打开' };
  let sub;
  try { sub = await getSubscription(); }
  catch { return { ...panel, status: '本机提醒状态未知，请重试' }; }
  check(auth);
  const owned = !!sub && !!local && await fingerprint(sub) === local.fingerprint;
  const correct = owned && key && sameKey(sub, key);
  const remote = info.state === 'active' || info.state === 'verifying';
  if (local && ['disabled', 'expired', 'revoked'].includes(info.state) && info.enabled === false) {
    // 发送确认失败后服务端会保留旧代次。已明确停用，只需用户点按解除匹配的本机订阅。
    actions.length = 0;
    actions.push({ label: '停用提醒', run: () => change(() => stop(auth, local, '', true)) });
    return { ...panel, status: info.state === 'revoked' ? '已撤销' : '需重新开启', detail: '请先停用提醒，再重新开启' };
  }
  if (remote && (!local || local.generation !== info.generation)) {
    // 不以旧代次自动停新代。刷新后必须由用户明确选择。
    actions.length = 0;
    offerStop(info.generation);
    return { ...panel, status: '需重新开启', detail: '云端与本机状态不一致，请先停用提醒' };
  }
  if (local) {
    if (local.stopping) return { ...panel, status: '停用尚未完成，请再试一次' };
    if (correct && permission === 'granted' && info.state === 'active') {
      actions.unshift({ label: '接收锁屏提醒', checked: info.enabled, run: () => change(async () => {
        if (JSON.stringify(marker(auth)) !== JSON.stringify(local)) throw Error(RETRY);
        const res = await request(auth, 'settings', { prefRev: info.prefRev, enabled: !info.enabled });
        if (res.status === 409) return '设置已更新，请重新选择';
        return res.ok ? '' : '修改未完成，请稍后重试';
      }) });
      return { ...panel, status: info.enabled ? '已开启' : '已暂停' };
    }
    const until = Math.min(local.until, info.challengeUntil || 0);
    if (correct && permission === 'granted' && info.state === 'verifying' && until > Date.now())
      return { ...panel, status: '待点击确认通知', detail: '点开本机收到的确认通知即可完成开启', until };
    return { ...panel, status: info.state === 'revoked' ? '已撤销' : '需重新开启',
      detail: detail + '。请先停用提醒，再重新开启' };
  }
  if (sub) {
    actions.push({ label: '停用旧提醒并重新开启', run: () => change(async () => {
      check(auth);
      if (hasLocalPush()) throw Error(RETRY);
      return await disableLegacySubscription(sub) ? '旧提醒已停用，请点击开启锁屏提醒' : '未停用旧提醒';
    }) });
    return { ...panel, status: '检测到本机旧提醒', detail: '需先确认停用旧提醒，再开启本机锁屏提醒' };
  }
  if (!key) return { ...panel, status: '服务端尚未开启' };
  if (permission !== 'denied')
    actions.push({ label: '开启锁屏提醒', run: () => change(() => subscribe(auth, reg, key)) });
  return { ...panel, status: info.state === 'revoked' ? '已撤销' : info.state === 'expired' ? '需重新开启' : '未开启' };
}

/** 仅接受当前同源控制器。确认收消息后才查本机投递，不接收网址或事项编号。
 * @param {(id?:string, revision?:number, spaceId?:string)=>void} show
 * @param {(resume:()=>void)=>boolean} defer */
export function listenForReminderClick(show, defer) {
  let sequence = 0;
  navigator.serviceWorker.addEventListener('message', e => {
    if (!e.source || e.source !== navigator.serviceWorker.controller || e.origin !== location.origin ||
        !['cloud-reminder-click', 'notification-focus'].includes(e.data?.type)) return;
    e.ports[0]?.postMessage(true);
    if (!reminderPageEnabled()) return;
    const n = ++sequence;
    const tag = e.data.type === 'cloud-reminder-click' ? e.data.tag : null;
    const auth = getCloudAuth();
    const current = () => {
      const now = getCloudAuth();
      return n === sequence && !store.loadError && isAdmin() && reminderPageEnabled() && !!auth &&
        auth.role !== 'viewer' && now?.token === auth.token &&
        now.deviceId === auth.deviceId && now.spaceId === auth.spaceId && now.role !== 'viewer';
    };
    async function locate() {
      if (n !== sequence || defer(locate)) return;
      try {
        if (auth && current() && typeof tag === 'string' && /^ca-[\w-]{22}$/.test(tag) &&
            await refreshReminderCapabilities(auth) && current()) {
          const { ok, data } = await requestCloudAgenda('push/click-lookup', {
            token: auth.token, body: { tag }, signal: AbortSignal.timeout(8000),
          });
          if (ok && data?.status === 'found' && typeof data.eventId === 'string' && /^[\w-]+$/.test(data.eventId) &&
              Number.isSafeInteger(data.revision) && data.revision > 0 && current() &&
              await syncReminderState(auth.token) && current()) {
            // 等待查询时也可能刚打开表单。关层后从设备鉴权重新开始，不复用旧命中。
            if (!defer(locate)) show(data.eventId, data.revision, auth.spaceId);
            return;
          }
        }
      } catch { /* 无法准确定位，一律回首页 */ }
      const fallback = () => { if (n === sequence) show(); };
      if (n === sequence && !defer(fallback)) fallback();
    }
    void locate();
  });
}
