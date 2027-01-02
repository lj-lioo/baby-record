import { startPair } from './agent-pair.js';
import { callAgenda, requestId } from './agent-channel.js';
const q=s=>document.querySelector(s);
const api='https://sync.jiayouzhaozhao.cn';
let key=localStorage.getItem('agenda.web'), editing, waiting;
const call=command=>callAgenda(api,key,command);
const message=text=>q('#status').textContent=text;
const status={applied:'已写入授权手机',rejected:'未写入',pending:'等待授权手机同步，尚未写入',undone:'已撤销',unknown:'未找到请求'};
function reset(){
  editing=null;
  q('#heading').textContent='添加日程';
  q('#cycle').style.display='flex';
  q('#cancel').hidden=true;
}
async function load(){
  try{
    const view=await call({action:'list'});
    localStorage.setItem('agenda.web',key);
    q('#auth').hidden=true;
    q('#exit').hidden=false;
    q('main').hidden=false;
    q('#edit').hidden=!view.write;
    const root=q('#items');
    root.textContent=view.events.length?'':'暂无共享事项';
    for(const e of view.events){
      const item=document.createElement('article');
      const label=document.createElement('div');
      const when=document.createElement('small');
      label.textContent=e.title;
      when.textContent=e.date+' '+(e.time||'全天');
      label.append(document.createElement('br'),when);
      item.append(label);
      if (view.write){
        const edit=document.createElement('button');
        edit.textContent='修改';
        edit.onclick=()=>{
          editing=e;
          q('#title').value=e.title;q('#date').value=e.date;q('#time').value=e.time;
          q('#cycle').style.display='none';
          q('#count').value=1;
          q('#cancel').hidden=false;
          q('#heading').textContent='修改本次日程';
          q('#title').focus();
        };
        item.append(edit);
      }
      root.append(item);
    }
    waiting=localStorage.getItem('agenda.wait');
    if(waiting){
      const r=await call({action:'status',requestId:waiting});
      message([status[r.status],r.message].filter(Boolean).join(' · '));
      if(r.status!=='pending') localStorage.removeItem('agenda.wait');
    }else message('已连接');
  }catch(e){
    message(e.message);q('main').hidden=true;q('#auth').hidden=false;q('#exit').hidden=false;
  }
}
q('#exit').onclick=()=>{localStorage.removeItem('agenda.web');localStorage.removeItem('agenda.wait');location.reload();};
q('#auth').onsubmit=e=>{e.preventDefault();key=q('#key').value.trim();q('#key').value='';load();};
q('#refresh').onclick=load;
q('#edit').onreset=reset;
q('#repeat').onchange=()=>q('#count').value=q('#repeat').value?2:1;
q('#edit').onsubmit=async e=>{
  e.preventDefault();
  const rid=requestId();
  q('#submit').disabled=true;
  try {
    await call({action:editing?'update':'create',id:editing?.id,version:editing?.version,
      title:q('#title').value,date:q('#date').value,time:q('#time').value,requestId:rid,
      repeat:q('#repeat').value,count:editing?1:Number(q('#count').value)});
    localStorage.setItem('agenda.wait',rid);
    q('#edit').reset();await load();
  } catch(err){message(err.message);}
  finally {q('#submit').disabled=false;}
};
if(key) load();

q('#pair').onclick=async()=>{
  q('#pair').disabled=true;
  try {
    const pair=await startPair(api);
    q('#code').textContent=pair.code.match(/.{4}/g).join(' ')+' · 10 分钟有效。请在手机的 AI 日程管理中输入。';
    while (!q('#auth').hidden) {
      await new Promise(resolve=>setTimeout(resolve,5000));
      if(q('#auth').hidden) break;
      const secret=await pair.poll();
      if (secret){key=secret;await load();break;}
    }
  } catch(e){message(e.message);}
  finally {q('#code').textContent='';q('#pair').disabled=false;}
};
