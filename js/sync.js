import { ensureRemoteThumb } from './photos.js';
// 云同步（可选）：多台设备、以及助手在盒子上用命令行添加的事项，双向同步。
// 只有 config.js 里配置了 syncApi（同步服务地址）才会显示/启用；数据在本机加密后再上传（见 sync-core.js）。
// 合并：每个事项按 updatedAt「最后写入者胜」；删除用 tombstone 同步；一键生成的计划按 scheduleId 去重。
import { store, normalizeEvent, normalizePhoto, normalizeGrowth, normalizeMed } from './store.js';
import { assertEditable } from './role-policy.js';
import * as core from './sync-core.js';
import { normalizeCare } from './care.js';

const LS = 'babyrecord.sync';
const EV = core.EVENT_PREFIX;
const PH = core.PHOTO_PREFIX;
const GR = core.GROWTH_PREFIX;
const MD = core.MEDS_PREFIX;
const CARE = core.CARE_PREFIX;
let storage, metaRaw;
let meta = loadMeta();

// 配对链接 https://…/baby-record/#pair=<密钥>：# 后面的内容浏览器不会发给服务器。
// 模块加载时（首页渲染前）读取并立刻从地址栏/历史记录里去掉。
let pendingPairKey = '';
try {
  const m = /^#pair=([^&]+)/.exec(location.hash || '');
  if (m) {
    pendingPairKey = core.extractSyncKey(decodeURIComponent(m[1]));
    history.replaceState(null, '', location.pathname + location.search + '#/settings');
  }
} catch { /* ignore */ }
export function takePendingPairKey() { const k = pendingPairKey; pendingPairKey = ''; return k; }
let keysCache = null;
let running = null;
let again = false;
let timer = null;
let applying = false;
let generation = 0, pauses = 0, switchPauses = 0;

function loadMeta() {
  try {
    storage ??= localStorage;
    metaRaw = storage.getItem(LS);
    return { acked: {}, dels: {}, cursor: 0, ...JSON.parse(metaRaw ?? '{}') };
  } catch { return { acked: {}, dels: {}, cursor: 0, lastError: '同步信息读取失败，请重新打开' }; }
}
function refreshMeta() {
  store.refresh();
  if (storage.getItem(LS) !== metaRaw) meta = loadMeta();
}
function saveMeta(next, expected = metaRaw) {
  if (storage.getItem(LS) !== expected) throw Error('另一页已更新同步设置，请重试');
  const raw = JSON.stringify(next);
  try { storage.setItem(LS, raw); }
  catch (e) {
    meta.lastError = '同步信息保存失败，请检查本机存储后重试' + (e?.message ? '：' + e.message : '');
    if (!running) emit();
    throw Error(meta.lastError);
  }
  metaRaw = raw;
  meta = next;
}
function emit() { globalThis.window?.dispatchEvent?.(new CustomEvent('sync-status', { detail: syncStatus() })); }

function invalidate() {
  generation++;
  clearTimeout(timer);
  again = false;
  running = null;
  keysCache = null;
}
store.subscribe((_, reason) => {
  if (!['isolate', 'detached', 'protected', 'import'].includes(reason)) return;
  invalidate();
  if (reason === 'isolate' || reason === 'detached') pendingPairKey = '';
  meta = store.loadError ? {} : loadMeta();
  emit();
});
globalThis.window?.addEventListener?.('storage', e => {
  if (store.loadError || (e.key && e.key !== LS)) return;
  try {
    const previous = meta;
    refreshMeta();
    if (previous.key !== meta.key || previous.enabled !== meta.enabled) invalidate();
    emit();
  } catch { /* Store 已进入保护态 */ }
});

// 从选择文件到取消/确认期间不启动上传，已经发出的旧请求也不再落盘。
export function pauseSync() {
  assertEditable(store.state);
  pauses++;
  invalidate();
  emit();
  return merged => {
    if (!--pauses && merged && !store.loadError && meta.enabled) syncNow('resume');
  };
}

