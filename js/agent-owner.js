import { channel, issue, validate, danger } from './agent-channel.js';
import { store } from './store.js';
import { canEditEvents, isAdmin } from './roles.js';
import { syncStatus, syncApiBase, syncNow } from './sync.js';
import { eventDoseKey } from './care.js';
import { isBath } from './bath.js';
import { daysBetween, addDays } from './dates.js';
import { keyFingerprint } from './sync-core.js';

export const eligible = e => typeof e?.title === 'string' && e.title.length <= 60 && e.category === 'other' &&
  !e.done && !e.cancelled && !e.canceled && !e.deleted && !e.scheduleId && !e.bathDue &&
  !('specialType' in e || 'type' in e || 'kind' in e) && !isBath(e) &&
  !eventDoseKey(e) && !danger.test(e.title.normalize('NFKC').replace(/\s/g,'')) && !e.alarmAdded;
const storageKey = () => 'babyrecord.agenda.' + keyFingerprint(syncStatus().key);
const hasFamilyKey = () => !!(!store.loadError && keyFingerprint(syncStatus().key));
const reject = message => Object.assign(Error(message), { agentReject: true });
const alreadyAppliedErr = () => Object.assign(Error('请求已处理'), { alreadyApplied: true });

// 兼容旧版已撤销但尚未写入 revokeState 的记录：只要仍留有 secret 即视为远端撤权待完成。
export const isRevokePending = g => !!(g?.revoked && (g.revokeState === 'pending' || (!g.revokeState && g.secret)));

function readRaw(key = storageKey()) {
  const raw = localStorage.getItem(key);
  if (raw == null) return { raw, list: [] };
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) throw Error('授权记录格式异常，请核对本机数据');
  return { raw, list };
}
function findDiskGrant(key, id) {
  if (!hasFamilyKey()) return null;
  try { return readRaw(key).list.find(item => item.id === id) || null; }
  catch { return null; }
}
export function grants() {
  if (!hasFamilyKey()) return [];
  try { return readRaw(storageKey()).list; }
  catch { return []; }
}
export function pendingRevokes() {
  return grants().filter(isRevokePending);
}
function notifyGrants() {
  globalThis.window?.dispatchEvent?.(new CustomEvent('agent-grants-changed', {
    detail: { pending: pendingRevokes().length },
  }));
}
function saveNew(g, expectedKey, scope) {
  store.assertScope(scope);
  if (storageKey() !== expectedKey || !hasFamilyKey()) throw Error('本机家庭已变化，操作已停止');
  const { raw, list } = readRaw(expectedKey);
  if (localStorage.getItem(expectedKey) !== raw) throw Error('另一页已更新授权记录，请重试');
  const next = [...list.filter(x => x.id !== g.id), g];
  localStorage.setItem(expectedKey, JSON.stringify(next));
  notifyGrants();
}
function updateGrant(id, expectedKey, scope, mutate) {
  store.assertScope(scope);
  if (storageKey() !== expectedKey || !hasFamilyKey()) throw Error('本机家庭已变化，操作已停止');
  const { raw, list } = readRaw(expectedKey);
  const existing = list.find(x => x.id === id);
  if (!existing) return null;
  const next = mutate(existing);
  if (!next) return existing;
  if (localStorage.getItem(expectedKey) !== raw) throw Error('另一页已更新授权记录，请重试');
  localStorage.setItem(expectedKey, JSON.stringify([...list.filter(x => x.id !== id), next]));
  notifyGrants();
  return next;
}
export function snapshot(g) {
  const events = store.events().filter(e => g.ids.includes(e.id) && eligible(e))
    .map(({id,title,date,time,updatedAt})=>({id,title,date,time,version:updatedAt}));
  return {write:g.write,events:events.sort((a,b)=>a.date.localeCompare(b.date))};
}

function hasCreateConflict(events, title, dates, time) {
  return dates.some(date => events.some(e => !e.done && e.title === title && e.date === date && e.time === time));
}

