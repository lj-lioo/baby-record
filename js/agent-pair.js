// 浏览器保留临时私钥。手机核对公钥指纹，仅发送给该浏览器的密文。
import { channel,validToken } from './agent-channel.js';
import { b64u,unb64u } from './sync-core.js';
const alg={name:'RSA-OAEP',hash:'SHA-256'};
const hash=async data=>new Uint8Array(await crypto.subtle.digest('SHA-256',data));
const fingerprint=async bytes=>Array.from((await hash(bytes)).slice(0,10),b=>b.toString(16).padStart(2,'0')).join('');
async function mailbox(base,code) {
  const bytes=await hash(new TextEncoder().encode('agenda-pair-v1:'+code));
  return channel(base,'agenda1_'+b64u(bytes));
}
export async function startPair(base) {
  const keys=await crypto.subtle.generateKey({...alg,modulusLength:2048,publicExponent:new Uint8Array([1,0,1])},false,['encrypt','decrypt']);
  const pub=await crypto.subtle.exportKey('spki',keys.publicKey);
  const code=await fingerprint(pub);
  const box=await mailbox(base,code);
  const expires=Date.now()+600000;
  await box.put('invite',{pub:b64u(new Uint8Array(pub)),expires});
  return {code,async poll(){
    if (Date.now()>expires) throw Error('配对已超时');
    const reply=(await box.read()).get('reply');
    if(!reply) return null;
    const result=await crypto.subtle.decrypt(alg,keys.privateKey,unb64u(reply));
    const secret=new TextDecoder().decode(result);
    if (!validToken(secret)) throw Error('配对失败');
    return secret;
  }};
}
export async function acceptPair(base,input,secret) {
  const code=input.toLowerCase().replace(/[\s-]/g,'');
  if (!/^[0-9a-f]{20}$/.test(code) || !validToken(secret)) throw Error('请核对配对码');
  const box=await mailbox(base,code);
  const items=await box.read();
  const invite=items.get('invite');
  if(!invite || !(invite.expires>Date.now()) || items.has('reply')) throw Error('配对码无效、已用或已过期');
  const pub=unb64u(invite.pub);
  if(await fingerprint(pub)!==code) throw Error('配对码校验失败');
  const key=await crypto.subtle.importKey('spki',pub,alg,false,['encrypt']);
  const cipher=await crypto.subtle.encrypt(alg,key,new TextEncoder().encode(secret));
  if(!await box.put('reply',b64u(new Uint8Array(cipher)),1)) throw Error('配对码已用');
}
