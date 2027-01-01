import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { api, base } from './api.mjs';
import { callAgenda } from '../site/js/agent-channel.js';
import { authenticateGrant, isCloudAgendaEnabled } from './cloud/auth.mjs';
import { runPushScheduler } from './cloud/push-scheduler.mjs';
import { routeCloudAgenda } from './cloud/router.mjs';
import { createVerificationSender } from './cloud/web-push.mjs';
const escape=s=>String(s).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const denied=(reason='授权会话无效或已过期，请从客户端重新连接。')=>new Response(reason,{status:403,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
const auth={async fetch(req,env){
  const url=new URL(req.url);
  if(url.pathname!=='/authorize') return new Response('Not found',{status:404});
  const oauth=env.OAUTH_PROVIDER;
  if(req.method==='GET'){
    const request=await oauth.parseAuthRequest(req);
    if(!request.codeChallenge || request.codeChallengeMethod!=='S256' || !request.redirectUri.startsWith('https://')) return denied();
    const consent=await oauth.beginConsent(request);
    consent.headers.set('Content-Type','text/html; charset=utf-8');
    consent.headers.set('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    consent.headers.set('Referrer-Policy','strict-origin');
    consent.headers.set('Cache-Control','no-store');
    const cloud=isCloudAgendaEnabled(env);
    const prefix=cloud?'(?:agenda1_|cag1_)':'agenda1_';
    return new Response(`<!doctype html><meta name="viewport" content="width=device-width"><h2>家有朝朝 · 连接日程</h2>
      <p>请核实客户端 ${escape(request.clientId)} 和回调地址 <b>${escape(request.redirectUri)}</b>。不认识请拒绝。</p>
      <p>授权范围 ${escape(request.scope.join(' '))}。仅共享普通日程，允许的查询、新增和修改由手机授权决定，可在手机撤销。</p>
      ${cloud?'<p>云端授权码允许在授权范围内直接操作云端日程，无需等待手机同步。仅在手机明确授权删除时，可软删除共享日程，管理员可在操作日志中撤销。</p>':''}
      <form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(consent.handle)}">
      <label>专用日程授权码（请勿输入家庭密钥）<input name="secret" type="password" autocomplete="off" pattern="${prefix}[a-zA-Z0-9_\\-]{43}" required></label>
      <button name="decision" value="approve">允许</button><button formnovalidate name="decision" value="deny">拒绝</button></form>`,{headers:consent.headers});
  }
  if(req.method!=='POST'||req.headers.get('Origin')!==url.origin) return denied('无法核实提交来源，请在同一浏览器中重新连接。');
  const form=await req.formData(), handle=String(form.get('handle'));
  if(form.get('decision')!=='approve') return new Response(null,{status:302,headers:(await oauth.denyConsent(req,handle)).headers});
  const secret=String(form.get('secret'));
  if(secret.startsWith('cag1_')){
    if(!isCloudAgendaEnabled(env)) return denied();
    try { await authenticateGrant(env.AGENDA_DB,secret); }
    catch { return denied('无法验证云端日程授权码，请核对授权是否有效。'); }
  } else {
    try { await callAgenda(env.SYNC_API_BASE || base,secret,{action:'list'}); }
    catch { return denied('暂时无法验证日程授权码。请在手机的 AI 日程管理中立即同步，核对专用授权码后重新连接。'); }
  }
  const ok=await oauth.approveConsent(req,handle);
  const {redirectTo}=await oauth.completeAuthorization({request:ok.request,userId:crypto.randomUUID(),
    scope:ok.request.scope,metadata:{},props:{secret}});
  ok.headers.set('Referrer-Policy','no-referrer');
  ok.headers.set('Location',redirectTo);
  return new Response(null,{status:303,headers:ok.headers});
}};
export default {
  async fetch(req,env,ctx){
    const u=new URL(req.url);
    try {
      if(u.pathname.startsWith('/v1/cloud-agenda/')){
        if(!isCloudAgendaEnabled(env)) return new Response(null,{status:404});
        const deps=u.pathname==='/v1/cloud-agenda/push/subscribe' && req.method==='POST'
          ? {sendVerification:createVerificationSender(env)} : undefined;
        return routeCloudAgenda(req,env,deps);
      }
      if(/^\/v1\/agenda\/(list|create|update|status|delete)$/.test(u.pathname))
        return api(req,/^Bearer (.+)$/.exec(req.headers.get('Authorization'))?.[1],env);
      const provider=new OAuthProvider({
        apiRoute:'/mcp',apiHandler:{fetch:(req,env,ctx)=>api(req,ctx.props?.secret,env)},defaultHandler:auth,
        authorizeEndpoint:'/authorize',tokenEndpoint:'/token',clientRegistrationEndpoint:'/register',
        allowPlainPKCE:false,scopesSupported:['agenda','offline_access'],
        resourceMetadata:{resource:u.origin+'/mcp',authorization_servers:[u.origin]}
      });
      return await provider.fetch(req,env,ctx);
    }catch{return denied();}
  },
  async scheduled(_event,env,ctx){
    ctx.waitUntil(runPushScheduler(env));
  },
};
