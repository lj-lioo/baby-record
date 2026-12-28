import { ensureRemoteThumb } from './photos.js';
// 云同步（可选）：多台设备、以及助手在盒子上用命令行添加的事项，双向同步。
// 只有 config.js 里配置了 syncApi（同步服务地址）才会显示/启用；数据在本机加密后再上传（见 sync-core.js）。
// 合并：每个事项按 updatedAt「最后写入者胜」；删除用 tombstone 同步；一键生成的计划按 scheduleId 去重。
import { store } from './store.js';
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
  storage.setItem(LS, raw);
  metaRaw = raw;
  meta = next;
}
function emit() { window.dispatchEvent(new CustomEvent('sync-status', { detail: syncStatus() })); }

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
  return merged => {
    if (!--pauses && merged && !store.loadError && meta.enabled) syncNow('resume');
  };
}

export function syncApiBase() { return String(meta.url || window.BABY_CONFIG?.syncApi || '').replace(/\/+$/, ''); }
export function syncAvailable() { return !!syncApiBase(); }
export function syncStatus() {
  return { available: syncAvailable(), enabled: !!(meta.enabled && meta.key && !store.loadError), key: meta.key || '', lastSyncAt: meta.lastSyncAt || 0, lastError: store.loadError || meta.lastError || '', running: !!running };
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
      const recordsById = new Map(), pending = { acked: {}, dels: {}, cursor: 0 };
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
      store.resetAll({ key: k, keepSettings: !switching, expected, incoming, pending });
      emit();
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
  saveMeta({ ...meta, enabled: false });
  invalidate();
  emit();
}

// 宝宝资料的修改时间；旧版本存下的生日没有时间 → 视为 1（会上传，但任何真正的修改都比它新）
function profileTime() {
  const st = store.state.settings;
  return st.profileUpdatedAt || (st.babyBirthday || st.babyName || st.babySex ? 1 : 0);
}

