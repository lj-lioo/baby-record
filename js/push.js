// 临时通道已停用。旧模块仍可导入原接口，但不读覆盖地址、不登记、不上传。
import { store } from './store.js';
import { assertEditable } from './role-policy.js';

export function deviceId() { return localStorage.getItem('babyrecord.device') || ''; }
export function apiBase() { return ''; }
export const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const appBaseUrl = () => new URL('./', location.href).href;

// 只查本应用的注册，避免父路径上的其他应用被当成本机旧订阅。
export async function getSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  if (reg?.scope !== appBaseUrl()) return null;
  return reg.pushManager.getSubscription();
}

export async function pushStatus() {
  const s = { supported: pushSupported(), standalone: isStandalone(), ios: isIOS(), permission: 'Notification' in window ? Notification.permission : 'unsupported', subscribed: false, server: null, api: '' };
  try { s.subscribed = !!(await getSubscription()); } catch { /* 无法读取时不推断订阅状态 */ }
  return s;
}

// 仅供后续迁移页在用户主动操作时调用。只退用户刚确认的那份，防止误退另一标签新建的订阅。
export async function disableLegacySubscription(expected) {
  assertEditable(store.state);
  if (!expected?.endpoint || !window.confirm('停用本机旧提醒订阅？本机闹钟和苹果提醒事项不受影响。')) return false;
  const current = await getSubscription();
  assertEditable(store.state);
  if (current?.endpoint !== expected.endpoint) return false;
  return current.unsubscribe();
}

function disabled() {
  assertEditable(store.state);
  throw new Error('旧的临时提醒通道已停用');
}

export async function enablePush() { disabled(); }
export async function disablePush() { disabled(); }
export async function sendTestPush(delaySec = 0) { disabled(); }
export async function syncReminders(immediate = false) { return false; }
export async function refreshOnLaunch() { return false; }
