/**
 * 工作区扫描的排除规则（`discoverArtifactsForConcludeCore` 的第 ③ 级）。
 *
 * ── 为什么单独测这个 ─────────────────────────────────────────────────────────
 * 交付物发现有三条来源，只有第 ③ 级「扫盘猜」需要排除规则：
 *   ① run.artifacts  —— 本 run 自己的账，落账那一刻就证明了归属
 *   ② trace-write    —— 模型显式写过的路径，有意图
 *   ③ workspace-scan —— 按扩展名 + 时间窗在工作区里找，**靠猜**
 * 猜出来的东西必须排除调试残渣，否则 `.html` 这类常见扩展名会把
 * `_count2.html` / `_diag/probe.html` 当成用户要的交付物报上去。
 *
 * ── 真实证据（2026-12-14 实测真实工作区）───────────────────────────────────
 *   `_check.py` `_fix.py` `_count.html` `_count2.html` `_count3.html`
 *   `_count_report.html` `_cat_jump_extract.js` `_diag/` `_dl/` `_edge_tmp/` `_audit/`
 *   + 一个名为 `-p` 的目录（`mkdir -p` 的 `-p` 被当成目录名建了出来）
 * 修改前只排除 `.` 开头，这些全部进候选集。
 *
 * ── 这个测试守的**边界**（比排除本身更重要）───────────────────────────────
 * 排除只作用于第 ③ 级。模型显式写过的 `_note.md` 必须照认 ——
 * 否则「不认残渣」会退化成「不认用户明确要的东西」，那是更严重的错。
 * 所以下面有一条专门的用例：`runArtifacts` 里给一个 `_` 开头的文件，必须认。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const be = require(path.join(ROOT, 'src/main/backend.js'));

let failed = 0;
let asserted = 0;
const bad = (msg) => { failed++; console.log('FAIL  ' + msg); };
const ok = (msg) => console.log('PASS  ' + msg);

function mkWorkspace(files) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-scan-'));
  for (const rel of files) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'x');
  }
  return ws;
}

function discover(ws, extra) {
  return be.discoverArtifactsForConcludeCore(Object.assign({
    runArtifacts: [],
    taskId: 'test-no-such-task',   // 没有 trace ⇒ 第②级为空，只剩①③
    workspace: ws,
    startedAt: 0,
    extOk: (p) => ['.html', '.md', '.xlsx'].includes(path.extname(p).toLowerCase()),
    hasExts: true,
    extLabel: '.html/.md/.xlsx',
    scanAll: true,
  }, extra || {}));
}

// ── ① 残渣不许进候选 ──────────────────────────────────────────────────────
{
  const ws = mkWorkspace([
    '活动策划.html',            // 真交付
    '_count2.html',             // 调试残渣
    '_diag/probe.html',         // 调试目录
    '-p/x.html',                // mkdir -p 的产物
    '.hidden.html',             // 隐藏文件
  ]);
  const r = discover(ws);
  const got = r.paths.map((p) => path.relative(ws, p).split(path.sep).join('/')).sort();
  asserted++;
  if (JSON.stringify(got) === JSON.stringify(['活动策划.html'])) {
    ok('扫盘只认真交付：' + JSON.stringify(got));
  } else {
    bad('扫盘候选里混进了残渣：' + JSON.stringify(got));
  }
  fs.rmSync(ws, { recursive: true, force: true });
}

// ── ② 边界：显式落账的 `_` 开头文件必须照认（排除规则不许越界）──────────
{
  const ws = mkWorkspace(['_note.md']);
  const target = path.join(ws, '_note.md');
  const r = discover(ws, { runArtifacts: [target] });
  const got = r.paths.map((p) => path.relative(ws, p).split(path.sep).join('/'));
  asserted++;
  if (got.includes('_note.md')) {
    ok('显式落账的 _note.md 照认（排除只作用于扫盘这一级）');
  } else {
    bad('显式落账的 _note.md 被判丢了 —— 排除规则越界，会误杀用户明确要的文件');
  }
  fs.rmSync(ws, { recursive: true, force: true });
}

// ── ③ 正常交付物不受影响（防"排除太狠导致什么都认不出"）─────────────────
{
  const ws = mkWorkspace(['九月活动/报名表.xlsx', '九月活动/签到表.xlsx']);
  const r = discover(ws);
  asserted++;
  if (r.paths.length === 2) {
    ok('子目录里的正常交付物 2 份全部认出（递归未受影响）');
  } else {
    bad('子目录交付物只认出 ' + r.paths.length + ' 份，期望 2 份');
  }
  fs.rmSync(ws, { recursive: true, force: true });
}

console.log('');
if (failed) {
  console.error(`workspace-scan：断言 ${asserted} 条，失败 ${failed} 条`);
  process.exit(1);
}
if (asserted < 3) {
  console.error(`断言数 ${asserted} < 3 —— 用例被删了，不是"通过"。`);
  process.exit(1);
}
console.log(`workspace-scan：断言 ${asserted} 条，失败 0 条`);
