// @ts-check
// 云端普通日程推送时间投影与精简锁屏文案格式化（纯 UTC+8 数学计算，零本地时区依赖）。

import {
  DANGER_TITLE_RE,
  MAX_TITLE_LENGTH,
  SHANGHAI_OFFSET_MS,
  addDaysUtc,
  isValidDateStr,
  isValidTimeStr,
  normalizeTitle,
} from './domain.mjs';

export const PUSH_RETRY_WINDOW_MS = 10 * 60 * 1000;

const MINUTE_MS = 60_000;
const ABS_TIME_RE = /^(20\d\d-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d)$/;
const UNSAFE_DISPLAY_RE = /[<>\p{Cc}\p{Cf}]/gu;
const COLLAPSE_SPACE_RE = /\s+/g;
// 与 site/sw.js 一致。保留词间空格判断协议，避免把 Meeting 15:00 拼成 Meeting15:00。
const URI_SCHEME_RE = /\b[a-z][a-z0-9+.-]*\s*:/i;
const URL_LIKE_RE = /(?:\/\/|www\.|mailto:)/i;
const BARE_DOMAIN_PATH_RE =
  /(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:\/|\?)/i;
const TOKEN_PREFIX_RE = /(?:cdev1|cag1|brs1|agenda1)_[a-z0-9_-]*/i;
const LONG_TOKEN_RE = /[a-z0-9_+/=-]{24,}/i;
const EXTRA_SENSITIVE_PUSH_RE =
  /抽血|验血|血糖|化验|血常规|尿检|便检|b超|彩超|(?<![a-z])(?:ct|mri)(?![a-z])|核磁|x光|发烧|发热|咳嗽|腹泻|过敏|皮疹|湿疹|黄疸|诊断|处方|病历|挂水|输液|雾化|换药|拆线|手术|住院|复诊|随访|药膏|眼药|退烧|退热|布洛芬|对乙酰氨基酚/iu;