// 权限、可操作的编号、幂等记录都以授权手机的本地记录为准。
// 日程写入与授权历史在 store.applyAgentEvents 中原子提交，任意一步失败整体回滚。
export function applyRequest(g, id, x) {
  if (!g?.write || g.revoked) throw reject('未授权');
  if (!isAdmin() || !canEditEvents()) throw Error('当前身份不能修改日程');
  const key = storageKey();
  const scope = store.scope;
  const checkAlreadyApplied = () => {
    if (storageKey() !== key || store.scope !== scope || !hasFamilyKey()) return null;
    const diskLatest = findDiskGrant(key, g.id);
    return diskLatest?.history?.some(h => h.id === id) ? diskLatest : null;
  };
  // 先核对磁盘历史：双标签页并发或陈旧 grant 已落盘时直接短路，避免前置版本/冲突检查误判 rejected。
  const existingDisk = checkAlreadyApplied();
  if (existingDisk) {
    g.ids = existingDisk.ids;
    g.history = existingDisk.history;
    return;
  }
  if (g.history.some(h=>h.id===id)) throw reject('请求已处理');
  let dates;
  try { dates = validate(x); } catch (e) { throw reject(e.message); }
  if (g.history.length>=250 || g.ids.length + (x.action==='create'?dates.length:0)>64) throw reject('已到授权上限，请重新授权');
  const title = x.title.trim();
  const before = x.action === 'update' ? store.getEvent(x.id) : null;
  let list;
  if (x.action === 'update') {
    if (!g.ids.includes(x.id) || !eligible(before) || before.updatedAt !== x.version) throw reject('未共享或版本有变化，请重新查询');
    if (before.time && !x.time && before.reminders.some(r=>r.kind==='preset' && !['eve20','morning8'].includes(r.preset)))
      throw reject('该日程含定时提醒，请保留具体时间');
    const delta = daysBetween(before.date,x.date);
    const reminders = before.reminders.map(r=>r.kind==='abs' && r.at
      ? {...r, at:addDays(r.at.slice(0,10),delta)+r.at.slice(10)} : r);
    list = [{...before,title,date:x.date,time:x.time,reminders}];
  } else {
    if (hasCreateConflict(store.events(), title, dates, x.time))
      throw reject('日程有冲突，请核对后再添加');
    list = dates.map(date=>({id:'ai-'+crypto.randomUUID(),category:'other',title,date,time:x.time,
      reminders:[{id:'a',kind:'preset',preset:x.time?'m0':'morning8'}]}));
  }
  if (!list.every(eligible)) throw reject('仅支持普通日程');
  let committed = null;
  try {
    store.applyAgentEvents({
      upserts: list,
      authorize: data => {
        if (checkAlreadyApplied()) throw alreadyAppliedErr();
        if (x.action === 'update') {
          const cur = data.events.find(e => e.id === x.id && !e.cancelled);
          if (!cur || !eligible(cur) || cur.updatedAt !== x.version) throw reject('未共享或版本有变化，请重新查询');
        } else if (hasCreateConflict(data.events, title, dates, x.time)) {
          throw reject('日程有冲突，请核对后再添加');
        }
      },
      extraWrites: finalState => {
        if (storageKey() !== key || store.scope !== scope || !hasFamilyKey()) throw Error('本机家庭已变化，操作已停止');
        const { raw, list: all } = readRaw(key);
        const latest = all.find(item => item.id === g.id);
        if (!latest || !latest.write || latest.revoked) throw reject('未授权');
        if (latest.history.some(h => h.id === id)) throw alreadyAppliedErr();
        if (latest.history.length >= 250 || latest.ids.length + (before ? 0 : list.length) > 64) {
          throw reject('已到授权上限，请重新授权');
        }
        if (before && !latest.ids.includes(x.id)) throw reject('未共享或版本有变化，请重新查询');
        const after = list.map(e => ({ id: e.id, version: finalState.events.find(ev => ev.id === e.id).updatedAt }));
        const ids = before ? latest.ids : [...latest.ids, ...list.map(e => e.id)];
        const history = [{ id, before, after, title, date: x.date, at: Date.now() }, ...latest.history];
        committed = { ...latest, ids, history };
        return [{ key, value: JSON.stringify([...all.filter(item => item.id !== g.id), committed]), expected: raw }];
      },
    });
  } catch (e) {
    if (e?.alreadyApplied) {
      const diskLatest = checkAlreadyApplied();
      if (diskLatest) {
        g.ids = diskLatest.ids;
        g.history = diskLatest.history;
      }
      return;
    }
    throw e;
  }
  g.ids = committed.ids;
  g.history = committed.history;
  notifyGrants();
}
export function undo(g,id) {
  const h=g?.history?.find(item=>item.id===id);
  if (!isAdmin() || !h || h.undone || h.after.some(a=>store.getEvent(a.id)?.updatedAt!==a.version))
    throw Error('记录已变化，请在日程中核对');
  const key = storageKey();
  const scope = store.scope;
  let committed = null;
  store.applyAgentEvents({
    upserts: h.before ? [h.before] : [],
    deletes: h.before ? [] : h.after.map(a => a.id),
    authorize: data => {
      if (h.after.some(a => data.events.find(e => e.id === a.id && !e.cancelled)?.updatedAt !== a.version)) {
        throw Error('记录已变化，请在日程中核对');
      }
    },
    extraWrites: () => {
      if (storageKey() !== key || store.scope !== scope || !hasFamilyKey()) throw Error('本机家庭已变化，操作已停止');
      const { raw, list: all } = readRaw(key);
      const latest = all.find(item => item.id === g.id);
      const latestH = latest?.history.find(item => item.id === id);
      if (!latest || !latestH || latestH.undone) throw Error('记录已变化，请在日程中核对');
      committed = {
        ...latest,
        history: latest.history.map(item => item.id === id ? { ...item, undone: true } : item),
      };
      return [{ key, value: JSON.stringify([...all.filter(item => item.id !== g.id), committed]), expected: raw }];
    },
  });
  h.undone = true;
  g.history = committed.history;
  notifyGrants();
}

