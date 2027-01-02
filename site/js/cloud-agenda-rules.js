// @ts-check
// 云端普通日程纯领域规则（纯 UTC 日历运算，零本地时区与 Node 专用 API 依赖）。

/**
 * @typedef {'daily' | 'weekly' | 'biweekly' | 'monthly'} RepeatKind
 */

/**
 * @typedef {{ id?: string, kind: 'preset', preset: string } | { id?: string, kind: 'abs', at: string } | { id?: string, kind: string, [key: string]: unknown }} ReminderItem
 */

/**
 * @typedef {Object} RebaseRemindersInput
 * @property {string} beforeDate
 * @property {string} beforeTime
 * @property {ReminderItem[]} beforeReminders
 * @property {string} newDate
 * @property {string} newTime
 */

export const MAX_TITLE_LENGTH = 60;
export const MAX_REPEAT_COUNT = 52;
export const MAX_GRANT_EVENTS = 64;
export const MAX_GRANT_WRITES = 250;
export const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86_400_000;

const DATE_RE = /^20\d\d-\d\d-\d\d$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,48}$/;
const CONTROL_OR_ANGLE_RE = /[<>\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069]/;
const STRIP_WS_ZW_RE = /[\s\u200B-\u200F\u202A-\u202E\u2060\uFEFF]+/g;

/**
 * 对齐并加严 site/js/agent-channel.js 的 danger 正则。
 * 配合 normalizeTitle (NFKC + 去空白与零宽字符 + 小写) 拦截变体绕过。
 */
export const DANGER_TITLE_RE =
  /药|疫苗|接种|打针|预防针|体检|儿保|医疗|医院|门诊|就医|就诊|急诊|挂号|看医生|复查|维生素|维他命|益生菌|鱼肝油|钙片|补钙|补铁|补锌|洗澡|沐浴|擦脸|洗脸|服用|口服|注射|滴剂|滴眼|维[dk]|ad|d3|k[1一]/u;

export const VALID_REPEATS = /** @type {const} */ (['daily', 'weekly', 'biweekly', 'monthly']);
const ALL_DAY_PRESETS = new Set(['eve20', 'morning8']);

export class DomainError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} [httpStatus]
   */
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/**
 * 解析并校验 YYYY-MM-DD（范围 2000-01-01 ~ 2099-12-31），返回 UTC 零点毫秒。
 * @param {unknown} s
 * @returns {number | null}
 */
function parseDateUtcMs(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const ms = Date.UTC(y, m - 1, d);
  const check = new Date(ms).toISOString().slice(0, 10);
  return check === s ? ms : null;
}

/**
 * @param {unknown} s
 * @returns {s is string}
 */
export function isValidDateStr(s) {
  return parseDateUtcMs(s) !== null;
}

/**
 * 校验 HH:mm 或空字符串（全天日程）。
 * @param {unknown} s
 * @returns {s is string}
 */
export function isValidTimeStr(s) {
  if (typeof s !== 'string') return false;
  if (s === '') return true;
  return TIME_RE.test(s);
}

/**
 * @param {unknown} s
 * @returns {s is string}
 */
export function isValidRequestId(s) {
  return typeof s === 'string' && REQUEST_ID_RE.test(s);
}

/**
 * 按固定 UTC+8 计算上海自然日，避免 Cloudflare Workers UTC 运行时偏前一天。
 * @param {number} [nowMs]
 * @returns {string}
 */