export function syncApiBase() { return String(meta.url || window.BABY_CONFIG?.syncApi || '').replace(/\/+$/, ''); }
export function syncAvailable() { return !!syncApiBase(); }
const incomplete = count => `同步未完成，${count} 条记录无法解密或格式异常，请点「立即同步」重新拉取`;
export function syncStatus() {
  return { available: syncAvailable(), enabled: !!(meta.enabled && meta.key && !store.loadError), key: meta.key || '',
    lastSyncAt: meta.lastSyncAt || 0, running: !!running,
    lastError: store.loadError || meta.lastError || (meta.enabled && meta.failedCount ? incomplete(meta.failedCount) : ''),
    conflictCount: meta.conflictCount || 0, failedCount: meta.failedCount || 0 };
}

function keys(key) {
  if (keysCache?.key !== key) keysCache = { key, promise: core.deriveKeys(key) };
  return keysCache.promise;
}

// 开启同步：没有密钥就生成一个；key 参数 = 在另一台设备上粘贴的密钥
export async function enableSync(key, { confirmSwitch } = {}) {
  refreshMeta();
  assertEditable(store.state);
  if (pauses) throw Error('请先完成备份核对');
  const k = key ? core.extractSyncKey(key) : (meta.key || core.newSyncKey());
  if (!k) throw new Error('同步密钥格式不正确（应以 brs1_ 开头）');
  if (meta.key === k) {
    saveMeta({ ...meta, enabled: true });
  } else if (!key && !meta.key) {
    // 无密钥时在本机创建全新家庭，不涉及接入已有空间。
    saveMeta({ enabled: true, key: k, url: meta.url, localScope: meta.localScope, acked: {}, dels: {}, cursor: 0 });
  } else {
    switchPauses++;
    try {
      const inFlight = running;
      invalidate();
      emit();
      if (inFlight) await inFlight.catch(() => {});
      refreshMeta();
      assertEditable(store.state);
      const switching = !!(meta.key || meta.spaceId || Object.keys(meta.acked).length || Object.keys(meta.dels).length || store.hasFamilyData());
      const expected = store.state, previous = metaRaw;
      if (switching) {
        if (!confirmSwitch) throw Error('本机已有家庭数据，请先确认清空本机并隔离旧家庭');
        if (!await confirmSwitch()) throw Error('已取消切换家庭，原数据保留');
      }
      const check = () => {
        if (pauses || storage.getItem(LS) !== previous || expected !== store.state) throw Error('同步状态已变化，请重新确认');
      };
      check();
      // 只拉取新家庭，全部准备好后一次性替换。网络、解密或写盘失败时仍然是原家庭。
      const { token, enc } = await core.deriveKeys(k);
      const recordsById = new Map(), pending = { acked: {}, dels: {}, cursor: 0, checkedTies: true,
        appVer: String(window.BABY_CONFIG?.appVersion || '') };
      for (let round = 0; round < 200; round++) {
        check();
        const res = await core.syncRequest(syncApiBase(), token, { since: pending.cursor, changes: [] });
        for (const r of res.changes || []) {
          const prev = recordsById.get(r.id);
          const newer = !prev || r.updatedAt > prev.updatedAt ||
            (r.updatedAt === prev.updatedAt && (r.seq == null || prev.seq == null || r.seq >= prev.seq));
          if (newer) recordsById.set(r.id, r);
        }
        pending.cursor = res.cursor;
        if (!res.more) break;
        if (round === 199) throw Error('新家庭数据未拉取完整，请稍后重试');
      }
      check();
      const incoming = await applyRemote([...recordsById.values()], enc, pending, check, true);
      check();
      try { await store.resetAll({ key: k, keepSettings: !switching, expected, incoming, pending }); }
      catch (error) {
        meta.lastError = '新家庭保存失败，已保留原家庭，请检查本机存储后重试';
        emit();
        throw error;
      }
      return syncStatus();
    } finally {
      switchPauses--;
    }
  }
  await syncNow('enable');
  if (meta.key !== k || !meta.enabled) throw Error('同步设置已变化，请重新核对');
  if (meta.lastError) throw new Error(meta.lastError);
  return syncStatus();
}
export function disableSync() {
  refreshMeta();
  assertEditable(store.state);
  saveMeta({ ...meta, enabled: false, lastError: '' });
  invalidate();
  emit();
}