const current = (id, key, scope) => storageKey()===key && store.scope===scope && isAdmin() && syncStatus().enabled &&
  grants().some(x=>x.id===id && !x.revoked);
export async function grant(name,write,ids) {
  const key=storageKey();
  const scope=store.scope;
  if (!isAdmin() || !syncStatus().enabled || !hasFamilyKey()) throw Error('请先以爸妈身份开启家庭同步');
  if (ids.length>40) throw Error('一次最多共享 40 项');
  const g={id:crypto.randomUUID(),name,write,ids,secret:issue(),history:[]};
  const box=await channel(syncApiBase(),g.secret);
  store.assertScope(scope);
  if (key!==storageKey() || !isAdmin() || !syncStatus().enabled) throw Error('授权环境已变化');
  if (!await box.put('view',snapshot(g))) throw Error('连接失败');
  saveNew(g, key, scope);
  return g;
}

async function completeRevoke(grantId, key, scope) {
  store.assertScope(scope);
  if (storageKey() !== key || !isAdmin() || !hasFamilyKey()) throw Error('授权环境已变化');
  const latest = readRaw(key).list.find(x => x.id === grantId);
  if (!latest || !latest.revoked) return false;
  if (!isRevokePending(latest)) return true;
  if (!latest.secret) throw Error('缺少撤权凭据，无法完成远端清理');
  try {
    const box = await channel(syncApiBase(), latest.secret);
    let ok = await box.put('view', { revoked: true }, Number.MAX_SAFE_INTEGER);
    if (!ok) {
      // 随机 IV 会让同版本的重复写入走 conflicts，重读确认远端已生效即视为完成。
      const items = await box.read();
      ok = items.get('view')?.revoked === true;
    }
    if (!ok) throw Error('远端撤权尚未完成');
  } catch (err) {
    if (storageKey() === key && store.scope === scope && !store.loadError) {
      try {
        updateGrant(grantId, key, scope, cur => cur.revoked && isRevokePending(cur) ? {
          ...cur,
          revokeState: 'pending',
          revokeError: err.message || '远端撤权尚未完成',
          revokeLastAttemptAt: Date.now(),
        } : null);
      } catch { /* 存储异常时不覆盖原始撤权错误 */ }
    }
    throw err;
  }
  if (storageKey() !== key || store.scope !== scope || !isAdmin() || store.loadError) return false;
  updateGrant(grantId, key, scope, cur => {
    if (!cur.revoked) return null;
    const { secret, revokeError, ...rest } = cur;
    return { ...rest, revoked: true, revokeState: 'done', remoteRevokedAt: Date.now(), revokeLastAttemptAt: Date.now() };
  });
  return true;
}

