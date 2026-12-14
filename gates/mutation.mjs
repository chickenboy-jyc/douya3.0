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
/**
 * ★ 2026-12-14 新增第二类变异：**聚合结论**（verdict 怎么拼）。
 *
 * 为什么单开一类：上面这一轮只问"每条判据的结论有没有人守"。聚合是另一件事 ——
 * 十条判据各自都对，最后拼成什么结论，此前**零守门员**。
 * 实测（把聚合逐处改坏，跑全量语料）：6 处改坏、6 次全绿，一次都没响。
 * 也就是说，那时把 `if (failedChecks.length || ...) verdict='PARTIAL'` 整行删掉，
 * 系统会开始把"有检查判失败"的任务报成完成，而 CI 依然全绿。
 *
 * 为什么不复用上面那一轮：聚合不是 `requiredChecks` 里的一项，没法用
 * `DOUYA_MUTATE=<checkId>` 注入。它走的是另一个钩子（`DOUYA_MUTATE_AGG`），
 * 目标是 `tests/verdict.test.mjs`（专测聚合的文件）。
 * 两者的招式是同一种：**只改导出对象上的属性**（判据改 `requiredChecks[i].run`，
 * 聚合改 `aggregateVerdict`），因此都不需要改动源码、不会在仓库里留临时文件。
 */
const AGG_KINDS = [
  'all-complete',      // 无论怎么判都 COMPLETE（把"什么都没验"洗成"验过了"）
  'all-partial',       // 无论怎么判都 PARTIAL（把做好的事判成没做好）
  'drop-failed',       // 不再看「有检查判失败」
  'drop-unverified',   // 不再看「证据不足」
  'drop-config',       // 不再看「配置错误」
  'drop-missing',      // 不再看「缺阶段」
  'all-skip-complete', // 「全不适用」判 COMPLETE
  'drop-blocked',      // BLOCKED 优先级被拿掉（环境做不了被说成交付没做好）
];
console.log('');
console.log(`聚合变异：${AGG_KINDS.length} 种改坏方式，每种都问一遍"有没有人发现"`);
console.log('─'.repeat(96));

const aggDead = [];
const aggCrashed = [];
for (const kind of AGG_KINDS) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tests/verdict.test.mjs')], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DOUYA_MUTATE_AGG: kind }),
    encoding: 'utf8',
    timeout: 120000,
  });
  const out = String(r.stdout || '');
  const err = String(r.stderr || '');
  if (r.error) {
    aggCrashed.push({ id: kind, why: `子进程未能执行：${r.error.code || r.error.message}` });
    console.log(`${pad(kind, 34)} ✗ 子进程没起来（${r.error.code || 'error'}）`);
    continue;
  }
  const m = out.match(/聚合断言\s*(\d+)\s*条，失败\s*(\d+)\s*条/);
  if (!m) {
    aggCrashed.push({ id: kind, why: `没有断言汇总行（exit=${r.status}）${(err || out).slice(0, 120)}` });
    console.log(`${pad(kind, 34)} ✗ 未产出断言汇总（跑崩了，不算抓到）`);
    continue;
  }
  const failedCount = Number(m[2]);
  if (failedCount > 0) {
    console.log(`${pad(kind, 34)} · 接线正常（变异后 ${failedCount} 条断言变红）`);
  } else {
    aggDead.push(kind);
    console.log(`${pad(kind, 34)} ★ 未接线（聚合改坏，测试仍然全绿）`);
  }
}

console.log('─'.repeat(96));
/**
 * 第三类：**阶段接线**（2026-12-14 补）。
 *
 * 为什么单独一类：判据和聚合都在"结论"这一侧，而"缺哪些阶段"是**事实**那一侧。
 * 实测过：把 `missingStagesOf` 的 filter 改成恒返回 false（阶段永远算完整），
 * 判据变异、聚合变异、覆盖门禁、全量测试**四道全部 exit=0**。
 * 后果是 9 个必需阶段少走一个也会判 COMPLETE —— 同一个"把没做完报成完成"的病，
 * 只是从结论层挪到了事实层。所以这里也得问一遍"改坏了有没有人发现"。
 *
 * 招式仍是"只改导出对象上的属性"（`missingStagesOf`），故不需要动源码；
 * 之所以能生效，是因为 `evaluate()` 走的是 `module.exports.missingStagesOf(...)`
 * 而非闭包直调（见 workflowRunner.js 里那段注释）。
 */
const STAGE_KINDS = [
  // 缺阶段计算
  'drop-missing',      // 恒返回 []（阶段永远算完整）
  'count-waived',      // 不排除豁免（把"环境不允许"算成"没做完"）
  'ignore-completed',  // completed 不算（做完了也报缺）
  'ignore-required',   // 不看 requiredStages（把可选阶段也算成必需）
  // 账本写入
  'mark-not-record',   // 打勾但不记（markStage 不写 completedStages）
  'mark-duplicate',    // 重复打勾重复追加（破坏幂等）
  'waive-as-done',     // 豁免同时记成完成（把做不到洗成做完了）
];
console.log('');
console.log(`阶段机变异：${STAGE_KINDS.length} 种改坏方式，每种都问一遍"有没有人发现"`);
console.log('─'.repeat(96));

