// 数据层：元数据保存在本机 localStorage，缩略图在 IndexedDB，无需登录。
import { assertEditable, canUploadAlbum, ELDER_ROLES, isValidRole } from './role-policy.js';
import { fillWindow } from './windows.js';
import { readThumb, writeThumb, hasStoredThumb, deleteThumb, setAlbumScope } from './thumbs.js';
import { activeSleep, doseKey, eventDoseKey, faceProgress, normalizeCare } from './care.js';
import { bathPlan, finishBath, isBath, nextBathId, reopenBath, withBathPlan } from './bath.js';
import { danger } from './agent-channel.js';
import { toLocalInput, todayStr } from './dates.js';
import { EVENT_PREFIX, PHOTO_PREFIX, GROWTH_PREFIX, MEDS_PREFIX, CARE_PREFIX } from './sync-core.js';
const KEY = 'babyrecord.v1';
const SYNC = 'babyrecord.sync';
const prefixes = { events: EVENT_PREFIX, photos: PHOTO_PREFIX, growth: GROWTH_PREFIX, meds: MEDS_PREFIX };
const collections = [...Object.keys(prefixes), 'care', 'snoozes'];
const SCHEMA_VERSION = 1;
export const CATEGORY_KEYS = ['vaccine', 'paidvax', 'checkup', 'other'];

function defaults() {
  return {
    version: SCHEMA_VERSION,
    events: [],          // 日程：疫苗 / 体检 / 其他重要事项
    photos: [],          // v1.8.0 相册元数据（原图密文在照片服务 / 本机缓存）
    growth: [],          // v1.9.0 生长记录（身高/体重/头围）
    meds: [],            // v1.12.0 用药记录（按时段）
    care: [],            // 喂养、排便、实际用药和睡眠；包含同步删除标记
    snoozes: [],         // 稍后提醒记录 {id, eventId, fireAt, label}
    fired: {},           // 已响铃/已确认的提醒 id -> 时间戳
    settings: {
      babyName: '',
      babyBirthday: '', // 宝宝生日 YYYY-MM-DD（用于一键生成疫苗计划）
      babyBirthTime: '', // 出生时刻 HH:mm，可留空
      babySex: '', // 同龄生长参考所用的性别，可留空
      shortcutName: '宝宝闹钟',
      pushApi: '',       // 仅兼容旧备份，已停用，不能用作请求地址
      videoMaxMB: 200,   // v1.10.0 单个视频大小上限（本机设置）
      videoCacheMB: 500, // v1.10.0 本机视频缓存上限
      photoApi: '',      // v1.8.0 极空间照片服务地址（本机设置，不同步；如 http://192.168.1.8:8789）
      sound: true,
      profileUpdatedAt: 0, // 宝宝资料的修改时间（云同步用）
      memberRole: '',      // v1.13.0 本机亲友身份：爸爸/妈妈/爷爷/奶奶/姥姥/姥爷（不入云同步 profile）
    },
  };
}

let loadStatus = 'empty';
let loadError = '本机数据读取失败，已暂停保存和同步。请勿清空数据，恢复后重新打开。';
let storage, lastRaw, lastWrite;
let state = load();
const scopeOf = data => data._local?.scope || '';
setAlbumScope(scopeOf(state));
const listeners = new Set();

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 旧版可以没有后来新增的集合。但已有同步确认的整类数据丢失时，不能把缺项补成空数组再推送删除。
function missingSyncedList(data) {
  const missing = Object.keys(prefixes).filter(key => !(key in data));
  if (!missing.length) return false;
  const { acked = {}, dels = {} } = readSync();
  return Object.keys(acked).some(id => acked[id] !== dels[id] && missing.some(key => id.startsWith(prefixes[key])));
}

function validStorage(data, backup = false) {
  if (!isObject(data)) return false;
  const lists = collections;
  if (!('settings' in data) && !lists.some(key => key in data)) return false;
  if (['settings', 'fired'].some(key => key in data && !isObject(data[key]))) return false;
  for (const key of lists) {
    if (!(key in data)) continue;
    const list = data[key];
    if (!Array.isArray(list) || !list.every(isObject)) return false;
    // normalize* 会给缺失的编号生成新值，原编号在同步时就会被误判为删除。
    if (key !== 'snoozes' && list.some(item => typeof item.id !== 'string' || !item.id.trim())) return false;
  }
  if (data.care?.some(record => !normalizeCare(record))) return false;
  return backup || !missingSyncedList(data);
}

function readSync() {
  const m = JSON.parse(storage.getItem(SYNC) ?? '{}');
  if (!isObject(m) || ['acked', 'dels'].some(k => k in m && !isObject(m[k]))) throw Error(loadError);
  return m;
}

function fromDisk(raw) {
  if (raw == null && !missingSyncedList({})) return defaults();
  const data = JSON.parse(raw);
  if (!validStorage(data)) throw Error(loadError);
  return migrate(data);
}

function load() {
  try {
    storage = localStorage;
    lastRaw = storage.getItem(KEY);
    const next = fromDisk(lastRaw);
    if ((next._local?.scope || '') !== (readSync().localScope || '')) throw Error(loadError);
    if (lastRaw != null) loadStatus = 'ready';
    return next;
  } catch { /* 原始内容和解析异常可能包含家庭数据，不写入日志。 */ }
  loadStatus = 'protected';
  console.warn(loadError);
  return defaults();
}

function assertReadable() {
  if (loadStatus === 'protected') throw new Error(loadError);
}

function migrate(data) {
  const d = defaults();
  const out = { ...d, ...data, settings: { ...d.settings, ...(data.settings || {}) } };
  // 注意：这里在模块加载时（state 还没赋值）就会运行，只能用传进来的 data，不能访问 state
  const bday = out.settings.babyBirthday;
  out.settings.babyBirthTime = bday ? validHm(out.settings.babyBirthTime) : '';
  out.settings.babySex = validBabySex(out.settings.babySex);
  out.events = (out.events || []).map((e) => normalizeEvent(fillWindow(e, bday)));
  out.photos = (out.photos || []).map(normalizePhoto);
  out.growth = (out.growth || []).map(normalizeGrowth);
  out.meds = (out.meds || []).map(normalizeMed);
  out.care = Array.isArray(out.care) ? [...mergeCare([], out.care).values()] : [];
  out.version = SCHEMA_VERSION;
  return out;
}

// 旧版本（v1.4.x 及更早）不认识「自费疫苗」，会把云端同步来的 paidvax 事项存成 other；
// 这里按 scheduleId（paid: 开头）自动改回来。（CATEGORY_KEYS 定义在文件开头：load() 在模块加载时就会用到）
export function normCategory(e) {
  if (CATEGORY_KEYS.includes(e.category) && e.category !== 'other') return e.category;
  if (String(e.scheduleId || '').startsWith('paid:')) return 'paidvax';
  if (e.category == null && (isBath(e) || eventDoseKey(e))) return 'other';
  return e.category === 'other' ? 'other' : 'unknown';
}

