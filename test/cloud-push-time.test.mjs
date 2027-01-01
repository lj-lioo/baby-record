import { projectPushSlots } from '../agenda/cloud/domain.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PUSH_RETRY_WINDOW_MS, computeEventPushAt, formatPushMessage } from '../agenda/cloud/push-time.mjs';

test('push-time: 定时 m0 与全天 morning8 按北京时间 UTC+8 精确换算', () => {
  assert.equal(PUSH_RETRY_WINDOW_MS, 10 * 60 * 1000);

  // 定时 2027-01-15 15:00 北京时间 = 2027-01-15T07:00:00Z
  assert.equal(
    computeEventPushAt({
      date: '2027-01-15',
      time: '15:00',
      reminders: [{ id: 'a', kind: 'preset', preset: 'm0' }],
    }),
    Date.parse('2027-01-15T07:00:00Z')
  );

  // 全天 2027-01-15 morning8（北京时间 08:00）= 2027-01-15T00:00:00Z
  assert.equal(
    computeEventPushAt({
      date: '2027-01-15',
      time: '',
      reminders: [{ id: 'a', kind: 'preset', preset: 'morning8' }],
    }),
    Date.parse('2027-01-15T00:00:00Z')
  );

  // 跨年与闰日边界
  // 2026-12-31 23:30 北京时间 = 2026-12-31T15:30:00Z
  assert.equal(
    computeEventPushAt({
      date: '2026-12-31',
      time: '23:30',
      reminders: [{ kind: 'preset', preset: 'm0' }],
    }),
    Date.parse('2026-12-31T15:30:00Z')
  );
  // 2027-01-01 00:30 h1 -> 2026-12-31 23:30 北京时间 = 2026-12-31T15:30:00Z
  assert.equal(
    computeEventPushAt({
      date: '2027-01-01',
      time: '00:30',
      reminders: [{ kind: 'preset', preset: 'h1' }],
    }),
    Date.parse('2026-12-31T15:30:00Z')
  );
  // 2027-01-01 eve20 -> 2026-12-31 20:00 北京时间 = 2026-12-31T12:00:00Z
  assert.equal(
    computeEventPushAt({
      date: '2027-01-01',
      time: '',
      reminders: [{ kind: 'preset', preset: 'eve20' }],
    }),
    Date.parse('2026-12-31T12:00:00Z')
  );
  // 2028-02-29 闰日全天 morning8 = 2028-02-29T00:00:00Z
  assert.equal(
    computeEventPushAt({
      date: '2028-02-29',
      time: '',
      reminders: [{ kind: 'preset', preset: 'morning8' }],
    }),
    Date.parse('2028-02-29T00:00:00Z')
  );
  // 2028-03-01 00:00 d1 -> 2028-02-29 00:00 北京时间 = 2028-02-28T16:00:00Z
  assert.equal(
    computeEventPushAt({
      date: '2028-03-01',
      time: '00:00',
      reminders: [{ kind: 'preset', preset: 'd1' }],
    }),
    Date.parse('2028-02-28T16:00:00Z')
  );
  // 2028-03-01 eve20 -> 2028-02-29 20:00 北京时间 = 2028-02-29T12:00:00Z
  assert.equal(
    computeEventPushAt({
      date: '2028-03-01',
      time: '',
      reminders: [{ kind: 'preset', preset: 'eve20' }],
    }),
    Date.parse('2028-02-29T12:00:00Z')
  );
});