/** @type {Readonly<Record<string, { needsTime: boolean, offsetMin?: number }>>} */
const PRESET_RULES = Object.freeze({
  eve20: { needsTime: false },
  morning8: { needsTime: false },
  d1: { needsTime: true, offsetMin: 1440 },
  h2: { needsTime: true, offsetMin: 120 },
  h1: { needsTime: true, offsetMin: 60 },
  m30: { needsTime: true, offsetMin: 30 },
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
function resolveReminder(dateStr, timeStr, reminder) {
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

/**
 * 按北京时间（UTC+8）将普通日程投影为单次 push_at（UTC 毫秒）或 null。
 * - 仅 status === 'active' 且未软删（deletedAt == null）、ordinary category、Asia/Shanghai 才产值。
 * - 空数组返回 null。
 * - 多项提醒优先顺序：m0（定时）→ morning8 → 最早合法一项，只取一次。
 * - 选取结果不依赖当前时间，过点不滚到下一项；非法/未知值保守返回 null。
 * @param {{
 *   date?: unknown,
 *   time?: unknown,
 *   reminders?: unknown,
 *   remindersJson?: unknown,
 *   status?: unknown,
 *   deletedAt?: unknown,
 *   deleted_at?: unknown,
 *   category?: unknown,
 *   timezone?: unknown,
 * } | null | undefined} event
 * @returns {number | null}
 */
export function computeEventPushAt(event) {
  if (!event || typeof event !== 'object') return null;
  const status = event.status ?? 'active';
  if (status !== 'active') return null;
  const deletedAt = event.deletedAt !== undefined ? event.deletedAt : event.deleted_at;
  if (deletedAt !== undefined && deletedAt !== null) return null;
  if (event.category !== undefined && event.category !== 'other') return null;
  if (event.timezone !== undefined && event.timezone !== 'Asia/Shanghai') return null;
  if (!isValidDateStr(event.date) || !isValidTimeStr(event.time)) return null;

  let reminders = event.reminders;
  if (reminders === undefined && event.remindersJson !== undefined) {
    if (typeof event.remindersJson !== 'string') return null;
    try {
      reminders = JSON.parse(event.remindersJson || '[]');
    } catch {
      return null;
    }
  }
  if (!Array.isArray(reminders) || reminders.length === 0) return null;

  /** @type {number | null} */
  let m0FireAt = null;
  /** @type {number | null} */
  let morning8FireAt = null;
  /** @type {number | null} */
  let earliestFireAt = null;

  for (const item of reminders) {
    const resolved = resolveReminder(event.date, event.time, item);
    if (!resolved || !Number.isSafeInteger(resolved.fireAt)) continue;
    if (resolved.preset === 'm0' && m0FireAt === null) {
      m0FireAt = resolved.fireAt;
    } else if (resolved.preset === 'morning8' && morning8FireAt === null) {
      morning8FireAt = resolved.fireAt;
    }
    if (earliestFireAt === null || resolved.fireAt < earliestFireAt) {
      earliestFireAt = resolved.fireAt;
    }
  }

  if (event.time && m0FireAt !== null) return m0FireAt;
  if (morning8FireAt !== null) return morning8FireAt;
  return earliestFireAt;
}

/**
 * 双向控制符整条回退，其他控制符、格式符和尖括号不展示。截断前检查 URI、令牌及敏感医疗词。
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizePushTitle(raw) {
  if (typeof raw !== 'string' || /\p{Bidi_Control}/u.test(raw)) return '';
  const cleaned = raw.replace(COLLAPSE_SPACE_RE, ' ').replace(UNSAFE_DISPLAY_RE, '').trim();
  if (!cleaned) return '';
  // 换行、制表符在展示时折成空格，识别时还要检查完全去除这些分隔符的原文。
  const strippedNfkc = raw.normalize('NFKC').replace(UNSAFE_DISPLAY_RE, '');
  const spacedNfkc = cleaned.normalize('NFKC').replace(UNSAFE_DISPLAY_RE, '');
  const normalized = normalizeTitle(spacedNfkc);
  if (
    URI_SCHEME_RE.test(strippedNfkc) ||
    URI_SCHEME_RE.test(spacedNfkc) ||
    URL_LIKE_RE.test(cleaned) ||
    URL_LIKE_RE.test(spacedNfkc) ||
    URL_LIKE_RE.test(normalized) ||
    BARE_DOMAIN_PATH_RE.test(cleaned) ||
    BARE_DOMAIN_PATH_RE.test(spacedNfkc) ||
    BARE_DOMAIN_PATH_RE.test(normalized) ||
    TOKEN_PREFIX_RE.test(cleaned) ||
    TOKEN_PREFIX_RE.test(spacedNfkc) ||
    TOKEN_PREFIX_RE.test(normalized) ||
    LONG_TOKEN_RE.test(cleaned) ||
    LONG_TOKEN_RE.test(spacedNfkc) ||
    LONG_TOKEN_RE.test(normalized) ||
    DANGER_TITLE_RE.test(normalized) ||
    EXTRA_SENSITIVE_PUSH_RE.test(spacedNfkc) ||
    EXTRA_SENSITIVE_PUSH_RE.test(normalized)
  ) {
    return '';
  }
  const chars = Array.from(cleaned);
  return chars.length > MAX_TITLE_LENGTH ? chars.slice(0, MAX_TITLE_LENGTH).join('') : cleaned;
}

/**
 * 生成精简、直白醒目的锁屏文案（仅供 PR-3 发送器复用）。
 * 正常普通日程直接显示标题（≤60 字符，清洗控制字符）与北京时间日期/时刻；
 * 命中 URL、令牌或敏感医疗关键词时保守回退，绝不包含备注、医疗照护、令牌或 URL。
 * @param {{
 *   title?: unknown,
 *   date?: unknown,
 *   time?: unknown,
 *   status?: unknown,
 *   deletedAt?: unknown,
 *   deleted_at?: unknown,
 *   category?: unknown,
 *   timezone?: unknown,
 * } | null | undefined} event
 * @returns {{ title: string, body: string }}
 */
export function formatPushMessage(event) {
  const fallback = { title: '家有朝朝', body: '你有一条日程提醒，点开查看' };
  if (!event || typeof event !== 'object') return fallback;
  if (event.category !== undefined && event.category !== 'other') return fallback;
  if (event.status !== undefined && event.status !== 'active') return fallback;
  const deletedAt = event.deletedAt !== undefined ? event.deletedAt : event.deleted_at;
  if (deletedAt !== undefined && deletedAt !== null) return fallback;
  if (event.timezone !== undefined && event.timezone !== 'Asia/Shanghai') return fallback;

  const hasDate = isValidDateStr(event.date);
  const hasTime = isValidTimeStr(event.time) && event.time !== '';
  const cleanTitle = sanitizePushTitle(event.title);
  if (!cleanTitle) {
    if (hasTime) {
      return { title: '家有朝朝', body: `北京时间 ${event.time} 日程提醒（点开查看）` };
    }
    return fallback;
  }

  if (hasDate && hasTime) {
    return { title: '家有朝朝', body: `${cleanTitle} · ${event.date} ${event.time}` };
  }
  if (hasDate) {
    return { title: '家有朝朝', body: `${cleanTitle} · ${event.date} 全天` };
  }
  if (hasTime) {
    return { title: '家有朝朝', body: `${cleanTitle} · ${event.time}` };
  }
  return { title: '家有朝朝', body: cleanTitle };
}