// 洗澡和用药有独立的完成规则。其余敏感标题仅限制共享，不推断为某个剂次。
function specialTypeOf(e) {
  if (isBath(e)) return 'bath';
  const dose = eventDoseKey(e);
  if (dose) return dose;
  if (e.bathDue || 'specialType' in e || 'kind' in e || 'type' in e ||
      danger.test(String(e.title || '').normalize('NFKC').replace(/\s/g, ''))) return 'protected';
}

// 兼容没有新字段的旧客户端和备份。只在同一家庭的同一编号上沿用已有保护。
function keepEventType(e, old) {
  if (!old) return e;
  const specialType = old.specialType || ((old.category !== 'other' || old.scheduleId) &&
    e.category === 'other' ? 'protected' : undefined);
  if (!specialType) return e;
  if (specialType === 'bath' && old.bathDue && !e.bathDue) {
    return { ...e, specialType, bathDue: e.done ? old.bathDue : e.date };
  }
  return { ...e, specialType };
}

export function normalizeEvent(e) {
  const title = (e.title || '').trim() || '未命名事项';
  const specialType = specialTypeOf({ ...e, title });
  return {
    id: e.id || uid(),
    date: e.date,
    time: e.time || '',
    title,
    category: normCategory(e),
    ...(specialType ? { specialType } : {}),
    ...(e.cancelled === true || e.canceled === true || e.deleted === true ? { cancelled: true } : {}),
    note: e.note || '',
    done: !!e.done,
    ...(e.done && Number.isSafeInteger(e.completedAt) && e.completedAt > 0 ? { completedAt: e.completedAt } : {}),
    ...(specialType === 'bath' && validYmd(e.bathDue) ? { bathDue: e.bathDue } : {}),
    reminders: Array.isArray(e.reminders) ? e.reminders : [],
    alarmAdded: !!e.alarmAdded,     // 是否已通过快捷指令设为 iPhone 闹钟提醒（避免重复添加）
    alarmSig: e.alarmSig || '',     // 设置时的提醒时间签名；之后改了时间会提示重新设置
    alarmTagged: !!e.alarmTagged,   // v1.7.1：闹钟是带事项标记 <宝宝#id> 建的（可用「宝宝闹钟删除」自动删除）；旧闹钟没有标记
    scheduleId: e.scheduleId || '', // 由「一键生成疫苗计划」生成的剂次编号（如 nip:hepb-2），用于去重
    // v1.6.0：接种/体检窗口（YYYY-MM-DD，可为空）。date/time 是「计划日期/时间」，提醒和闹钟都按它。
    earliest: validYmd(e.earliest),
    latest: validYmd(e.latest),
    windowNote: e.windowNote || '',
    createdAt: e.createdAt || Date.now(),
    updatedAt: e.updatedAt || Date.now(),
  };
}

// v1.8.0 相册元数据（不含原图像素；缩略图可放 thumbData 小 JPEG data URL）
export function normalizePhoto(p) {
  return {
    id: p.id || uid(),
    takenAt: Number(p.takenAt) || Number(p.uploadedAt) || Date.now(),
    uploadedAt: Number(p.uploadedAt) || Date.now(),
    note: (p.note || '').trim(),
    mime: p.mime || 'image/jpeg',
    size: Number(p.size) || 0,
    width: Number(p.width) || 0,
    height: Number(p.height) || 0,
    thumbData: typeof p.thumbData === 'string' ? p.thumbData : '', // data:image/jpeg;base64,… 最长边约 400
    thumbRemote: !!p.thumbRemote,
    mediumReady: !!p.mediumReady,
    kind: p.kind === 'video' ? 'video' : 'photo', // v1.10.0
    duration: Number(p.duration) || 0,             // 视频秒数
    chunks: Number(p.chunks) || 0,                 // 视频密文分块数
    chunkSize: Number(p.chunkSize) || 0,           // 每块明文字节
    remoteReady: !!p.remoteReady, // 原图是否已成功传到照片服务
    storage: ['file', 'chunks'].includes(p.storage) ? p.storage : '', // v1.14.0：file=极空间普通文件；chunks/空=旧密文
    ext: /^[a-z0-9]{2,5}$/.test(p.ext || '') ? p.ext : '',
    createdAt: p.createdAt || Date.now(),
    updatedAt: p.updatedAt || Date.now(),
  };
}

// v1.9.0 生长记录
export function normalizeGrowth(g) {
  const n = (v) => {
    if (v === '' || v == null) return null;
    const x = Number(v);
    return Number.isFinite(x) ? Math.round(x * 100) / 100 : null;
  };
  return {
    id: g.id || uid(),
    date: validYmd(g.date) || '',
    height: n(g.height),
    weight: n(g.weight),
    head: n(g.head),
    note: (g.note || '').trim().slice(0, 200),
    createdAt: g.createdAt || Date.now(),
    updatedAt: g.updatedAt || Date.now(),
  };
}

// v1.12.0 用药记录：药品 + 剂量用法 + 开始 / 结束（空＝至今）+ 备注
export function normalizeMed(m) {
  const start = validYmd(m.start) || '';
  let end = validYmd(m.end) || '';
  if (end && start && end < start) end = start;
  return {
    id: m.id || uid(),
    name: String(m.name || '').trim().slice(0, 60),
    dose: String(m.dose || '').trim().slice(0, 80),
    start, end,
    ...(m.planOnly === true ? { planOnly: true } : {}),
    note: String(m.note || '').trim().slice(0, 200),
    // v1.12.3 关联日历事项系列（scheduleId 前缀，例如 vitk → vitk:1…vitk:N），用于药丸进度
    series: String(m.series || '').trim().slice(0, 40),
    createdAt: m.createdAt || Date.now(),
    updatedAt: m.updatedAt || Date.now(),
  };
}

function validYmd(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s : ''; }
function validHm(s) { return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s || '') ? s : ''; }
function validBabySex(s) { return s === 'male' || s === 'female' ? s : ''; }
function bdayNow() { try { return state?.settings?.babyBirthday || ''; } catch (e) { return ''; } } // 加载期间 state 尚未赋值时也安全