// 宝宝资料的修改时间；旧版本存下的生日没有时间 → 视为 1（会上传，但任何真正的修改都比它新）
function profileTime() {
  const st = store.state.settings;
  return st.profileUpdatedAt || (st.babyBirthday || st.babyName || st.babySex ? 1 : 0);
}

const lists = [
  { prefix: EV, type: 'event', key: 'events', normalize: normalizeEvent, up: 'upserts', del: 'deletes' },
  { prefix: PH, type: 'photo', key: 'photos', normalize: normalizePhoto, up: 'photosUpserts', del: 'photosDeletes' },
  { prefix: GR, type: 'growth', key: 'growth', normalize: normalizeGrowth, up: 'growthUpserts', del: 'growthDeletes' },
  { prefix: MD, type: 'med', key: 'meds', normalize: normalizeMed, up: 'medsUpserts', del: 'medsDeletes' },
];

function profileFields(st) {
  const { babyName = '', babyBirthday = '', babyBirthTime = '', babySex = '' } = st;
  return { babyName, babyBirthday, babyBirthTime, babySex };
}
const wirePhoto = photo => photo.thumbRemote ? { ...photo, thumbData: '' } : photo;

// v1.12.2：按字节/条数分批（Worker 限制：请求体 1MB、500 条、单条密文 32KB），留余量
const BATCH_BYTES = 700 * 1024, BATCH_COUNT = 300, ITEM_MAX = 32 * 1024;
const changeBytes = c => (c.data ? c.data.length : 0) + c.id.length + 80;
export function takeBatch(changes, skipped = []) {
  const batch = []; let bytes = 200;
  for (const c of changes) {
    const len = changeBytes(c);
    if (c.data && c.data.length > ITEM_MAX) { skipped.push(c.id); continue; }
    if (batch.length >= BATCH_COUNT || bytes + len > BATCH_BYTES) return { batch, rest: true };
    batch.push(c); bytes += len;
  }
  return { batch, rest: false };
}

