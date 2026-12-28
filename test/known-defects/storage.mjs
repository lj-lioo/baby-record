import assert from 'node:assert/strict';
import { event, knownDefects, now } from '../support/defect-lab.mjs';

// reproCommand: node test/known-defects/storage.mjs
const defect = knownDefects(import.meta.url);

// P1-07 · upsertEvents 只清理跨日稍后提醒，同日改时也应使旧实例失效。
await defect({
  id: 'P1-07',
  source: 'site/js/store.js addSnooze / upsertEvents → site/js/reminders.js allReminderInstances',
  currentDefect: '同日只改时间后旧稍后提醒仍落盘且仍在待响铃实例中。',
  expectedSafeBehavior: '时间变化后清理对应旧稍后提醒，不再按旧时间响铃。',
}, async ({ device }) => {
  const page = await device();
  const observed = await page.evaluate(async () => {
    const { allReminderInstances } = await import('/js/reminders.js');
    const original = store.upsertEvent(fixture);
    store.addSnooze({ id: 'old', eventId: original.id, fireAt: Date.now() + 600000 });
    const updated = store.upsertEvent({ ...original, time: '16:00' });
    return { date: updated.date, time: updated.time, stored: disk().snoozes.map(s => s.id),
      fireAt: allReminderInstances().find(r => r.rid === 'old')?.fireAt };
  });
  assert.deepEqual(observed, { date: event.date, time: '16:00', stored: ['old'], fireAt: now + 600000 });
  return observed;
});