function serialize(next) {
  const photos = next.photos.map((p) => hasStoredThumb(p.id, p.thumbData) ? { ...p, thumbData: '' } : p);
  return JSON.stringify({ ...next, photos });
}
const hydrating = new Set();
let thumbEmitTimer, thumbPersistTimer;
function notifyThumbs() {
  if (!thumbEmitTimer) thumbEmitTimer = setTimeout(() => { thumbEmitTimer = null; emit(); }, 16);
}
function persistThumbs() {
  if (!thumbPersistTimer) thumbPersistTimer = setTimeout(() => {
    thumbPersistTimer = null;
    try {
      // 缩略图压缩不能拿旧整库覆盖另一页。若已换页写过，由新版本自行迁移。
      if (storage.getItem(KEY) === lastRaw && serialize(state) !== lastRaw) commit(state, { reason: 'thumb', authorize: null });
    } catch { /* localStorage 旧副本仍在，IDB 已提交 */ }
  }, 16);
}
function hydrateThumbs() {
  const scope = scopeOf(state);
  for (const p of state.photos) {
    if (p.thumbData) {
      if (!hasStoredThumb(p.id, p.thumbData)) writeThumb(p.id, p.thumbData).then(() => {
        if (scope === scopeOf(state)) persistThumbs();
      }).catch(() => { /* 旧副本保留，稍后重试 */ });
    } else if (!hydrating.has(p.id)) {
      hydrating.add(p.id);
      readThumb(p.id).then((src) => {
        const cur = store.getPhoto(p.id);
        if (scope === scopeOf(state) && src && cur && !cur.thumbData) { cur.thumbData = src; notifyThumbs(); }
      }).catch(() => {}).finally(() => { if (scope === scopeOf(state)) hydrating.delete(p.id); });
    }
  }
}
function emit(reason) { listeners.forEach((fn) => { try { fn(state, reason); } catch (e) { console.error(e); } }); }

function publish(next, raw, reason) {
  if (reason === 'isolate') {
    clearTimeout(thumbPersistTimer);
    clearTimeout(thumbEmitTimer);
    thumbPersistTimer = thumbEmitTimer = null;
    hydrating.clear();
    setAlbumScope(scopeOf(next));
  }
  state = next;
  lastRaw = raw;
  loadStatus = raw == null ? 'empty' : 'ready';
  hydrateThumbs();
  if (reason !== 'thumb') emit(reason);
}

// 只重放本次动过的编号和字段。两页改同一编号时以最后一次实际落盘为准；
// 修复同时从同一版本起写的分支时，已落盘的同编号优先，不能复活对方明确删除的条目。
function rebase(base, draft, latest, repairing = false) {
  const out = { ...latest };
  const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
  for (const key of collections) {
    if (draft[key] === base[key]) continue;
    const index = list => new Map(list.map(row => [row.id, row]));
    const before = index(base[key]), after = index(draft[key]), result = index(latest[key]);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      const old = before.get(id), change = after.get(id), current = result.get(id);
      if (same(old, change) || (repairing && !same(old, current))) continue;
      if (!change) result.delete(id);
      else if (old && !old.deleted && (!current || (current.deleted && !change.deleted))) {
        throw Error('另一页已删除这条记录，请刷新后核对');
      } else if (old && current?.deleted && change.deleted) {
        if (change.updatedAt > current.updatedAt) result.set(id, change);
      } else result.set(id, change);
    }
    out[key] = [...result.values()];
  }
  for (const key of ['settings', 'fired']) {
    if (draft[key] === base[key]) continue;
    const result = { ...latest[key] };
    for (const field of new Set([...Object.keys(base[key]), ...Object.keys(draft[key])])) {
      if (same(base[key][field], draft[key][field]) || (repairing && !same(base[key][field], result[field]))) continue;
      if (Object.hasOwn(draft[key], field)) result[field] = draft[key][field];
      else delete result[field];
    }
    out[key] = result;
  }
  return out;
}

function latestDisk() {
  assertReadable();
  let changedFamily = false;
  try {
    const raw = storage.getItem(KEY);
    const next = raw === lastRaw ? state : fromDisk(raw);
    const sync = readSync();
    changedFamily = scopeOf(state) !== scopeOf(next) || scopeOf(state) !== (sync.localScope || '');
    if (!changedFamily) return { raw, next, sync };
  } catch { /* 不回写损坏的原文 */ }
  loadStatus = 'protected';
  if (changedFamily) {
    loadError = '本机已在另一页清空、恢复或切换家庭，请重新打开。';
    state = defaults();
    lastWrite = null;
    setAlbumScope('');
  }
  emit(changedFamily ? 'detached' : 'protected');
  throw Error(loadError);
}

const revision = data => data._local?.rev || '';
function refresh() {
  const { raw, next } = latestDisk();
  if (raw === lastRaw) return;
  // localStorage 没有跨进程 CAS。若双方在各自 setItem 前都读到了相同父版本，
  // 由被覆盖的一页补写缺失增量。普通顺序写（包括明确删除）只读、只通知。
  const branch = lastWrite;
  if (branch && next._local?.parent === revision(branch.base) && revision(next) !== revision(state)) {
    const merged = rebase(branch.base, state, next, true);
    if (serialize(merged) !== serialize(next)) {
      commit(merged, { base: next, reason: 'repair', authorize: null });
      return;
    }
  }
  lastWrite = null;
  publish(next, raw, 'external');
}

// 只有本页实际发布成功后才换内存、缓存或通知。整库操作不能基于过期预览。
// 普通写入默认只允许爸妈。内部同步、缓存维护、身份选择和本机铃声有明确例外。
// 在重放增量前再核对磁盘身份，避免另一页改了身份但 storage 事件还没到。
function commit(draft, { base = state, reason, replace, meta, remove = [], authorize = assertEditable, remoteDels, extraWrites } = {}) {
  const { raw, next, sync } = latestDisk();
  authorize?.(state);
  if (next !== state) authorize?.(next);
  if (replace && next !== base) throw Error('另一页已更新，请重新核对');
  const result = next === base ? draft : rebase(base, draft, next, reason === 'repair');
  const value = { ...result, _local: {
    rev: uid(), parent: revision(next), scope: meta?.localScope ?? scopeOf(next),
  } };
  // 与主库同一次写入，失败不留下删除意图。只取当前家庭的内部信息，绝不导入备份里的 _local。
  if (reason !== 'isolate' && sync.key) {
    const dels = { ...next._local?.dels };
    // 已由同步元数据接管的墓碑不在主库长期重复保存。
    for (const [rid, at] of Object.entries(dels)) {
      if (sync.dels?.[rid] >= at && sync.acked?.[rid] === sync.dels[rid]) delete dels[rid];
    }
    for (const [key, prefix] of Object.entries(prefixes)) {
      if (result[key] === next[key]) continue;
      const present = new Set(result[key].map(r => r.id));
      for (const id of present) delete dels[prefix + id];
      for (const old of next[key]) {
        if (present.has(old.id)) continue;
        const rid = prefix + old.id;
        // 远端删除落盘后即使同步元数据写失败，也不能在重试时生成更晚的墓碑。
        dels[rid] = remoteDels?.[rid] || (reason === 'repair' && state._local?.dels?.[rid]) ||
          Math.max(Date.now(), old.updatedAt + 1);
      }
    }
    if (Object.keys(dels).length) value._local.dels = dels;
  }
  // 在跨页增量合并后核对最终提醒，覆盖手动、联动用药、同步和合并导入。整库隔离不沿用旧家庭。
  if (reason !== 'isolate' && result.snoozes.length && result.events !== next.events) {
    const before = new Map(next.events.map(e => [e.id, e]));
    const after = new Map(result.events.map(e => [e.id, e]));
    value.snoozes = result.snoozes.filter(({ eventId }) => {
      const old = before.get(eventId), event = after.get(eventId);
      return !old || sameReminderVersion(old, event);
    });
  }
  const saved = serialize(value);
  if (storage.getItem(KEY) !== raw) {
    if (replace) throw Error('另一页已更新，请重新核对');
    return commit(draft, { base, reason, authorize, remoteDels, extraWrites });
  }
  const extras = extraWrites ? extraWrites(value) || [] : [];
  if (meta || remove.length || extras.length) {
    // 先暂停/更换同步上下文或写入关联日志，主库最后写；任一步失败都按逆序回滚。
    const undo = [];
    try {
      for (const key of remove) {
        const old = storage.getItem(key);
        storage.removeItem(key);
        undo.push([key, old]);
      }
      if (meta) {
        const previous = storage.getItem(SYNC);
        storage.setItem(SYNC, JSON.stringify(meta));
        undo.push([SYNC, previous]);
      }
      for (const item of extras) {
        const previous = storage.getItem(item.key);
        if ('expected' in item && previous !== item.expected) throw Error('另一页已更新，请重新核对');
        storage.setItem(item.key, item.value);
        undo.push([item.key, previous]);
      }
      if (storage.getItem(KEY) !== raw) throw Error('另一页已更新，请重新核对');
      storage.setItem(KEY, saved);
    } catch (error) {
      for (const [key, old] of undo.reverse()) {
        if (old == null) storage.removeItem?.(key);
        else storage.setItem(key, old);
      }
      throw error;
    }
  } else storage.setItem(KEY, saved);
  lastWrite = replace ? null : { base: next };
  publish(value, saved, reason);
}