export async function revoke(g) {
  if (!isAdmin()) throw Error('权限不足');
  if (!g?.id) throw Error('授权记录无效');
  const key = storageKey();
  const scope = store.scope;
  const saved = updateGrant(g.id, key, scope, cur => {
    if (cur.revoked && !isRevokePending(cur)) return null;
    return {
      ...cur,
      revoked: true,
      revokeState: cur.secret ? 'pending' : 'done',
      revokeRequestedAt: cur.revokeRequestedAt || Date.now(),
      revokeError: '',
    };
  });
  if (!saved) throw Error('授权记录已不存在');
  g.revoked = true;
  if (!isRevokePending(saved)) {
    delete g.secret;
    g.revokeState = 'done';
    return;
  }
  g.revokeState = 'pending';
  const done = await completeRevoke(g.id, key, scope);
  if (done) {
    delete g.secret;
    g.revokeState = 'done';
  }
}

async function receive(g, key, scope) {
  const latestStart = grants().find(x => x.id === g.id);
  if (!latestStart || !current(g.id, key, scope)) return;
  const box=await channel(syncApiBase(),latestStart.secret);
  const data=await box.read();
  if (!current(g.id, key, scope) || data.get('view')?.revoked) return;
  let count=0;
  for(const [k,x] of data) {
    if (!/^q:[\w-]{8,48}$/.test(k)) continue;
    const id=k.slice(2);
    const latest = grants().find(item => item.id === g.id);
    if (!latest || !current(g.id, key, scope)) return;
    if (data.has('r:'+id)) {
      if (data.get('r:'+id)?.status==='applied' && latest.history.some(h=>h.id===id && h.undone))
        await box.put('r:'+id,{status:'undone'});
      continue;
    }
    if (++count>8) break;
    let result;
    const prior=latest.history.find(h=>h.id===id);
    if (prior) result={status:prior.undone?'undone':'applied'};
    else {
      try {
        applyRequest(latest,id,x);
        result={status:'applied'};
      } catch (e) {
        const refreshed = grants().find(item => item.id === g.id)?.history.find(h => h.id === id);
        if (e?.alreadyApplied || refreshed) {
          result = { status: refreshed?.undone ? 'undone' : 'applied' };
        } else if (e?.agentReject) {
          result = { status: 'rejected', message: e.message };
        } else {
          // 存储失败或环境变化时不写 rejected，保持远端 pending 以便恢复后安全重试。
          throw e;
        }
      }
    }
    if (!current(g.id, key, scope)) return;
    await box.put('r:'+id,result);
  }
  const latestEnd = grants().find(item => item.id === g.id);
  if (!latestEnd || !current(g.id, key, scope)) return;
  const view=snapshot(latestEnd);
  if (JSON.stringify(view)!==JSON.stringify(data.get('view'))) await box.put('view',view);
}
let busy;
export function refreshAgents() {
  if (busy) return busy;
  const key=storageKey();
  const scope=store.scope;
  if (!isAdmin() || !syncStatus().enabled || !hasFamilyKey()) return;
  const all = grants();
  const pending = all.filter(isRevokePending);
  const active = all.filter(g => !g.revoked);
  if (!pending.length && !active.length) return;
  busy=(async()=>{
    const errors=[];
    // 先重试远端撤权，不依赖家庭同步恢复，且绝不执行或重放撤权前的旧请求。
    for (const g of pending) {
      if (storageKey() !== key || store.scope !== scope || !isAdmin() || !syncStatus().enabled) return;
      try { await completeRevoke(g.id, key, scope); }
      catch { errors.push(`${g.name} 远端撤权待完成`); }
    }
    if (active.length) {
      if (storageKey() !== key || store.scope !== scope || !isAdmin() || !syncStatus().enabled) return;
      try {
        await syncNow('agenda');
        if (syncStatus().lastError || key!==storageKey() || store.scope!==scope) {
          errors.push('等待家庭同步恢复');
        } else {
          for (const g of grants()) if (!g.revoked) {
            try { await receive(g, key, scope); }
            catch (e) {
              errors.push(e?.name === 'QuotaExceededError' ? `${g.name} 本机空间不足，未能保存` : `${g.name} 暂时连不上`);
            }
          }
        }
      } catch {
        errors.push('等待家庭同步恢复');
      }
    }
    if (errors.length) throw Error(errors.join('；'));
  })().finally(()=>{busy=null;});
  return busy;
}
export function initAgents() {
  const tick=()=>{ if (!document.hidden) refreshAgents()?.catch(()=>{}); };
  document.addEventListener('visibilitychange',tick);
  window.addEventListener('online',tick);
  setInterval(tick,60000);
  tick();
}
