// 零依赖静态依赖图检查：扫描 site/js/**/*.js 中的静态 import / export...from，
// 防止重新引入循环依赖或失效的相对模块路径。动态 import() 仅做提示，不视为静态环。
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const STATIC_RE = /(?:^|[;\n])[ \t]*(?:import\s+(?:[^'"]*?\s+from\s+)?|export\s+(?:\*|{[^}]*})\s+from\s+)['"](\.[^'"]+)['"]/g;
const DYNAMIC_RE = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;

function stripCommentsAndTemplates(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
    } else if (c === '`') {
      // 模板字符串内容不会包含真实静态 import/export，替换为占位符避免误报。
      out += '``';
      i++;
      while (i < n && src[i] !== '`') {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function collectImports(file, jsRoot) {
  const src = stripCommentsAndTemplates(readFileSync(file, 'utf8'));
  const toRel = (spec) => {
    const abs = resolve(dirname(file), spec);
    return { abs, rel: relative(jsRoot, abs).replace(/\\/g, '/') };
  };
  const staticDeps = new Set();
  const dynamicDeps = new Set();
  const missing = [];
  for (const m of src.matchAll(STATIC_RE)) {
    const { abs, rel } = toRel(m[1]);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      missing.push(m[1]);
    } else {
      staticDeps.add(rel);
    }
  }
  for (const m of src.matchAll(DYNAMIC_RE)) {
    const { abs, rel } = toRel(m[1]);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      missing.push(m[1]);
    } else {
      dynamicDeps.add(rel);
    }
  }
  return { staticDeps: [...staticDeps].sort(), dynamicDeps: [...dynamicDeps].sort(), missing };
}

function findSccs(graph) {
  let idx = 0;
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];
  function strong(v) {
    index.set(v, idx);
    low.set(v, idx);
    idx++;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) || []) {
      if (!index.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      const scc = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1 || (graph.get(v) || []).includes(v)) {
        sccs.push(scc.sort());
      }
    }
  }
  for (const v of graph.keys()) {
    if (!index.has(v)) strong(v);
  }
  return sccs;
}

export function checkDeps(root = defaultRoot) {
  const jsRoot = join(root, 'site', 'js');
  const files = globSync(['**/*.js'], { cwd: jsRoot }).sort();
  const graph = new Map();
  const dynamic = [];
  const missing = [];
  let edges = 0;

  for (const rel of files) {
    const res = collectImports(join(jsRoot, rel), jsRoot);
    const norm = rel.replace(/\\/g, '/');
    graph.set(norm, res.staticDeps);
    edges += res.staticDeps.length;
    for (const target of res.dynamicDeps) dynamic.push(`${norm} => ${target}`);
    for (const spec of res.missing) missing.push(`${norm} -> ${spec}`);
  }

  if (missing.length) {
    throw new Error('site/js 存在缺失的相对模块引用：' + missing.join(', '));
  }

  const sccs = findSccs(graph);
  if (sccs.length) {
    const detail = sccs.map((scc) => {
      const set = new Set(scc);
      const inner = scc.map((v) => `${v} -> ${(graph.get(v) || []).filter((w) => set.has(w)).join(', ')}`);
      return `[${scc.join(', ')}] (${inner.join('; ')})`;
    }).join(' | ');
    throw new Error('site/js 存在静态循环依赖：' + detail);
  }

  console.log(
    `site/js 依赖图通过 ${files.length} 个模块、${edges} 条静态依赖、0 个循环依赖` +
    (dynamic.length ? `（另含 ${dynamic.length} 条动态 import：${dynamic.join(', ')}）` : '')
  );
  return { modules: files.length, edges, cycles: 0, dynamic };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    checkDeps();
  } catch (error) {
    console.error('依赖检查失败', error.message);
    process.exitCode = 1;
  }
}
