import { ensureRemoteThumb } from './photos.js';
// 云同步（可选）：多台设备、以及助手在盒子上用命令行添加的事项，双向同步。
// 只有 config.js 里配置了 syncApi（同步服务地址）才会显示/启用；数据在本机加密后再上传（见 sync-core.js）。
// 合并：每个事项按 updatedAt「最后写入者胜」；删除用 tombstone 同步；一键生成的计划按 scheduleId 去重。
import { store } from './store.js';
import * as core from './sync-core.js';
import { normalizeCare } from './care.js';

const LS = 'babyrecord.sync';
const EV = core.EVENT_PREFIX;
const PH = core.PHOTO_PREFIX;
const GR = core.GROWTH_PREFIX;
const MD = core.MEDS_PREFIX;
const CARE = core.CARE_PREFIX;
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

function loadMeta() {
  try { return { acked: {}, dels: {}, cursor: 0, ...JSON.parse(localStorage.getItem(LS) || '{}') }; } catch { return { acked: {}, dels: {}, cursor: 0 }; }
}
function saveMeta(next) {
  localStorage.setItem(LS, JSON.stringify(next));
  meta = next;
}
function emit() { window.dispatchEvent(new CustomEvent('sync-status', { detail: syncStatus() })); }

export function syncApiBase() { return String(meta.url || window.BABY_CONFIG?.syncApi || '').replace(/\/+$/, ''); }
export function syncAvailable() { return !!syncApiBase(); }
export function syncStatus() {
  return { available: syncAvailable(), enabled: !!(meta.enabled && meta.key), key: meta.key || '', lastSyncAt: meta.lastSyncAt || 0, lastError: store.loadError || meta.lastError || '', running: !!running };
}

async function keys() {
  if (!keysCache || keysCache.key !== meta.key) keysCache = { key: meta.key, ...(await core.deriveKeys(meta.key)) };
  return keysCache;
}

// 开启同步：没有密钥就生成一个；key 参数 = 在另一台设备上粘贴的密钥
export async function enableSync(key) {
  if (store.loadError) throw new Error(store.loadError);
  const k = key ? core.extractSyncKey(key) : (meta.key || core.newSyncKey());
  if (!k) throw new Error('同步密钥格式不正确（应以 brs1_ 开头）');
  saveMeta(k !== meta.key ? { enabled: true, key: k, url: meta.url, acked: {}, dels: {}, cursor: 0 }
    : { ...meta, enabled: true });
  await syncNow('enable');
  if (meta.lastError) throw new Error(meta.lastError);
  return syncStatus();
}
export function disableSync() { saveMeta({ ...meta, enabled: false }); emit(); }

// 宝宝资料的修改时间；旧版本存下的生日没有时间 → 视为 1（会上传，但任何真正的修改都比它新）
function profileTime() {
  const st = store.state.settings;
  return st.profileUpdatedAt || (st.babyBirthday || st.babyName || st.babySex ? 1 : 0);
}

// 本机需要上传的变更
async function collectChanges(enc) {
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
    if (!meta.dels[rid]) meta.dels[rid] = Math.max(now, meta.acked[rid] + 1);
    if (meta.acked[rid] !== meta.dels[rid]) changes.push({ id: rid, updatedAt: meta.dels[rid], deleted: true, data: null });
  }
  // 相册元数据（含缩略图）；原图密文不走这条通道
  const presentPh = new Set();
  for (const ph of store.photos()) {
    const rid = PH + ph.id;
    presentPh.add(rid);
    if (meta.acked[rid] !== ph.updatedAt) {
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
    if (!meta.dels[rid]) meta.dels[rid] = Math.max(now, meta.acked[rid] + 1);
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
    if (!meta.dels[rid]) meta.dels[rid] = Math.max(now, meta.acked[rid] + 1);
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
    if (!meta.dels[rid]) meta.dels[rid] = Math.max(now, meta.acked[rid] + 1);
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
async function applyRemote(records, enc, meta) {
  const upserts = [], deletes = [];
  const photosUpserts = [], photosDeletes = [];
  const growthUpserts = [], growthDeletes = [];
  const medsUpserts = [], medsDeletes = [];
  const care = [];
  let profile = null;
  const local = new Map(store.events().map((e) => [EV + e.id, e]));
  const localPh = new Map(store.photos().map((p) => [PH + p.id, p]));
  const localGr = new Map(store.growth().map((g) => [GR + g.id, g]));
  const localMd = new Map(store.meds().map((m) => [MD + m.id, m]));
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
        try { obj = await core.unseal(enc, r.id, r.updatedAt, r.data); } catch (e) { console.warn('无法解密', r.id, e); continue; }
        if (obj?.type !== 'event' || !obj.event) continue;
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
        try { obj = await core.unseal(enc, r.id, r.updatedAt, r.data); } catch (e) { console.warn('无法解密相册', r.id, e); continue; }
        if (obj?.type !== 'photo' || !obj.photo) continue;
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
        try { obj = await core.unseal(enc, r.id, r.updatedAt, r.data); } catch (e) { console.warn('无法解密生长', r.id, e); continue; }
        if (obj?.type !== 'growth' || !obj.growth) continue;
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
        try { obj = await core.unseal(enc, r.id, r.updatedAt, r.data); } catch (e) { console.warn('无法解密用药', r.id, e); continue; }
        if (obj?.type !== 'med' || !obj.med) continue;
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
        catch (e) { console.warn('无法解密照护记录', r.id, e); continue; }
        const record = obj?.type === 'care' && normalizeCare({ ...obj.record, id, updatedAt, deleted: false });
        if (record) care.push(record);
      }
    } else if (r.id === core.PROFILE_ID && !r.deleted) {
      if (r.updatedAt <= profileTime()) { meta.acked[r.id] = Math.max(meta.acked[r.id] || 0, r.updatedAt); continue; }
      try {
        const obj = await core.unseal(enc, r.id, r.updatedAt, r.data);
        profile = { ...obj.profile, updatedAt: r.updatedAt };
        meta.acked[r.id] = r.updatedAt;
      } catch (e) { console.warn('无法解密资料', e); }
    }
  }
  applying = true;
  try {
    store.applyRemote({ upserts, deletes, photosUpserts, photosDeletes, growthUpserts, growthDeletes, medsUpserts, medsDeletes, profile, care });
    for (const record of care) {
      const id = CARE + record.id;
      meta.acked[id] = Math.max(meta.acked[id] || 0, record.updatedAt);
    }
  } finally { applying = false; }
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
  if (drop.length) store.deleteEvents(drop);
  return drop.length;
}