// 仅按本批上限（条数/字节）逐条序列化和加密，避免多批上传时重复加密剩余未上传记录。
async function collectBatch(enc, meta, { excluded, skipped, carry, check }) {
  const batch = [];
  let bytes = 200;
  const now = Date.now();
  const ackedIds = Object.keys(meta.acked);

  const tryAdd = async (id, updatedAt, deleted, ref, prepare) => {
    if (batch.length >= BATCH_COUNT) return { full: true, carry: null };
    let change;
    let nextRef = ref;
    if (carry && carry.id === id && carry.updatedAt === updatedAt && carry.deleted === deleted &&
        (carry.match ? carry.match(ref) : carry.ref === ref)) {
      change = carry.change;
      nextRef = carry.ref;
    } else {
      const built = await prepare();
      change = built.change;
      nextRef = built.ref;
    }
    if (change.data && change.data.length > ITEM_MAX) {
      skipped.add(id);
      excluded.add(id);
      return { full: false };
    }
    const len = changeBytes(change);
    if (bytes + len > BATCH_BYTES) {
      return {
        full: true,
        carry: {
          id, updatedAt, deleted, ref: nextRef, change,
          ...(id === core.PROFILE_ID ? { match: cur => sameContent(nextRef, cur) } : {}),
        },
      };
    }
    batch.push(change);
    bytes += len;
    return { full: false };
  };

  for (const { prefix, type, key } of lists) {
    const rows = store.state[key];
    const present = new Set();
    for (const row of rows) {
      const id = prefix + row.id;
      present.add(id);
      if (meta.acked[id] === row.updatedAt && meta.dels[id] !== row.updatedAt) continue;
      if (excluded.has(id)) continue;
      const step = await tryAdd(id, row.updatedAt, false, row, async () => {
        let payload = row;
        if (prefix === PH) {
          check();
          // 大缩略图走照片服务，不占 Worker 单条 32KB；离线/失败保留本机原质量并重试。
          try { payload = await ensureRemoteThumb(row); } catch { /* 小图可暂用旧协议，大图留待下次 */ }
        }
        const rawRef = payload;
        if (prefix === PH) payload = wirePhoto(payload);
        const data = await core.seal(enc, id, payload.updatedAt, { type, [type]: payload });
        return { ref: rawRef, change: { id, updatedAt: payload.updatedAt, deleted: false, data } };
      });
      if (step.full) return { batch, rest: true, carry: step.carry };
    }
    for (const id of ackedIds) {
      if (!id.startsWith(prefix) || present.has(id) || excluded.has(id)) continue;
      const intent = store.state._local?.dels?.[id];
      const prevDel = meta.dels[id];
      // 仅对曾确认的记录推送删除。升级前没有操作时间时沿用旧策略。
      const delAt = intent
        ? (prevDel === meta.acked[id] ? Math.max(intent, meta.acked[id]) : intent)
        : (!prevDel || prevDel < meta.acked[id] ? Math.max(now, meta.acked[id] + 1) : prevDel);
      if (meta.acked[id] === delAt) continue;
      if (batch.length >= BATCH_COUNT) return { batch, rest: true, carry: null };
      const change = { id, updatedAt: delAt, deleted: true, data: null };
      const len = changeBytes(change);
      if (bytes + len > BATCH_BYTES) return { batch, rest: true, carry: null };
      meta.dels[id] = delAt;
      batch.push(change);
      bytes += len;
    }
  }
  // 每次喂养独立加密，避免不同手机同时记录同一天时覆盖对方。
  for (const record of store.careForSync()) {
    const id = CARE + record.id;
    if (meta.acked[id] === record.updatedAt || excluded.has(id)) continue;
    const deleted = record.deleted === true;
    const step = await tryAdd(id, record.updatedAt, deleted, record, async () => {
      const data = deleted ? null : await core.seal(enc, id, record.updatedAt, { type: 'care', record });
      return { ref: record, change: { id, updatedAt: record.updatedAt, deleted, data } };
    });
    if (step.full) return { batch, rest: true, carry: step.carry };
  }
  const st = store.state.settings;
  const pt = profileTime();
  if (pt && meta.acked[core.PROFILE_ID] !== pt && !excluded.has(core.PROFILE_ID)) {
    const fields = profileFields(st);
    const step = await tryAdd(core.PROFILE_ID, pt, false, fields, async () => {
      const data = await core.seal(enc, core.PROFILE_ID, pt, { type: 'profile', profile: fields });
      return { ref: fields, change: { id: core.PROFILE_ID, updatedAt: pt, deleted: false, data } };
    });
    if (step.full) return { batch, rest: true, carry: step.carry };
  }
  return { batch, rest: false, carry: null };
}

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