test('push-time: 多项提醒优先 m0 → morning8 → 最早合法一项，不随当前时间滚动', () => {
  // 定时包含 eve20、morning8、m30、m0 -> 优先 m0
  assert.equal(
    computeEventPushAt({
      date: '2027-01-15',
      time: '15:00',
      reminders: [
        { kind: 'preset', preset: 'eve20' },
        { kind: 'preset', preset: 'morning8' },
        { kind: 'preset', preset: 'm30' },
        { kind: 'preset', preset: 'm0' },
      ],
    }),
    Date.parse('2027-01-15T07:00:00Z')
  );

  // 定时无 m0，含 morning8 与 h1 -> 优先 morning8
  assert.equal(
    computeEventPushAt({
      date: '2027-01-15',
      time: '15:00',
      reminders: [
        { kind: 'preset', preset: 'h1' },
        { kind: 'preset', preset: 'morning8' },
      ],
    }),
    Date.parse('2027-01-15T00:00:00Z')
  );

  // 全天含 eve20 和 morning8 -> 优先 morning8
  assert.equal(
    computeEventPushAt({
      date: '2027-01-15',
      time: '',
      reminders: [
        { kind: 'preset', preset: 'eve20' },
        { kind: 'preset', preset: 'morning8' },
      ],
    }),
    Date.parse('2027-01-15T00:00:00Z')
  );

  // 定时无 m0 和 morning8 -> 取最早合法一项（h2 早于 m30）
  assert.equal(
    computeEventPushAt({
      date: '2027-01-15',
      time: '15:00',
      reminders: [
        { kind: 'preset', preset: 'm30' },
        { kind: 'preset', preset: 'h2' },
        { kind: 'abs', at: '2027-01-15T14:15' },
      ],
    }),
    Date.parse('2027-01-15T05:00:00Z')
  );

  // abs 提醒早于 m30 -> 选 abs
  assert.equal(
    computeEventPushAt({
      date: '2027-01-15',
      time: '15:00',
      reminders: [
        { kind: 'preset', preset: 'm30' },
        { kind: 'abs', at: '2027-01-14T21:00' },
      ],
    }),
    Date.parse('2027-01-14T13:00:00Z')
  );

  // 过去日期不滚到下一项，仍返回最早/优先项本身
  assert.equal(
    computeEventPushAt({
      date: '2026-01-01',
      time: '10:00',
      reminders: [
        { kind: 'preset', preset: 'm0' },
        { kind: 'abs', at: '2029-01-01T10:00' },
      ],
    }),
    Date.parse('2026-01-01T02:00:00Z')
  );
});

test('push-time: 空列表、非活跃、软删、非法/未知提醒与 remindersJson 边界', () => {
  assert.equal(computeEventPushAt({ date: '2027-01-15', time: '15:00', reminders: [] }), null);
  assert.equal(computeEventPushAt({ date: '2027-01-15', time: '15:00', remindersJson: '[]' }), null);
  assert.equal(computeEventPushAt({ date: '2027-01-15', time: '15:00', remindersJson: '{bad' }), null);
  assert.equal(
    computeEventPushAt({ date: '2027-01-15', time: '15:00', remindersJson: '[{"kind":"preset","preset":"m0"}]' }),
    Date.parse('2027-01-15T07:00:00Z')
  );

  // 非 active / 软删 / 非 other / 非 Asia/Shanghai
  const base = { date: '2027-01-15', time: '15:00', reminders: [{ kind: 'preset', preset: 'm0' }] };
  assert.equal(computeEventPushAt({ ...base, status: 'done' }), null);
  assert.equal(computeEventPushAt({ ...base, status: 'cancelled' }), null);
  assert.equal(computeEventPushAt({ ...base, deletedAt: 123 }), null);
  assert.equal(computeEventPushAt({ ...base, deleted_at: 123 }), null);
  assert.equal(computeEventPushAt({ ...base, category: 'vaccine' }), null);
  assert.equal(computeEventPushAt({ ...base, timezone: 'UTC' }), null);

  // 未知 preset、全天配定时 preset、非法 abs/date/time
  assert.equal(computeEventPushAt({ date: '2027-01-15', time: '15:00', reminders: [{ kind: 'preset', preset: 'nope' }] }), null);
  assert.equal(computeEventPushAt({ date: '2027-01-15', time: '', reminders: [{ kind: 'preset', preset: 'm0' }] }), null);
  assert.equal(computeEventPushAt({ date: '2027-01-15', time: '15:00', reminders: [{ kind: 'abs', at: '2027-02-29T10:00' }] }), null);
  assert.equal(computeEventPushAt({ date: '2027-01-15', time: '15:00', reminders: [{ kind: 'abs', at: '2027-01-15T24:00' }] }), null);
  assert.equal(computeEventPushAt({ date: '2027-02-29', time: '15:00', reminders: [{ kind: 'preset', preset: 'm0' }] }), null);
  assert.equal(computeEventPushAt({ date: '2027-01-15', time: '25:00', reminders: [{ kind: 'preset', preset: 'm0' }] }), null);

  // 混合非法与合法项 -> 忽略非法，保留合法
  assert.equal(
    computeEventPushAt({
      date: '2027-01-15',
      time: '15:00',
      reminders: [
        { kind: 'preset', preset: 'unknown' },
        { kind: 'abs', at: 'invalid' },
        { kind: 'preset', preset: 'm30' },
      ],
    }),
    Date.parse('2027-01-15T06:30:00Z')
  );
});

