import { initAgents } from './agent-owner.js';
// 入口：路由、渲染、提醒检查、Service Worker
import { store } from './store.js';
import { $$, closeSheet, toast } from './ui.js';
import { getMergedEvent, isCloudEvent } from './agenda-merged.js';
import { renderHome, openEventDetail, selectDate } from './views/home.js';
import { renderSettings } from './views/settings.js';
import { openHelpSheet } from './views/help.js';
import { renderAlbum, updateAlbum } from './views/album.js';
import { renderGrowth } from './views/growth.js';
import { renderCare } from './views/care.js';
import { showAlarm, closeAlarm, checkDueAlarms, alarmShowing } from './views/alarm.js';
import { unlockAudio } from './sound.js';
import { initSync, syncAvailable, takePendingPairKey } from './sync.js';
import { isCloudAgendaEnabled, syncCloudAgenda } from './cloud-agenda-client.js';
import { listenForPushConfirmation, listenForReminderClick } from './cloud-push.js';
import { openPairSheet } from './views/settings.js';
import { applyInviteFromParams, hasRole, openRolePicker, roleLabel } from './roles.js';

import { createShortcutName } from './shortcuts.js';
import { listenForAlarmCallbacks } from './alarm-callback.js';
import { applyAlarmCallback, confirmAlarmBatch } from './views/actions.js';
import { alarmBatchShortcutName } from './alarm-batch.js';

const view = document.getElementById('view');
const routes = { home: renderHome, care: renderCare, album: renderAlbum, growth: renderGrowth, settings: renderSettings };

// 邀请链接 #/join?role=…：模块加载时取出参数并立刻从地址栏去掉（不含同步密钥）
let pendingJoinParams = null;
try {
  const raw = location.hash || '';
  const m = /^#\/?join\?(.*)/.exec(raw);
  if (m) {
    pendingJoinParams = new URLSearchParams(m[1]);
    history.replaceState(null, '', location.pathname + location.search + '#/settings');
  }
} catch { /* ignore */ }

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [path, qs] = h.split('?');
  return { path: path || 'home', params: new URLSearchParams(qs || '') };
}

async function consumePendingJoin() {
  if (!pendingJoinParams) return false;
  const params = pendingJoinParams;
  pendingJoinParams = null;
  try {
    const { role, soft } = await applyInviteFromParams(params);
    toast(soft
      ? `已加入为「${role}」（请向爸妈另行配置同步密钥；邀请不含密钥）`
      : `已加入为「${roleLabel(role)}」`, 4000);
  } catch (e) {
    toast(e.message || '邀请无效', 4500);
  }
  return true;
}

function render() {
  if (store.loadError) {
    view.setAttribute('role', 'alert');
    view.textContent = store.loadError;
    return;
  }
  const { path, params } = parseHash();
  if (path === 'join') {
    // 晚到的 hash（例如站内再点邀请）：记下并清地址栏，异步应用后重绘设置
    pendingJoinParams = params;
    try { history.replaceState(null, '', location.pathname + location.search + '#/settings'); } catch { /* ignore */ }
    consumePendingJoin().then(() => { renderSettings(view); setTab('settings'); });
    return;
  }
  if (path === 'alarm') {
    const rid = params.get('rid'), e = params.get('e');
    if (!routes.home.rendered) { renderHome(view); routes.home.rendered = true; setTab('home'); }
    if (rid && e) showAlarm({ rid, eventId: e });
    return;
  }
  if (path === 'help') {
    history.replaceState(null, '', '#/settings');
    renderSettings(view);
    routes.home.rendered = false;
    setTab('settings');
    openHelpSheet(params.get('section'), view.querySelector('#openSettingsHelp'));
    return;
  }
  const fn = routes[path] || renderHome;
  fn(view);
  routes.home.rendered = fn === renderHome;
  setTab(routes[path] ? path : 'home');
}
function setTab(name) { $$('#tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === name)); }

window.addEventListener('hashchange', () => { closeSheet(); render(); window.scrollTo(0, 0); });
window.addEventListener('rerender', () => {
  if (store.loadError) return;
  if (parseHash().path === 'home' || parseHash().path === 'alarm') renderHome(view);
});
window.addEventListener('select-date', (e) => {
  if (store.loadError) return;
  selectDate(e.detail);
  if (parseHash().path === 'home') renderHome(view);
});
store.subscribe((_, reason) => {
  if (reason === 'isolate' || store.loadError) {
    closeSheet();
    if (alarmShowing()) closeAlarm();
    if (store.loadError) { render(); return; }
  }
  const p = parseHash().path;
  if (p === 'album') { updateAlbum(view); return; }
  if (p === 'home' || p === 'alarm' || p === 'care' || p === 'growth' || p === 'settings') render();
});

// iOS：首次触摸时解锁声音
document.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });

