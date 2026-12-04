// 结课项目 · 本地判分台
//
// 用与线上 worker 完全相同的 Pyodide 运行时(同一份 wasm、同一套 requests 补丁),
// 把「学生代码 + check」按页面里的注入方式拼起来跑一遍:
//   - 参考解法必须 PASS
//   - 硬编码 / 无主键 / 整库重抓 / 每页都请求 必须被拒
//
// 用途:改了 tasks-final-project.ts 的判分逻辑后,先在这里跑一遍,不用开浏览器点三遍。
// 运行:node scripts/final-project-check/harness.mjs all
//       node scripts/final-project-check/harness.mjs ref   (只跑参考解法)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPyodide } from '../../public/pyodide/pyodide.mjs';
import { PRACTICE_DATA } from '../../public/practice-data.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const PASS = '__GRADE__PASS';
const FAIL = '__GRADE__FAIL';

// ── 从 TS 里直接取 check,避免另存一份副本后走样 ─────────────────
const taskSrc = fs.readFileSync(path.join(ROOT, 'src/data/tasks-final-project.ts'), 'utf8');
function pickCheck(id) {
  const i = taskSrc.indexOf(`id: '${id}'`);
  if (i < 0) throw new Error(`找不到任务 ${id}`);
  const j = taskSrc.indexOf('check: `', i);
  const k = taskSrc.indexOf('`,\n', j);
  if (j < 0 || k < 0) throw new Error(`任务 ${id} 的 check 解析失败`);
  return taskSrc.slice(j + 'check: `'.length, k);
}

// ── 运行时:与 public/pyodide-worker.js 保持一致的初始化步骤 ─────
const workerSrc = fs.readFileSync(path.join(ROOT, 'public/pyodide-worker.js'), 'utf8');
const patchSrc = workerSrc.split('const REQUESTS_PATCH = `')[1].split('`;')[0];

const pyodide = await loadPyodide({ indexURL: path.join(ROOT, 'public/pyodide/') });
let silent = true;
pyodide.setStdout({ batched: (t) => !silent && process.stdout.write('  [py] ' + t + '\n') });
pyodide.setStderr({ batched: (t) => !silent && process.stdout.write('  [err] ' + t + '\n') });
await pyodide.loadPackage(['beautifulsoup4', 'soupsieve', 'lxml', 'html5lib', 'requests']);
pyodide.runPython('SITE_BASE = "http://localhost:4321"\n');
pyodide.globals.set('_PRACTICE_STATIC_JSON', JSON.stringify(PRACTICE_DATA));
await pyodide.runPythonAsync(patchSrc);

function resetFs() {
  pyodide.runPython(`
import os
for _p in ('/home/pyodide/books.db', '/home/pyodide/run.log'):
    if os.path.exists(_p):
        os.remove(_p)
`);
}

async function grade(label, code, check) {
  const full =
    code +
    '\n\n# ==== 自动判题(隐藏) ====\ntry:\n    ' +
    check.split('\n').join('\n    ') +
    `\n    print("${PASS}")\nexcept Exception as __ce_err__:\n    print("${FAIL}", __ce_err__)`;
  let buf = '';
  pyodide.setStdout({ batched: (t) => (buf += t + '\n') });
  try {
    await pyodide.runPythonAsync(full);
  } catch (e) {
    buf += 'EXC ' + String(e.message || e) + '\n';
  }
  const ok = buf.includes(PASS);
  let msg = '';
  if (buf.includes(FAIL)) msg = buf.slice(buf.indexOf(FAIL) + FAIL.length).trim().split('\n')[0];
  else if (!ok) msg = buf.trim().slice(-300).split('\n')[0];
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${msg ? '  →  ' + msg : ''}`);
  return ok;
}

const readPy = (name) => fs.readFileSync(path.join(HERE, name), 'utf8');
const s1 = readPy('s1.py');
const s2 = readPy('s2.py');
const s3 = readPy('s3.py');
const c1 = pickCheck('ex-13-project-1');
const c2 = pickCheck('ex-13-project-2');
const c3 = pickCheck('ex-13-project-3');

// 变异解法:分别踩中"硬编码""没有唯一约束""把重跑当续爬"三个坑
const s1Hard = `import sqlite3
DB_PATH = "books.db"
def fetch_page(page):
    return "<html></html>"
def parse_page(html):
    return [{"id": "B" + str(i).zfill(4), "title": "某书", "price": 39} for i in range(100)]
def save(rows):
    pass
`;
const s1NoPk = s1.replace('id text primary key', 'id text');

/** [标签, 学生代码, check, 是否应通过] */
const CASES = {
  ref: [
    ['步骤1 参考解法', s1, c1, true],
    ['步骤2 参考解法', s2, c2, true],
    ['步骤3 参考解法', s3, c3, true],
  ],
  hardcode: [['步骤1 硬编码 100 行', s1Hard, c1, false]],
  nopk: [['步骤1 无主键', s1NoPk, c1, false]],
  refetch: [
    ['步骤1 参考解法', s1, c1, true],
    ['步骤2 整库重抓(结果对但不算续爬)', readPy('s2-refetch.py'), c2, false],
  ],
  allpages: [
    ['步骤1 参考解法', s1, c1, true],
    ['步骤2 每页都请求、只补缺(不算续爬)', readPy('s2-allpages.py'), c2, false],
  ],
};

const which = process.argv[2] || 'all';
const groups = which === 'all' ? Object.keys(CASES) : [which];
if (groups.some((g) => !CASES[g])) {
  console.error(`未知用例:${which};可选 ${['all', ...Object.keys(CASES)].join(' / ')}`);
  process.exit(2);
}

silent = false;
let bad = 0;
for (const g of groups) {
  console.log(`\n### ${g}`);
  resetFs();
  for (const [label, code, check, expect] of CASES[g]) {
    const got = await grade(label, code, check);
    if (got !== expect) {
      bad += 1;
      console.log(`  ^ 预期 ${expect ? 'PASS' : 'FAIL'},实际 ${got ? 'PASS' : 'FAIL'}`);
    }
  }
}

console.log(bad === 0 ? '\n✔ 全部符合预期' : `\n✘ ${bad} 处与预期不符`);
process.exit(bad === 0 ? 0 : 1);
