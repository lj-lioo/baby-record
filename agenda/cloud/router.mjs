// @ts-check
import {
  authenticateDevice, consumeBootstrapCode, createDeviceInvite, createGrant, isCloudAgendaEnabled,
  issueBootstrapCode, joinDeviceWithInvite, listDevices, listGrants, parseTokenPrefix, revokeDevice, revokeGrant, updateGrantPermissions,
} from './auth.mjs';
import { DomainError, isValidRequestId } from './domain.mjs';
import {
  MAX_SUBSCRIPTION_BYTES,
  confirmDevicePush,
  getDevicePushStatus,
  lookupPushClick,
  isCloudPushEnabled,
  subscribeDevicePush,
  unsubscribeDevicePush,
  updateDevicePushSettings,
} from './push-subscriptions.mjs';
import { changeReminder, createEvents, deleteEvent, listAudit, syncChanges, undoAudit, updateEvent } from './repo.mjs';
import { isCloudPushSendEnabled, slotSendFrom } from './web-push.mjs';

/**
 * @typedef {import('./web-push.mjs').WebPushEnv & {ALLOWED_ORIGINS?: string, CLOUD_PUSH_SLOTS_ENABLED?: string}} Env
 * @typedef {import('./push-subscriptions.mjs').PushDeps} PushDeps
 * @typedef {import('./auth.mjs').Role} Role
 * @typedef {import('./repo.mjs').D1Like} DB
 * @typedef {Record<string, any>} JsonObject
 * @typedef {{status: number, body: JsonObject}} HttpResult
 * @typedef {{methods: string[], path: string, id?: string, roles?: Role[]}} Route
 */

const prefix = '/v1/cloud-agenda/';
const maxBytes = 64 * 1024;
const gatedPushPaths = new Set(['push/subscribe', 'push/confirm', 'push/settings']);

/** @param {string} code @param {number} [status] */
function error(code, status = 400) {
  return new DomainError(code, code, status);
}

/** 仅输出领域错误码及固定的权限提示。数据库异常可能包含绑定参数，不向客户端转发。
 * @param {unknown} err @returns {HttpResult} */
export function cloudError(err) {
  if (err instanceof DomainError) return { status: err.httpStatus, body: {
    code: err.code, ...(['empty_permissions', 'permissions_conflict', 'endpoint_keys_changed'].includes(err.code) && { message: err.message }),
  } };
  return { status: 503, body: { code: 'service_unavailable' } };
}

/** 剥离仓储内部字段。无效的请求编号可能是任意 JSON，禁止回显。
 * @param {JsonObject} result @returns {HttpResult} */
export function publicResult(result) {
  const { ok, httpStatus, idempotent, ...body } = result;
  if (ok === false) {
    const { code, status, requestId, currentVersion } = result;
    return { status: httpStatus, body: {
      code, status, ...(isValidRequestId(requestId) && { requestId }),
      ...(currentVersion !== undefined && { currentVersion }),
    } };
  }
  return { status: 200, body };
}

/** 限制实际读取字节数，覆盖无 Content-Length 的流式请求。
 * @param {Request} req @param {number} [limit] @returns {Promise<JsonObject>} */
export async function readJson(req, limit = maxBytes) {
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw error('expected_json', 415);
  }
  if (Number(req.headers.get('content-length')) > limit) throw error('too_large', 413);
  const reader = req.body?.getReader();
  if (!reader) throw error('invalid_json');
  try {
    let size = 0;
    let raw = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw error('too_large', 413);
      }
      raw += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(raw + decoder.decode());
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch (err) {
    if (err instanceof DomainError) throw err;
  } finally {
    reader.releaseLock();
  }
  throw error('invalid_json');
}

/** 固定路由权限。未登记的路径不进入鉴权或业务逻辑。
 * @param {string} pathname @returns {Route} */
function routeFor(pathname) {
  if (!pathname.startsWith(prefix)) throw error('not_found', 404);
  const path = pathname.slice(prefix.length);
  switch (path) {
    case 'admin/bootstrap-code': case 'bootstrap': case 'devices/join':
      return { methods: ['POST'], path };
    case 'me': case 'sync':
      return { methods: [path === 'me' ? 'GET' : 'POST'], path, roles: ['admin', 'editor', 'viewer'] };
    case 'audit': case 'events':
      return { methods: [path === 'audit' ? 'GET' : 'POST'], path, roles: ['admin', 'editor'] };
    case 'devices': case 'devices/invite':
      return { methods: [path === 'devices' ? 'GET' : 'POST'], path, roles: ['admin'] };
    case 'grants':
      return { methods: ['GET', 'POST'], path, roles: ['admin'] };
    case 'push/me':
      return { methods: ['GET'], path, roles: ['admin', 'editor'] };
    case 'push/click-lookup': case 'push/subscribe': case 'push/confirm': case 'push/settings': case 'push/unsubscribe':
      return { methods: ['POST'], path, roles: ['admin', 'editor'] };
  }
  const match = /^(devices|grants|events|audit)\/([\w-]+)\/(revoke|update|delete|undo|permissions|reminder)$/.exec(path);
  if (match) {
    const [, resource, id, action] = match;
    const key = resource + '/' + action;
    if (['devices/revoke', 'grants/revoke', 'grants/permissions', 'audit/undo'].includes(key)) {
      return { methods: ['POST'], path: key, id, roles: ['admin'] };
    }
    if (key === 'events/update' || key === 'events/delete' || key === 'events/reminder') {
      return { methods: ['POST'], path: key, id, roles: ['admin', 'editor'] };
    }
  }
  throw error('not_found', 404);
}