export function shanghaiTodayStr(nowMs = Date.now()) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new DomainError('invalid_timestamp', '时间戳无效');
  }
  return new Date(nowMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * 纯 UTC 天数差（toDate - fromDate）。
 * @param {string} fromDate
 * @param {string} toDate
 * @returns {number}
 */
export function daysBetweenUtc(fromDate, toDate) {
  const fromMs = parseDateUtcMs(fromDate);
  const toMs = parseDateUtcMs(toDate);
  if (fromMs === null || toMs === null) {
    throw new DomainError('invalid_date', '日期无效');
  }
  return Math.round((toMs - fromMs) / DAY_MS);
}

/**
 * 纯 UTC 日期加减天数。
 * @param {string} dateStr
 * @param {number} days
 * @returns {string}
 */
export function addDaysUtc(dateStr, days) {
  const baseMs = parseDateUtcMs(dateStr);
  if (baseMs === null || typeof days !== 'number' || !Number.isSafeInteger(days)) {
    throw new DomainError('invalid_date', '日期或偏移天数无效');
  }
  return new Date(baseMs + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * 展开单次或重复日期（纯 UTC，处理月末顺切、闰年、跨年，count 限制 1..52）。
 * @param {string} startDate
 * @param {string | null | undefined} [repeat]
 * @param {number} [count]
 * @returns {string[]}
 */
export function expandRepeatDates(startDate, repeat, count = 1) {
  if (!isValidDateStr(startDate)) {
    throw new DomainError('invalid_date', '日期无效');
  }
  if (!Number.isInteger(count) || count < 1 || count > MAX_REPEAT_COUNT) {
    throw new DomainError('invalid_repeat', '重复次数必须在 1 到 52 之间');
  }
  const hasRepeat = repeat !== undefined && repeat !== null && repeat !== '' && repeat !== 'none';
  if (hasRepeat && !VALID_REPEATS.includes(/** @type {RepeatKind} */ (repeat))) {
    throw new DomainError('invalid_repeat', '重复周期无效');
  }
  if (count > 1 && !hasRepeat) {
    throw new DomainError('invalid_repeat', '重复次数大于 1 时必须指定重复周期');
  }
  if (count === 1) return [startDate];

  const [y, m, d] = startDate.split('-').map(Number);
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < count; i++) {
    if (repeat === 'monthly') {
      const end = new Date(Date.UTC(y, m + i, 0));
      end.setUTCDate(Math.min(d, end.getUTCDate()));
      out.push(end.toISOString().slice(0, 10));
    } else {
      const step = repeat === 'weekly' ? 7 : repeat === 'biweekly' ? 14 : 1;
      out.push(addDaysUtc(startDate, i * step));
    }
  }
  return out;
}

/**
 * 标题规范化：NFKC 兼容分解 + 去除空白与零宽字符 + 小写（用于查重与安全检测）。
 * @param {unknown} title
 * @returns {string}
 */
export function normalizeTitle(title) {
  if (typeof title !== 'string') return '';
  return title.normalize('NFKC').replace(STRIP_WS_ZW_RE, '').toLowerCase();
}

/**
 * 校验普通日程标题，通过后返回 trim 后的标题。
 * @param {unknown} title
 * @returns {string}
 */
export function validateTitle(title) {
  if (typeof title !== 'string') {
    throw new DomainError('invalid_title', '仅支持普通日程，请核对标题');
  }
  if (title.length > MAX_TITLE_LENGTH || CONTROL_OR_ANGLE_RE.test(title)) {
    throw new DomainError('invalid_title', '仅支持普通日程，请核对标题');
  }
  const trimmed = title.trim();
  if (!trimmed || trimmed.length > MAX_TITLE_LENGTH) {
    throw new DomainError('invalid_title', '仅支持普通日程，请核对标题');
  }
  if (DANGER_TITLE_RE.test(normalizeTitle(trimmed))) {
    throw new DomainError('forbidden_category', '仅支持普通日程，医疗或特殊事项请在本机管理');
  }
  return trimmed;
}

/**
 * 默认提醒规则：有具体时间默认 m0，全天日程默认 morning8。
 * @param {string} time
 * @returns {ReminderItem[]}
 */
export function defaultReminders(time) {
  if (!isValidTimeStr(time)) {
    throw new DomainError('invalid_time', '时间格式无效');
  }
  return [{ id: 'a', kind: 'preset', preset: time ? 'm0' : 'morning8' }];
}

/**
 * 更新日程时重算提醒：
 * - 原有具体时间且存在非 eve20/morning8 预设提醒时，禁止清空为全天。
 * - abs 自定义绝对时间提醒按 daysBetweenUtc(beforeDate, newDate) 平移日期。
 * @param {RebaseRemindersInput} input
 * @returns {ReminderItem[]}
 */
export function rebaseRemindersOnUpdate({ beforeDate, beforeTime, beforeReminders, newDate, newTime }) {
  if (!isValidDateStr(beforeDate) || !isValidDateStr(newDate)) {
    throw new DomainError('invalid_date', '日期无效');
  }
  if (!isValidTimeStr(beforeTime) || !isValidTimeStr(newTime)) {
    throw new DomainError('invalid_time', '时间格式无效');
  }
  if (!Array.isArray(beforeReminders)) {
    throw new DomainError('invalid_reminders', '提醒列表格式无效');
  }
  if (
    beforeTime &&
    !newTime &&
    beforeReminders.some((r) => r && r.kind === 'preset' && !ALL_DAY_PRESETS.has(String(r.preset)))
  ) {
    throw new DomainError('timed_reminder_requires_time', '该日程含定时提醒，请保留具体时间');
  }
  const delta = daysBetweenUtc(beforeDate, newDate);
  return beforeReminders.map((r) => {
    if (r && r.kind === 'abs' && typeof r.at === 'string' && isValidDateStr(r.at.slice(0, 10))) {
      return { ...r, at: addDaysUtc(r.at.slice(0, 10), delta) + r.at.slice(10) };
    }
    return { ...r };
  });
}

/**
 * 计算字符串的 SHA-256 小写十六进制摘要（标准 Web Crypto API）。
 * @param {string} str
 * @returns {Promise<string>}
 */
export async function sha256Hex(str) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('缺少 Web Crypto API（crypto.subtle）');
  }
  const buf = await subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 稳定键排序 JSON 序列化（对象键按字典序排序，忽略 undefined 属性）。
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

/**
 * 规范化载荷 SHA-256 哈希（用于 requestId 幂等重放与改载荷冲突检测）。
 * @param {unknown} payload
 * @returns {Promise<string>}
 */
export async function canonicalPayloadHash(payload) {
  return sha256Hex(canonicalJson(payload));
}

const MINUTE_MS = 60_000;
const ABS_TIME_RE = /^(20\d\d-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d)$/;
/** @type {Readonly<Record<string, { needsTime: boolean, offsetMin?: number }>>} */
const PRESET_RULES = Object.freeze({
  eve20: { needsTime: false },
  morning8: { needsTime: false },
  d1: { needsTime: true, offsetMin: 1440 },
  h2: { needsTime: true, offsetMin: 120 },
  h1: { needsTime: true, offsetMin: 60 },
  m30: { needsTime: true, offsetMin: 30 },
  m15: { needsTime: true, offsetMin: 15 },
  m0: { needsTime: true, offsetMin: 0 },
});

/**
 * 将北京时间日期与时刻转换为 UTC 毫秒。
 * 调用前必须已通过 isValidDateStr / isValidTimeStr（且 timeStr 非空）校验。
 * @param {string} dateStr
 * @param {string} timeStr
 * @returns {number}
 */
function shanghaiToUtcMs(dateStr, timeStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm) - SHANGHAI_OFFSET_MS;
}