test('阶段 5 默认沿用旧格式，仅显式开启时首行显示事项，阶段标签只取固定值', () => {
  const event = { title: '取快递', date: '2027-01-01', time: '17:21' };
  const legacy = { title: '家有朝朝', body: '取快递 · 2027-01-01 17:21' };
  assert.deepEqual(formatPushMessage(event), legacy);
  assert.deepEqual(formatPushMessage(event, { headlineTitle: false, stageKind: 'advance' }), legacy);
  assert.deepEqual(formatPushMessage(event, { headlineTitle: 'true' }), legacy);
  for (const [stageKind, prefix] of [[undefined, ''], ['normal', ''], ['advance', '提前提醒 · '],
    ['followup', '待处理 · '], ['snooze', '原约 '], ['gen_private', '']]) {
    for (const time of [event.time, '']) {
      assert.deepEqual(formatPushMessage({ ...event, time }, { headlineTitle: true, stageKind }), {
        title: '⏰ 取快递', body: prefix + '2027-01-01 ' + (time || '全天') + '（北京时间）',
      });
    }
  }
  for (const title of ['预约：下午取包裹', 'contact', 'Meeting 15:00', '2027-01-01 17:21', '📦中'.repeat(19)]) {
    assert.equal(formatPushMessage({ ...event, title }, { headlineTitle: true }).title, '⏰ ' + title);
  }
  const long = formatPushMessage({ ...event, title: '📦中'.repeat(20) }, { headlineTitle: true });
  assert.equal(long.title, '⏰ ' + '📦中'.repeat(18) + '📦…');
  assert.equal([...long.title].length, 40);
  assert.equal(formatPushMessage({ ...event, title: '取\u0000快\u200b递' }, { headlineTitle: true }).title, '⏰ 取快递');
  for (const invalid of [{ date: '2027-02-29' }, { time: '24:59' }, { category: 'care' }]) {
    assert.deepEqual(formatPushMessage({ ...event, ...invalid }, { headlineTitle: true }),
      { title: '家有朝朝', body: '你有一条日程提醒，点开查看' });
  }
});

test('阶段 5 两种版式均保留一位小时、中文句号和合法重音原文', () => {
  for (const title of ['9:00', 'Book 9:00', 'Meet 8:30', '取快递。回家', 'Cafe\u0301 9:00', 'Café']) {
    const event = { title, date: '2027-01-01', time: '17:21' };
    assert.deepEqual(formatPushMessage(event, { headlineTitle: false }),
      { title: '家有朝朝', body: title + ' · 2027-01-01 17:21' });
    assert.deepEqual(formatPushMessage(event, { headlineTitle: true }),
      { title: '⏰ ' + title, body: '2027-01-01 17:21（北京时间）' });
  }
});

test('阶段 5 两种版式均先检查完整原串，截断范围外的危险内容也回退', () => {
  const unsafe = ['gen_x', 'ｇｅｎ＿ｘ', 'example.org', 'example.org/pickup?code=1234', '验血',
    'A'.repeat(24) + '\u0301', '验\u0301血', '验\u0301 血', 'MRI\u0301', 'Book MRÍ', 'g\u0301 en_x',
    'a。co/1', 'a．co/1', 'a｡co/1', '例子.cn/x', '例子.中国/取件', 'cafe\u0301.fr/x', 'café.fr/x',
    'sms:9:00', 'http:9:00', 'sms:5550100', 'geo:0,0', 'facetime:5550100', 'http://a', 'mailto:a',
    '血 糖', '抽血', '化验', 'Ｂｏｏｋ　ＭＲＩ', 'Book\u200bMRI', 'ＣＴ检查', 'sms:123', 's m s:123',
    'custom+app.v2:open', 'javascript:go', '取\u2068件', '密钥 abcd+efgh/ijklmnopqrstu='];
  for (const headlineTitle of [false, true]) {
    for (const title of [null, 123, '  ', '\u200b', ...unsafe, ...unsafe.map(s => '取'.repeat(65) + s)]) {
      for (const time of ['17:21', '']) {
        assert.deepEqual(formatPushMessage({ title, date: '2027-01-01', time }, { headlineTitle, stageKind: 'advance' }),
          { title: '家有朝朝', body: time ? '北京时间 17:21 日程提醒（点开查看）' : '你有一条日程提醒，点开查看' },
          JSON.stringify({ title, headlineTitle, time }));
      }
    }
  }
});

