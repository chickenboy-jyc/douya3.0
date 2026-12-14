#!/usr/bin/env node
/**
 * 变异门禁 —— 不问"测试过了吗"，问"**把判据改坏，测试会不会红**"。
 *
 * 为什么要它（起因是作者本人一句批评：工程判断力这块弱，以及他随后手工做的两次变异）：
 *   2026-12-14 之前的真实状态是 10 条判据、6 条断言、只覆盖 3 条。
 *   这个结论不是靠数出来的，是靠变异测出来的：把 `general_stack_match` 的判断
 *   整个反转（`r.pass === true` → `!== true`），全量测试照样「断言 6 条，失败 0 条」。
 *   那一刻说明的不是"测试写得少"，而是**那 7 条判据根本没接线**——
 *   它们是文档里的 7 行字，改坏了没有任何东西会响。
 *
 *   作者手工做了两次（① stack_match 反转 → 全绿，② build_fresh 反转 → 红），
 *   结论写进了 README。手工验证的问题是会过期：判据一改、语料一挪，上次的结论就不作数了。
 *   这道门禁把那次手工实验变成每次 CI 都要重跑一遍的问题。
 *
 * 判定口径：
 *   对每条判据，进程内注入"结论整体反转"的变异体，跑**全量语料**。
 *   · 有断言因变异变红 ⇒ 这条判据接了线（有人守着它的结论）。
 *   · 全绿            ⇒ **未接线**（这条判据怎么改坏都没人发现）。
 *   · 跑崩（无断言汇总）⇒ 单独报，不算"抓到"，因为崩溃可能是变异体自己的语法错误。
 *
 * 为什么用子进程 + 环境变量、而不是在本进程里改 `run`：
 *   同进程内改会污染后续判据（`requiredChecks` 是共享数组，忘恢复就串味）。
 *   子进程天然隔离，且退出码就是"测试是否发现变异"这个布尔值，不需要解析输出。
 *   ★ `stdio[0]` 必须给 'ignore'：Windows 上同步派生给 stdin 建具名管道会 EBUSY 假失败，
 *     症状是子进程压根没起来、被读成"测试没输出"⇒ 假绿。这个坑本机踩过。
 *
 * 用法：node gates/mutation.mjs
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const gv = require(path.join(ROOT, 'src/main/workflows/general-v1.js'));
const checks = gv.requiredChecks || [];
if (!checks.length) {
  console.error('拿不到 requiredChecks —— 判据模块的导出接口变了，先修这里。');
  process.exit(1);
}

const pad = (s, n) => String(s).padEnd(n, ' ');
console.log('─'.repeat(96));
console.log(`变异测试：${checks.length} 条判据，每条都问一遍"改坏了有没有人发现"`);
console.log('─'.repeat(96));

const dead = [];
const crashed = [];

for (const c of checks) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tests/checks.test.mjs')], {
    cwd: ROOT,
    // ★ 不给 stdin 开管道（见文件头：Windows 同步派生的 EBUSY 假失败）
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DOUYA_MUTATE: c.id }),
    encoding: 'utf8',
    timeout: 120000,
  });

  const out = String(r.stdout || '');
  const err = String(r.stderr || '');

  // 子进程压根没起来（ENOENT / EBUSY / 超时）—— 这是环境问题，不是判据问题，必须分开报
  if (r.error) {
    crashed.push({ id: c.id, why: `子进程未能执行：${r.error.code || r.error.message}` });
    console.log(`${pad(c.id, 34)} ✗ 子进程没起来（${r.error.code || 'error'}）`);
    continue;
  }

  const m = out.match(/断言\s*(\d+)\s*条，失败\s*(\d+)\s*条/);
  if (!m) {
    crashed.push({ id: c.id, why: `没有断言汇总行（exit=${r.status}）${(err || out).slice(0, 120)}` });
    console.log(`${pad(c.id, 34)} ✗ 未产出断言汇总（跑崩了，不算抓到）`);
    continue;
  }

  const failedCount = Number(m[2]);
  if (failedCount > 0) {
    console.log(`${pad(c.id, 34)} · 接线正常（变异后 ${failedCount} 条断言变红）`);
  } else {
    dead.push(c.id);
    console.log(`${pad(c.id, 34)} ★ 未接线（改成反面结论，测试仍然全绿）`);
  }
}

console.log('─'.repeat(96));
if (crashed.length) {
  console.error(`\n${crashed.length} 条判据的变异体跑崩了（这不算"抓到"，环境或变异体本身有问题）：`);
  for (const x of crashed) console.error(`  ${x.id}: ${x.why}`);
  process.exit(1);
}
if (dead.length) {
  console.error(`\n${dead.length} 条判据未接线 —— 把结论整体反转，没有任何断言变红：`);
  for (const id of dead) console.error(`  ${id}`);
  console.error('\n这类判据在报告里照样有结论，但它不约束任何东西。要么补一条能守住它的语料，');
  console.error('要么承认它不是判据。');
  process.exit(1);
}
console.log(`全部 ${checks.length} 条判据都接了线：任何一条被改坏，都有断言会红。`);
