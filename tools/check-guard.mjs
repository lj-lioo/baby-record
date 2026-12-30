import { spawnSync } from 'node:child_process';
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDeps } from './check-deps.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');

function checkSyntax() {
  const files = [
    'site/config.js', 'site/sw.js', 'sync/worker/src/index.js', 'sync/photo-server/server.js',
    ...globSync(['site/js/**/*.js', 'agenda/*.mjs', 'agenda/cloud/**/*.mjs', 'tools/*.mjs'], { cwd: root }).sort(),
  ];
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' });
    if (result.status !== 0) {
      throw new Error(`node --check 失败 ${file} (${result.error?.message ?? result.signal ?? result.status})`);
    }
  }
  console.log(`node --check 通过 ${files.length} 个 JS/MJS 文件`);
}

function checkVersions(sw) {
  const app = read('site/config.js').match(/^\s*appVersion\s*:\s*['"]([^'"\s]+)['"]\s*,/m)?.[1];
  const version = sw.match(/^const VERSION\s*=\s*['"]v([^'"\s]+)['"]\s*;/m)?.[1];
  const build = read('site/js/views/settings.js').match(/^export const APP_BUILD\s*=\s*['"]([^'"\s]+)['"]\s*;/m)?.[1];
  const values = `appVersion=${app} | VERSION=${version} | APP_BUILD=${build}`;
  if (!app || app !== version || app !== build) throw new Error('版本缺失或不一致 ' + values);
  console.log('版本一致 ' + values);
}

// 按目录逐段核对，Windows 也要拒绝大小写不符、符号链接和越界路径。
function isSiteFile(asset) {
  const parts = asset.slice(2).split('/');
  let dir = join(root, 'site');
  for (const [index, part] of parts.entries()) {
    const entry = readdirSync(dir, { withFileTypes: true }).find(item => item.name === part);
    if (index === parts.length - 1) return entry?.isFile();
    if (!entry?.isDirectory()) return false;
    dir = join(dir, part);
  }
}

function checkAssets(sw) {
  // 只接受当前的本地路径字面量数组，不能执行 SW 或静默跳过无法解析的项。
  const list = sw.match(/^const ASSETS\s*=\s*\[([^\]]*)\]\s*;/m)?.[1].trim();
  if (!list) throw new Error('site/sw.js 未找到非空 ASSETS 数组');
  const entries = list.replace(/,$/, '').split(',');
  for (const entry of entries) {
    const asset = entry.trim().match(/^(['"])(\.\/[\w./-]+)\1$/)?.[2];
    if (!asset) throw new Error('site/sw.js 无法解析 ASSETS 本地路径 ' + entry.trim());
    if (!isSiteFile(asset)) throw new Error('site/sw.js 预缓存文件缺失或路径不符 ' + asset);
  }
  console.log(`site/sw.js 预缓存通过 ${entries.length} 个文件`);
}

try {
  checkSyntax();
  const sw = read('site/sw.js');
  checkVersions(sw);
  checkAssets(sw);
  // 与 deploy.yml 的 sed 整行匹配保持一致，兼容 Windows 检出时的 CRLF。
  if (sw.split(/\r?\n/).filter(line => line === "const REVISION = '';").length !== 1) {
    throw new Error("site/sw.js 需要唯一一行 const REVISION = '';");
  }
  console.log('site/sw.js REVISION 空占位行检查通过');
  checkDeps(root);
} catch (error) {
  console.error('静态护栏失败', error.message);
  process.exitCode = 1;
}