test('P2-3 锁屏标题拒绝 URI、双向控制与不可见分隔令牌，保留中文冒号和时间', () => {
  const unsafe = [
    'sms:5550100', 'geo:0,0', 'facetime:5550100', 'ｓｍｓ：5550100', 'custom+app.v2-test:open',
    '取\u061c件', '取\u202e件', '取\u2066件', '取\u200f件', 'cde\u061cv1_synthetic',
    'cde\u00adv1_synthetic', 's\u0080ms:5550100', 'ｇｅ\u{e0001}ｏ：0,0', 'app\t2:open',
    'abcdefghijkl\u061cmnopqrstuvwx', 'abcdefghijkl\u2063mnopqrstuvwx',
  ];
  for (const time of ['', '09:30']) {
    const safe = time ? '北京时间 09:30 日程提醒（点开查看）' : '你有一条日程提醒，点开查看';
    assert.deepEqual(unsafe.map(title => formatPushMessage({ title, date: '2027-01-01', time }).body),
      unsafe.map(() => safe));
  }
  for (const title of ['取快递', '提醒：取快递', '15:00', '09:30', '2027-01-01 15:00', 'Meeting 15:00']) {
    assert.equal(formatPushMessage({ title, date: '2027-01-01', time: '15:00' }).body, title + ' · 2027-01-01 15:00');
  }
});

test('formatPushMessage: 直白醒目标题 + 北京时间，控制字符清洗、截断保护与零敏感泄漏', () => {
  assert.deepEqual(
    formatPushMessage({ title: '取快递', date: '2027-01-15', time: '15:00', note: '门卫处密码1234', url: 'https://evil.example' }),
    { title: '家有朝朝', body: '取快递 · 2027-01-15 15:00' }
  );
  assert.deepEqual(
    formatPushMessage({ title: '交水电费', date: '2027-01-15', time: '' }),
    { title: '家有朝朝', body: '交水电费 · 2027-01-15 全天' }
  );

  // 普通控制字符、格式符和尖括号清洗。双向控制符单独验证整条回退。
  const sanitized = formatPushMessage({
    title: '买\x00牛奶\n<script>\u00AD去超市',
    date: '2027-01-15',
    time: '18:00',
  });
  assert.equal(sanitized.body, '买牛奶 script去超市 · 2027-01-15 18:00');
  assert.doesNotMatch(sanitized.body, /[<>\p{Cc}\p{Cf}]/u);

  // 超 60 码点安全截断（含 emoji，不拆分代理对）
  const longTitle = '📦'.repeat(65);
  const truncated = formatPushMessage({ title: longTitle, date: '2027-01-15', time: '09:00' });
  const titlePart = truncated.body.split(' · ')[0];
  assert.equal(Array.from(titlePart).length, 60);

  // 正常普通日程（含英文 contact 不误命中 ct、斜杠商品名不误命中域名）保持直白醒目
  assert.deepEqual(
    formatPushMessage({ title: '整理书架', date: '2027-01-15', time: '15:00' }),
    { title: '家有朝朝', body: '整理书架 · 2027-01-15 15:00' }
  );
  assert.deepEqual(
    formatPushMessage({ title: '买菜', date: '2027-01-15', time: '' }),
    { title: '家有朝朝', body: '买菜 · 2027-01-15 全天' }
  );
  assert.deepEqual(
    formatPushMessage({ title: '买苹果/香蕉', date: '2027-01-15', time: '15:00' }),
    { title: '家有朝朝', body: '买苹果/香蕉 · 2027-01-15 15:00' }
  );
  assert.deepEqual(
    formatPushMessage({ title: '联系contact取件', date: '2027-01-15', time: '15:00' }),
    { title: '家有朝朝', body: '联系contact取件 · 2027-01-15 15:00' }
  );

  // URL（含裸域名路径与 mailto）/ 令牌（含 +/ Base64）/ 敏感医疗关键词（含全角与零宽绕过）回退安全文案，定时保留北京时间时刻
  for (const badTitle of [
    '宝宝疫苗',
    '体检安排',
    '用药提醒',
    '维生素Ｋ１',
    '明天抽血',
    '空腹验血',
    '测血糖',
    '去化验\u200b结果',
    '血常规复诊',
    '预约B超',
    '做CT检查',
    'MRI复查',
    'MRI scan',
    'Book MRI',
    'CT scan',
    'Ｂｏｏｋ　ＭＲＩ',
    '取处方单',
    '打印病历',
    'https://evil.example/secret',
    'ｈｔｔｐｓ：／／evil.example',
    'www.evil.example',
    'example.org/pickup?code=1234',
    'ｅｘａｍｐｌｅ．ｏｒｇ／ｐｉｃｋｕｐ',
    'mailto:parent@example.org',
    'cdev1_secretToken123456',
    'c\u200bag1_abcdef123456',
    'brs1_abcdef123456',
    'agenda1_abcdef123456',
    '密钥 abcdefghijklmnopqrstuvwx123456',
    'key YWIrL2NkLzEyMzQ1Njc4OTAxMjM0NTY3ODk=',
  ]) {
    assert.deepEqual(
      formatPushMessage({ title: badTitle, date: '2027-01-15', time: '09:00', note: '隐私' }),
      { title: '家有朝朝', body: '北京时间 09:00 日程提醒（点开查看）' },
      `定时敏感标题应安全回退: ${badTitle}`
    );
    assert.deepEqual(
      formatPushMessage({ title: badTitle, date: '2027-01-15', time: '' }),
      { title: '家有朝朝', body: '你有一条日程提醒，点开查看' },
      `全天敏感标题应安全回退: ${badTitle}`
    );
  }

  // 非普通/非活跃/软删回退兜底文案，绝不泄漏原字段及时间
  for (const bad of [
    { title: '取快递', date: '2027-01-15', time: '09:00', category: 'vaccine' },
    { title: '取快递', date: '2027-01-15', time: '09:00', status: 'done' },
    { title: '取快递', date: '2027-01-15', time: '09:00', deletedAt: 100 },
  ]) {
    assert.deepEqual(formatPushMessage(bad), { title: '家有朝朝', body: '你有一条日程提醒，点开查看' });
  }
});

