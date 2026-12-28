// 亲友身份 + 邀请链接：本机角色、权限拦截、邀请写入；SAVE_TEST_SHOTS=1 时保存截图 70–72
import { chromium } from 'playwright';
import { createServer } from 'http';
import { once } from 'node:events';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.join(here, '../site');
const shotDir = path.join(here, '../screenshots');
const saveShots = process.env.SAVE_TEST_SHOTS === '1';
if (saveShots) fs.mkdirSync(shotDir, { recursive: true });
function readVersion(file, declaration) {
  const version = fs.readFileSync(path.join(site, file), 'utf8').match(declaration)?.[1];
  if (!version) throw new Error(`未找到版本声明：${file}`);
  return version;
}
const APP_V = readVersion('js/views/settings.js', /^export const APP_BUILD\s*=\s*['"]([^'"]+)['"]/m);
const configVersion = readVersion('config.js', /^\s*appVersion\s*:\s*['"]([^'"]+)['"]/m);
const swVersion = readVersion('sw.js', /^const VERSION\s*=\s*['"]v([^'"]+)['"]/m);

function staticServer(root) {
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
  });
}

const appSrv = staticServer(site);
appSrv.listen(0, '127.0.0.1');
await once(appSrv, 'listening');
const APP_PORT = appSrv.address().port;
const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  serviceWorkers: 'block',
});
await ctx.addInitScript(() => {
  localStorage.setItem('babyrecord.hideBanner', '1');
  localStorage.setItem('babyrecord.hideChkCta', '1');
  localStorage.setItem('babyrecord.hideVaxCta', '1');
});
await ctx.route('**/*', (route) => new URL(route.request().url()).origin === `http://127.0.0.1:${APP_PORT}`
  ? route.continue() : route.abort());
const page = await ctx.newPage();
await page.clock.setFixedTime(new Date('2026-10-29T12:00:00+08:00'));
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

let pass = 0, fail = 0;
async function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('✅', name, extra); }
  else { fail++; console.log('❌', name, extra); }
}

await page.goto(`http://127.0.0.1:${APP_PORT}/`);
await page.waitForTimeout(600);

await check('设置、配置与 SW 版本一致', APP_V === configVersion && APP_V === swVersion,
  `APP_BUILD=${APP_V} appVersion=${configVersion} VERSION=v${swVersion}`);

// 首装引导：选爸爸
const sheetH = page.locator('#sheet h3');
async function checkPicker(name, disabled) {
  const buttons = await page.locator('#sheet .role-pick').evaluateAll(nodes =>
    nodes.map(n => [n.dataset.role, n.innerText, n.disabled]));
  await check(name, JSON.stringify(buttons) === JSON.stringify([['爸爸', '爸爸', disabled], ['妈妈', '妈妈', disabled]]));
}
await check('首装身份引导', await sheetH.innerText() === '选择你的身份');
await checkPicker('首装仅可选爸爸和妈妈', false);
await page.click('.role-pick[data-role="爸爸"]');
await page.waitForTimeout(400);

await page.click('a[data-tab=settings]');
await page.waitForTimeout(400);
await check('设置有亲友团', await page.locator('#familyCard').count() === 1);
const renderedVersion = await page.locator('#appVer').innerText();
await check('设置页显示当前版本且没有更新提示',
  renderedVersion.trim() === `宝宝记录 v${APP_V}` && !renderedVersion.includes('正在更新到'), renderedVersion);
await check('当前身份爸爸', (await page.locator('#familyRoleLab').innerText()).includes('爸爸'));
await check('管理员可见宝宝资料', await page.locator('#babyProfileCard').count() === 1);
await check('管理员可见云同步或照片卡或一键生成', await page.locator('#vaxCard').count() === 1);
if (saveShots) await page.screenshot({ path: path.join(shotDir, '70-settings-family-admin.png'), fullPage: false });

// 爸爸：日程有添加
await page.click('a[data-tab=home]');
await page.waitForTimeout(400);
await check('爸爸可见＋添加', await page.locator('#addHere').count() === 1);