/**
 * 解析单条提醒规则在给定北京时间日程下的 UTC 触发毫秒；非法或未知值保守返回 null。
 * @param {string} dateStr
 * @param {string} timeStr
 * @param {unknown} reminder
 * @returns {{ fireAt: number, preset: string | null } | null}
 */
export function resolveReminder(dateStr, timeStr, reminder) {
  if (!reminder || typeof reminder !== 'object' || Array.isArray(reminder)) return null;
  const item = /** @type {Record<string, unknown>} */ (reminder);
  if (item.kind === 'abs') {
    if (typeof item.at !== 'string') return null;
    const match = ABS_TIME_RE.exec(item.at);
    if (!match) return null;
    const [, absDate, hh, mm] = match;
    if (!isValidDateStr(absDate)) return null;
    return { fireAt: shanghaiToUtcMs(absDate, `${hh}:${mm}`), preset: null };
  }
  if (item.kind === 'preset') {
    if (typeof item.preset !== 'string' || !Object.hasOwn(PRESET_RULES, item.preset)) return null;
    const rule = PRESET_RULES[item.preset];
    if (item.preset === 'eve20') {
      const prevDate = addDaysUtc(dateStr, -1);
      return { fireAt: shanghaiToUtcMs(prevDate, '20:00'), preset: 'eve20' };
    }
    if (item.preset === 'morning8') {
      return { fireAt: shanghaiToUtcMs(dateStr, '08:00'), preset: 'morning8' };
    }
    if (rule.needsTime && !timeStr) return null;
    if (typeof rule.offsetMin !== 'number') return null;
    return {
      fireAt: shanghaiToUtcMs(dateStr, timeStr) - rule.offsetMin * MINUTE_MS,
      preset: item.preset,
    };
  }
  return null;
}