// 本机需要上传的变更
async function collectChanges(enc, meta, check) {
  const changes = [];
  const now = Date.now();
  const present = new Set();
  for (const e of store.events()) {
    const rid = EV + e.id;
    present.add(rid);
    if (meta.acked[rid] !== e.updatedAt) changes.push({ id: rid, updatedAt: e.updatedAt, deleted: false, data: await core.seal(enc, rid, e.updatedAt, { type: 'event', event: e }) });
  }
  // 之前同步过、现在本机没有了 → 本机删除了，发送删除标记
  for (const rid of Object.keys(meta.acked)) {
    if (!rid.startsWith(EV) || present.has(rid)) continue;
    if (!meta.dels[rid] || meta.dels[rid] < meta.acked[rid]) meta.dels[rid] = Math.max(now, meta.acked[rid] + 1);
    if (meta.acked[rid] !== meta.dels[rid]) changes.push({ id: rid, updatedAt: meta.dels[rid], deleted: true, data: null });
  }
  // 相册元数据（含缩略图）；原图密文不走这条通道
  const presentPh = new Set();
  for (const ph of store.photos()) {
    const rid = PH + ph.id;
    presentPh.add(rid);
    if (meta.acked[rid] !== ph.updatedAt) {
      check();
      // 大缩略图走照片服务，不占 Worker 单条 32KB；离线/失败保留本机原质量并重试。
      let photo = ph;
      try { photo = await ensureRemoteThumb(ph); } catch { /* 小图可暂用旧协议，大图留待下次 */ }
      const payload = photo.thumbRemote ? { ...photo, thumbData: '' } : photo;
      const data = await core.seal(enc, rid, photo.updatedAt, { type: 'photo', photo: payload });
      changes.push({ id: rid, updatedAt: photo.updatedAt, deleted: false, data });
    }
  }
  for (const rid of Object.keys(meta.acked)) {
    if (!rid.startsWith(PH) || presentPh.has(rid)) continue;
    if (!meta.dels[rid] || meta.dels[rid] < meta.acked[rid]) meta.dels[rid] = Math.max(now, meta.acked[rid] + 1);
    if (meta.acked[rid] !== meta.dels[rid]) changes.push({ id: rid, updatedAt: meta.dels[rid], deleted: true, data: null });
  }
  // 生长记录
  const presentGr = new Set();
  for (const gr of store.growth()) {
    const rid = GR + gr.id;
    presentGr.add(rid);
    if (meta.acked[rid] !== gr.updatedAt) {
      changes.push({ id: rid, updatedAt: gr.updatedAt, deleted: false,
        data: await core.seal(enc, rid, gr.updatedAt, { type: 'growth', growth: gr }) });
    }
  }
  for (const rid of Object.keys(meta.acked)) {
    if (!rid.startsWith(GR) || presentGr.has(rid)) continue;
    if (!meta.dels[rid] || meta.dels[rid] < meta.acked[rid]) meta.dels[rid] = Math.max(now, meta.acked[rid] + 1);
    if (meta.acked[rid] !== meta.dels[rid]) changes.push({ id: rid, updatedAt: meta.dels[rid], deleted: true, data: null });
  }
  // v1.12.0 用药记录
  const presentMd = new Set();
  for (const md of store.meds()) {
    const rid = MD + md.id;
    presentMd.add(rid);
    if (meta.acked[rid] !== md.updatedAt) {
      changes.push({ id: rid, updatedAt: md.updatedAt, deleted: false,
        data: await core.seal(enc, rid, md.updatedAt, { type: 'med', med: md }) });
    }
  }
  for (const rid of Object.keys(meta.acked)) {
    if (!rid.startsWith(MD) || presentMd.has(rid)) continue;
    if (!meta.dels[rid] || meta.dels[rid] < meta.acked[rid]) meta.dels[rid] = Math.max(now, meta.acked[rid] + 1);
    if (meta.acked[rid] !== meta.dels[rid]) changes.push({ id: rid, updatedAt: meta.dels[rid], deleted: true, data: null });
  }
  // 每次喂养独立加密，避免不同手机同时记录同一天时覆盖对方。
  for (const record of store.careForSync()) {
    const id = CARE + record.id;
    if (meta.acked[id] === record.updatedAt) continue;
    const deleted = record.deleted === true;
    const data = deleted ? null : await core.seal(enc, id, record.updatedAt, { type: 'care', record });
    changes.push({ id, updatedAt: record.updatedAt, deleted, data });
  }
  const st = store.state.settings;
  const pt = profileTime();
  if (pt && meta.acked[core.PROFILE_ID] !== pt) {
    changes.push({ id: core.PROFILE_ID, updatedAt: pt, deleted: false,
      data: await core.seal(enc, core.PROFILE_ID, pt, { type: 'profile', profile: {
        babyName: st.babyName, babyBirthday: st.babyBirthday, babyBirthTime: st.babyBirthTime, babySex: st.babySex,
      } }) });
  }
  return changes;
}

// v1.12.2：按字节/条数分批（Worker 限制：请求体 1MB、500 条、单条密文 32KB），留余量
const BATCH_BYTES = 700 * 1024, BATCH_COUNT = 300, ITEM_MAX = 32 * 1024;
export function takeBatch(changes, skipped = []) {
  const batch = []; let bytes = 200;
  for (const c of changes) {
    const len = (c.data ? c.data.length : 0) + c.id.length + 80;
    if (c.data && c.data.length > ITEM_MAX) { skipped.push(c.id); continue; }
    if (batch.length >= BATCH_COUNT || bytes + len > BATCH_BYTES) return { batch, rest: true };
    batch.push(c); bytes += len;
  }
  return { batch, rest: false };
}