// 先逐条校验，再交给 store 一次落盘。旧载荷可缺编号和版本，由密文绑定的外层字段补齐。
async function decode(r, enc, type, id, normalize) {
  const { updatedAt } = r;
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 1 || !id ||
      (r.deleted != null && typeof r.deleted !== 'boolean')) throw Error();
  if (r.deleted) {
    if (r.data != null || type === 'profile') throw Error();
    return { id, updatedAt, deleted: true };
  }
  const obj = await core.unseal(enc, r.id, updatedAt, r.data);
  const row = obj?.[type === 'care' ? 'record' : type];
  if (obj?.type !== type || !object(row) || (row.id != null && row.id !== id) ||
      (row.updatedAt != null && row.updatedAt !== updatedAt)) throw Error();
  if (type === 'profile') {
    const fields = profileFields(row);
    if (!Object.keys(fields).some(k => Object.hasOwn(row, k)) ||
        Object.values(fields).some(v => typeof v !== 'string') ||
        (fields.babyBirthday && !date(fields.babyBirthday))) throw Error();
    // 旧版资料没有出生时刻或性别，交由 store 沿用已有字段。
    if (!Object.hasOwn(row, 'babyBirthTime')) delete fields.babyBirthTime;
    if (!Object.hasOwn(row, 'babySex')) delete fields.babySex;
    return { ...fields, updatedAt };
  }
  if (type === 'care') {
    const record = normalizeCare({ ...row, id, updatedAt, deleted: false });
    if (!record || row.deleted) throw Error();
    return record;
  }
  if (row.note != null && typeof row.note !== 'string') throw Error();
  if (type === 'event' && (!date(row.date) || typeof row.title !== 'string' ||
      (row.time != null && typeof row.time !== 'string') ||
      (row.scheduleId != null && typeof row.scheduleId !== 'string') ||
      (row.reminders != null && (!Array.isArray(row.reminders) || !row.reminders.every(object))))) throw Error();
  if (type === 'growth' && (!date(row.date) || [row.height, row.weight, row.head].some(
    n => n != null && (typeof n === 'object' || typeof n === 'boolean' || !Number.isFinite(Number(n)))))) throw Error();
  if (type === 'med' && typeof row.name !== 'string') throw Error();
  if (type === 'photo' && !row.takenAt && !row.uploadedAt && !row.createdAt && !row.mime) throw Error();
  return normalize({ createdAt: updatedAt, ...(type === 'photo' ? { uploadedAt: updatedAt } : {}), ...row, id, updatedAt });
}

// 归一化后比较实际同步字段。对象键序、随机 IV 和仅保存在本机的缩略图不构成冲突。
function sameContent(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameContent(a[k], b[k]));
}

async function applyRemote(records, enc, meta, check, joining = false) {
  const before = store.state;
  const batch = { care: [], profile: null, remoteDels: meta.dels, serverWinsTie: true };
  const incoming = { care: batch.care };
  const groups = [...lists, { prefix: CARE, key: 'care', type: 'care' }];
  const local = new Map();
  for (const { prefix, key, up, del } of groups) {
    if (up) {
      incoming[key] = batch[up] = [];
      batch[del] = [];
    }
    if (!joining) for (const row of before[key]) local.set(prefix + row.id, row);
  }
  if (!joining && profileTime()) local.set(core.PROFILE_ID, { ...profileFields(before.settings), updatedAt: profileTime() });
  const failed = [], conflicts = [];
  // 同一记录可能同时出现在 conflicts 和增量页，只应用最新状态一次。
  const unique = new Map();
  for (const r of records) {
    const prev = unique.get(r?.id);
    if (!prev || r.updatedAt > prev.updatedAt || (r.updatedAt === prev.updatedAt && (r.seq || 0) >= (prev.seq || 0))) {
      unique.set(r?.id, r);
    }
  }
  for (const r of unique.values()) {
    const rid = r?.id;
    const group = rid === core.PROFILE_ID ? { type: 'profile', prefix: '' } :
      groups.find(g => typeof rid === 'string' && rid.startsWith(g.prefix));
    if (!group && typeof rid === 'string' && rid) continue; // 兼容未来的新前缀
    let record;
    try {
      record = await decode(r, enc, group.type, rid.slice(group.prefix.length), group.normalize);
    } catch {
      if (joining) throw Error('新家庭数据解密失败，已保留原家庭数据');
      failed.push(rid);
      continue;
    }
    const cur = local.get(rid);
    const intent = !joining && meta.acked[rid] && before._local?.dels?.[rid];
    const localT = cur?.updatedAt ?? Math.max(meta.dels[rid] || 0, intent || 0);
    if (r.updatedAt < localT) continue;
    // 同时写入时，以 Worker 已落盘的第一份为准。包括旧 Worker 仅返回 conflicts 的场景。
    const tie = r.updatedAt === localT;
    const same = tie && (r.deleted ? !cur || cur.deleted :
      group.prefix === PH ? cur && sameContent(wirePhoto(cur), wirePhoto(record)) : sameContent(cur, record));
    if (tie && !same) conflicts.push(rid);
    meta.acked[rid] = r.updatedAt;
    if (r.deleted && group.del) meta.dels[rid] = r.updatedAt;
    else delete meta.dels[rid];
    if (same) continue;
    if (group.type === 'profile') batch.profile = record;
    else if (group.prefix === CARE) batch.care.push(record);
    else if (r.deleted) { if (cur) batch[group.del].push(cur.id); }
    else batch[group.up].push(record);
  }
  check();
  if (store.state !== before) throw Error('本机记录有变化，请重新同步');
  if (joining) return { ...incoming, profile: batch.profile };
  applying = true;
  try { store.applyRemote(batch); }
  finally { applying = false; }
  return { failed, conflicts };
}