test('有限槽按北京分钟合并，m15 仅新模式，原约追两次，全天不跨到次日', () => {
  const preset = preset => ({ kind: 'preset', preset });
  const abs = at => ({ kind: 'abs', at });
  const anchor = Date.parse('2027-01-01T16:05Z');
  const event = { date: '2027-01-02', time: '00:05', reminders: [preset('m15')] };
  const plan = { mode: 'slots', follow: 'none' };
  const project = (reminders, follow = 'none', time = event.time, now = 0) =>
    projectPushSlots({ ...event, time, reminders }, { ...plan, follow }, now);
  assert.equal(computeEventPushAt(event), null);
  const rules = [preset('d1'), preset('m15'), abs('2027-01-02T00:05'), preset('m0')];
  assert.deepEqual(project(rules, 'follow10_30'), [-1440, -15, 0, 10, 30].map((m, i) =>
    ({ triggerAt: anchor + m * 60000, kind: ['base', 'base', 'onTime', 'follow', 'follow'][i] })));
  assert.deepEqual(project(rules, 'follow10', event.time, anchor), [{ triggerAt: anchor + 600000, kind: 'follow' }]);
  assert.deepEqual(project([], 'none'), []);
  assert.deepEqual(project([preset('morning8'), abs('2027-01-02T23:59')], 'none', '').map(s => s.triggerAt),
    [Date.parse('2027-01-02T00:00Z'), Date.parse('2027-01-02T15:59Z')]);
  assert.equal(project([preset('m0'), abs('2027-01-01T23:55')]).length, 2);
  for (const args of [
    [[preset('m0'), abs('2027-01-01T23:56')]], [[preset('morning8')]], [[preset('m15')], 'follow10'],
    [[preset('morning8')], 'follow10', ''], [[preset('m0')], 'none', ''], [[preset('unknown')]],
    [[abs('2027-01-02T00:06')]], [[abs('2027-01-03T00:00')], 'none', ''], [[abs('2026-02-29T12:00')]],
    [[abs('2027-01-01T00:00:00')]], [[...rules, preset('h1')]], [[preset('m0')], 'unlimited'],
    [[{ ...preset('m0'), at: '2027-01-02T00:05' }]],
  ]) assert.throws(() => project(...args), { name: 'DomainError' });
  const original = structuredClone(event);
  assert.deepEqual(projectPushSlots(event, { mode: 'stopped' }, 0), []);
  const snooze = { mode: 'snooze', at: anchor + 3600000 };
  assert.deepEqual(projectPushSlots(event, snooze, anchor), [{ triggerAt: snooze.at, kind: 'snooze' }]);
  assert.deepEqual(projectPushSlots(event, snooze, snooze.at), []);
  assert.deepEqual(event, original);
});
