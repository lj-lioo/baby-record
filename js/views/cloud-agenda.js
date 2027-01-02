// @ts-check
// 云端普通日程（方案 C）设置与管理面板。
// 严格独立于旧「AI 日程管理（手机中转）」及 babyrecord.v1。
// 所有动态文本均经 esc() 转义防 XSS；绝不展示 token_hash；智能体明文令牌仅在签发弹窗显示一次。
import {
  getCloudClientStatus,
  isCloudAgendaEnabled,
  newCloudRequestId,
  requestCloudAgenda,
  resetCloudAgendaClientState,
  syncCloudAgenda,
  flushCloudOutbox,
} from '../cloud-agenda-client.js';
import {
  CLOUD_AUTH_KEY,
  clearCloudAuth,
  getCloudAuth,
  getCloudCache,
  getCloudOutbox,
  removeOutboxItem,
  setCloudAuth,
  updateOutboxItem,
} from '../cloud-agenda-store.js';
import { canEditEvents, isAdmin } from '../roles.js';
import { beforeCloudDisconnect, hasLocalPush, pushPanel, PushStopError } from '../cloud-push.js';
import { store } from '../store.js';
import { closeSheet, confirmSheet, esc, openSheet, toast } from '../ui.js';

/**
 * @typedef {import('../cloud-agenda-store.js').CloudAgendaAuth} CloudAgendaAuth
 * @typedef {import('../cloud-agenda-store.js').CloudOutboxItem} CloudOutboxItem
 */

const PRIVACY_NOTICE = `<p class="note small">选择存入云端的普通日程会以<b>明文</b>保存在云端，方便家人和已授权的 AI 按权限查看和管理。<br>
  医疗、用药、疫苗、体检、喂养、洗澡、K1、AD 等照护记录默认只保存在本机。开启家庭同步后，会先在本机加密再同步。<br>
  相册原图和视频会以普通文件另存到照片服务，即使没开家庭同步也能上传。<br>
  <b>照护记录和相册都不会进入云端普通日程。</b><br>
  云端日程与手机中转各自独立，授权码不能通用。</p>`;

const ROLE_LABELS = {
  admin: '管理员（可读写与管理设备/授权）',
  editor: '可编辑（可读写普通日程）',
  viewer: '仅查看',
};

const ACTION_LABELS = {
  bootstrap: '初始化空间',
  device_invite: '生成设备邀请码',
  device_join: '新设备加入',
  device_revoke: '撤销设备',
  grant_create: '签发智能体授权',
  grant_permissions: '调整智能体权限',
  grant_revoke: '撤销智能体授权',
  event_create: '新增日程',
  event_update: '修改日程',
  event_stop: '停止本条剩余提醒',
  event_snooze: '稍后提醒',
  event_delete: '删除日程',
  audit_undo: '撤销操作',
};

/** @type {Set<string>} */
const UNDOABLE_ACTIONS = new Set(['event_create', 'event_update', 'event_delete']);
const PERMISSION_LABELS = { read: '查询', create: '新增', update: '修改', delete: '删除' };
const DEFAULT_PERMISSIONS = { read: true, create: true, update: true, delete: false };
const EMPTY_PERMISSIONS = '至少选择一项权限；如需停用该智能体，请点击撤销';
const PERMISSIONS_CONFLICT = '该智能体权限已被其他设备修改，已刷新，请确认后再保存';
let panelGeneration = 0;
let binding = false;

/** @param {Record<string, boolean>} permissions */
function permissionText(permissions) {
  return Object.entries(PERMISSION_LABELS).filter(([key]) => permissions[key]).map(([, label]) => label).join(' / ');
}

/** @param {Record<string, boolean>} permissions */
function permissionFields(permissions) {
  return `<fieldset class="ca-permissions">
    <legend>权限（可多选）</legend>
    <div class="ca-options">${Object.entries(PERMISSION_LABELS).map(([key, label]) =>
      `<label><input type="checkbox" data-ca-permission="${key}" ${permissions[key] ? 'checked' : ''}>${label}</label>`
    ).join('')}</div>
    <div aria-live="polite">
      <p class="small muted" data-ca-no-read hidden>未勾选查询时，智能体只能凭已知编号操作，建议同时勾选查询</p>
      <p class="note small" data-ca-delete-hint hidden>开启后智能体可删除其创建或共享的日程，删后仍可在下方操作日志点撤销；建议在 AI 确认弹窗选允许一次。</p>
      <p class="bad small" data-ca-empty hidden>${EMPTY_PERMISSIONS}</p>
    </div>
  </fieldset>`;
}

/** @param {HTMLElement} box @param {boolean} [hadDelete] */
function bindPermissionFields(box, hadDelete = false) {
  const inputs = [...box.querySelectorAll('input')];
  const read = () => Object.fromEntries(inputs.map(input => [input.dataset.caPermission, input.checked]));
  function refresh() {
    const p = read();
    box.querySelector('[data-ca-no-read]').toggleAttribute('hidden', p.read || !(p.update || p.delete));
    box.querySelector('[data-ca-delete-hint]').toggleAttribute('hidden', !p.delete || hadDelete);
    box.querySelector('[data-ca-empty]').toggleAttribute('hidden', Object.values(p).some(Boolean));
  }
  box.addEventListener('change', refresh);
  refresh();
  return () => {
    const permissions = read();
    if (Object.values(permissions).some(Boolean)) return permissions;
    toast(EMPTY_PERMISSIONS, 4000);
    return null;
  };
}

/** @returns {string} */
function apiBase() {
  const cfg = /** @type {any} */ (globalThis.window)?.BABY_CONFIG || {};
  if (!isCloudAgendaEnabled(cfg)) return '';
  return String(cfg.cloudAgendaApi).trim().replace(/\/+$/, '');
}