/** @param {JsonObject} body @returns {HttpResult} */
const success = body => ({ status: 200, body });

/** @param {Request} req @param {Env} env @param {DB} db @param {PushDeps} [deps] @returns {Promise<HttpResult>} */
async function dispatch(req, env, db, deps = {}) {
  const { pathname, searchParams } = new URL(req.url);
  const { path, id = '', roles, methods } = routeFor(pathname);
  const isPushRoute = path.startsWith('push/');
  if (!methods.includes(req.method)) throw error('method_not_allowed', 405);
  const header = req.headers.get('Authorization');
  const bearer = /^Bearer +(\S+)$/i.exec(header || '')?.[1];
  if (roles && parseTokenPrefix(bearer) !== 'cdev1_') throw error('unauthorized', 401);
  if (!roles && header && path !== 'admin/bootstrap-code') throw error('unauthorized', 401);
  if (path === 'admin/bootstrap-code' && env.CLOUD_AGENDA_ADMIN_SECRET?.trim() &&
      (!bearer || parseTokenPrefix(bearer) !== 'unknown')) {
    throw error('unauthorized', 401);
  }
  const optional = path === 'admin/bootstrap-code' || path.endsWith('/revoke') || path === 'audit/undo' || path === 'push/unsubscribe';
  const body = req.method === 'GET' || (!req.body && optional) ? {} : await readJson(req, isPushRoute ? MAX_SUBSCRIPTION_BYTES : maxBytes);
  // 显式投影输入，时间、有效期、身份和 URL 目标一律由服务端控制。
  switch (path) {
    case 'admin/bootstrap-code': {
      const { code, expiresAt } = await issueBootstrapCode(db, env, { adminSecret: bearer, spaceId: body.spaceId });
      return success({ bootstrapCode: code, expiresAt });
    }
    case 'bootstrap':
      return success(await consumeBootstrapCode(db, {
        code: body.bootstrapCode, spaceName: body.spaceName, deviceLabel: body.deviceLabel ?? body.label,
      }));
    case 'devices/join':
      return success(await joinDeviceWithInvite(db, { code: body.inviteCode, label: body.label ?? body.deviceLabel }));
  }
  if (!roles) throw error('unauthorized', 401);
  const actor = await authenticateDevice(db, bearer, { requiredRoles: roles });
  const { spaceId, actorType, actorId, deviceId, role, label } = actor;
  if (isPushRoute && (Object.hasOwn(body, 'spaceId') || Object.hasOwn(body, 'deviceId'))) {
    throw error('forbidden', 403);
  }
  if (body.spaceId !== undefined && body.spaceId !== spaceId) throw error('forbidden', 403);
  const { requestId, expectedVersion, title, date, time, note, reminders } = body;
  const planConfig = { pushPlan: body.pushPlan, slotsEnabled: env.CLOUD_PUSH_SLOTS_ENABLED === 'true' };
  const mutation = { spaceId, actorType, actorId, requestId };
  if (path === 'events' || path === 'events/update') {
    if (body.category !== undefined && body.category !== 'other') throw error('forbidden_category');
    if (note !== undefined && typeof note !== 'string') throw error('invalid_note');
    if (time !== undefined && typeof time !== 'string') throw error('invalid_time');
  }
  switch (path) {
    case 'me':
      return success({ spaceId, deviceId, role, label, serverTime: Date.now(), capabilities: {
        pushSlots: role !== 'viewer' && planConfig.slotsEnabled,
        pushSlotsSend: role !== 'viewer' && (slotSendFrom(env) ?? Infinity) <= Date.now(),
        pushClickLookup: role !== 'viewer' && planConfig.slotsEnabled,
      } });
    case 'push/click-lookup':
      if (!planConfig.slotsEnabled) throw error('push_plan_disabled', 403);
      if (searchParams.size || Object.keys(body).some(key => key !== 'tag')) throw error('invalid_request');
      return success(await lookupPushClick(db, actor, body.tag, deps.clock?.() ?? Date.now()));
    case 'events/reminder':
      if (searchParams.size || Object.keys(body).some(key =>
        !['action', 'preset', 'expectedVersion', 'requestId'].includes(key))) throw error('invalid_request');
      return publicResult(await changeReminder(db, {
        ...mutation, eventId: id, expectedVersion, action: body.action, preset: body.preset,
        slotsEnabled: planConfig.slotsEnabled, now: deps.clock?.(),
      }));
    case 'push/me':
      if ([...searchParams.keys()].length > 0) throw error('invalid_request', 400);
      return success(await getDevicePushStatus(db, env, actor));
    case 'push/subscribe': {
      const hasNested = Object.hasOwn(body, 'subscription');
      const allowedKeys = hasNested ? ['subscription'] : ['endpoint', 'keys'];
      for (const key of Object.keys(body)) {
        if (!allowedKeys.includes(key)) {
          throw error('invalid_subscription', 400);
        }
      }
      return success(await subscribeDevicePush(db, env, actor, {
        subscription: hasNested ? body.subscription : { endpoint: body.endpoint, keys: body.keys },
      }, deps));
    }
    case 'push/confirm': {
      for (const key of Object.keys(body)) {
        if (key !== 'challenge' && key !== 'generation') {
          throw error('invalid_challenge', 400);
        }
      }
      return success(await confirmDevicePush(db, env, actor, {
        challenge: body.challenge,
        generation: body.generation,
      }, deps));
    }
    case 'push/settings': {
      for (const key of Object.keys(body)) {
        if (key !== 'enabled' && key !== 'prefRev') {
          throw error('invalid_settings', 400);
        }
      }
      return success(await updateDevicePushSettings(db, env, actor, {
        enabled: body.enabled,
        prefRev: body.prefRev,
      }, deps));
    }
    case 'push/unsubscribe': {
      for (const key of Object.keys(body)) {
        if (key !== 'generation') {
          throw error('invalid_request', 400);
        }
      }
      return success(await unsubscribeDevicePush(db, actor, { generation: body.generation }, deps));
    }
    case 'devices':
      return success({ devices: await listDevices(db, actor) });
    case 'devices/invite': {
      const { code, ...invite } = await createDeviceInvite(db, actor, { role: body.role });
      return success({ ...invite, inviteCode: code });
    }
    case 'devices/revoke':
      return success(await revokeDevice(db, actor, { deviceId: id }));
    case 'grants':
      if (req.method === 'GET') return success({ grants: await listGrants(db, actor) });
      return success(await createGrant(db, actor, {
        agentName: body.agentName, permissions: body.permissions, canWrite: body.canWrite, sharedEventIds: body.sharedEventIds,
        maxEvents: body.maxEvents, maxWrites: body.maxWrites,
      }));
    case 'grants/permissions':
      return success(await updateGrantPermissions(db, actor, {
        grantId: id, permissions: body.permissions, canWrite: body.canWrite, expectedPermissions: body.expectedPermissions,
      }));
    case 'grants/revoke':
      return success(await revokeGrant(db, actor, { grantId: id }));
    case 'sync':
      if (body.limit !== undefined && (!Number.isSafeInteger(body.limit) || body.limit < 1)) throw error('invalid_limit');
      return publicResult({
        ...await syncChanges(db, spaceId, body.since, body.limit),
        capabilities: { cloudPush: isCloudPushEnabled(env) && isCloudPushSendEnabled(env) },
      });
    case 'events':
      return publicResult(await createEvents(db, {
        ...mutation, ...planConfig, title, date, time, note, reminders, repeat: body.repeat, count: body.count,
      }));
    case 'events/update':
      return publicResult(await updateEvent(db, {
        ...mutation, ...planConfig, eventId: id, expectedVersion, title, date, time, note, reminders, status: body.status,
      }));
    case 'events/delete':
      return publicResult(await deleteEvent(db, { ...mutation, eventId: id, expectedVersion }));
    case 'audit': {
      const limit = searchParams.has('limit') ? Number(searchParams.get('limit')) : 50;
      if (!Number.isSafeInteger(limit) || limit < 1) throw error('invalid_limit');
      return publicResult(await listAudit(db, { spaceId, limit, cursor: searchParams.get('cursor') }));
    }
    case 'audit/undo':
      if (requestId !== undefined && !isValidRequestId(requestId)) throw error('invalid_request_id');
      return publicResult(await undoAudit(db, { ...mutation, auditId: id }));
    default:
      throw error('not_found', 404);
  }
}

/** @param {Request} req @param {Env} env @param {PushDeps} [deps] @returns {Promise<Response>} */
export async function routeCloudAgenda(req, env, deps = {}) {
  if (!isCloudAgendaEnabled(env) || !env.AGENDA_DB) return new Response(null, { status: 404 });
  const { pathname } = new URL(req.url);
  const subPath = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
  // 关闭态在 OPTIONS 与 CORS 前拦截新增订阅/确认/设置入口，保留 push/me 与 push/unsubscribe 停用通道。
  if (gatedPushPaths.has(subPath) && !isCloudPushEnabled(env)) {
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' });
  const origin = req.headers.get('Origin');
  if (origin !== null) {
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
    if (!origin || origin === '*' || origin === 'null' || !allowed.includes(origin)) {
      return Response.json({ code: 'origin' }, { status: 403, headers });
    }
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    headers.set('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  const { status, body } = await dispatch(req, env, env.AGENDA_DB, deps).catch(cloudError);
  return Response.json(body, { status, headers });
}
