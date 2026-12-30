import { acceptPair } from '../agent-pair.js';
import { syncApiBase } from '../sync.js';
import { openSheet, closeSheet, esc, toast, confirmSheet } from '../ui.js';
import { syncStatus } from '../sync.js';
import { isAdmin } from '../roles.js';
import { grant, grants, undo, revoke, refreshAgents, eligible, isRevokePending, pendingRevokes } from '../agent-owner.js';
import { store } from '../store.js';

function credential(g) {
  openSheet(`<h3>${esc(g.name)} · 日程授权码</h3>
    <p>只在受信任的授权页面输入。不要发到聊天里。请在智能体的独立浏览器打开下面的地址。</p>
    <input readonly aria-label="日程助手网址" value="${esc(new URL('agent.html',location.href).href)}">
    <p>核对智能体浏览器里的 5 组配对码。只连接你本人打开的页面。</p>
    <input id="pairCode" placeholder="输入网页显示的配对码" autocomplete="off">
    <button class="btn block" id="pairNow">确认连接此浏览器</button>
    <details><summary>使用接口授权码</summary>
    <input type="password" readonly aria-label="日程授权码" value="${esc(g.secret)}">
    <button class="btn block" id="copyGrant">复制授权码</button></details>
    <button class="btn ghost block" id="backGrant">返回管理</button>`,s=>{
    s.querySelector('#pairNow').onclick=async()=>{
      try{
        if(!isAdmin() || !grants().some(x=>x.id===g.id&&!x.revoked)) throw Error('授权已失效');
        await acceptPair(syncApiBase(),s.querySelector('#pairCode').value,g.secret);
        openAgents();toast('已发送授权，请查看助手页面');
      }catch(e){toast(e.message);}
    };
    s.querySelector('#copyGrant').onclick=async()=>{
      try {await navigator.clipboard.writeText(g.secret);toast('已复制');}
      catch {const el=s.querySelector('[type=password]');el.type='text';el.select();}
    };
    s.querySelector('#backGrant').onclick=()=>openAgents({ autoRetry: false });
  });
}
function createGrant(){
  const options=store.displayEvents().filter(eligible).sort((a,b)=>a.date.localeCompare(b.date));
  openSheet(`<h3>添加智能体</h3>
    <div class="field"><label>智能体</label><select id="agentName"><option>Dot</option><option>Gemini</option><option>其他智能体</option></select></div>
    <div class="field"><label>权限</label><select id="agentScope"><option value="write">查询、新增、修改</option><option value="read">仅查询</option></select></div>
    <p class="small">默认只共享它自己添加的普通日程。可额外勾选已有日程，共享标题、日期和时间。每个授权最多管理 64 项，不能删除或勾选完成。</p>
    <details><summary>选择已有日程（可选）</summary>
    ${options.map((e,i)=>`<p><label><input type="checkbox" value="${i}"> ${e.date} · ${esc(e.title)}</label></p>`).join('')||'暂无可共享日程'}</details>
    <p class="small muted">请勿选择包含隐私或医疗信息的日程。新建日程默认准时提醒，全天事项当天 8 点提醒。</p>
    <button class="btn block" id="issueGrant">确认授权</button>`,s=>{
    const b=s.querySelector('#issueGrant');
    b.onclick=async()=>{
      b.disabled=true;
      try {
        const ids=[...s.querySelectorAll('input:checked')].map(el=>options[el.value].id);
        const g=await grant(s.querySelector('#agentName').value,s.querySelector('#agentScope').value==='write',ids);
        if (b.isConnected) credential(g);
      } catch(e){toast(e.message);b.disabled=false;}
    };
  });
}
function renderAgentsSheet(autoRetry) {
  const all = grants().reverse();
  const pendingCount = all.filter(isRevokePending).length;
  const grantLabel = g => {
    if (isRevokePending(g)) return '本机已撤销 · 远端撤权待完成';
    if (g.revoked) return '已撤销 · 远端撤权已完成';
    return g.write ? '可新增和修改' : '仅查询';
  };
  openSheet(`<h3>AI 日程管理</h3>
  <p class="small">授权保存在这台手机。打开本应用或回到前台时接收请求，前台每分钟检查一次。关闭时请求排队。清除本机数据前请先撤销授权。</p>
  ${pendingCount ? `<div class="note small" role="alert" id="pendingRevokeBanner"><b>有 ${pendingCount} 项远端撤权待完成</b>：本机已停止接收和排队，不会再执行或重放旧请求；联网后会自动重试。远端清理完成前，已拿到授权码的旧客户端仍可能读到旧快照，请尽快联网重试。<br><button class="chip-btn" id="retryAllRevokes" type="button" style="margin-top:6px">重试远端撤权</button></div>` : ''}
  <div class="btn-row"><button class="btn" id="newGrant">添加智能体</button><button class="btn secondary" id="pullGrant">立即同步</button></div>
  ${all.map((g,i)=>{
    const pending = isRevokePending(g);
    return `<section class="card" data-grant="${i}" data-revoke-state="${pending?'pending':g.revoked?'done':'active'}"><b>${esc(g.name)} · ${grantLabel(g)}</b>
    <p class="small muted">编号 ${esc(g.id.slice(0,8))} · 已执行 ${g.history.length} 次</p>
    ${pending ? `<p class="small bad">远端撤权尚未完成，联网后会自动重试${g.revokeError ? '（' + esc(g.revokeError) + '）' : ''}。</p>` : ''}
    ${!g.revoked?'<button class="chip-btn" data-key>查看授权码</button>':''}
    ${!g.revoked?'<button class="chip-btn" data-revoke>撤销授权</button>':pending?'<button class="chip-btn" data-retry-revoke>重试远端撤权</button>':''}
    <details><summary>操作记录</summary>${g.history.map((h,j)=>`<p class="small">${new Date(h.at).toLocaleString()}<br>${h.before?'修改':'新增'} · ${esc(h.title)} · ${esc(h.date)} · ${h.after.length} 项
    ${h.undone?'已撤销':`<button class="chip-btn" data-undo="${j}">撤销</button>`}</p>`).join('')}</details></section>`;
  }).join('')}
  <button class="btn ghost block" id="agentClose">关闭</button>`,s=>{
    s.dataset.kind = 'agents';
    const isOpen = () => s.dataset.kind === 'agents' && !s.hidden;
    const retryPending = async () => {
      try {
        await refreshAgents();
        if (isOpen()) renderAgentsSheet(false);
        toast(pendingRevokes().length ? '仍有远端撤权待完成' : '远端撤权已完成');
      } catch (e) {
        if (isOpen()) renderAgentsSheet(false);
        toast(e.message);
      }
    };
    s.querySelector('#agentClose').onclick=closeSheet;
    s.querySelector('#newGrant').onclick=createGrant;
    s.querySelector('#pullGrant').onclick=async()=>{
      try {await refreshAgents();if (isOpen()) renderAgentsSheet(false);toast('已检查日程请求');}
      catch(e){if (isOpen()) renderAgentsSheet(false);toast(e.message);}
    };
    const retryAll = s.querySelector('#retryAllRevokes');
    if (retryAll) retryAll.onclick = retryPending;
    for(const row of s.querySelectorAll('[data-grant]')){
      const id=all[row.dataset.grant].id;
      row.onclick=async e=>{
        const g=grants().find(item=>item.id===id);
        if(!g || !isAdmin()) return;
        const a=e.target.dataset;
        if ('key' in a && !g.revoked) return credential(g);
        if ('retryRevoke' in a && isRevokePending(g)) {
          try {
            await revoke(g);
            if (g.revokeState === 'done') toast('远端撤权已完成');
          } catch (err) { toast(err.message); }
          if (isOpen()) renderAgentsSheet(false);
          return;
        }
        if (!('undo' in a || 'revoke' in a)) return;
        const remove='revoke' in a;
        const h=all[row.dataset.grant].history[a.undo];
        if(!await confirmSheet(remove?'停止接收该智能体的请求？已写入的日程会保留。':`撤销「${h.title}」的 ${h.after.length} 项变更？`,'确认',true)) {
          if (isAdmin() && syncStatus().enabled) renderAgentsSheet(false);
          return;
        }
        try {
          const latest=grants().find(item=>item.id===id);
          if(remove) {
            await revoke(latest);
            if (latest.revokeState === 'done') toast('远端撤权已完成');
          } else {undo(latest,h.id);await refreshAgents();}
        } catch(err){toast(err.message);}
        if (isAdmin() && syncStatus().enabled) renderAgentsSheet(false);
      };
    }
    if (autoRetry && pendingCount > 0) {
      refreshAgents()?.then(() => { if (isOpen()) renderAgentsSheet(false); })
        .catch(() => { if (isOpen()) renderAgentsSheet(false); });
    }
  });
}
export function openAgents({ autoRetry = true } = {}){
  if (!isAdmin() || !syncStatus().enabled) return toast('请先选择爸爸或妈妈，并开启家庭同步');
  renderAgentsSheet(autoRetry);
}
