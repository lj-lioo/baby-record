// 喂养页宝宝资料、日程顺序、编辑弹层与设置资料。
import { chromium } from 'playwright';
import { createServer } from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.join(here, '../site');
const shotDir = path.join(here, '../screenshots');
fs.mkdirSync(shotDir, { recursive: true });
const APP_V = /APP_BUILD = '([^']+)'/.exec(fs.readFileSync(path.join(site, 'js/views/settings.js'), 'utf8'))[1];

function staticServer(root, port) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
  return createServer((req, res) => {
    let u = decodeURIComponent((req.url || '/').split('?')[0]);
    if (u.endsWith('/')) u += 'index.html';
    const fp = path.join(root, u.replace(/^\//, ''));
    if (!fp.startsWith(root) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      res.writeHead(404); res.end('no'); return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(fp).pipe(res);
  }).listen(port, '127.0.0.1');
}

const APP_PORT = 8097;
const appSrv = staticServer(site, APP_PORT);
const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
});
await ctx.addInitScript(() => {
  localStorage.setItem('babyrecord.hideBanner', '1');
  localStorage.setItem('babyrecord.hideChkCta', '1');
  if (!localStorage.getItem('babyrecord.v1')) {
    localStorage.setItem('babyrecord.v1', JSON.stringify({ settings: { memberRole: '爸爸' } }));
  }
});
const page = await ctx.newPage();
await page.clock.setFixedTime(new Date('2026-12-02T21:00:00+08:00'));
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

let pass = 0, fail = 0;
async function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('✅', name, extra); }
  else { fail++; console.log('❌', name, extra); }
}

await page.goto(`http://127.0.0.1:${APP_PORT}/`);
await page.waitForTimeout(500);

await check(`版本 ${APP_V}`, !!APP_V);
await check('日程第一块是近期提醒', await page.locator('#view > :first-child').getAttribute('id') === 'remindCard');
await check('日程没有宝宝资料头部', await page.locator('#view .care-profile, #view #btnBabyProfile').count() === 0);
await check('日程排列顺序', (await page.locator('#remindCard, #btnVoice, #calCard').evaluateAll((nodes) => nodes.map((node) => node.id))).join(',') === 'remindCard,btnVoice,calCard');

await page.click('a[data-tab=care]');
const header = page.locator('.care-profile');
await check('未设置时标题占位「宝宝记录」', (await header.locator('h1').innerText()) === '宝宝记录');
await check('未设置提示点此设置生日', (await header.locator('.sub').innerText()).includes('点此设置生日'));
await page.locator('#care-profile-edit').click();
await page.waitForTimeout(300);
await check('弹层标题', (await page.locator('#sheet h3').innerText()) === '宝宝资料');
await page.fill('#bp-name', '朝朝');
await page.fill('#bp-bday', '2026-09-17');
await page.fill('#bp-time', '13:42');
await page.selectOption('#bp-sex', 'female');
await page.click('#sheet [data-a=save]');
await page.waitForTimeout(500);

await check('喂养显示头像', await header.locator('img').evaluate((img) => img.complete && img.naturalWidth > 0));
await check('喂养显示宝宝名字和总天数', (await header.locator('h1').textContent()) === '朝朝（77天）');
const sub = header.locator('.sub');
await check('喂养显示月龄、当天日期和星期', await sub.innerText() === '已出生2个月15天 · 2026年12月2日 周三', await sub.innerText());
await check('常用手机宽度下副标题同行', await sub.evaluate((node) => node.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(node).lineHeight))));
await page.locator('#care-back').click();
await check('查看历史时头部显示当前日期', await page.locator('#care-day').inputValue() === '2026-12-01' &&
  await sub.innerText() === '已出生2个月15天 · 2026年12月2日 周三');
await page.locator('#care-next').click();
await page.locator('#care-profile-edit').click();
await check('喂养可编辑出生时间', await page.locator('#bp-time').inputValue() === '13:42');
await check('性别可保存与编辑', await page.locator('#bp-sex').inputValue() === 'female');
await page.locator('#sheet [data-a=cancel]').click();
await page.setViewportSize({ width: 320, height: 740 });
await check('小屏五格仍排在同一行', await page.locator('.care-day-totals > div').evaluateAll((tiles) =>
  tiles.length === 5 && tiles.every((tile) => tile.offsetTop === tiles[0].offsetTop && tile.scrollWidth <= tile.clientWidth)));
await check('小屏资料和切换按钮并排且不重叠', await page.locator('.care-topbar').evaluate((bar) => {
  const profile = bar.querySelector('.care-profile');
  const subtitle = profile.querySelector('.sub');
  return subtitle.scrollWidth <= subtitle.clientWidth &&
    profile.getBoundingClientRect().right <= bar.querySelector('.care-switch').getBoundingClientRect().left &&
    document.documentElement.scrollWidth <= window.innerWidth;
}));
await page.getByRole('button', { name: '统计', exact: true }).click();
await check('统计切换可点击且生日信息仍在', await page.locator('button[data-care-section="stats"]').getAttribute('aria-pressed') === 'true' && await header.isVisible());
await page.getByRole('button', { name: '记录', exact: true }).click();
await page.setViewportSize({ width: 390, height: 844 });
await page.screenshot({ path: path.join(shotDir, '43-care-baby-name.png'), fullPage: false });

await page.click('a[data-tab=settings]');
await page.waitForTimeout(400);
await check('设置页资料卡', await page.locator('#babyProfileCard').count() === 1);
await check('设置显示名字', (await page.locator('#babyProfileCard').innerText()).includes('朝朝'));
await check('设置显示生日', (await page.locator('#babyProfileCard').innerText()).includes('2026'));
await check('设置显示出生时间', (await page.locator('#babyProfileCard').innerText()).includes('13:42'));
await check('设置显示宝宝性别', (await page.locator('#babyProfileCard').innerText()).includes('女宝'));
await check('页脚版本', (await page.locator('#appVer').innerText()).includes(`v${APP_V}`));
await page.screenshot({ path: path.join(shotDir, '44-settings-baby-profile.png'), fullPage: false });

// 出生当天＝第1天
await page.evaluate(async () => {
  const { store } = await import('./js/store.js');
  store.updateSettings({ babyBirthday: '2026-12-02' });
});
await page.click('a[data-tab=care]');
await page.waitForTimeout(400);
const sub1 = await sub.innerText();
await check('出生当天第1天', sub1.includes('已出生第1天'), sub1);

await check('无页面错误', errors.length === 0, errors.join('; '));

console.log(`\n${pass} passed, ${fail} failed`);
await browser.close();
appSrv.close();
process.exit(fail ? 1 : 0);
