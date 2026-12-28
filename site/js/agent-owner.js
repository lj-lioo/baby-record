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
export function grants() {
  return JSON.parse(localStorage.getItem(storageKey()) || '[]');
}
function save(g) {
  const all = grants().filter(x => x.id !== g.id);
  localStorage.setItem(storageKey(),JSON.stringify([...all,g]));
}
export function snapshot(g) {
  const events = store.events().filter(e => g.ids.includes(e.id) && eligible(e))
    .map(({id,title,date,time,updatedAt})=>({id,title,date,time,version:updatedAt}));
  return {write:g.write,events:events.sort((a,b)=>a.date.localeCompare(b.date))};
}

// 权限、可操作的编号、幂等记录都以授权手机的本地记录为准。
export function applyRequest(g, id, x) {
  if (!g.write || g.revoked || !isAdmin() || !canEditEvents()) throw Error('未授权');
  if (g.history.some(h=>h.id===id)) throw Error('请求已处理');
  const dates = validate(x);
  if (g.history.length>=250 || g.ids.length + (x.action==='create'?dates.length:0)>64) throw Error('已到授权上限，请重新授权');
  const title = x.title.trim();
  const before = x.action === 'update' ? store.getEvent(x.id) : null;
  let list;
  if (x.action === 'update') {
    if (!g.ids.includes(x.id) || !eligible(before) || before.updatedAt !== x.version) throw Error('未共享或版本有变化，请重新查询');
    if (before.time && !x.time && before.reminders.some(r=>r.kind==='preset' && !['eve20','morning8'].includes(r.preset)))
      throw Error('该日程含定时提醒，请保留具体时间');
    const delta = daysBetween(before.date,x.date);
    const reminders = before.reminders.map(r=>r.kind==='abs' && r.at
      ? {...r, at:addDays(r.at.slice(0,10),delta)+r.at.slice(10)} : r);
    list = [{...before,title,date:x.date,time:x.time,reminders}];
  } else {
    if (dates.some(date=>store.events().some(e=>!e.done && e.title===title && e.date===date && e.time===x.time)))
      throw Error('日程有冲突，请核对后再添加');
    list = dates.map(date=>({id:'ai-'+crypto.randomUUID(),category:'other',title,date,time:x.time,
      reminders:[{id:'a',kind:'preset',preset:x.time?'m0':'morning8'}]}));
  }
  if (!list.every(eligible)) throw Error('仅支持普通日程');
  store.upsertEvents(list);
  if (!before) g.ids.push(...list.map(e=>e.id));
  const after = list.map(e=>({id:e.id,version:store.getEvent(e.id).updatedAt}));
  g.history.unshift({id,before,after,title,date:x.date,at:Date.now()});
}
export function undo(g,id) {
  const h=g.history.find(item=>item.id===id);
  if (!isAdmin() || !h || h.undone || h.after.some(a=>store.getEvent(a.id)?.updatedAt!==a.version))
    throw Error('记录已变化，请在日程中核对');
  if (h.before) store.upsertEvent(h.before);
  else store.deleteEvents(h.after.map(a=>a.id));
  h.undone = true;
  save(g);
}

const current = (g,key) => storageKey()===key && isAdmin() && syncStatus().enabled &&
  grants().some(x=>x.id===g.id && !x.revoked);
export async function grant(name,write,ids) {
  const key=storageKey();
  const scope=store.scope;
  if (!isAdmin() || !syncStatus().enabled) throw Error('请先以爸妈身份开启家庭同步');
  if (ids.length>40) throw Error('一次最多共享 40 项');
  const g={id:crypto.randomUUID(),name,write,ids,secret:issue(),history:[]};
  const box=await channel(syncApiBase(),g.secret);
  store.assertScope(scope);
  if (key!==storageKey() || !isAdmin() || !syncStatus().enabled) throw Error('授权环境已变化');
  if (!await box.put('view',snapshot(g))) throw Error('连接失败');
  store.assertScope(scope);
  save(g);
  return g;
}
export async function revoke(g) {
  if (!isAdmin()) throw Error('权限不足');
  g.revoked=true;
  save(g);
  const key=storageKey();
  const box=await channel(syncApiBase(),g.secret);
  if (!await box.put('view',{revoked:true}, Number.MAX_SAFE_INTEGER)) throw Error('远程清理失败');
  if (key===storageKey()) { delete g.secret; save(g); }
}
async function receive(g,key) {
  const box=await channel(syncApiBase(),g.secret);
  const data=await box.read();
  if (!current(g,key) || data.get('view')?.revoked) return;
  let count=0;
  for(const [k,x] of data) {
    if (!/^q:[\w-]{8,48}$/.test(k)) continue;
    const id=k.slice(2);
    if (data.has('r:'+id)) {
      if (data.get('r:'+id)?.status==='applied' && g.history.some(h=>h.id===id && h.undone))
        await box.put('r:'+id,{status:'undone'});
      continue;
    }
    if (!current(g,key) || ++count>8) break;
    let result;
    const prior=g.history.find(h=>h.id===id);
    if (prior) result={status:prior.undone?'undone':'applied'};
    else {
      try {
        applyRequest(g,id,x);
        save(g);
        result={status:'applied'};
      } catch (e) { result={status:'rejected',message:e.name==='Error' ? e.message : '本机未能保存，请核对'}; }
    }
    await box.put('r:'+id,result);
  }
  if (!current(g,key)) return;
  const view=snapshot(g);
  if (JSON.stringify(view)!==JSON.stringify(data.get('view'))) await box.put('view',view);
}
let busy;
export function refreshAgents() {
  if (busy) return busy;
  const key=storageKey();
  if (!isAdmin() || !syncStatus().enabled || !grants().some(g=>!g.revoked)) return;
  busy=(async()=>{
    await syncNow('agenda');
    if (syncStatus().lastError || key!==storageKey()) throw Error('等待家庭同步恢复');
    const errors=[];
    for(const g of grants()) if (!g.revoked) {
      try { await receive(g,key); } catch { errors.push(g.name); }
    }
    if (errors.length) throw Error(errors.join('、')+' 暂时连不上');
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