export function syncNow(reason = '') {
  // 保护态在本次页面生命周期内不变。手动、自动入口都在生成变更之前中止，不写同步元数据。
  if (store.loadError) { emit(); return Promise.resolve(); }
  if (!syncAvailable() || !meta.enabled || !meta.key) return Promise.resolve();
  if (running) { again = true; return running; }
  running = (async () => {
    emit();
    try {
      let skippedAll = [];
      for (let round = 0; round < 200; round++) {
        again = false;
        const { token, enc } = await keys();
        const skipped = [];
        const { batch: changes, rest } = takeBatch(await collectChanges(enc), skipped);
        skippedAll = skipped;
        if (rest) again = true;
        const res = await core.syncRequest(syncApiBase(), token, { since: meta.cursor || 0, changes });
        const sent = new Map(changes.map((c) => [c.id, c.updatedAt]));
        // 下载落盘前绝不能确认，否则下轮会把没能保存的新记录当成本机删除。
        const pending = { acked: { ...meta.acked }, dels: { ...meta.dels } };
        for (const id of res.accepted || []) pending.acked[id] = sent.get(id);
        await applyRemote([...(res.conflicts || []), ...(res.changes || [])], enc, pending);
        if (dedupeSchedules()) again = true;
        saveMeta({ ...meta, ...pending, cursor: res.cursor });
        if (!res.more && !again) break;
      }
      const lastError = skippedAll.length ? `有 ${skippedAll.length} 条数据太大未上传（如缩略图），其余已同步` : '';
      saveMeta({ ...meta, lastSyncAt: Date.now(), lastError });
    } catch (e) {
      const lastError = e.message || String(e);
      try { saveMeta({ ...meta, lastError }); }
      catch { meta.lastError = lastError; } // 空间不足时仍向界面报告失败并允许重试。
      console.warn('云同步失败', reason, e);
    } finally {
      running = null;
      emit();
    }
  })();
  return running;
}

// 打开时、每次修改后（1.5 秒防抖）、切回前台时、恢复联网时、前台每 2 分钟 同步一次
export function initSync() {
  if (store.loadError) { emit(); return; }
  if (!syncAvailable()) return;
  // v1.12.1：版本升级后游标归零。旧版不认识的前缀（如当时还没有的 gr:/md:）会被跳过但仍推进 cursor，导致升级后永远拉不到。
  const ver = String(window.BABY_CONFIG?.appVersion || '');
  if (ver && meta.appVer !== ver) {
    try { saveMeta({ ...meta, cursor: 0, appVer: ver }); }
    catch (e) { meta.lastError = e.message || String(e); emit(); return; }
  }
  store.subscribe(() => {
    if (applying || !meta.enabled) return;
    clearTimeout(timer);
    timer = setTimeout(() => syncNow('change'), 1500);
  });
  document.addEventListener('visibilitychange', () => { if (meta.enabled) syncNow(document.hidden ? 'hidden' : 'visible'); });
  window.addEventListener('online', () => syncNow('online'));
  setInterval(() => { if (!document.hidden) syncNow('interval'); }, 120000);
  syncNow('open');
}
