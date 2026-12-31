// @ts-check
import {
  authenticateDevice, consumeBootstrapCode, createDeviceInvite, createGrant, isCloudAgendaEnabled,
  issueBootstrapCode, joinDeviceWithInvite, listDevices, listGrants, parseTokenPrefix, revokeDevice, revokeGrant, updateGrantPermissions,
} from './auth.mjs';
import { DomainError, isValidRequestId } from './domain.mjs';
import { createEvents, deleteEvent, listAudit, syncChanges, undoAudit, updateEvent } from './repo.mjs';

/**
 * @typedef {import('./auth.mjs').Env & {ALLOWED_ORIGINS?: string}} Env
 * @typedef {import('./auth.mjs').Role} Role
 * @typedef {import('./repo.mjs').D1Like} DB
 * @typedef {Record<string, any>} JsonObject
 * @typedef {{status: number, body: JsonObject}} HttpResult
 * @typedef {{methods: string[], path: string, id?: string, roles?: Role[]}} Route
 */

const prefix = '/v1/cloud-agenda/';
const maxBytes = 64 * 1024;

/** @param {string} code @param {number} [status] */
function error(code, status = 400) {
  return new DomainError(code, code, status);
}

/** 仅输出领域错误码及固定的权限提示。数据库异常可能包含绑定参数，不向客户端转发。
 * @param {unknown} err @returns {HttpResult} */
export function cloudError(err) {
  if (err instanceof DomainError) return { status: err.httpStatus, body: {
    code: err.code, ...(['empty_permissions', 'permissions_conflict'].includes(err.code) && { message: err.message }),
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
  }
  const match = /^(devices|grants|events|audit)\/([\w-]+)\/(revoke|update|delete|undo|permissions)$/.exec(path);
  if (match) {
    const [, resource, id, action] = match;
    const key = resource + '/' + action;
    if (['devices/revoke', 'grants/revoke', 'grants/permissions', 'audit/undo'].includes(key)) {
      return { methods: ['POST'], path: key, id, roles: ['admin'] };
    }
    if (key === 'events/update' || key === 'events/delete') {
      return { methods: ['POST'], path: key, id, roles: ['admin', 'editor'] };
    }
  }
  throw error('not_found', 404);
}

/** @param {JsonObject} body @returns {HttpResult} */
const success = body => ({ status: 200, body });

/** @param {Request} req @param {Env} env @param {DB} db @returns {Promise<HttpResult>} */
async function dispatch(req, env, db) {
  const { pathname, searchParams } = new URL(req.url);
  const { path, id = '', roles, methods } = routeFor(pathname);
  if (!methods.includes(req.method)) throw error('method_not_allowed', 405);
  const header = req.headers.get('Authorization');
  const bearer = /^Bearer +(\S+)$/i.exec(header || '')?.[1];
  if (roles && parseTokenPrefix(bearer) !== 'cdev1_') throw error('unauthorized', 401);
  if (!roles && header && path !== 'admin/bootstrap-code') throw error('unauthorized', 401);
  if (path === 'admin/bootstrap-code' && env.CLOUD_AGENDA_ADMIN_SECRET?.trim() &&
      (!bearer || parseTokenPrefix(bearer) !== 'unknown')) {
    throw error('unauthorized', 401);
  }
  const optional = path === 'admin/bootstrap-code' || path.endsWith('/revoke') || path === 'audit/undo';
  const body = req.method === 'GET' || (!req.body && optional) ? {} : await readJson(req);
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
  if (body.spaceId !== undefined && body.spaceId !== spaceId) throw error('forbidden', 403);
  const { requestId, expectedVersion, title, date, time, note, reminders } = body;
  const mutation = { spaceId, actorType, actorId, requestId };
  if (path === 'events' || path === 'events/update') {
    if (body.category !== undefined && body.category !== 'other') throw error('forbidden_category');
    if (note !== undefined && typeof note !== 'string') throw error('invalid_note');
    if (time !== undefined && typeof time !== 'string') throw error('invalid_time');
  }
  switch (path) {
    case 'me':
      return success({ spaceId, deviceId, role, label, serverTime: Date.now() });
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
      return publicResult(await syncChanges(db, spaceId, body.since, body.limit));
    case 'events':
      return publicResult(await createEvents(db, {
        ...mutation, title, date, time, note, reminders, repeat: body.repeat, count: body.count,
      }));
    case 'events/update':
      return publicResult(await updateEvent(db, {
        ...mutation, eventId: id, expectedVersion, title, date, time, note, reminders, status: body.status,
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

/** @param {Request} req @param {Env} env @returns {Promise<Response>} */
export async function routeCloudAgenda(req, env) {
  if (!isCloudAgendaEnabled(env) || !env.AGENDA_DB) return new Response(null, { status: 404 });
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
  const { status, body } = await dispatch(req, env, env.AGENDA_DB).catch(cloudError);
  return Response.json(body, { status, headers });
}