/** @typedef {{mode:'slots', follow:'none'|'follow10'|'follow10_30'} | {mode:'stopped'} | {mode:'snooze', at:number}} PushPlan */

/** 对同步计划只取已知字段。停止与稍后只允许从服务端读取。
 * @param {any} plan @returns {PushPlan | null} */
export function publicPushPlan(plan) {
  if (plan?.mode === 'stopped') return { mode: 'stopped' };
  if (plan?.mode === 'snooze' && Number.isSafeInteger(plan.at) && plan.at > 0 && plan.at % MINUTE_MS === 0) {
    return { mode: 'snooze', at: plan.at };
  }
  if (plan?.mode === 'slots' && ['none', 'follow10', 'follow10_30'].includes(plan.follow)) {
    return { mode: 'slots', follow: plan.follow };
  }
  return null;
}

/** 仅接受设备显式配置基础和追提醒。不能从通用写接口传入任意稍后时间。
 * @param {any} input @returns {PushPlan} */
export function configuredPushPlan(input) {
  const plan = publicPushPlan(input);
  if (plan?.mode !== 'slots' || Object.keys(input).some(k => !['mode', 'follow'].includes(k))) {
    throw new DomainError('invalid_push_plan', '提醒计划无效');
  }
  return plan;
}

/** 写入与预览共用。同一时刻只算一轮，先验证整个选择，再截取未来项。
 * @param {{date:string,time:string,reminders:ReminderItem[],status?:string,deletedAt?:number|null}} event
 * @param {PushPlan} plan @param {number} now
 * @returns {{triggerAt:number, kind:string}[]} */
export function projectPushSlots(event, plan, now) {
  const { date, time, reminders } = event;
  if (!Number.isSafeInteger(now) || !isValidDateStr(date) || !isValidTimeStr(time) || !publicPushPlan(plan)) {
    throw new DomainError('invalid_push_plan', '提醒计划无效');
  }
  if ((event.status ?? 'active') !== 'active' || event.deletedAt != null || plan.mode === 'stopped') return [];
  if (plan.mode === 'snooze') return plan.at > now ? [{ triggerAt: plan.at, kind: 'snooze' }] : [];

  const anchor = shanghaiToUtcMs(date, time || '23:59');
  const times = new Set();
  if (!Array.isArray(reminders) || reminders.length > 10) throw new DomainError('invalid_reminders', '提醒列表无效');
  for (const item of reminders) {
    const rule = resolveReminder(date, time, item);
    if (!rule || rule.fireAt > anchor || (item.id !== undefined && typeof item.id !== 'string') ||
        Object.keys(item).some(k => !['kind', 'id', item.kind === 'abs' ? 'at' : 'preset'].includes(k))) {
      throw new DomainError('invalid_reminders', '请核对提醒时间');
    }
    times.add(rule.fireAt);
  }
  const base = [...times].sort((a, b) => a - b);
  if (base.length > 3 || base.some((at, i) => i > 0 && at - base[i - 1] < 10 * MINUTE_MS)) {
    throw new DomainError('invalid_reminders', '最多三个提醒时间，间隔至少十分钟');
  }
  const slots = base.map(triggerAt => ({ triggerAt, kind: time && triggerAt === anchor ? 'onTime' : 'base' }));
  if (plan.follow !== 'none') {
    if (!time || !times.has(anchor)) throw new DomainError('invalid_push_plan', '追提醒需要定时且含准点提醒');
    for (const offset of plan.follow === 'follow10' ? [10] : [10, 30]) {
      slots.push({ triggerAt: anchor + offset * MINUTE_MS, kind: 'follow' });
    }
  }
  return slots.filter(slot => slot.triggerAt > now);
}
