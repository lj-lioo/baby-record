// 独立随机空间。智能体不能通过此通道取得家庭同步密钥。
import { deriveKeys, newSyncKey, seal, unseal, syncRequest } from './sync-core.js';
import { addDays } from './dates.js';
export const issue = () => newSyncKey().replace(/^brs1_/, 'agenda1_');
export const validToken = s => /^agenda1_[\w-]{43}$/.test(s);
export const requestId = () => crypto.randomUUID();
export const danger = /药|疫苗|接种|体检|儿保|维生素|维他命|益生菌|洗澡|擦脸|服用|口服|注射|滴剂|补钙|[aA][dD]|[kKＫｋ][1１一]/u;
export function validate(x) {
  if (!x || !['create','update'].includes(x.action) || typeof x.title !== 'string'
    || !x.title.trim() || x.title.length > 60 || /[<>\x00-\x1f]/.test(x.title)
    || danger.test(x.title.normalize('NFKC').replace(/\s/g,''))) throw Error('仅支持普通日程，请核对标题');
  if (typeof x.date !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(x.date) || addDays(x.date,0) !== x.date
    || typeof x.time !== 'string' || (x.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(x.time))) throw Error('日期或时间无效');
  if (x.action === 'update' && (typeof x.id !== 'string' || !Number.isSafeInteger(x.version))) throw Error('请先查询日程版本');
  const count = x.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 52 || (count > 1 &&
    (x.action !== 'create' || !['daily','weekly','biweekly','monthly'].includes(x.repeat)))) throw Error('重复设置无效');
  return Array.from({length:count}, (_,i) => {
    if (x.repeat !== 'monthly') return addDays(x.date, i * ({weekly:7,biweekly:14}[x.repeat] || 1));
    const [y,m,d] = x.date.split('-').map(Number);
    const end = new Date(Date.UTC(y,m+i,0));
    end.setUTCDate(Math.min(d,end.getUTCDate()));
    return end.toISOString().slice(0,10);
  });
}
export async function channel(base, secret) {
  if (!validToken(secret)) throw Error('请使用日程专用授权码');
  const {token,enc} = await deriveKeys(secret.replace(/^agenda1_/, 'brs1_'));
  const send = (changes=[],since=0) => syncRequest(base,token,{since, changes});
  return {
    async read() {
      const items = new Map();
      let since = 0;
      for (let n=0;n<8;n++) {
        const page = await send([],since);
        for (const r of page.changes) {
          if (r.deleted) continue;
          try { items.set(r.id,await unseal(enc,r.id,r.updatedAt,r.data)); } catch { /* 不接收无效消息 */ }
        }
        if (!page.more) return items;
        since = page.cursor;
      }
      throw Error('通道已满，请重新授权');
    },
    async put(id,value,updatedAt=Date.now()) {
      const data = await seal(enc,id,updatedAt,value);
      if (data.length>32000) throw Error('请减少共享事项');
      return (await send([{id,updatedAt,data,deleted:false}])).accepted.includes(id);
    },
  };
}

export async function callAgenda(base,secret,command) {
  const box = await channel(base,secret);
  const items = await box.read();
  const view = items.get('view');
  if (!view || view.revoked) throw Error('未授权或授权已撤销');
  if (command.action === 'list') return view;
  if (command.action === 'status') return items.get('r:'+command.requestId) ||
    {status:items.has('q:'+command.requestId) ? 'pending' : 'unknown'};
  if (!view.write) throw Error('只读权限');
  validate(command);
  const id = command.requestId;
  if (typeof id !== 'string' || !/^[\w-]{8,48}$/.test(id)) throw Error('请提供唯一请求编号');
  if (items.has('q:'+id) && JSON.stringify(items.get('q:'+id))!==JSON.stringify(command))
    throw Error('请求编号已占用，请先查询原请求');
  if (!items.has('q:'+id) && !await box.put('q:'+id,command,1)) throw Error('并发请求，请先查询状态');
  return {requestId:id,...(items.get('r:'+id) || {status:'pending',message:'等待授权手机同步，尚未写入'})};
}
