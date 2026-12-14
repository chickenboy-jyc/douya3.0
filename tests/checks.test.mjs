#!/usr/bin/env node
/**
 * 判据回归测试 —— 仓库里唯一有资格说"这套判据是有效的"的东西。
 *
 * 与旧 `tests/closeout.unit.mjs` 的区别（那两份已移出仓库、备份在审计目录）：
 *   旧：`const DATA = 'C:/Users/<user>/AppData/...'` —— 换台机器直接崩，
 *       它验证的是"我这台机器上现在是什么状态"，不是"代码是否正确"。
 *   新：语料在 tests/fixtures/runs/，mtime 由 case.json 的相对偏移重建 ⇒ 任何机器、
 *       任何时间跑，结论都一样。
 *
 * 断言方向是**双向**的：既要抓"做错了却判过"（假通过），也要抓"做对了却判错"（假失败）。
 * 只测一面的测试会奖励越来越严的判据，直到它把正确的交付全判死。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS = path.join(ROOT, 'tests/fixtures/runs');

const gv = require(path.join(ROOT, 'src/main/workflows/general-v1.js'));
const wr = require(path.join(ROOT, 'src/main/workflowRunner.js'));

const LINE = '─'.repeat(88);
let failed = 0;
let asserted = 0;

function runCase(dir) {
  const id = path.basename(dir);
  const spec = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8'));
  const goal = fs.readFileSync(path.join(dir, 'goal.txt'), 'utf8').trim();

  // 复制到临时目录：要在副本上改 mtime，fixture 本身必须保持不可变
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'accept-'));
  const tree = path.join(tmp, 'tree');
  fs.cpSync(path.join(dir, 'tree'), tree, { recursive: true });

  // 重建真实时间关系（git 不存时间戳，所以由 case.json 的相对秒数重建）
  const now = Date.now() / 1000;
  for (const [rel, offset] of Object.entries(spec.mtime || {})) {
    const p = path.join(tree, rel);
    if (!fs.existsSync(p)) { console.log(`  ! 缺文件，无法设时间: ${rel}`); continue; }
    const t = now + Number(offset);
    fs.utimesSync(p, t, t);
  }

  const artifacts = spec.artifact ? [path.join(tree, spec.artifact)] : [];
  const ctx = {
    goalText: goal,
    artifacts,
    claimedArtifacts: [],
    responseText: '',
    // backend 在真实链路上会带这个判断（"用户到底要不要文件"）。语料里如实带上，
    // 否则"该交没交"会被退化成"这任务是问答类"。
    expectsArtifact: spec.expectsArtifact === true,
  };
  const ev = wr.evaluateStandalone(gv, ctx);

  const byId = {};
  for (const r of ev.results || []) byId[r.id] = r;

  const rows = [];
  for (const [checkId, want] of Object.entries(spec.expect || {})) {
    const got = byId[checkId];
    const outcome = got ? String(got.outcome || (got.pass ? 'pass' : 'fail')) : 'MISSING';
    const ok = outcome === want;
    asserted++;
    if (!ok) failed++;
    rows.push({ checkId, want, got: outcome, ok, why: got ? String(got.why || '') : '判据未产生结果' });
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  return { id, note: spec.note, verdict: ev.verdict, rows };
}

const dirs = fs.readdirSync(RUNS).map((n) => path.join(RUNS, n)).filter((p) => fs.statSync(p).isDirectory()).sort();

console.log(LINE);
console.log('判据回归：', dirs.length, '个真机用例');
console.log(LINE);

for (const dir of dirs) {
  const r = runCase(dir);
  const allOk = r.rows.every((x) => x.ok);
  console.log(`\n${allOk ? 'PASS' : 'FAIL'}  ${r.id}   （整体 verdict=${r.verdict}）`);
  if (r.note) console.log(`      ${r.note}`);
  for (const row of r.rows) {
    console.log(`      ${row.ok ? '·' : '✗'} ${row.checkId}: 期望 ${row.want} → 实际 ${row.got}`);
    if (!row.ok || process.env.VERBOSE) console.log(`        ${row.why.slice(0, 200)}`);
  }
}

console.log('\n' + LINE);
console.log(`断言 ${asserted} 条，失败 ${failed} 条`);
/**
 * ★ 防假绿：`for` 一个空目录列表也会"全部通过"。
 *   真实踩过：语料目录被清空、或 case.json 的 expect 写成 `{}`，测试照样绿。
 *   所以这里断言"用例数与断言数都达到下限"，把"没跑"和"跑过"区分开。
 */
const MIN_CASES = 6;
const MIN_ASSERTS = 6;
if (dirs.length < MIN_CASES) {
  console.error(`用例数 ${dirs.length} < 下限 ${MIN_CASES} —— 语料缺失，不是"通过"。`);
  process.exit(1);
}
if (asserted < MIN_ASSERTS) {
  console.error(`断言数 ${asserted} < 下限 ${MIN_ASSERTS} —— 期望表被清空，不是"通过"。`);
  process.exit(1);
}
if (failed) {
  console.error('判据与语料不一致 —— 要么判据回归了，要么 case.json 的期望写错了。先去读 why，别改期望。');
  process.exit(1);
}
console.log('全部通过');
