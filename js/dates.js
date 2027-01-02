// @ts-check
// 日期工具：全部使用手机本地时间（用户在 Asia/Shanghai）。
/** @param {number | string} n @returns {string} */
export const pad = (n) => String(n).padStart(2, '0');
/** @param {Date} d @returns {string} */
export const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** @returns {string} */
export const todayStr = () => ymd(new Date());
/** @param {string} s @returns {Date} */
export function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
/** @param {string} dateStr @param {string} [timeStr] @returns {Date} */
export function atLocal(dateStr, timeStr = '00:00') {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = (timeStr || '00:00').split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm, 0, 0);
}
/** @param {string} dateStr @param {number} n @returns {string} */
export function addDays(dateStr, n) { const d = parseYmd(dateStr); d.setDate(d.getDate() + n); return ymd(d); }
/** @param {string} fromStr @param {string} toStr @returns {number} */
export function daysBetween(fromStr, toStr) { return Math.round((parseYmd(toStr).getTime() - parseYmd(fromStr).getTime()) / 864e5); }
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
/** @param {string} dateStr @returns {string} */
export const weekday = (dateStr) => '周' + WEEK[parseYmd(dateStr).getDay()];
/** @param {string} dateStr @param {boolean} [withYear] @returns {string} */
export function cnDate(dateStr, withYear = false) {
  const d = parseYmd(dateStr);
  return `${withYear ? d.getFullYear() + '年' : ''}${d.getMonth() + 1}月${d.getDate()}日`;
}
/** @param {string} dateStr @returns {{ text: string, level: 'today' | 'soon' | 'later' | 'overdue', n: number }} */
export function countdown(dateStr) {
  const n = daysBetween(todayStr(), dateStr);
  if (n === 0) return { text: '今天', level: 'today', n };
  if (n === 1) return { text: '明天', level: 'soon', n };
  if (n === 2) return { text: '后天', level: 'soon', n };
  if (n > 0) return { text: `还有${n}天`, level: 'later', n };
  return { text: `已过${-n}天`, level: 'overdue', n };
}
/** @param {string} dateStr @returns {string} */
export function relDayWord(dateStr) {
  const n = daysBetween(todayStr(), dateStr);
  if (n === 0) return '今天';
  if (n === 1) return '明天';
  if (n === 2) return '后天';
  if (n === -1) return '昨天';
  return `${cnDate(dateStr)}${weekday(dateStr)}`;
}
/** @param {number} ms @returns {string} */
export function fmtDateTime(ms) {
  const d = new Date(ms);
  return `${relDayWord(ymd(d))} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** @param {number} ms @returns {string} */
export function toLocalInput(ms) { const d = new Date(ms); return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; }
/** @param {number} ms @returns {string} */
export function humanDuration(ms) {
  const m = Math.round(Math.abs(ms) / 60000);
  if (m < 60) return `${m}分钟`;
  const h = Math.floor(m / 60), r = m % 60;
  if (h < 24) return r ? `${h}小时${r}分钟` : `${h}小时`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh ? `${d}天${rh}小时` : `${d}天`;
}