globalThis.window?.addEventListener?.('storage', e => {
  if (loadStatus === 'protected' || (e.key && e.key !== KEY && e.key !== SYNC)) return;
  try { refresh(); } catch { /* 保护态保持锁定；下次保存或同步前会再次核对 */ }
});

function upsert(list, item) {
  const next = list.slice();
  const i = next.findIndex(x => x.id === item.id);
  if (i >= 0) next[i] = item; else next.push(item);
  return next;
}

// 手动创建或改期的日期已是实际到期日，不再做旧版顺延。
function manualEvent(ev) {
  return isBath(ev) && !ev.done ? { ...ev, bathDue: ev.date } : ev;
}

function eventById(data, id) {
  const e = data.events.find(item => item.id === id);
  if (!isBath(e) || e.done) return e;
  const { active } = bathPlan(data.events);
  return active?.id === id ? active : undefined;
}

export function sameReminderVersion(old, event) {
  return old === event || !!(old && event && old.date === event.date && old.time === event.time &&
    old.done === event.done && old.cancelled === event.cancelled &&
    JSON.stringify(old.reminders) === JSON.stringify(event.reminders));
}

// commit 在页面状态、最新磁盘状态和写入重试时均调用。核对显示给用户的记录（含旧洗澡排期）。
function editorCheck(id, snapshot) {
  return data => {
    assertEditable(data);
    if (JSON.stringify(eventById(data, id)) !== snapshot) {
      throw Object.assign(Error('这条事项刚刚被更新或删除了。本次未保存，请刷新核对最新内容。'), { eventConflict: true });
    }
  };
}

// 同一毫秒删除后重建也必须有新版本，不能被上次确认的时间戳跳过。
function nextTime(prefix, id, old) {
  return Math.max(Date.now(), (old?.updatedAt || state._local?.dels?.[prefix + id] || 0) + 1);
}

function withEventChanges(list, removeId = null) {
  const events = state.events.filter((e) => e.id !== removeId);
  for (const ev of list) {
    const i = events.findIndex((x) => x.id === ev.id);
    const updatedAt = nextTime(EVENT_PREFIX, ev.id, events[i]);
    const completedAt = ev.done ? (events[i]?.done ? events[i].completedAt : Date.now()) : undefined;
    const e = normalizeEvent(fillWindow({ ...keepEventType(ev, events[i]), completedAt, updatedAt }, bdayNow()));
    if (i >= 0) events[i] = e; else events.push(e);
  }
  return { ...state, events };
}

// 响铃确认与「稍后」或「完成」一起构造下一状态，调用方只需提交一次。
function withFired(next, rid) {
  const now = Date.now();
  const fired = { ...next.fired, [rid]: now };
  const cutoff = now - 60 * 864e5;
  for (const k of Object.keys(fired)) if (fired[k] < cutoff) delete fired[k];
  const snoozes = next.snoozes.filter((s) => s.fireAt > now - 864e5 || !fired[s.id]);
  return { ...next, fired, snoozes };
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function mergeCare(current, incoming, serverWinsTie = false) {
  const byId = new Map(current.map((record) => [record.id, record]));
  for (const input of incoming) {
    const record = normalizeCare(input);
    if (!record) continue;
    const previous = byId.get(record.id)?.updatedAt || 0;
    if (record.updatedAt > previous || (serverWinsTie && record.updatedAt === previous)) byId.set(record.id, record);
  }
  return byId;
}

function commitCare(next, events = state.events) {
  commit({ ...state, care: [...next.values()], events });
}

function patchedSettings(patch) {
  const birthday = patch.babyBirthday ?? state.settings.babyBirthday;
  if ('babyBirthTime' in patch || birthday !== state.settings.babyBirthday) {
    patch = { ...patch, babyBirthTime: birthday ? validHm(patch.babyBirthTime) : '' };
  }
  if ('babySex' in patch) patch = { ...patch, babySex: validBabySex(patch.babySex) };
  // 宝宝资料变化时记录修改时间，供云同步合并
  if (['babyName', 'babyBirthday', 'babyBirthTime', 'babySex'].some((key) => key in patch) && !('profileUpdatedAt' in patch)) {
    patch = { ...patch, profileUpdatedAt: Math.max(Date.now(), state.settings.profileUpdatedAt + 1) };
  }
  return { ...state.settings, ...patch };
}

// 原有无推送调用保持同步。等待退订期间再检查家庭、设备及同步元数据，避免清掉另一页的新绑定。
function isolateFamily(write) {
  const pushKey = 'babyrecord.cloudAgenda.push';
  if (!storage.getItem(pushKey)) return write();
  const current = state;
  const auth = storage.getItem('babyrecord.cloudAgenda.auth');
  const sync = storage.getItem(SYNC);
  const check = () => {
    assertReadable();
    assertEditable(state);
    if (state !== current || auth !== storage.getItem('babyrecord.cloudAgenda.auth') ||
        sync !== storage.getItem(SYNC)) throw Error('家庭信息已变化，请重新核对');
  };
  return import('./cloud-push.js').then(async ({ beforeCloudDisconnect }) => {
    check();
    await beforeCloudDisconnect();
    check();
    if (storage.getItem(pushKey)) throw Error('锁屏提醒状态已变化，请重新核对');
    return write();
  });
}

function familyKeys() {
  const keys = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (/^babyrecord\.(agenda\.|cloudAgenda\.|alarmPending\.|alarmCallback|inviteSecret$|diaperAcknowledgment$|hide(?:Vax|Chk)Cta$)|^agenda\.(web|wait)$/.test(key)) keys.push(key);
  }
  return keys;
}