// 应用服务器返回的记录（其他设备 / 盒子命令行的修改）
async function applyRemote(records, enc, meta, check, joining = false) {
  const before = store.state;
  const badJoin = () => Error('新家庭数据解密失败，已保留原家庭数据');
  const upserts = [], deletes = [];
  const photosUpserts = [], photosDeletes = [];
  const growthUpserts = [], growthDeletes = [];
  const medsUpserts = [], medsDeletes = [];
  const care = [];
  let profile = null;
  const index = (rows, prefix) => new Map(joining ? [] : rows.map(row => [prefix + row.id, row]));
  const local = index(store.events(), EV);
  const localPh = index(store.photos(), PH);
  const localGr = index(store.growth(), GR);
  const localMd = index(store.meds(), MD);
  for (const r of records) {
    if (r.id.startsWith(EV)) {
      const cur = local.get(r.id);
      const localT = cur ? cur.updatedAt : (meta.dels[r.id] || 0);
      if (r.updatedAt <= localT) { if (r.updatedAt === localT) meta.acked[r.id] = r.updatedAt; continue; }
      if (r.deleted) {
        if (cur) deletes.push(cur.id);
        meta.dels[r.id] = r.updatedAt;
      } else {
        let obj;
        try { obj = await core.unseal(enc, r.id, r.updatedAt, r.data); } catch (e) { if (joining) throw badJoin(); console.warn('无法解密', r.id, e); continue; }
        if (obj?.type !== 'event' || !obj.event) { if (joining) throw badJoin(); continue; }
        upserts.push({ ...obj.event, id: r.id.slice(EV.length), updatedAt: r.updatedAt });
        delete meta.dels[r.id];
      }
      meta.acked[r.id] = r.updatedAt;
    } else if (r.id.startsWith(PH)) {
      const cur = localPh.get(r.id);
      const localT = cur ? cur.updatedAt : (meta.dels[r.id] || 0);
      if (r.updatedAt <= localT) { if (r.updatedAt === localT) meta.acked[r.id] = r.updatedAt; continue; }
      if (r.deleted) {
        if (cur) photosDeletes.push(cur.id);
        meta.dels[r.id] = r.updatedAt;
      } else {
        let obj;
        try { obj = await core.unseal(enc, r.id, r.updatedAt, r.data); } catch (e) { if (joining) throw badJoin(); console.warn('无法解密相册', r.id, e); continue; }
        if (obj?.type !== 'photo' || !obj.photo) { if (joining) throw badJoin(); continue; }
        photosUpserts.push({ ...obj.photo, id: r.id.slice(PH.length), updatedAt: r.updatedAt });
        delete meta.dels[r.id];
      }
      meta.acked[r.id] = r.updatedAt;
    } else if (r.id.startsWith(GR)) {
      const cur = localGr.get(r.id);
      const localT = cur ? cur.updatedAt : (meta.dels[r.id] || 0);
      if (r.updatedAt <= localT) { if (r.updatedAt === localT) meta.acked[r.id] = r.updatedAt; continue; }
      if (r.deleted) {
        if (cur) growthDeletes.push(cur.id);
        meta.dels[r.id] = r.updatedAt;
      } else {
        let obj;
        try { obj = await core.unseal(enc, r.id, r.updatedAt, r.data); } catch (e) { if (joining) throw badJoin(); console.warn('无法解密生长', r.id, e); continue; }
        if (obj?.type !== 'growth' || !obj.growth) { if (joining) throw badJoin(); continue; }
        growthUpserts.push({ ...obj.growth, id: r.id.slice(GR.length), updatedAt: r.updatedAt });
        delete meta.dels[r.id];
      }
      meta.acked[r.id] = r.updatedAt;
    } else if (r.id.startsWith(MD)) {
      const cur = localMd.get(r.id);
      const localT = cur ? cur.updatedAt : (meta.dels[r.id] || 0);
      if (r.updatedAt <= localT) { if (r.updatedAt === localT) meta.acked[r.id] = r.updatedAt; continue; }
      if (r.deleted) {
        if (cur) medsDeletes.push(cur.id);
        meta.dels[r.id] = r.updatedAt;
      } else {
        let obj;
        try { obj = await core.unseal(enc, r.id, r.updatedAt, r.data); } catch (e) { if (joining) throw badJoin(); console.warn('无法解密用药', r.id, e); continue; }
        if (obj?.type !== 'med' || !obj.med) { if (joining) throw badJoin(); continue; }
        medsUpserts.push({ ...obj.med, id: r.id.slice(MD.length), updatedAt: r.updatedAt });
        delete meta.dels[r.id];
      }
      meta.acked[r.id] = r.updatedAt;
    } else if (r.id.startsWith(CARE)) {
      const id = r.id.slice(CARE.length);
      const updatedAt = r.updatedAt;
      if (r.deleted) {
        care.push({ id, updatedAt, deleted: true });
      } else {
        let obj;
        try { obj = await core.unseal(enc, r.id, updatedAt, r.data); }
        catch (e) { if (joining) throw badJoin(); console.warn('无法解密照护记录', r.id, e); continue; }
        const record = obj?.type === 'care' && normalizeCare({ ...obj.record, id, updatedAt, deleted: false });
        if (!record) { if (joining) throw badJoin(); continue; }
        care.push(record);
      }
    } else if (r.id === core.PROFILE_ID && !r.deleted) {
      if (!joining && r.updatedAt <= profileTime()) { meta.acked[r.id] = Math.max(meta.acked[r.id] || 0, r.updatedAt); continue; }
      try {
        const obj = await core.unseal(enc, r.id, r.updatedAt, r.data);
        if (joining && (obj?.type !== 'profile' || !obj.profile)) throw badJoin();
        profile = { ...obj.profile, updatedAt: r.updatedAt };
        meta.acked[r.id] = r.updatedAt;
      } catch (e) { if (joining) throw badJoin(); console.warn('无法解密资料', e); }
    }
  }
  check();
  if (store.state !== before) throw Error('本机记录有变化，请重新同步');
  applying = true;
  try {
    if (!joining) store.applyRemote({ upserts, deletes, photosUpserts, photosDeletes, growthUpserts, growthDeletes, medsUpserts, medsDeletes, profile, care });
    for (const record of care) {
      const id = CARE + record.id;
      meta.acked[id] = Math.max(meta.acked[id] || 0, record.updatedAt);
    }
  } finally { applying = false; }
  if (joining) return { events: upserts, photos: photosUpserts, growth: growthUpserts, meds: medsUpserts, care, profile };
  return upserts.length + deletes.length + photosUpserts.length + photosDeletes.length + growthUpserts.length + growthDeletes.length + medsUpserts.length + medsDeletes.length + (profile ? 1 : 0);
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
      let skippedAll = [];
      for (let round = 0; round < 200; round++) {
        again = false;
        const { token, enc } = await keys(key);
        check();
        const pending = { acked: { ...meta.acked }, dels: { ...meta.dels } };
        const skipped = [];
        const { batch: changes, rest } = takeBatch(await collectChanges(enc, pending, check), skipped);
        skippedAll = skipped;
        if (rest) again = true;
        check();
        const res = await core.syncRequest(syncApiBase(), token, { since: meta.cursor || 0, changes });
        check();
        const sent = new Map(changes.map((c) => [c.id, c]));
        // 下载落盘前绝不能确认，否则下轮会把没能保存的新记录当成本机删除。
        for (const id of res.accepted || []) {
          const change = sent.get(id);
          pending.acked[id] = change.updatedAt;
          if (!change.deleted) delete pending.dels[id];
        }
        await applyRemote([...(res.conflicts || []), ...(res.changes || [])], enc, pending, check);
        check();
        if (dedupeSchedules()) again = true;
        saveMeta({ ...meta, ...pending, cursor: res.cursor }, expected);
        expected = metaRaw;
        if (!res.more && !again) break;
      }
      const lastError = skippedAll.length ? `有 ${skippedAll.length} 条数据太大未上传（如缩略图），其余已同步` : '';
      saveMeta({ ...meta, lastSyncAt: Date.now(), lastError }, expected);
  };
  running = Promise.resolve().then(async () => {
    emit();
    try {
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
      console.warn('云同步失败', reason, e);
    } finally {
      if (session === generation) { running = null; emit(); }
    }
  });
  return running;
}

// 打开时、每次修改后（1.5 秒防抖）、切回前台时、恢复联网时、前台每 2 分钟 同步一次
export function initSync() {
  if (store.loadError) { emit(); return; }
  try { refreshMeta(); } catch (e) { meta.lastError = e.message; emit(); return; }
  if (!syncAvailable()) return;
  // v1.12.1：版本升级后游标归零。旧版不认识的前缀（如当时还没有的 gr:/md:）会被跳过但仍推进 cursor，导致升级后永远拉不到。
  const ver = String(window.BABY_CONFIG?.appVersion || '');
  if (ver && meta.appVer !== ver) {
    try { saveMeta({ ...meta, cursor: 0, appVer: ver }); }
    catch (e) { meta.lastError = e.message || String(e); emit(); return; }
  }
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