// 每 5 秒检查是否到了提醒时间（App 打开时弹出全屏闹钟）
setInterval(checkDueAlarms, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { checkDueAlarms(); render(); } });

// 跨天时刷新“今天/明天”
let lastDay = new Date().getDate();
// v1.10.1：定时到次日 0 点重算（天数/月龄），再加每分钟兜底
function scheduleMidnight() {
  const n = new Date(); const next = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1, 0, 0, 1);
  setTimeout(() => { lastDay = new Date().getDate(); render(); scheduleMidnight(); }, next - n);
}
scheduleMidnight();
setInterval(() => { if (new Date().getDate() !== lastDay) { lastDay = new Date().getDate(); render(); } }, 60000);

if ('serviceWorker' in navigator) {
  listenForPushConfirmation(toast);
  // SW 已收到确认。只在本页保留最新一次点击，换弹层或闹钟未退出时继续等。
  const overlays = [document.getElementById('sheet'), document.getElementById('alarm')];
  const blocked = () => overlays.some(el => !el.hidden);
  let pendingClick;
  const observer = new MutationObserver(() => {
    if (!pendingClick || blocked()) return;
    observer.disconnect();
    const resume = pendingClick;
    pendingClick = null;
    resume();
  });
  function deferClick(resume) {
    if (!blocked()) return false;
    pendingClick = resume;
    for (const el of overlays) observer.observe(el, { attributeFilter: ['hidden'] });
    toast('请先处理当前页面，关闭后会继续查看提醒。', 4500);
    return true;
  }
  listenForReminderClick((id, revision, spaceId) => {
    history.replaceState(null, '', '#/home');
    render();
    window.scrollTo(0, 0);
    const event = id && getMergedEvent(id);
    if (isCloudEvent(event) && event._spaceId === spaceId && event.revision === revision &&
        !event.done && !event.cancelled && !event._preview && !event._syncState) openEventDetail(event);
    else toast('暂时找不到这条提醒，可能已处理，请在首页核对。', 4500);
  }, deferClick);
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
    .catch((e) => console.warn('SW 注册失败', e));
}

function initCloudAgenda() {
  if (!isCloudAgendaEnabled() || store.loadError) return;
  try {
    window.addEventListener('cloud-agenda-changed', () => {
      if (store.loadError) return;
      const p = parseHash().path;
      if (p === 'home' || p === 'alarm' || p === 'care') render();
    });
    const safeSync = () => {
      if (store.loadError || !isCloudAgendaEnabled()) return;
      syncCloudAgenda().catch(() => {});
    };
    window.addEventListener('online', safeSync);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) safeSync(); });
    setInterval(() => { if (!document.hidden) safeSync(); }, 120_000);
    safeSync();
  } catch { /* 云端日程故障与原家庭同步严格隔离 */ }
}

initSync(); // 仅当 config.js 配置了 syncApi 时启用
initCloudAgenda(); // 仅当 config.js 显式开启 cloudAgendaEnabled 时启用
if (!store.loadError) initAgents();
if (!store.loadError) listenForAlarmCallbacks((attempt, safeOutput) => {
  if (attempt.batch) {
    if (attempt.name !== alarmBatchShortcutName()) return;
    if (!safeOutput) { toast('未收到替换成功回执，请核对提醒事项'); return; }
    try {
      if (!confirmAlarmBatch(attempt.batch)) { toast('日程已有变化，请核对当前闹钟'); return; }
    } catch { toast('本机保存失败，请检查存储空间后重试'); return; }
    if (document.querySelector('#sheet')?.dataset.kind === 'alarmbatch') closeSheet();
    toast('对应闹钟已替换');
    return;
  }
  if (attempt.name !== createShortcutName()) return;
  if (attempt.test) {
    toast(safeOutput ? '测试回传成功，已启用自动确认' : '已收到测试回传，请按帮助设置快捷指令输出', 4500);
    if (parseHash().path === 'settings') render();
  } else if (!safeOutput) {
    toast('请核对这次提醒，并按帮助调整快捷指令输出', 4500);
  } else {
    try { if (applyAlarmCallback(attempt)) toast('闹钟已设置'); }
    catch { toast('本机保存失败，请检查存储空间后重试'); }
  }
});

// 先消化邀请，再首屏渲染，避免与「选身份」引导抢弹层
const bootedWithJoin = !!pendingJoinParams;
if (store.loadError) render();
else consumePendingJoin().then((joined) => {
  if (joined) {
    renderSettings(view);
    setTab('settings');
  } else {
    render();
  }
  setTimeout(checkDueAlarms, 800);
  const pairKey = takePendingPairKey();
  if (pairKey && syncAvailable()) openPairSheet(pairKey);
  if (!pairKey && !hasRole() && !bootedWithJoin && !joined) {
    setTimeout(() => openRolePicker(), 400);
  }
});