/** @param {string} path @param {Record<string, any>} body @param {AbortSignal} signal */
async function postPublicCloud(path, body, signal) {
  const base = apiBase();
  if (!base) throw new Error('云端普通日程功能未开启');
  const res = await fetch(`${base}/v1/cloud-agenda/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal,
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { ok: res.ok, status: res.status, data };
}

/** @param {unknown} code @param {number} [status] @returns {string} */
export function cloudErrorText(code, status = 0) {
  const map = /** @type {Record<string, string>} */ ({
    push_plan_disabled: '锁屏提醒设置暂不可用，请刷新后重新选择',
    invalid_push_plan: '请重新选择提醒时间',
    invalid_reminders: '请核对提醒时间和间隔',
    unauthorized: '设备凭据无效或已被撤销，请重新绑定',
    forbidden: '没有操作权限',
    invalid_code: '引导码或邀请码无效、已使用或已过期',
    invalid_label: '名称无效（1～100 字，不能包含控制字符或尖括号）',
    invalid_role: '角色无效',
    invalid_grant: '授权参数无效',
    empty_permissions: EMPTY_PERMISSIONS,
    invalid_title: '仅支持普通日程，请核对标题',
    forbidden_category: '仅支持普通日程，医疗或特殊事项请在本机管理',
    duplicate_event: '已存在相同时间与标题的普通日程',
    version_conflict: '云端版本已变化，请先刷新核对',
    event_not_active: '日程已完成或已取消，无法直接修改',
    last_admin: '必须保留至少一台活跃管理员设备',
    not_found: '目标不存在或无权访问',
    quota_exceeded: '已达到智能体共享数量或写入额度上限',
    request_id_reused: '请求编号冲突，请重试',
    service_unavailable: '云端服务暂不可用，请稍后重试',
    origin: '当前来源未被云端白名单允许',
  });
  if (typeof code === 'string' && map[code]) return map[code];
  if (status === 401) return '凭据无效或已被撤销';
  if (status === 403) return '没有操作权限';
  if (status === 409) return '版本冲突或操作已失效，请刷新核对';
  if (status === 429) return '请求过于频繁或已超额度上限，请稍后再试';
  if (status >= 500) return '云端服务暂不可用，请稍后重试';
  return typeof code === 'string' && code ? `操作失败（${code}）` : '操作失败，请稍后重试';
}

/** @param {number | null | undefined} ts @returns {string} */
function fmtTs(ts) {
  if (!ts || !Number.isFinite(ts)) return '—';
  try { return new Date(ts).toLocaleString('zh-CN'); }
  catch { return String(ts); }
}

/**
 * 统计当前空间待同步 / 冲突 / 失败的 outbox 数量（开关关闭返回 0）。
 * @returns {{ pending: number, conflicts: number, failed: number, total: number }}
 */
export function cloudOutboxBadgeCount() {
  if (!isCloudAgendaEnabled()) return { pending: 0, conflicts: 0, failed: 0, total: 0 };
  const auth = getCloudAuth();
  if (!auth?.spaceId) return { pending: 0, conflicts: 0, failed: 0, total: 0 };
  const items = getCloudOutbox(auth.spaceId).items;
  const pending = items.filter((i) => i.status === 'pending_sync').length;
  const conflicts = items.filter((i) => i.status === 'sync_conflict').length;
  const failed = items.filter((i) => i.status === 'sync_failed').length;
  return { pending, conflicts, failed, total: pending + conflicts + failed };
}

/** @param {CloudOutboxItem} item @returns {string} */
function outboxStatusLabel(item) {
  if (item.status === 'sync_conflict') return '⚠️ 同步冲突';
  if (item.status === 'sync_failed') return item.terminal ? '⚠️ 同步失败（已拒绝）' : '⚠️ 同步失败';
  return '⏳ 待同步';
}

/** @param {string} op @returns {string} */
function outboxOpLabel(op) {
  if (op === 'create') return '新建';
  if (op === 'update') return '修改';
  if (op === 'delete') return '删除';
  return op;
}

/**
 * 一次性展示新签发的智能体明文令牌（关闭后服务端不会再次返回）。
 * @param {string} agentName
 * @param {string} token
 * @param {Record<string, boolean>} permissions
 */
function showOneTimeGrantToken(agentName, token, permissions) {
  let secret = token;
  /** @type {HTMLInputElement | null} */
  let inputEl = null;
  openSheet(`
    <h3>☁️ 智能体授权已签发</h3>
    <p class="small"><b>${esc(agentName)}</b>（${permissionText(permissions)}）</p>
    <div class="note small" role="alert">
      <b>请立即复制并妥善保存！</b>此授权码<b>仅本次显示</b>，关闭本弹窗后服务器和本机都不会再次展示明文。不要发到群聊或写入公开仓库。
    </div>
    <div class="field" style="margin-top:10px">
      <label for="ca-grant-token-once">一次性明文授权码</label>
      <input id="ca-grant-token-once" class="input" readonly value="${esc(secret)}" aria-label="一次性智能体授权码">
    </div>
    <div class="btn-row">
      <button type="button" class="btn" id="ca-copy-grant-once">复制授权码</button>
      <button type="button" class="btn ghost" id="ca-grant-once-done">我已保存，返回</button>
    </div>
  `, (s) => {
    s.dataset.kind = 'cloud-agenda-token';
    inputEl = /** @type {HTMLInputElement | null} */ (s.querySelector('#ca-grant-token-once'));
    /** @type {HTMLButtonElement | null} */ (s.querySelector('#ca-copy-grant-once'))?.addEventListener('click', async () => {
      if (!secret) return;
      try {
        await navigator.clipboard.writeText(secret);
        toast('已复制授权码');
      } catch {
        inputEl?.select();
        toast('请长按输入框复制');
      }
    });
    s.querySelector('#ca-grant-once-done')?.addEventListener('click', () => openCloudAgenda());
  }, () => {
    secret = '';
    if (inputEl) inputEl.value = '';
    inputEl = null;
  }, { dismissible: false });
}

/**
 * 一次性展示新生成的第二台设备邀请码。
 * @param {string} inviteCode
 * @param {string} role
 * @param {number} expiresAt
 */
function showOneTimeInviteCode(inviteCode, role, expiresAt) {
  let secret = inviteCode;
  /** @type {HTMLInputElement | null} */
  let inputEl = null;
  openSheet(`
    <h3>设备邀请码已生成</h3>
    <p class="small">角色：<b>${esc(ROLE_LABELS[role] || role)}</b> · 有效期至 ${esc(fmtTs(expiresAt))}</p>
    <p class="small muted">此邀请码仅可使用一次，请私下发给另一台家庭设备在「云端普通日程 → 加入家庭空间」中填入。</p>
    <div class="field">
      <label for="ca-invite-once">一次性邀请码</label>
      <input id="ca-invite-once" class="input" readonly value="${esc(secret)}" aria-label="设备邀请码">
    </div>
    <div class="btn-row">
      <button type="button" class="btn" id="ca-copy-invite-once">复制邀请码</button>
      <button type="button" class="btn ghost" id="ca-invite-once-done">返回管理</button>
    </div>
  `, (s) => {
    s.dataset.kind = 'cloud-agenda-invite';
    inputEl = /** @type {HTMLInputElement | null} */ (s.querySelector('#ca-invite-once'));
    s.querySelector('#ca-copy-invite-once')?.addEventListener('click', async () => {
      if (!secret) return;
      try {
        await navigator.clipboard.writeText(secret);
        toast('已复制邀请码');
      } catch {
        inputEl?.select();
        toast('请长按输入框复制');
      }
    });
    s.querySelector('#ca-invite-once-done')?.addEventListener('click', () => openCloudAgenda());
  }, () => {
    secret = '';
    if (inputEl) inputEl.value = '';
    inputEl = null;
  });
}

/**
 * 渲染未绑定状态的引导/加入界面。
 */
function renderUnboundSheet() {
  openSheet(`
    <h3>☁️ 云端普通日程</h3>
    ${PRIVACY_NOTICE}
    <section class="card" style="margin:10px 0">
      <h4 style="margin:0 0 8px">方式一：创建家庭空间（第一台手机）</h4>
      <div class="field"><label for="ca-boot-code">一次性引导码</label>
        <input id="ca-boot-code" class="input" autocomplete="off" placeholder="输入一次性引导码"></div>
      <div class="field"><label for="ca-space-name">家庭云端空间名称</label>
        <input id="ca-space-name" class="input" maxlength="60" placeholder="例如：家有朝朝云端日程"></div>
      <div class="field"><label for="ca-boot-label">本机设备名称</label>
        <input id="ca-boot-label" class="input" maxlength="60" placeholder="例如：我的手机"></div>
      <button type="button" class="btn block" id="ca-boot-submit">绑定为首台管理员设备</button>
    </section>
    <section class="card" style="margin:10px 0">
      <h4 style="margin:0 0 8px">方式二：加入家庭空间（邀请码）</h4>
      <div class="field"><label for="ca-join-code">一次性设备邀请码</label>
        <input id="ca-join-code" class="input" autocomplete="off" placeholder="输入管理员生成的邀请码"></div>
      <div class="field"><label for="ca-join-label">本机设备名称</label>
        <input id="ca-join-label" class="input" maxlength="60" placeholder="例如：家人的手机"></div>
      <button type="button" class="btn secondary block" id="ca-join-submit">加入家庭空间</button>
    </section>
    <p class="bad small" id="ca-bind-err" role="alert" hidden></p>
    <button type="button" class="btn ghost block" id="ca-close">关闭</button>
  `, (s) => {
    s.dataset.kind = 'cloud-agenda';
    const generation = ++panelGeneration;
    const q = (sel) => /** @type {any} */ (s.querySelector(sel));
    const boot = q('#ca-boot-submit');
    const join = q('#ca-join-submit');
    const current = () => generation === panelGeneration && boot.isConnected && !s.hidden;
    const showErr = (msg) => {
      if (!current()) return;
      const el = q('#ca-bind-err');
      if (el) { el.textContent = msg; el.hidden = false; }
    };
    q('#ca-close').onclick = closeSheet;

    /** @param {string} path @param {Record<string,string>} body @param {string} label */
    async function bind(path, body, label) {
      if (!current()) return;
      if (binding) return showErr('正在绑定，请稍后再试');
      binding = boot.disabled = join.disabled = true;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const sameFamily = store.familyGuard();
        const base = apiBase();
        const canBind = () => current() && sameFamily() && base && apiBase() === base &&
          !getCloudAuth() && localStorage.getItem(CLOUD_AUTH_KEY) === null && !hasLocalPush();
        const run = async () => {
          if (!canBind()) return showErr('绑定状态已变化，请重新打开');
          const res = await postPublicCloud(path, body, controller.signal);
          if (!canBind()) return showErr('绑定状态已变化，请重新打开');
          if (!res.ok || !res.data?.token) return showErr(cloudErrorText(res.data?.code, res.status));
          const { spaceId, deviceId, role, token } = res.data;
          setCloudAuth({ spaceId, deviceId, role, label, token });
          resetCloudAgendaClientState();
          await syncCloudAgenda({ force: true }).catch(() => {});
          if (!current() || !sameFamily() || getCloudAuth()?.token !== token) return;
          toast(path === 'bootstrap' ? '已绑定为首台管理员设备' : '已加入家庭空间');
          openCloudAgenda();
        };
        // 同页立即互斥，跨页不排队消费另一个一次性码。旧浏览器仍在落盘前同步复查。
        if (navigator.locks) {
          await navigator.locks.request('babyrecord.cloudAgenda.bind', { ifAvailable: true },
            lock => lock ? run() : showErr('另一页正在绑定，请稍后再试'));
        } else await run();
      } catch {
        showErr('绑定未完成，请核对家庭和网络后重试');
      } finally {
        clearTimeout(timer);
        binding = boot.disabled = join.disabled = false;
      }
    }

    boot.onclick = async () => {
      const bootstrapCode = q('#ca-boot-code').value.trim();
      const spaceName = q('#ca-space-name').value.trim();
      const deviceLabel = q('#ca-boot-label').value.trim();
      if (!bootstrapCode || !spaceName || !deviceLabel) {
        showErr('请填写引导码、空间名称和本机设备名称');
        return;
      }
      return bind('bootstrap', { bootstrapCode, spaceName, deviceLabel }, deviceLabel);
    };

    join.onclick = async () => {
      const inviteCode = q('#ca-join-code').value.trim();
      const label = q('#ca-join-label').value.trim();
      if (!inviteCode || !label) {
        showErr('请填写设备邀请码和本机设备名称');
        return;
      }
      return bind('devices/join', { inviteCode, label }, label);
    };
  }, () => { panelGeneration++; });
}

/** @param {HTMLElement} card @param {CloudAgendaAuth} auth */
function mountPush(card, auth) {
  let revision = 0;
  let timer = 0;
  let busy = false;
  const refresh = async () => {
    if (busy || !card.isConnected) return;
    const current = ++revision;
    clearTimeout(timer);
    try {
      const state = await pushPanel(auth);
      if (!card.isConnected || revision !== current) return;
      const last = state.last && new Date(state.last).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
      card.innerHTML = `<div class="kv"><b>锁屏提醒</b><strong aria-live="polite">${esc(state.status)}</strong></div>
        <p class="small muted">仅用于云端普通日程（默认定时准点、全天早 8 点）。iPhone 锁屏没有操作按钮，点横幅进入应用处理。照护记录与相册不会走这里，本机系统闹钟照常保留。</p>
        ${state.detail ? `<p class="small">${esc(state.detail)}</p>` : ''}
        ${last ? `<p class="small muted">通知服务最近接收（北京时间）<br>${esc(last)}</p>` : ''}`;
      for (const action of state.actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = action.label;
        button.className = 'btn block' + (action.label === '停用提醒' ? ' danger' : '');
        if (action.checked !== undefined) {
          button.setAttribute('role', 'switch');
          button.setAttribute('aria-checked', String(action.checked));
          button.textContent += action.checked ? ' · 开' : ' · 关';
        }
        button.onclick = async () => {
          if (busy || revision !== current) return;
          busy = true;
          card.querySelectorAll('button').forEach(b => { b.disabled = true; });
          try {
            const message = await action.run();
            if (message && revision === current && card.isConnected) toast(message, 5500);
          } catch (error) {
            if (revision === current && card.isConnected)
              toast(error instanceof PushStopError ? error.message : '操作未完成，请核对通知权限和网络后再试', 5500);
          } finally {
            busy = false;
            // 可能已换成新面板。只让当前设备的在场卡片重查，不重绘整页或覆盖草稿。
            if (getCloudAuth()?.token === auth.token) window.dispatchEvent(new Event('cloud-push-changed'));
          }
        };
        card.appendChild(button);
      }
      if (state.until) timer = window.setTimeout(refresh, Math.max(0, state.until - Date.now()));
    } catch {
      if (revision === current) card.textContent = '锁屏提醒暂时无法核对，请重新打开';
    }
  };
  window.addEventListener('cloud-push-changed', refresh);
  window.addEventListener('online', refresh);
  void refresh();
  return () => {
    revision++;
    clearTimeout(timer);
    window.removeEventListener('cloud-push-changed', refresh);
    window.removeEventListener('online', refresh);
  };
}

/**
 * 渲染已绑定状态的管理面板并异步加载设备/授权/审计列表。
 * @param {CloudAgendaAuth} auth
 */
function renderBoundSheet(auth) {
  let unmountPush = () => {};
  const clientStatus = getCloudClientStatus();
  const outbox = getCloudOutbox(auth.spaceId).items;
  const cache = getCloudCache(auth.spaceId);
  const canManage = auth.role === 'admin' && isAdmin();
  const canAudit = auth.role === 'admin' || auth.role === 'editor';
  const canLocalEdit = canEditEvents() && (auth.role === 'admin' || auth.role === 'editor');
  const activeCachedEvents = Object.values(cache.events)
    .filter((e) => e.deletedAt == null && e.status === 'active')
    .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''));

  openSheet(`
    <h3>☁️ 云端普通日程</h3>
    ${PRIVACY_NOTICE}
    ${clientStatus.authRevoked ? `<div class="note small" role="alert" id="ca-revoked-banner"><b>此设备凭据已被撤销</b>，同步已暂停。请核对或断开本机凭据后重新加入。</div>` : ''}
    <section class="card" style="margin:10px 0">
      <div class="kv"><span>空间编号</span><span>${esc(auth.spaceId)}</span></div>
      <div class="kv"><span>本机设备</span><span>${esc(auth.label || auth.deviceId)}</span></div>
      <div class="kv"><span>云端权限</span><span><b>${esc(ROLE_LABELS[auth.role] || auth.role)}</b></span></div>
      <div class="kv"><span>同步进度</span><span>#${esc(String(cache.cursor))}</span></div>
      <div class="btn-row" style="margin-top:10px">
        <button type="button" class="btn" id="ca-sync-now">立即同步</button>
        <button type="button" class="btn danger" id="ca-disconnect">断开本机连接</button>
      </div>
    </section>

    ${canAudit && isAdmin() ? '<section class="card" id="ca-push">锁屏提醒 · 正在核对…</section>' : ''}
    <section class="card" id="ca-outbox-card" style="margin:10px 0">
      <h4 style="margin:0 0 8px">待同步或有冲突的操作（${esc(String(outbox.length))}）</h4>
      <div class="btn-row" style="margin-bottom:8px">
        ${outbox.length && canLocalEdit ? '<button type="button" class="btn secondary" id="ca-outbox-retry">重新同步</button>' : ''}
        <button type="button" class="btn ghost" id="ca-outbox-refresh">与云端核对</button>
      </div>
      ${outbox.length ? outbox.map((item) => `
        <div class="kv" style="flex-direction:column;align-items:flex-start;gap:4px;border-top:1px solid var(--line);padding:8px 0" data-ca-outbox="${esc(item.requestId)}">
          <div><b>${esc(outboxStatusLabel(item))}</b> · ${esc(outboxOpLabel(item.op))} · ${esc(String(item.payload?.title || item.eventId || item.requestId))}</div>
          <div class="small muted">
            ${item.payload?.date ? `${esc(String(item.payload.date))} ${esc(String(item.payload.time || '全天'))} · ` : ''}
            ${item.errorCode ? `原因：${esc(cloudErrorText(item.errorCode))} · ` : ''}
            ${item.currentVersion != null ? `服务端当前版本 v${esc(String(item.currentVersion))} · ` : ''}
            请求 ${esc(item.requestId.slice(0, 12))}
          </div>
          <div class="btn-row">
            ${canLocalEdit && item.status !== 'sync_conflict' ? `<button type="button" class="chip-btn" data-ca-retry-req="${esc(item.requestId)}">手动重试</button>` : ''}
            ${canLocalEdit ? `<button type="button" class="chip-btn" data-ca-drop-req="${esc(item.requestId)}">放弃此条</button>` : ''}
          </div>
        </div>
      `).join('') : '<p class="small muted" style="margin:0">所有操作已与云端核对一致。</p>'}
    </section>

    ${canManage ? `
    <section class="card" id="ca-devices-card" style="margin:10px 0">
      <h4 style="margin:0 0 8px">家庭设备管理</h4>
      <div class="row2" style="margin-bottom:8px">
        <select id="ca-invite-role" class="input" aria-label="受邀设备角色">
          <option value="editor">可编辑</option>
          <option value="viewer">仅查看</option>
          <option value="admin">管理员</option>
        </select>
        <button type="button" class="btn secondary" id="ca-invite-btn">生成邀请码</button>
      </div>
      <div id="ca-devices-list" class="small muted">加载中…</div>
    </section>

    <section class="card" id="ca-grants-card" style="margin:10px 0">
      <h4 style="margin:0 0 8px">云端智能体授权</h4>
      <h5>签发新授权</h5>
      <div class="field"><label for="ca-agent-name">智能体名称</label>
        <input id="ca-agent-name" class="input" maxlength="60" placeholder="例如：Gemini / GPT / 豆包" autocomplete="off"></div>
      <div id="ca-agent-scope">${permissionFields(DEFAULT_PERMISSIONS)}</div>
      <details style="margin-bottom:10px">
        <summary class="small">勾选额外共享的已有云端日程（可选）</summary>
        <div id="ca-grant-share-list" class="small" style="margin-top:6px">
          ${activeCachedEvents.length ? activeCachedEvents.map((e) =>
            `<label style="display:block;margin:4px 0"><input type="checkbox" data-ca-share-ev="${esc(e.id)}"> ${esc(e.date)} ${esc(e.time || '全天')} · ${esc(e.title)}</label>`
          ).join('') : '<span class="muted">暂无可共享的活跃云端日程</span>'}
        </div>
      </details>
      <button type="button" class="btn block" id="ca-grant-btn" style="margin-bottom:10px">签发智能体授权码（仅显示一次）</button>
      <h5>已授权智能体</h5>
      <div id="ca-grants-list" class="small muted">加载中…</div>
      <button type="button" class="btn ghost block" id="ca-grants-retry" hidden>重新加载授权列表</button>
    </section>
    ` : ''}

    ${canAudit ? `
    <section class="card" id="ca-audit-card" style="margin:10px 0">
      <h4 style="margin:0 0 8px">操作日志</h4>
      <div id="ca-audit-list" class="small muted">加载中…</div>
      <button type="button" class="btn ghost block" id="ca-audit-more" hidden>加载更早记录</button>
    </section>
    ` : ''}

    <button type="button" class="btn ghost block" id="ca-close">关闭</button>
  `, (s) => {
    s.dataset.kind = 'cloud-agenda';
    panelGeneration++;
    const panel = s.querySelector('#ca-outbox-card');
    if (s.querySelector('#ca-push')) unmountPush = mountPush(s.querySelector('#ca-push'), auth);
    const isOpen = () => panel.isConnected && s.dataset.kind === 'cloud-agenda' && !s.hidden;
    // confirmSheet() 会复用 #sheet 并在关闭时将 s.hidden 置为 true，不能用 !s.hidden 判断重开资格。
    const canReopen = () => isCloudAgendaEnabled() && !store.loadError && location.hash.includes('settings') && (s.hidden || s.dataset.kind === 'cloud-agenda');
    const q = (sel) => /** @type {any} */ (s.querySelector(sel));

    q('#ca-close').onclick = closeSheet;
    q('#ca-sync-now').onclick = async () => {
      const btn = q('#ca-sync-now');
      btn.disabled = true;
      try {
        const res = await syncCloudAgenda({ force: true });
        if (res.ok) {
          toast(res.rebuilt ? '已重建云端缓存' : `已同步${res.applied ? `（${res.applied} 条更新）` : ''}`);
        } else if (res.unauthorized) {
          toast('设备凭据已被撤销，同步已暂停', 4000);
        } else if (res.rebuildRequired) {
          toast('需重新核对云端日程，待同步的操作已保留', 4500);
        } else {
          toast('同步未完成，请检查网络或队列状态', 3500);
        }
      } catch {
        toast('同步失败，请稍后重试');
      }
      if (isOpen()) renderBoundSheet(auth);
    };

    q('#ca-disconnect').onclick = async () => {
      const ok = await confirmSheet('断开后这台设备需要重新加入家庭空间。云端和本机的记录都会保留。确定断开吗？', '断开连接', true);
      if (!ok) {
        if (canReopen()) openCloudAgenda();
        return;
      }
      try {
        if (getCloudAuth()?.token !== auth.token) throw Error();
        await beforeCloudDisconnect(auth);
        if (getCloudAuth()?.token !== auth.token) throw Error();
        clearCloudAuth();
      } catch (error) {
        toast(error instanceof PushStopError ? error.message : '未断开连接，请核对锁屏提醒状态后重试', 5500);
        if (canReopen()) openCloudAgenda();
        return;
      }
      resetCloudAgendaClientState();
      toast('已断开云端普通日程连接');
      if (canReopen()) openCloudAgenda();
    };

    q('#ca-outbox-retry')?.addEventListener('click', async () => {
      try {
        const res = await flushCloudOutbox({ force: true });
        await syncCloudAgenda({ force: true, flush: false }).catch(() => {});
        toast(res.conflicts ? `仍有 ${res.conflicts} 条同步冲突待处理` : res.ok ? '队列已重试完成' : '部分条目尚未同步');
      } catch { toast('重试失败，请稍后重试'); }
      if (isOpen()) renderBoundSheet(auth);
    });

    q('#ca-outbox-refresh').onclick = async () => {
      try {
        await syncCloudAgenda({ force: true, flush: false });
        toast('已刷新服务端数据');
      } catch { toast('刷新失败，请稍后重试'); }
      if (isOpen()) renderBoundSheet(auth);
    };

    s.querySelectorAll('[data-ca-retry-req]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const reqId = /** @type {HTMLElement} */ (btn).dataset.caRetryReq || '';
        if (!reqId) return;
        try {
          updateOutboxItem(auth.spaceId, reqId, { status: 'pending_sync', terminal: false, nextRetryAt: undefined });
          await flushCloudOutbox({ force: true });
          await syncCloudAgenda({ force: true, flush: false }).catch(() => {});
          toast('已触发手动重试');
        } catch { toast('重试失败，请稍后重试'); }
        if (isOpen()) renderBoundSheet(auth);
      });
    });

    s.querySelectorAll('[data-ca-drop-req]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!canEditEvents() || (auth.role !== 'admin' && auth.role !== 'editor')) {
          toast('当前设备或身份为只读，无法修改队列');
          return;
        }
        const reqId = /** @type {HTMLElement} */ (btn).dataset.caDropReq || '';
        if (!reqId) return;
        const ok = await confirmSheet('放弃此条本地待同步/冲突操作？云端已有记录不会被更改。', '放弃此条', true);
        if (ok && canEditEvents() && (auth.role === 'admin' || auth.role === 'editor')) {
          try { removeOutboxItem(auth.spaceId, reqId); toast('已放弃该条队列操作'); }
          catch { toast('操作失败，请重试'); }
        }
        if (canReopen()) openCloudAgenda();
      });
    });

    if (canManage) {
      q('#ca-invite-btn').onclick = async () => {
        const role = q('#ca-invite-role').value;
        const btn = q('#ca-invite-btn');
        btn.disabled = true;
        try {
          const res = await requestCloudAgenda('devices/invite', { method: 'POST', body: { role } });
          if (!isOpen()) return;
          if (!res.ok || !res.data?.inviteCode) {
            toast(cloudErrorText(res.data?.code, res.status), 4000);
            btn.disabled = false;
            return;
          }
          showOneTimeInviteCode(res.data.inviteCode, res.data.role, res.data.expiresAt);
        } catch {
          if (!isOpen()) return;
          toast('生成邀请码失败，请检查网络');
          btn.disabled = false;
        }
      };

      const readNewPermissions = bindPermissionFields(q('#ca-agent-scope'));
      q('#ca-grant-btn').onclick = async () => {
        if (!isAdmin() || getCloudAuth()?.token !== auth.token) return;
        const agentName = q('#ca-agent-name').value.trim();
        const permissions = readNewPermissions();
        if (!permissions) return;
        if (!agentName) { toast('请填写智能体名称'); return; }
        const sharedEventIds = [...s.querySelectorAll('[data-ca-share-ev]:checked')]
          .map((el) => /** @type {HTMLElement} */ (el).dataset.caShareEv || '')
          .filter(Boolean);
        const btn = q('#ca-grant-btn');
        btn.disabled = true;
        try {
          const res = await requestCloudAgenda('grants', {
            method: 'POST',
            body: { agentName, permissions, sharedEventIds },
          });
          if (!isOpen()) return;
          if (!res.ok || !res.data?.token) {
            toast(cloudErrorText(res.data?.code, res.status), 4000);
            btn.disabled = false;
            return;
          }
          showOneTimeGrantToken(agentName, res.data.token, res.data.permissions ?? permissions);
        } catch {
          if (!isOpen()) return;
          toast('签发授权失败，请检查网络');
          btn.disabled = false;
        }
      };

      // 异步加载设备列表（绝不渲染 token_hash）
      requestCloudAgenda('devices', { method: 'GET' }).then((res) => {
        if (!isOpen()) return;
        const box = q('#ca-devices-list');
        if (!box) return;
        if (!res.ok || !Array.isArray(res.data?.devices)) {
          box.textContent = cloudErrorText(res.data?.code, res.status);
          return;
        }
        const devices = res.data.devices;
        box.innerHTML = devices.map((d) => {
          const active = d.status === 'active';
          const isSelf = d.deviceId === auth.deviceId;
          return `<div class="kv" style="border-top:1px solid var(--line);padding:6px 0;gap:8px" data-ca-device="${esc(d.deviceId)}">
            <div><b>${esc(d.label)}</b>${isSelf ? '（本机）' : ''}<br><span class="muted">${esc(ROLE_LABELS[d.role] || d.role)} · ${active ? '活跃' : '已撤销'} · ${esc(d.deviceId)}</span></div>
            ${active && !isSelf ? `<button type="button" class="chip-btn" data-ca-revoke-device="${esc(d.deviceId)}">撤销</button>` : ''}
          </div>`;
        }).join('') || '暂无设备';
        box.querySelectorAll('[data-ca-revoke-device]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const deviceId = /** @type {HTMLElement} */ (btn).dataset.caRevokeDevice || '';
            const ok = await confirmSheet('撤销该设备后，它持有的令牌将立即失效。确定撤销吗？', '撤销设备', true);
            if (!ok) { if (canReopen()) openCloudAgenda(); return; }
            try {
              const r = await requestCloudAgenda(`devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', body: {} });
              toast(r.ok ? '设备已撤销' : cloudErrorText(r.data?.code, r.status), 3500);
            } catch { toast('撤销失败，请检查网络'); }
            if (canReopen()) openCloudAgenda();
          });
        });
      }).catch(() => {
        if (isOpen() && q('#ca-devices-list')) q('#ca-devices-list').textContent = '加载失败，请检查网络';
      });

      // 只保留正在编辑的草稿及其原基准，列表刷新不能把旧草稿套到新权限上。
      const drafts = new Map();
      const conflicts = new Set();
      let grantRequest = 0;
      const retryGrants = q('#ca-grants-retry');
      const setSaving = (row, saving) => {
        row.querySelectorAll('[data-ca-edit-grant], [data-ca-save-grant], fieldset').forEach(el => {
          el.disabled = saving;
        });
      };
      const loadGrants = async () => {
        const current = ++grantRequest;
        retryGrants.hidden = true;
        const box = q('#ca-grants-list');
        const res = await requestCloudAgenda('grants', { method: 'GET' }).catch(() => null);
        if (!isOpen() || current !== grantRequest) return;
        if (!res?.ok || !Array.isArray(res.data?.grants)) {
          retryGrants.hidden = false;
          const message = res ? cloudErrorText(res.data?.code, res.status) : '加载失败，请检查网络';
          if (box.querySelector('[data-ca-grant]')) toast('授权列表未刷新，' + message, 4000);
          else box.textContent = message;
          return;
        }
        const grants = res.data.grants;
        const byId = new Map();
        box.innerHTML = grants.length ? grants.map((g) => {
          const active = g.status === 'active';
          const p = g.permissions ?? { read: true, create: g.canWrite, update: g.canWrite, delete: false };
          const draft = drafts.get(g.grantId) ?? {
            expected: p, selected: { ...p }, expanded: conflicts.has(g.grantId), saving: false,
          };
          byId.set(g.grantId, draft);
          return `<div class="ca-grant" data-ca-grant="${esc(g.grantId)}">
            <div><b>${esc(g.agentName)}</b> · ${active ? '有效' : '已撤销'}</div>
            <span class="ca-permission-badge">${permissionText(p)}</span>
            <div>编号 ${esc(String(g.grantId).slice(0, 12))} · 事件 ${esc(String(g.eventCount ?? 0))}/${esc(String(g.maxEvents ?? 64))} · 写入 ${esc(String(g.writeCount ?? 0))}/${esc(String(g.maxWrites ?? 250))}</div>
            ${active ? `<div class="btn-row">
              <button type="button" class="chip-btn" data-ca-edit-grant aria-expanded="${draft.expanded}">${draft.expanded ? '收起' : '调整权限'}</button>
              <button type="button" class="chip-btn" data-ca-revoke-grant="${esc(g.grantId)}">撤销</button>
            </div>
            <div data-ca-editor ${draft.expanded ? '' : 'hidden'}>
              ${permissionFields(draft.selected)}
              <button type="button" class="btn block" data-ca-save-grant>保存权限</button>
            </div>` : ''}
          </div>`;
        }).join('') : '暂无智能体授权';
        box.querySelectorAll('[data-ca-edit-grant]').forEach((toggle) => {
          const row = toggle.closest('[data-ca-grant]');
          const id = row.dataset.caGrant;
          const draft = byId.get(id);
          const editor = row.querySelector('[data-ca-editor]');
          const save = editor.querySelector('[data-ca-save-grant]');
          const readPermissions = bindPermissionFields(editor, draft.expected.delete);
          setSaving(row, draft.saving);
          editor.onchange = (event) => {
            draft.selected[event.target.dataset.caPermission] = event.target.checked;
            drafts.set(id, draft);
          };
          toggle.onclick = () => {
            editor.hidden = !editor.hidden;
            draft.expanded = !editor.hidden;
            drafts.set(id, draft);
            toggle.setAttribute('aria-expanded', String(!editor.hidden));
            toggle.textContent = editor.hidden ? '调整权限' : '收起';
          };
          save.onclick = async () => {
            if (draft.saving || !isAdmin() || getCloudAuth()?.token !== auth.token) return;
            const permissions = readPermissions();
            if (!permissions) return;
            drafts.set(id, draft);
            draft.saving = true;
            setSaving(row, true);
            try {
              const r = await requestCloudAgenda(`grants/${encodeURIComponent(id)}/permissions`, {
                method: 'POST', body: { permissions, expectedPermissions: draft.expected },
              });
              if (!isOpen()) return;
              if (!r.ok && r.status !== 409) { toast(cloudErrorText(r.data?.code, r.status), 4000); return; }
              drafts.delete(id);
              if (r.status === 409) conflicts.add(id);
              else toast('权限已保存，原授权码和连接继续有效');
              await Promise.all([loadGrants(), loadAudit()]);
            } catch {
              if (isOpen()) toast('保存失败，请检查网络');
            } finally {
              draft.saving = false;
              // 等待 POST 时其他授权的刷新可能已替换了本行。
              if (drafts.get(id) === draft) {
                const currentRow = [...box.querySelectorAll('[data-ca-grant]')].find(el => el.dataset.caGrant === id);
                if (currentRow) setSaving(currentRow, false);
              }
            }
          };
        });
        box.querySelectorAll('[data-ca-revoke-grant]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const grantId = /** @type {HTMLElement} */ (btn).dataset.caRevokeGrant || '';
            const ok = await confirmSheet('撤销该智能体授权后，旧授权码和该智能体的连接将立即失效；不会影响其他智能体，已创建的日程会保留。', '撤销授权', true);
            if (!ok) { if (canReopen()) openCloudAgenda(); return; }
            try {
              const r = await requestCloudAgenda(`grants/${encodeURIComponent(grantId)}/revoke`, { method: 'POST', body: {} });
              toast(r.ok ? '授权已撤销，已建日程已保留' : cloudErrorText(r.data?.code, r.status), 3500);
            } catch { toast('撤销失败，请检查网络'); }
            if (canReopen()) openCloudAgenda();
          });
        });
        if (conflicts.size) {
          conflicts.clear();
          toast(PERMISSIONS_CONFLICT, 5000);
        }
      };
      retryGrants.onclick = loadGrants;
      loadGrants();
    }

    let auditRequest = 0;
    function loadAudit(cursor = '') {
      const current = ++auditRequest;
      const more = q('#ca-audit-more');
      more.disabled = true;
      const path = 'audit?limit=30' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      return requestCloudAgenda(path, { method: 'GET' }).then((res) => {
        if (!isOpen() || current !== auditRequest) return;
        const box = q('#ca-audit-list');
        if (!box) return;
        if (!res.ok || !Array.isArray(res.data?.items)) {
          if (box.querySelector('[data-ca-audit]')) toast(cloudErrorText(res.data?.code, res.status), 4000);
          else box.textContent = cloudErrorText(res.data?.code, res.status);
          return;
        }
        const { items, nextCursor } = res.data;
        const page = document.createElement('div');
        page.innerHTML = items.length ? items.map((item) => {
          const canUndo = canManage && UNDOABLE_ACTIONS.has(item.action);
          const beforeTitle = item.before?.title ? ` · 原「${esc(String(item.before.title))}」` : '';
          return `<div class="kv" style="border-top:1px solid var(--line);padding:6px 0;gap:8px" data-ca-audit="${esc(item.auditId)}">
            <div><b>${esc(ACTION_LABELS[item.action] || item.action)}</b>${beforeTitle}<br>
              <span class="muted">${esc(fmtTs(item.createdAt))} · ${esc(String(item.actorType))}:${esc(String(item.actorId).slice(0, 12))}</span></div>
            ${canUndo ? `<button type="button" class="chip-btn" data-ca-undo="${esc(item.auditId)}">撤销</button>` : ''}
          </div>`;
        }).join('') : '暂无操作日志';
        if (cursor) box.append(page);
        else box.replaceChildren(page);
        more.hidden = !nextCursor;
        more.onclick = () => { if (!more.disabled && nextCursor) loadAudit(nextCursor); };
        page.querySelectorAll('[data-ca-undo]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const auditId = /** @type {HTMLElement} */ (btn).dataset.caUndo || '';
            // confirmSheet 同步替换并清理原面板，必须在替换之后记录代次。
            const decision = confirmSheet('按版本核验撤销本次操作？若目标日程此后已被修改，将拒绝覆盖。', '确认撤销', true);
            const generation = panelGeneration;
            const currentUndo = () => generation === panelGeneration && canReopen() && getCloudAuth()?.token === auth.token;
            const ok = await decision;
            if (!currentUndo()) return;
            if (!ok) { openCloudAgenda(); return; }
            try {
              const r = await requestCloudAgenda(`audit/${encodeURIComponent(auditId)}/undo`, {
                method: 'POST',
                body: { requestId: newCloudRequestId() },
              });
              if (!currentUndo()) return;
              if (r.ok && (r.data?.status === 'applied' || r.data?.status === 'undone')) {
                await syncCloudAgenda({ force: true, flush: false }).catch(() => {});
                if (!currentUndo()) return;
                toast('已撤销该操作');
              } else {
                toast(cloudErrorText(r.data?.code, r.status), 4000);
              }
            } catch {
              if (!currentUndo()) return;
              toast('撤销失败，请检查网络');
            }
            if (currentUndo()) openCloudAgenda();
          });
        });
      }).catch(() => {
        if (!isOpen() || current !== auditRequest) return;
        if (q('[data-ca-audit]')) toast('加载失败，请检查网络');
        else q('#ca-audit-list').textContent = '加载失败，请检查网络';
      }).finally(() => {
        if (isOpen() && current === auditRequest) more.disabled = false;
      });
    }
    if (canAudit) loadAudit();
  }, () => { unmountPush(); panelGeneration++; });
}

/**
 * 打开云端普通日程（方案 C）管理面板。
 */
export function openCloudAgenda() {
  if (!isCloudAgendaEnabled()) {
    toast('云端普通日程功能未开启');
    return;
  }
  if (store.loadError) {
    toast('本机数据处于保护状态，暂不可操作');
    return;
  }
  const auth = getCloudAuth();
  if (!auth) {
    renderUnboundSheet();
    return;
  }
  renderBoundSheet(auth);
}