// 设置页切换，再模拟旧设备重新打开应用
await page.click('a[data-tab=settings]');
await page.waitForTimeout(300);
await check('设置仅可选爸爸和妈妈', (await page.locator('#familyRole option').allTextContents()).join(',') === '爸爸,妈妈');
await page.selectOption('#familyRole', '妈妈');
await check('切到妈妈', (await page.locator('#familyRoleLab').innerText()).includes('妈妈'));
for (const role of ['旧身份', '爷爷']) {
  await page.evaluate(role => {
    const db = JSON.parse(localStorage.getItem('babyrecord.v1'));
    db.settings.memberRole = role;
    localStorage.setItem('babyrecord.v1', JSON.stringify(db));
  }, role);
  await page.reload();
  await check(role + '只读并提示重选', (await page.innerText('#familyCard')).includes('请重新选择爸爸或妈妈')
    && await page.locator('#familyRole, [data-inv], #babyProfileCard').count() === 0);
  if (role === '爷爷') await page.click('#btnPickRole');
  await sheetH.waitFor();
  await checkPicker(role + '切换弹窗仅展示禁用的爸爸和妈妈', true);
  await check(role + '仍无编辑权限且原值保留', await page.evaluate(async role => {
    const roles = await import('./js/roles.js');
    return !roles.canEditEvents() && JSON.parse(localStorage.getItem('babyrecord.v1')).settings.memberRole === role;
  }, role));
  await page.evaluate(() => document.querySelector('#sheetBackdrop').click());
}
await check('保留爷爷身份', (await page.locator('#familyRoleLab').innerText()).includes('爷爷'));
await check('老人设置无宝宝资料编辑区', await page.locator('#babyProfileCard').count() === 0);
await check('老人设置无疫苗计划卡', await page.locator('#vaxCard').count() === 0);
await check('老人设置无照片服务卡', await page.locator('#photoCard').count() === 0);
await check('老人设置无同步密钥输入', await page.locator('#syncKey, #syncPaste, #btnSyncOn').count() === 0);
if (saveShots) await page.screenshot({ path: path.join(shotDir, '71-settings-family-elder.png'), fullPage: false });

await page.click('a[data-tab=home]');
await page.waitForTimeout(400);
await check('爷爷无＋添加', await page.locator('#addHere').count() === 0);
await check('爷爷无编辑按钮', await page.locator('[data-act=edit]').count() === 0);
await check('爷爷无设闹钟按钮', await page.locator('[data-act=alarm]').count() === 0);
await check('爷爷无改计划日', await page.locator('[data-act=plan]').count() === 0);

await page.click('a[data-tab=album]');
await page.waitForTimeout(400);
await check('爷爷仍可见上传', await page.locator('#btnAddPhoto').count() === 1);

await page.click('a[data-tab=growth]');
await page.waitForTimeout(400);
await check('爷爷无生长添加', await page.locator('#btnAddGrowth').count() === 0);

if (saveShots) await page.screenshot({ path: path.join(shotDir, '72-home-elder-no-add.png'), fullPage: false });

// 邀请链接：切回爸爸后生成并打开（本机无 sync 时软接受）
await page.evaluate(async () => {
  const { setRole } = await import('./js/roles.js');
  setRole('爸爸');
});
await page.click('a[data-tab=settings]');
await page.waitForTimeout(500);
await check('恢复爸爸后仅可邀请爸爸和妈妈', (await page.locator('[data-inv]').evaluateAll(nodes =>
  nodes.map(n => n.dataset.inv))).join(',') === '爸爸,妈妈');

// 构造邀请：调用页面内 createInvite
const inviteUrl = await page.evaluate(async () => {
  const { createInvite } = await import('./js/roles.js');
  const { url } = await createInvite('姥姥');
  return url;
});
const roleEnc = encodeURIComponent('姥姥');
const invOk = inviteUrl.includes('#/join?') && (inviteUrl.includes('role=' + roleEnc) || inviteUrl.includes('role=姥姥'));
await check('邀请 URL 含 join 与 role', invOk);
await check('邀请不含同步密钥前缀', !inviteUrl.includes('brs1_'));

const hash = inviteUrl.slice(inviteUrl.indexOf('#'));
await page.goto(`http://127.0.0.1:${APP_PORT}/${hash}`);
await page.waitForTimeout(800);
await check('打开邀请后到设置', (await page.locator('h1').first().innerText()).includes('设置') || await page.locator('#familyCard').count() === 1);
const roleLab = await page.locator('#familyRoleLab').innerText().catch(() => '');
const stored = await page.evaluate(() => {
  try { return JSON.parse(localStorage.getItem('babyrecord.v1')).settings.memberRole; } catch { return ''; }
});
await check('邀请写入姥姥', stored === '姥姥', `lab=${roleLab} stored=${stored}`);
await check('姥姥为老人视图', await page.locator('#babyProfileCard').count() === 0);

await check('无页面错误', errors.length === 0, errors.join(' | '));

console.log(`\nroles-ui: ${pass} pass, ${fail} fail`);
await browser.close();
appSrv.close();
process.exit(fail ? 1 : 0);