// 两台设备各自「一键生成」了同一剂疫苗/同一次体检：只保留一条，其余删除（会同步到所有设备）。
// 优先保留：已设 iPhone 闹钟的 > 已完成的 > 最近修改的 > id 较小的（各设备数据一致时结果相同）
const rank = (e) => (e.alarmAdded ? 2 : 0) + (e.done ? 1 : 0);
function dedupeSchedules() {
  const keep = new Map();
  const drop = [];
  const order = [...store.events()].sort((a, b) => rank(b) - rank(a) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  for (const e of order) {
    if (!e.scheduleId) continue;
    if (keep.has(e.scheduleId)) drop.push(e.id); else keep.set(e.scheduleId, e.id);
  }
  // 同步合并的去重是系统写入，不能走本机角色受限的手动删除。
  if (drop.length) store.applyRemote({ deletes: drop });
  return drop.length;
}

export function syncNow(reason = '') {
  // 保护态在本次页面生命周期内不变。手动、自动入口都在生成变更之前中止，不写同步元数据。
  if (store.loadError) { emit(); return Promise.resolve(); }
  if (pauses || switchPauses) return Promise.resolve();
  try { refreshMeta(); } catch (e) { meta.lastError = e.message; emit(); return Promise.resolve(); }
  if (!syncAvailable() || !meta.enabled || !meta.key) return Promise.resolve();
  if (running) { again = true; return running; }
  const session = generation, key = meta.key;
  let expected = metaRaw;
  const check = () => {
    if (session !== generation || storage.getItem(LS) !== expected) throw Error('同步状态已变化');
    store.refresh();
  };
  const run = async () => {
      if (session !== generation) return;
      refreshMeta();
      if (!meta.enabled || meta.key !== key) return;
      expected = metaRaw;
      // 升级后重看一次旧游标以前的记录，包括旧客户端曾误确认的同版本分叉和漏拉。
      const appVer = String(window.BABY_CONFIG?.appVersion || meta.appVer || '');
      let since = meta.checkedTies && appVer === (meta.appVer || '') ? meta.cursor || 0 : 0;
      let safeCursor = since;
      const failed = new Set(), conflicts = new Set(), skipped = new Set(), quotaRejected = new Set(), excluded = new Set();
      // 后台轮询不抹去尚未看到的冲突提示。下一次手动核对成功后清除。
      const previousConflicts = reason === 'manual' ? 0 : meta.conflictCount || 0;
      let carry = null;
      for (let round = 0; round < 200; round++) {
        again = false;
        const { token, enc } = await keys(key);
        check();
        const pending = { acked: { ...meta.acked }, dels: { ...meta.dels } };
        const collected = await collectBatch(enc, pending, { excluded, skipped, carry, check });
        const changes = collected.batch;
        carry = collected.carry;
        if (collected.rest) again = true;
        check();
        const res = await core.syncRequest(syncApiBase(), token, { since, changes });
        check();
        const sent = new Map(changes.map((c) => [c.id, c]));
        // 下载落盘前绝不能确认，否则下轮会把没能保存的新记录当成本机删除。
        const acceptedSet = new Set(res.accepted || []);
        for (const id of acceptedSet) {
          const change = sent.get(id);
          if (!change) continue;
          pending.acked[id] = change.updatedAt;
          if (!change.deleted) delete pending.dels[id];
        }
        for (const id of res.rejected || []) {
          if (typeof id === 'string' && sent.has(id) && !acceptedSet.has(id)) {
            quotaRejected.add(id);
            excluded.add(id);
          }
        }
        const result = await applyRemote([...(res.conflicts || []), ...(res.changes || [])], enc, pending, check);
        check();
        for (const id of result.conflicts) conflicts.add(id);
        for (const id of result.failed) { failed.add(id); excluded.add(id); }
        // 继续用临时游标读取健康的后续页；磁盘停在首个失败页之前。冲突也可能来自旧游标之前。
        if (!failed.size) safeCursor = res.cursor;
        else if (res.conflicts?.some(r => failed.has(r?.id))) safeCursor = 0;
        since = res.cursor;
        if (!failed.size && dedupeSchedules()) again = true;
        saveMeta({ ...meta, ...pending, cursor: safeCursor, checkedTies: true, appVer,
          conflictCount: conflicts.size || previousConflicts, failedCount: failed.size }, expected);
        expected = metaRaw;
        if (!res.more && !again) break;
        if (round === 199) throw Error('同步尚未完成，请点「立即同步」重试');
      }
      const errors = [];
      if (failed.size) errors.push(incomplete(failed.size));
      if (quotaRejected.size) errors.push(`同步空间已满，有 ${quotaRejected.size} 条新增记录未上传（已有记录仍可修改或删除）`);
      if (skipped.size) errors.push(`有 ${skipped.size} 条数据太大未上传（如缩略图），其余已同步`);
      const lastError = errors.join('；');
      saveMeta({ ...meta, lastSyncAt: failed.size || quotaRejected.size ? meta.lastSyncAt : Date.now(), lastError }, expected);
  };
  running = Promise.resolve().then(async () => {
    try {
      emit();
      // 支持 Web Locks 时同一个本机空间串行拉取。降级时仍在每批收发和落盘前校验原文。
      const locks = globalThis.navigator?.locks;
      if (locks) await locks.request('babyrecord.sync.' + store.scope, run);
      else await run();
    } catch (e) {
      if (session !== generation || store.loadError) return;
      const lastError = e.message || String(e);
      try {
        if (storage.getItem(LS) !== expected) { refreshMeta(); return; }
        saveMeta({ ...meta, lastError }, expected);
      }
      catch { meta.lastError = lastError; } // 空间不足时仍向界面报告失败并允许重试。
      console.warn('云同步未完成，请查看设置中的同步状态');
    } finally {
      if (session === generation) { running = null; again = false; emit(); }
    }
  });
  return running;
}

// 打开时、每次修改后（1.5 秒防抖）、切回前台时、恢复联网时、前台每 2 分钟 同步一次
export function initSync() {
  if (store.loadError) { emit(); return; }
  try { refreshMeta(); } catch (e) { meta.lastError = e.message; emit(); return; }
  if (!syncAvailable()) return;
  store.subscribe((_, reason) => {
    if (applying || pauses || switchPauses || !meta.enabled || reason === 'external' || reason === 'isolate') return;
    clearTimeout(timer);
    timer = setTimeout(() => syncNow('change'), 1500);
  });
  document.addEventListener('visibilitychange', () => { if (meta.enabled) syncNow(document.hidden ? 'hidden' : 'visible'); });
  window.addEventListener('online', () => syncNow('online'));
  setInterval(() => { if (!document.hidden) syncNow('interval'); }, 120000);
  if (!pendingPairKey) syncNow('open');
}
