import { SHANGHAI_OFFSET_MS, shanghaiTodayStr } from './cloud-agenda-rules.js';

export function beijingTime(ms) {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}

export function snoozeTime(preset, now = Date.now()) {
  return preset === 'tomorrow8'
    ? Date.parse(shanghaiTodayStr(now + 86400000) + 'T08:00:00+08:00')
    : (Math.ceil(now / 60000) + parseInt(preset, 10)) * 60000;
}

export function reminderNote(event) {
  if (event._source !== 'cloud' || event.done) return '';
  const plan = event.pushPlan;
  if (plan?.mode === 'stopped') return '已停止本条剩余提醒';
  if (plan?.mode === 'slots' && plan.follow !== 'none') {
    return plan.follow === 'follow10' ? '未处理时，10 分钟后再提醒一次' : '未处理时，10、30 分钟后各提醒一次';
  }
  if (plan?.mode !== 'snooze' || plan.at <= Date.now() || plan.at > 8640000000000000 - SHANGHAI_OFFSET_MS) return '';
  return (plan.at === snoozeTime('tomorrow8') ? '明早 8 点' : beijingTime(plan.at)) + '再提醒（北京时间）';
}
