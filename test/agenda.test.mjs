import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import worker from '../sync/worker/src/index.js';
import {api,base} from '../agenda/api.mjs';
import {newSyncKey} from '../site/js/sync-core.js';
import {startPair,acceptPair} from '../site/js/agent-pair.js';
import {callAgenda,channel,validate} from '../site/js/agent-channel.js';
const memory=new Map([['babyrecord.sync',JSON.stringify({enabled:true,key:newSyncKey()})]]);
globalThis.localStorage={getItem:k=>memory.get(k),setItem:(k,v)=>memory.set(k,v)};
globalThis.window={BABY_CONFIG:{syncApi:base},dispatchEvent(){}};
const {store}=await import('../site/js/store.js');
const owner=await import('../site/js/agent-owner.js');
test('授权、独立网页配对、REST 与 MCP、跨年、拒绝越权、撤回与撤销',async t=>{
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); });
  db.exec(fs.readFileSync(new URL('../sync/worker/migrations/0001_init.sql', import.meta.url), 'utf8'));
  const DB = {
    prepare(query) {
      const statement = db.prepare(query);
      return { bind: (...args) => ({
        first: () => statement.get(...args),
        all: () => ({ results: statement.all(...args) }),
        run: () => ({ meta: { changes: statement.run(...args).changes } }),
      }) };
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  t.mock.method(globalThis,'fetch',(url,init)=>worker.fetch(new Request(url,init),{DB}));
  store.updateSettings({memberRole:'爸爸'});
  const event=(title,category='other')=>store.upsertEvent({title,date:'2027-01-01',category,note:'private'});
  const one=event('聚会'), two=event('私人'), medical=event('维生素K1'),vax=event('接种','vaccine');
  const g=await owner.grant('Dot',true,[one.id,medical.id,vax.id]);
  const read=await owner.grant('Gemini',false,[]);
  const pair=await startPair(base);
  assert.equal(await pair.poll(),null);
  await owner.refreshAgents();
  await acceptPair(base,pair.code,g.secret);
  assert.equal(await pair.poll(),g.secret);
  await assert.rejects(acceptPair(base,pair.code,g.secret));
  const call=x=>callAgenda(base,g.secret,x);
  const list=()=>call({action:'list'}).then(v=>v.events);
  assert.deepEqual((await list()).map(e=>e.title),['聚会']);
  assert.ok(!JSON.stringify(await list()).includes('private'));
  await assert.rejects(callAgenda(base,newSyncKey(),{action:'list'}));
  const create={action:'create',requestId:'repeat-123',title:'家庭清洁',date:'2026-12-27',time:'09:00',repeat:'biweekly',count:3};
  assert.deepEqual(validate({...create,date:'2027-01-31',repeat:'monthly'}),['2027-01-31','2027-02-28','2027-03-31']);
  await assert.rejects(callAgenda(base,read.secret,create));
  await (await channel(base,read.secret)).put('q:forged123',create);
  await owner.refreshAgents();
  assert.equal(store.events().length,4);
  for(const title of ['维生素ＡＤ','接种','朝朝洗澡','吃药']) await assert.rejects(call({...create,title}));
  const post=(path,body)=>api(new Request('https://example.org/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),g.secret);
  const mcp=async(name,args)=>(await post('mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})).json();
  assert.equal((await post('v1/agenda/create',create)).status,202);
  await call(create);
  await owner.refreshAgents();
  assert.equal((await list()).length,4);
  assert.equal((await call({action:'status',requestId:create.requestId})).status,'applied');
  assert.deepEqual((await list()).filter(x=>x.title===create.title).map(e=>e.date),['2026-12-27','2027-01-10','2027-01-24']);
  assert.equal((await mcp('delete',{})).error.code,-32602);
  const patch={action:'update',title:'晚餐',date:'2027-01-02',time:'18:00',id:one.id,version:one.updatedAt,requestId:'update123'};
  assert.equal(JSON.parse((await mcp('update',patch)).result.content[0].text).status,'pending');
  await owner.refreshAgents();
  assert.equal(store.getEvent(one.id).title,'晚餐');
  assert.equal(store.getEvent(one.id).note,'private');
  await call({...patch,requestId:'stale123'});
  await call({...patch,id:two.id,version:two.updatedAt,requestId:'outsider'});
  await owner.refreshAgents();
  for(const requestId of ['stale123','outsider']) assert.equal((await call({action:'status',requestId})).status,'rejected');
  const latest=()=>owner.grants().find(a=>a.id===g.id);
  owner.undo(latest(),patch.requestId);
  owner.undo(latest(),create.requestId);
  assert.equal(store.getEvent(one.id).title,one.title);
  assert.equal(store.events().length,4);
  await owner.revoke(latest());
  await assert.rejects(list());
  await owner.refreshAgents();
  assert.equal(store.events().length,4);
});