const stageDead = [];
const stageCrashed = [];
for (const kind of STAGE_KINDS) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tests/stage-machine.test.mjs')], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DOUYA_MUTATE_STAGE: kind }),
    encoding: 'utf8',
    timeout: 120000,
  });
  const out = String(r.stdout || '');
  const err = String(r.stderr || '');
  if (r.error) {
    stageCrashed.push({ id: kind, why: `子进程未能执行：${r.error.code || r.error.message}` });
    console.log(`${pad(kind, 34)} ✗ 子进程没起来（${r.error.code || 'error'}）`);
    continue;
  }
  const m = out.match(/阶段断言\s*(\d+)\s*条，失败\s*(\d+)\s*条/);
  if (!m) {
    stageCrashed.push({ id: kind, why: `没有断言汇总行（exit=${r.status}）${(err || out).slice(0, 120)}` });
    console.log(`${pad(kind, 34)} ✗ 未产出断言汇总（跑崩了，不算抓到）`);
    continue;
  }
  const failedCount = Number(m[2]);
  if (failedCount > 0) {
    console.log(`${pad(kind, 34)} · 接线正常（变异后 ${failedCount} 条断言变红）`);
  } else {
    stageDead.push(kind);
    console.log(`${pad(kind, 34)} ★ 未接线（阶段算法改坏，测试仍然全绿）`);
  }
}

const CTRL_KINDS = [
  // 游标（advanceCursor）
  'cursor-back',         // 游标不取 max（重标早期阶段把游标拖回去 —— 真机重跑事故原形）
  'cursor-ignore-waived', // 游标漏算已豁免阶段（只看 completed）
  // 修复计数（recordIssue）
  'attempt-off-by-one',  // needsStrategyChange 阈值差一（晚一轮才喊换策略）
  'issue-no-cap',        // 不截断 openIssues（账本无限增长）
  // 恢复方案（planRecovery）
  'recovery-trust-ledger', // 不信证据、直接信账本（账本说做完就算做完）
];
console.log('');
console.log(`控制器变异：${CTRL_KINDS.length} 种改坏方式，每种都问一遍"有没有人发现"`);
console.log('─'.repeat(96));

/**
 * 跑一个测试文件、从它的汇总行里读"失败 N 条"。
 * 四类变异共用同一套判据：**没产出汇总行 = 跑崩了 ≠ 抓到**（崩溃可能是环境问题）。
 * 这个判据是被现实教育出来的：`mark-not-record` 那次让测试崩在汇总行之前，
 * 若把崩溃算成"抓到"，门禁就会替一个根本没验证过的修复背书。
 */
function runMutant(file, envKey, kind) {
  const r = spawnSync(process.execPath, [path.join(ROOT, file)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { [envKey]: kind }),
    encoding: 'utf8',
    timeout: 120000,
  });
  if (r.error) return { state: 'crashed', why: `子进程未能执行：${r.error.code || r.error.message}` };
  const out = String(r.stdout || '');
  const err = String(r.stderr || '');
  const m = out.match(/断言\s*(\d+)\s*条，失败\s*(\d+)\s*条/);
  if (!m) return { state: 'crashed', why: `没有断言汇总行（exit=${r.status}）${(err || out).slice(0, 120)}` };
  return { state: Number(m[2]) > 0 ? 'wired' : 'dead', failedCount: Number(m[2]) };
}

const ctrlDead = [];
const ctrlCrashed = [];
for (const kind of CTRL_KINDS) {
  const res = runMutant('tests/controller.test.mjs', 'DOUYA_MUTATE_CTRL', kind);
  if (res.state === 'crashed') {
    ctrlCrashed.push({ id: kind, why: res.why });
    console.log(`${pad(kind, 34)} ✗ ${res.why.slice(0, 60)}`);
  } else if (res.state === 'wired') {
    console.log(`${pad(kind, 34)} · 接线正常（变异后 ${res.failedCount} 条断言变红）`);
  } else {
    ctrlDead.push(kind);
    console.log(`${pad(kind, 34)} ★ 未接线（控制器改坏，测试仍然全绿）`);
  }
}

console.log('─'.repeat(96));
const crashedAll = crashed.length + aggCrashed.length + stageCrashed.length + ctrlCrashed.length;
if (crashedAll) {
  console.error(`\n${crashedAll} 个变异体跑崩了（这不算"抓到"，环境或变异体本身有问题）：`);
  for (const x of crashed) console.error(`  [判据] ${x.id}: ${x.why}`);
  for (const x of aggCrashed) console.error(`  [聚合] ${x.id}: ${x.why}`);
  for (const x of stageCrashed) console.error(`  [阶段] ${x.id}: ${x.why}`);
  for (const x of ctrlCrashed) console.error(`  [控制器] ${x.id}: ${x.why}`);
  process.exit(1);
}
const deadAll = dead.length + aggDead.length + stageDead.length + ctrlDead.length;
if (deadAll) {
  console.error(`\n${deadAll} 处改坏后没有任何断言变红：`);
  for (const id of dead) console.error(`  [判据] ${id}`);
  for (const id of aggDead) console.error(`  [聚合] ${id}`);
  for (const id of stageDead) console.error(`  [阶段] ${id}`);
  for (const id of ctrlDead) console.error(`  [控制器] ${id}`);
  console.error('\n这类逻辑在报告里照样有结论，但它不约束任何东西。要么补一条能守住它的测试，');
  console.error('要么承认它不是判据。');
  process.exit(1);
}
console.log(`全部 ${checks.length} 条判据 + ${AGG_KINDS.length} 种聚合改坏方式 + ${STAGE_KINDS.length} 种阶段改坏方式 + ${CTRL_KINDS.length} 种控制器改坏方式都接了线：任何一个被改坏，都有断言会红。`);