function parseBackup(text) {
  try {
    const parsed = JSON.parse(text);
    const data = parsed?.data ?? parsed;
    if (!Array.isArray(data?.events) || !validStorage(data, true)) throw Error();
    for (const key of collections) {
      const rows = data[key] || [];
      if (new Set(rows.map(r => r.id)).size !== rows.length ||
          rows.some(r => typeof r.id !== 'string' || !r.id.trim() || r.id.includes('\0') ||
            ('updatedAt' in r && (!Number.isSafeInteger(r.updatedAt) || r.updatedAt < 1)))) throw Error();
    }
    if (data.events.some(e => !validYmd(e.date) || (e.reminders != null &&
        (!Array.isArray(e.reminders) || !e.reminders.every(isObject))))) throw Error();
    const backup = migrate(data);
    // 备份里的删除标记不是本机发起的删除。旧文件无修改时间时不能赢过本机已有记录。
    backup.care = backup.care.filter(r => !r.deleted);
    for (const key of Object.keys(prefixes)) {
      backup[key].forEach((r, i) => { if (!data[key][i].updatedAt) r.updatedAt = 1; });
    }
    return backup;
  } catch { throw Error('备份文件损坏或格式不正确，未导入'); }
}

function planImport(text) {
  assertReadable();
  const backup = parseBackup(text);
  refresh();
  const next = { ...state };
  const meta = readSync();
  let metaChanged = false;
  const summary = { added: 0, updated: 0, localOnly: 0, syncedOnly: 0, skipped: 0 };
  for (const [key, prefix] of Object.entries({ ...prefixes, care: CARE_PREFIX })) {
    const records = new Map(state[key].map(r => [r.id, r]));
    const ids = new Set(backup[key].map(r => r.id));
    summary.localOnly += state[key].filter(r => !r.deleted && !ids.has(r.id)).length;
    const schedules = new Map(key === 'events' ? state.events.filter(e => e.scheduleId).map(e => [e.scheduleId, e.id]) : []);
    for (const r of backup[key]) {
      const old = records.get(r.id);
      const rid = prefix + r.id;
      if (old?.deleted || (old && old.updatedAt >= r.updatedAt) || meta.dels?.[rid] >= r.updatedAt ||
          state._local?.dels?.[rid] >= r.updatedAt ||
          (r.scheduleId && schedules.has(r.scheduleId) && schedules.get(r.scheduleId) !== r.id)) {
        summary.skipped++;
        continue;
      }
      if (r.scheduleId) schedules.set(r.scheduleId, r.id);
      records.set(r.id, key === 'events' ? keepEventType(r, old) : r);
      if (meta.dels?.[rid]) {
        delete meta.dels[rid];
        metaChanged = true;
      }
      summary[old ? 'updated' : 'added']++;
    }
    next[key] = [...records.values()];
    // 已确认且本机也缺失的条目，重新从云端拉取，不能拿旧确认推断删除。
    for (const rid of Object.keys(meta.acked || {})) {
      if (!rid.startsWith(prefix) || records.has(rid.slice(prefix.length)) || meta.dels?.[rid] === meta.acked[rid] ||
          state._local?.dels?.[rid]) continue;
      summary.syncedOnly++;
      delete meta.acked[rid];
      if (meta.dels) delete meta.dels[rid];
      meta.cursor = 0;
    }
  }
  // 本机角色、服务地址和令牌不随文件迁移。
  const profile = {};
  for (const field of ['babyName', 'babyBirthday', 'babyBirthTime', 'babySex', 'profileUpdatedAt']) profile[field] = backup.settings[field];
  const profileVersion = s => s.profileUpdatedAt || (s.babyBirthday || s.babyName || s.babySex ? 1 : 0);
  if (profileVersion(profile) > profileVersion(state.settings)) next.settings = { ...state.settings, ...profile };
  backup.settings = { ...state.settings, ...profile };
  return { next, backup, meta, metaChanged, summary };
}

// 保留首装、管理员切换和邀请原有的独立身份入口，不接受夹带的设置。
export function setRole(role) {
  if (!isValidRole(role)) throw Error('身份无效');
  commit({ ...state, settings: { ...state.settings, memberRole: role } }, { authorize: null });
  return role;
}

// 上传和补传会回填大小、缩略图和原图状态，不能借此替换已有照片或修改说明。
function authorizePhoto(data, photo) {
  if (!canUploadAlbum()) return assertEditable(data);
  const existing = data.photos.find(p => p.id === photo.id);
  if (!existing) return;
  for (const key of Object.keys(photo)) {
    if (existing[key] === photo[key] || key === 'updatedAt') continue;
    // serialize 只剥离已入库的缩略图。跨页重读时，仅将同一张已确认的缩略图与空值视作相等。
    if (key === 'thumbData' && (
      (!existing.thumbData && hasStoredThumb(photo.id, photo.thumbData)) ||
      (!photo.thumbData && hasStoredThumb(photo.id, existing.thumbData))
    )) continue;
    if (['thumbRemote', 'mediumReady', 'remoteReady'].includes(key) && photo[key]) continue;
    if (!existing.remoteReady && key === 'size') continue;
    if (!existing.remoteReady && photo.remoteReady && photo.storage === 'file' &&
        ['storage', 'chunks', 'chunkSize', 'ext'].includes(key)) continue;
    return assertEditable(data);
  }
}

