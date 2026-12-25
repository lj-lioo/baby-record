import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const workerTest = 'sync/worker/test/worker.test.mjs';
const batchTest = 'test/sync-batch-ui.mjs';
// 只执行逐项审查过的脚本。不要用 glob 自动纳入新文件。
const suites = {
  unit: [
    'agenda', 'album-storage', 'bath', 'care-voice', 'care', 'checkups',
    'growth', 'natural-day', 'paidvax', 'photos', 'vaccines', 'windows',
  ].map(name => 'test/' + name + '.test.mjs').concat('test/alarm-callback.mjs', 'test/alarm-tag-ui.mjs'),
  service: [workerTest, 'sync/photo-server/test.mjs'],
  ui: [
    'test/care-ui.mjs', 'test/care-schedule-ui.mjs', 'test/startup-cache-ui.mjs',
    'test/voice-ui.mjs', 'test/voice-hold-ui.mjs', 'test/settings-help-ui.mjs',
    'test/plain-file-ui.mjs', batchTest, 'test/roles-ui.mjs',
    'test/album-optimized-ui.mjs', 'test/download-ui.mjs',
  ],
};
const suite = process.argv[2] ?? 'all';
if (suite !== 'all' && !Object.hasOwn(suites, suite)) {
  console.error('用法：node tools/run-tests.mjs [unit|service|ui|all]');
  process.exit(2);
}
const files = suite === 'all' ? Object.values(suites).flat() : suites[suite];
const started = performance.now();
const version = createRequire(import.meta.url)('playwright/package.json').version;
console.log('Node', process.version, '| Playwright', version, '|', process.platform, '|', suite);
try {
  const browser = await chromium.launch();
  console.log('浏览器', browser.browserType().name(), browser.version(), '(Playwright headless)');
  await browser.close();
} catch (error) {
  // 无浏览器时逻辑与服务测试仍可用。UI 脚本照常运行并各自报告失败。
  console.warn('Chromium 探测失败，请检查 npx playwright install chromium', error.message);
}
console.log('已排除的历史/副作用脚本（均在 test/ 下）：\n' +
  '  test/e2e.mjs — 固定浏览器路径，清理浏览器临时配置并写截图和结果\n' +
  '  test/sw-upgrade.mjs、sw-upgrade-server.py — 依赖旧版快照和外部服务，写模式文件\n' +
  '  test/daypanel-ui.mjs、test/meds-ui.mjs、test/freevax-ui.mjs、home-compact-ui.mjs、meds-pills-ui.mjs — 外部样本和截图\n' +
  '  *.local.mjs（paid-cli.local.mjs、refresh-windows.local.mjs）— 依赖本地 CLI、服务或写入环境文件\n' +
  '  album-day-ui.mjs、album-ui.mjs、growth-ui.mjs、profile-ui.mjs — 固定端口或写截图\n' +
  '  checkup-ui.mjs、paidvax-ui.mjs、sync-ui.mjs、vaccine-ui.mjs、window-ui.mjs、smoke.mjs — 外部服务或固定截图路径\n' +
  '  remind-default.mjs、video-ui.mjs、validate_ics.py — 依赖已有站点、视频或日历样本');

// 两个旧入口需要 HTTP。每个脚本单独使用真实 Worker 处理器和一次性的内存 SQLite。
async function withSyncServer(run) {
  const { default: worker } = await import('../sync/worker/src/index.js');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { bind: (...args) => ({
        first: () => stmt.get(...args),
        all: () => ({ results: stmt.all(...args) }),
        run: () => ({ meta: { changes: stmt.run(...args).changes } }),
      }) };
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(stmt => stmt.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/v1/')) {
        const request = new Request(url, { method: req.method, headers: req.headers,
          body: req.method === 'POST' ? req : undefined, duplex: 'half' });
        const response = await worker.fetch(request, { DB, ALLOWED_ORIGINS: 'https://lj-lioo.github.io' });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        return res.end(await response.text());
      }
      // sync-batch-ui 同源加载站点，配置仅指向本次临时服务。
      const file = url.pathname === '/' ? '/index.html' : url.pathname;
      if (file === '/config.js') {
        res.setHeader('Content-Type', types['.js']);
        return res.end('window.BABY_CONFIG = {syncApi: location.origin};');
      }
      const mime = types[extname(file)];
      if (!mime || !/^\/[\w./-]+$/.test(file)) return res.writeHead(404).end();
      res.setHeader('Content-Type', mime);
      res.end(readFileSync(join(root, 'site', file)));
    } catch (error) {
      if (error.code === 'ENOENT') return res.writeHead(404).end();
      console.error(error);
      res.writeHead(500).end();
    }
  });
  try {
    db.exec(readFileSync(join(root, 'sync/worker/migrations/0001_init.sql'), 'utf8'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    await run({ BASE: origin + '/', SYNC_BASE: origin });
  } finally {
    server.close();
    db.close();
  }
}

async function runFile(file, overrides = {}) {
  const args = file === 'test/alarm-tag-ui.mjs' ? ['--experimental-vm-modules', file] : [file];
  const dir = mkdtempSync(join(tmpdir(), 'baby-tests-'));
  try {
    const env = { ...process.env, TZ: 'Asia/Shanghai', TMPDIR: dir, TMP: dir, TEMP: dir, ...overrides };
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
    const [code, signal] = await once(child, 'close');
    if (code !== 0) throw new Error(signal || 'exit ' + code);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

const elapsed = start => ((performance.now() - start) / 1000).toFixed(2) + 's';
const failures = [];
for (const file of files) {
  const start = performance.now();
  console.log('\n▶', file);
  try {
    if (file === workerTest || file === batchTest) await withSyncServer(env => runFile(file, env));
    else await runFile(file);
    console.log('PASS', file, elapsed(start));
  } catch (error) {
    failures.push(file);
    console.error('FAIL', file, elapsed(start), error.message);
  }
}
console.log('\n脚本汇总 | 通过', files.length - failures.length, '| 失败', failures.length, '| 耗时', elapsed(started));
if (failures.length) {
  console.error('失败脚本：', failures.join(', '));
  process.exitCode = 1;
}