export const store = {
  refresh,
  get scope() { return scopeOf(state); },
  // 异步绑定前后只比较家庭身份，不受普通同步游标和时间戳写入影响。
  familyGuard() {
    const scope = this.scope;
    this.assertScope(scope);
    const { key, spaceId, url } = readSync();
    return () => {
      this.assertScope(scope);
      const now = readSync();
      return key === now.key && spaceId === now.spaceId && url === now.url;
    };
  },
  assertScope(scope) {
    assertReadable();
    if (scope !== scopeOf(state) || scope !== (readSync().localScope || '')) throw Error('本机家庭已变化，操作已停止');
  },
  hasFamilyData() {
    refresh();
    const s = state.settings;
    return collections.some(k => state[k].length) || Object.keys(state.fired).length > 0 ||
      !!(s.babyName || s.babyBirthday || s.babySex || s.profileUpdatedAt || s.photoApi || s.photoToken || s.pushApi) ||
      familyKeys().length > 0;
  },
  get loadStatus() { return loadStatus; },
  get loadError() { return loadStatus === 'protected' ? loadError : ''; },
  get state() { return state; },
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  events() { return state.events; },
  // 旧版听写、纸本记录不一定带有关联编号。只对唯一匹配的同日用药推导完成状态，
  // 不写回原始日程，也不修改同步版本。遇到冲突，留给家人核对。
  displayEvents() {
    const plans = new Map();
    for (const event of state.events) {
      const kind = eventDoseKey(event);
      if (!kind) continue;
      const key = kind + event.date;
      plans.set(key, plans.has(key) ? null : event);
    }
    const visible = withBathPlan(state.events.filter(e => !e.cancelled));
    if (!plans.size) return visible;
    const matches = new Map();
    for (const record of state.care) {
      if (record.deleted || record.kind !== 'dose') continue;
      const event = plans.get(doseKey(record.name) + record.date);
      if (!event || event.done || (record.doseEventId && record.doseEventId !== event.id)) continue;
      matches.set(event.id, (matches.get(event.id) || 0) + 1);
    }
    return visible.map((e) => matches.get(e.id) === 1 ? { ...e, done: true } : e);
  },
  photos() { return state.photos; },
  getPhoto(id) { return state.photos.find((p) => p.id === id); },
  upsertPhoto(ph) {
    const p = normalizePhoto({ ...ph, updatedAt: nextTime(PHOTO_PREFIX, ph.id, this.getPhoto(ph.id)) });
    commit({ ...state, photos: upsert(state.photos, p) }, { authorize: data => authorizePhoto(data, p) });
    return p;
  },
  deletePhoto(id) {
    commit({ ...state, photos: state.photos.filter((p) => p.id !== id) });
    deleteThumb(id).catch(() => {});
  },
  growth() { return state.growth; },
  getGrowth(id) { return state.growth.find((g) => g.id === id); },
  upsertGrowth(gr) {
    const g = normalizeGrowth({ ...gr, updatedAt: nextTime(GROWTH_PREFIX, gr.id, this.getGrowth(gr.id)) });
    commit({ ...state, growth: upsert(state.growth, g) });
    return g;
  },
  deleteGrowth(id) {
    commit({ ...state, growth: state.growth.filter((g) => g.id !== id) });
  },
  meds() { return state.meds; },
  getMed(id) { return state.meds.find((m) => m.id === id); },
  upsertMed(md) {
    const m = normalizeMed({ ...md, updatedAt: nextTime(MEDS_PREFIX, md.id, this.getMed(md.id)) });
    commit({ ...state, meds: upsert(state.meds, m) });
    return m;
  },
  deleteMed(id) {
    commit({ ...state, meds: state.meds.filter((m) => m.id !== id) });
  },
  care() { return state.care.filter((record) => !record.deleted); },
  careForSync() { return state.care; },
  recordFaceWipe(date) {
    const [today, time] = toLocalInput(Date.now()).split('T');
    if (date !== today || !faceProgress(state.care, date).remaining) return null;
    return this.addCare([{ kind: 'face', date, time }])[0];
  },
  getCare(id) { return state.care.find((record) => record.id === id && !record.deleted); },
  addCare(inputs) {
    if (!inputs.length) return [];
    const updatedAt = Date.now();
    const records = inputs.map((input) => normalizeCare({ ...input, id: uid(), updatedAt, deleted: false }));
    if (records.some((record) => !record)) throw new Error('请检查记录内容');
    commitCare(mergeCare(state.care, records));
    return records;
  },
  // 手动与语音共用一次事务。先校验整批，再一起保存记录和对应日程。
  async recordCare(inputs, { plan, originalUpdatedAt } = {}) {
    assertEditable(state);
    const scope = this.scope;
    const reject = (message) => { throw Object.assign(new Error(message), { careConflict: true }); };
    const drafts = await Promise.all(inputs.map(async (input) => {
      const key = input.kind === 'dose' && doseKey(input.name);
      if (!key) return { input, id: uid() };
      const plans = this.eventsOn(input.date).filter((e) => eventDoseKey(e) === key);
      if (plans.length > 1) reject(input.name + ' 有多条同日日程，请先核对。本次未保存。');
      const selected = plans[0];
      if (plan && (!selected || selected.id !== plan.id || selected.updatedAt !== plan.updatedAt ||
          selected.time !== plan.time || selected.date !== plan.date)) {
        reject(input.name + '的日程或记录已更新，请关闭后重新查看');
      }
      const event = selected && { ...selected };
      // 同一日程沿用旧版稳定编号，避免两台设备各建一条。
      const id = input.id || (event ? key + '-' + Array.from(new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(event.id)),
      ).slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('') : key + '-' + input.date);
      return { input, id, key, event };
    }));
    this.assertScope(scope);
    const events = [...state.events];
    const care = new Map(state.care.map((r) => [r.id, r]));
    const saved = [];
    for (const { input, id, key, event } of drafts) {
      const prior = care.get(id);
      let updatedAt = Math.max(Date.now(), (prior?.updatedAt || 0) + 1);
      let link;
      if (key) {
        const plans = events.filter((e) => e.date === input.date && eventDoseKey(e) === key);
        const current = plans[0];
        if (plans.length > 1 || current?.id !== event?.id || current?.updatedAt !== event?.updatedAt) {
          reject(input.name + '的日程或记录已更新，请关闭后重新查看');
        }
        const matches = [...care.values()].filter((r) => !r.deleted && r.kind === 'dose' &&
          ((r.date === input.date && doseKey(r.name) === key) || (event && r.doseEventId === event.id)));
        const first = matches[0];
        if (first && !input.id) {
          reject(`${input.name} 在 ${first.date}${first.time ? ' ' + first.time : ''} 已有记录。本次未保存，请在喂养明细中核对。`);
        }
        if (matches.length > 1 || (input.id && (!first || first.id !== id || first.updatedAt !== originalUpdatedAt ||
            first.date !== input.date || (first.doseEventId && first.doseEventId !== event?.id))) ||
            (!input.id && prior && !prior.deleted) || current?.done) {
          reject(input.name + '的日程或记录已更新，请在喂养页核对。本次未保存。');
        }
        if (current) {
          updatedAt = Math.max(updatedAt, current.updatedAt + 1);
          link = { doseEventId: current.id, doseEventCompletedAt: updatedAt };
          events[events.indexOf(current)] = { ...current, done: true, completedAt: Date.now(), updatedAt };
        }
      }
      const record = normalizeCare({ ...input, id, updatedAt, ...link });
      if (!record) throw new Error('请检查记录内容');
      care.set(id, record);
      saved.push(record);
    }
    if (saved.length) commitCare(care, events);
    return saved;
  },
  appendImportedCare(inputs) {
    const next = new Map(state.care.map((record) => [record.id, record]));
    const updatedAt = Date.now();
    const added = [];
    for (const input of inputs) {
      const record = normalizeCare({ ...input, updatedAt, deleted: false });
      if (!record || !record.id.startsWith('import-')) throw new Error('补录记录无效');
      if (next.has(record.id)) continue;
      next.set(record.id, record);
      added.push(record);
    }
    if (added.length) commitCare(next);
    return added;
  },
  startSleep(date, time) {
    if (activeSleep(state.care)) return null;
    return this.addCare([{ kind: 'sleep', date, time }])[0];
  },
  finishSleep(endDate, endTime) {
    const now = Date.now();
    const records = this.care().filter((record) => record.kind === 'sleep' && !record.endDate)
      .map((record) => normalizeCare({ ...record, endDate, endTime, updatedAt: Math.max(now, record.updatedAt + 1) }));
    if (records.some((record) => !record)) throw new Error('醒来时间不能早于入睡时间');
    if (records.length) commitCare(mergeCare(state.care, records));
    return records;
  },
  upsertCare(input) {
    if (!input.id) return this.addCare([input])[0];
    const current = this.getCare(input.id);
    if (!current) throw new Error('这条记录已不存在');
    const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
    const linkedDose = current.doseEventId ? {
      date: current.date, name: current.name, doseEventId: current.doseEventId,
      doseEventCompletedAt: current.doseEventCompletedAt,
    } : {};
    const record = normalizeCare({ ...input, ...linkedDose, updatedAt, deleted: false });
    if (!record) throw new Error('请检查记录内容');
    commitCare(mergeCare(state.care, [record]));
    return record;
  },
  deleteCare(id) {
    this.deleteCareBatch([id]);
  },
  deleteCareBatch(ids) {
    const now = Date.now();
    const removed = ids.map((id) => this.getCare(id)).filter(Boolean);
    if (!removed.length) return;
    const entries = removed.map((record) => ({
      id: record.id, updatedAt: Math.max(now, record.updatedAt + 1), deleted: true,
    }));
    const linked = new Map(removed.filter((record) => record.doseEventId)
      .map((record) => [record.doseEventId, record]));
    const events = linked.size ? state.events.map((event) => {
      const record = linked.get(event.id);
      if (!record || !event.done || event.updatedAt !== record.doseEventCompletedAt) return event;
      const { completedAt, ...rest } = event;
      return { ...rest, done: false, updatedAt: Math.max(now, event.updatedAt + 1) };
    }) : state.events;
    commitCare(mergeCare(state.care, entries), events);
  },
  applyRemoteCare(records, serverWinsTie = false) {
    if (!records.length) return;
    const next = mergeCare(state.care, records, serverWinsTie);
    if (next.size !== state.care.length || state.care.some((record) => next.get(record.id) !== record)) {
      commit({ ...state, care: [...next.values()] }, { authorize: null });
    }
  },
  eventsOn(date) {
    return withBathPlan(state.events).filter((e) => e.date === date)
      .sort((a, b) => (a.time || '99').localeCompare(b.time || '99'));
  },
  getEvent(id) {
    return eventById(state, id);
  },
  upsertEvent(ev, snapshot = null) {
    const id = ev.id || uid();
    const next = withEventChanges([{ ...manualEvent(ev), id }]);
    commit(next, { authorize: snapshot ? editorCheck(id, snapshot) : assertEditable });
    return this.getEvent(id);
  },
  // 批量添加（只保存/刷新一次）；已存在相同 scheduleId 的跳过，返回实际添加的事项
  addEvents(list) {
    return this.addPlanEvents(list, bdayNow());
  },
  // 生成计划时同步填写的生日和整批日程共用一次落盘。
  addPlanEvents(list, birthday) {
    const settings = birthday === bdayNow() ? state.settings : patchedSettings({ babyBirthday: birthday });
    const have = new Set(state.events.map((e) => e.scheduleId).filter(Boolean));
    const added = [];
    for (const ev of list) {
      if (ev.scheduleId && have.has(ev.scheduleId)) continue;
      const e = normalizeEvent(fillWindow({ ...ev, createdAt: Date.now(), updatedAt: nextTime(EVENT_PREFIX, ev.id) }, birthday));
      added.push(e);
      if (e.scheduleId) have.add(e.scheduleId);
    }
    if (added.length || settings !== state.settings) commit({ ...state, settings, events: state.events.concat(added) });
    return added;
  },
  // v1.7.0：批量修改（顺延后续剂次等），只保存/刷新一次
  upsertEvents(list, removeId = null) {
    if (list.length) commit(withEventChanges(list, removeId));
  },
  // 智能体日程与操作日志原子提交，始终保留编辑权限校验，失败整体回滚。
  applyAgentEvents({ upserts = [], deletes = [], authorize, extraWrites } = {}) {
    const del = new Set(deletes);
    let next;
    if (upserts.length) {
      next = withEventChanges(upserts);
      if (del.size) {
        next = {
          ...next,
          events: next.events.filter(e => !del.has(e.id)),
          snoozes: next.snoozes.filter(s => !del.has(s.eventId)),
        };
      }
    } else if (del.size) {
      next = {
        ...state,
        events: state.events.filter(e => !del.has(e.id)),
        snoozes: state.snoozes.filter(s => !del.has(s.eventId)),
      };
    } else {
      throw Error('没有可提交的日程变更');
    }
    commit(next, {
      authorize: data => {
        assertEditable(data);
        authorize?.(data);
      },
      extraWrites,
    });
  },
  // v1.7.0：批量删除（把自费疫苗系列移出计划），云同步会发删除标记
  deleteEvents(ids) {
    const del = new Set(ids);
    if (del.size) commit({
      ...state,
      events: state.events.filter((e) => !del.has(e.id)),
      snoozes: state.snoozes.filter((s) => !del.has(s.eventId)),
    });
  },
  deleteEvent(id, snapshot = null) {
    if (!snapshot) return this.deleteEvents([id]);
    commit(withEventChanges([], id), { authorize: editorCheck(id, snapshot) });
  },
  // tagged：true = 这次是 v1.7.1 起带标记建的闹钟；不传 = 保持原值（取消勾选时清掉）
  setAlarmAdded(id, added, sig = '', tagged) {
    const e = this.getEvent(id);
    if (isBath(e)) {
      this.upsertEvent({ ...e, alarmAdded: added, alarmSig: added ? sig : '',
        alarmTagged: added && (tagged ?? e.alarmTagged) });
      return;
    }
    if (e) commit({ ...state, events: upsert(state.events, {
      ...e, alarmAdded: added, alarmSig: added ? sig : '',
      alarmTagged: added ? (tagged === undefined ? !!e.alarmTagged : !!tagged) : false,
      updatedAt: Math.max(Date.now(), e.updatedAt + 1),
    }) });
  },
  setDone(id, done, firedRid = null) {
    const e = this.getEvent(id);
    if (!e) return false;
    let next;
    if (isBath(e) && e.bathDue) {
      if (e.done === done) return false;
      const today = todayStr();
      if (done) {
        if (e.date > today) return false;
        next = withEventChanges(finishBath(e, today));
      } else {
        const { last, active } = bathPlan(state.events);
        if (last?.id !== id || (active && active.id !== nextBathId(e))) return false;
        next = withEventChanges([reopenBath(e)], active?.id);
      }
    } else next = withEventChanges([manualEvent({ ...e, done })]);
    commit(firedRid == null ? next : withFired(next, firedRid));
    return true;
  },
  addSnooze(s) { commit({ ...state, snoozes: [...state.snoozes, s] }); },
  markFired(rid, snooze = null) {
    const next = withFired(state, rid);
    if (snooze) next.snoozes.push(snooze);
    commit(next);
  },
  isFired(rid) { return !!state.fired[rid]; },
  updateSettings(patch) {
    patch = { ...patch };
    const keys = Object.keys(patch);
    const localOnly = keys.length === 1 && (
      (keys[0] === 'sound' && typeof patch.sound === 'boolean') ||
      (keys[0] === 'memberRole' && ELDER_ROLES.includes(patch.memberRole))
    );
    commit({ ...state, settings: patchedSettings(patch) }, { authorize: localOnly ? null : assertEditable });
  },
  // 云同步：应用其他设备的修改（保留对方的 updatedAt，只保存一次）
  applyRemote({ upserts = [], deletes = [], photosUpserts = [], photosDeletes = [], growthUpserts = [], growthDeletes = [], medsUpserts = [], medsDeletes = [], profile = null, care = [], remoteDels, serverWinsTie = false } = {}) {
    if (!upserts.length && !deletes.length && !photosUpserts.length && !photosDeletes.length && !growthUpserts.length && !growthDeletes.length && !medsUpserts.length && !medsDeletes.length && !profile) return this.applyRemoteCare(care, serverWinsTie);
    const del = new Set(deletes);
    const next = { ...state, events: state.events.filter((e) => !del.has(e.id)) };
    const bday = profile?.babyBirthday || bdayNow();
    for (const ev of upserts) {
      const i = next.events.findIndex((x) => x.id === ev.id);
      const e = normalizeEvent(fillWindow(keepEventType(ev, next.events[i]), bday)); // 保留远端 updatedAt
      if (i >= 0) next.events[i] = e; else next.events.push(e);
    }
    if (del.size) next.snoozes = state.snoozes.filter((x) => !del.has(x.eventId));
    const pdel = new Set(photosDeletes);
    if (pdel.size || photosUpserts.length) next.photos = state.photos.filter((p) => !pdel.has(p.id));
    for (const ph of photosUpserts) {
      const i = next.photos.findIndex((x) => x.id === ph.id);
      const p = normalizePhoto({ ...ph, thumbData: ph.thumbData || next.photos[i]?.thumbData || '' });
      if (i >= 0) next.photos[i] = p; else next.photos.push(p);
    }
    const gdel = new Set(growthDeletes);
    if (gdel.size || growthUpserts.length) next.growth = state.growth.filter((g) => !gdel.has(g.id));
    for (const gr of growthUpserts) {
      const g = normalizeGrowth(gr);
      const i = next.growth.findIndex((x) => x.id === g.id);
      if (i >= 0) next.growth[i] = g; else next.growth.push(g);
    }
    const mdel = new Set(medsDeletes);
    if (mdel.size || medsUpserts.length) next.meds = state.meds.filter((m) => !mdel.has(m.id));
    for (const md of medsUpserts) {
      const m = normalizeMed(md);
      const i = next.meds.findIndex((x) => x.id === m.id);
      if (i >= 0) next.meds[i] = m; else next.meds.push(m);
    }
    if (profile) {
      const babyBirthday = profile.babyBirthday || '';
      const previousTime = babyBirthday === state.settings.babyBirthday ? state.settings.babyBirthTime : '';
      const babyBirthTime = babyBirthday ? validHm(profile.babyBirthTime ?? previousTime) : '';
      const babySex = validBabySex(profile.babySex ?? state.settings.babySex);
      next.settings = { ...state.settings, babyName: profile.babyName || '', babyBirthday, babyBirthTime, babySex, profileUpdatedAt: profile.updatedAt };
    }
    if (care.length) next.care = [...mergeCare(state.care, care, serverWinsTie).values()];
    commit(next, { authorize: null, remoteDels });
    pdel.forEach((id) => deleteThumb(id).catch(() => {}));
  },
  exportJSON() {
    assertReadable();
    assertEditable(state);
    const { _local, ...data } = state;
    return JSON.stringify({ app: 'baby-record', exportedAt: new Date().toISOString(), data }, null, 2);
  },
  previewImport(text) { assertEditable(state); return planImport(text).summary; },
  importJSON(text, { mode = 'merge', expected } = {}) {
    assertEditable(state);
    const { next, backup, meta, metaChanged, summary } = planImport(text);
    if (expected && state !== expected) throw Error('记录已更新，请重新选择备份核对');
    if (mode === 'merge') {
      commit(next, { replace: true, reason: 'import', meta: summary.syncedOnly || metaChanged ? meta : null });
    } else if (mode === 'local') {
      return isolateFamily(() => {
        commit(backup, { replace: true, reason: 'isolate', remove: familyKeys(), meta: {
          enabled: false, key: meta.key, url: meta.url, acked: {}, dels: {}, cursor: 0, localScope: uid(),
        } });
        return state.events.length;
      });
    } else throw Error('请选择导入方式');
    return state.events.length;
  },
  resetAll({ key, keepSettings = false, expected, incoming, pending } = {}) {
    assertReadable();
    assertEditable(state);
    if (expected && state !== expected) throw Error('记录已更新，请重新确认');
    const empty = defaults();
    if (keepSettings) empty.settings = { ...state.settings };
    if (incoming) {
      const { profile, ...records } = incoming;
      Object.assign(empty, records);
      if (profile) Object.assign(empty.settings, {
        babyName: profile.babyName || '', babyBirthday: profile.babyBirthday || '',
        babyBirthTime: profile.babyBirthTime || '', babySex: profile.babySex || '', profileUpdatedAt: profile.updatedAt,
      });
    }
    return isolateFamily(() => commit(migrate(empty), { replace: true, reason: 'isolate', remove: familyKeys(), meta: {
      enabled: !!key, key, url: key ? readSync().url : undefined, acked: {}, dels: {}, cursor: 0, localScope: uid(),
      ...pending, lastSyncAt: key ? Date.now() : 0,
    } }));
  },
};

// 延至模块初始化完成，旧数据迁移失败不会覆盖 localStorage 的缩略图。
if (typeof indexedDB !== 'undefined') queueMicrotask(hydrateThumbs);
