#!/usr/bin/env node
/**
 * 判据覆盖门禁 —— 量的是「这套判据自己被验了多少」，不是「判据跑通了吗」。
 *
 * 为什么需要它（2026-12-14，一条被自己的数据推出来的结论）：
 *   README 上写着「10 条判据」「6 个真机用例」，两句话各自都是真的，
 *   放在一起却读成"6 个用例覆盖 10 条判据"。实际统计是 **3/10**：
 *   6 个用例里 4 个压在同一条 `general_goal_numeric_consistent` 上，
 *   另外 7 条判据一条断言都没有。
 *
 *   这不是"覆盖率不够"这种可以排期的欠账，而是一个自我指涉的毛病：
 *   一个卖「验收」的系统，如果用同一套标准量自己，它不合格。
 *   所以这道门禁不看行覆盖率（那玩意儿对纯函数判据没意义），
 *   只看**每个判据是否至少被断言过一次，且正反两侧都有人守着**。
 *
 * 三条规则（第 2、3 条是 known-gaps 第 6 条那个病的解药）：
 *   ① 每条判据至少 1 次断言 —— 零断言 = 这条判据的代码从没被任何测试执行到。
 *   ② 每条判据至少 1 次 **pass 侧**断言 —— 一条永远不通过的判据等于废掉，
 *      而且会让正确交付永远 PARTIAL（run12/run13 就是这么被判死的）。
 *   ③ 每条判据至少 1 次 **非 pass 侧**断言（fail 或 unverified）—— 一条永远通过的
 *      判据等于没判，它只是在给报告凑行数。
 *
 * ★ 为什么规则 ③ 不硬写成"必须有 fail"：
 *   `general_goal_evidence` 的实现里**根本没有 fail 档**。它的三档是
 *   pass / not-applicable / unverified，理由写在判据自己的注释里——
 *   "有检查动作但没给出读数"属于**没验成**，不属于**验砸了**，判 fail 会把
 *   "检查输出是纯表态"错记成"目标没达成"。
 *   如果门禁为了报表整齐而逼这条判据造一个 fail 出来，那是让校验工具去扭曲
 *   被校验的语义 —— 顺序反了。所以门禁认"非 pass"这个更宽的口径，
 *   把"哪一档才算否定"的解释权留给判据自己。
 *
 * 为什么用 require 拿判据清单、而不是正则扫源码：
 *   正则会在重构时静默失配（改了缩进、换了引号就匹配不到，报表显示"全覆盖"）。
 *   程序接口拿不到就会直接抛异常，不可能悄悄变成零。
 *
 * 用法：
 *   node gates/check-coverage.mjs           只报告，缺也不红（用于了解现状）
 *   node gates/check-coverage.mjs --strict  有缺口即 exit 1（CI 用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS = path.join(ROOT, 'tests/fixtures/runs');

const strict = process.argv.includes('--strict');

// ── 判据清单：唯一来源是判据模块自己，不是这份脚本里抄的一份副本 ──────────
const gv = require(path.join(ROOT, 'src/main/workflows/general-v1.js'));
const checks = gv.requiredChecks || [];
if (!checks.length) {
  console.error('拿不到 requiredChecks —— 判据模块的导出接口变了，先修这里再谈覆盖率。');
  process.exit(1);
}

// ── 语料：每个 case.json 的 expect 就是"这条判据在这份语料上应该给什么结论" ──
const cases = [];
for (const name of fs.readdirSync(RUNS)) {
  const dir = path.join(RUNS, name);
  const specPath = path.join(dir, 'case.json');
  if (!fs.statSync(dir).isDirectory() || !fs.existsSync(specPath)) continue;
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  } catch (e) {
    console.error(`case.json 读不出来：${specPath} —— ${e.message}`);
    process.exit(1);
  }
  // `synthetic: true` 的语料是构造的，不是真机残留。分开统计，不许混着报。
  cases.push({ id: spec.id || name, synthetic: spec.synthetic === true, expect: spec.expect || {} });
}

// ── 统计：按判据 × 侧别 ─────────────────────────────────────────────────
const stat = new Map();
for (const c of checks) stat.set(c.id, { pass: 0, fail: 0, unverified: 0, cases: [] });
for (const c of cases) {
  for (const [checkId, want] of Object.entries(c.expect)) {
    const s = stat.get(checkId);
    if (!s) {
      console.error(`case.json 断言了不存在的判据 id：${checkId}（${c.id}）—— 拼错了还是判据被删了？`);
      process.exit(1);
    }
    if (want === 'pass' || want === 'fail' || want === 'unverified') s[want]++;
    else {
      console.error(`case.json 的期望值只能是 pass / fail / unverified，实际是 "${want}"（${c.id}）`);
      process.exit(1);
    }
    s.cases.push(`${c.id}${c.synthetic ? '(合成)' : ''}=${want}`);
  }
}

// ── 报告 ────────────────────────────────────────────────────────────────
const realCases = cases.filter((c) => !c.synthetic).length;
const synthCases = cases.length - realCases;
const pad = (s, n) => String(s).padEnd(n, ' ');

console.log('─'.repeat(96));
console.log(`判据覆盖：${checks.length} 条判据 / ${cases.length} 份语料（真机 ${realCases} + 合成 ${synthCases}）`);
console.log('─'.repeat(96));
console.log(`${pad('判据', 34)} ${pad('pass', 5)} ${pad('fail', 5)} ${pad('unver', 6)} 缺口`);

const gaps = [];
for (const c of checks) {
  const s = stat.get(c.id);
  const missing = [];
  const total = s.pass + s.fail + s.unverified;
  const nonPass = s.fail + s.unverified;
  if (total === 0) missing.push('零断言');
  else {
    if (s.pass === 0) missing.push('无pass侧');
    if (nonPass === 0) missing.push('无非pass侧');
  }
  if (missing.length) gaps.push({ id: c.id, missing, detail: s.cases.join(' ') });
  console.log(
    `${pad(c.id, 34)} ${pad(s.pass, 5)} ${pad(s.fail, 5)} ${pad(s.unverified, 6)} ` +
    (missing.length ? '★ ' + missing.join(' + ') : '·')
  );
}

console.log('─'.repeat(96));
/**
 * ★ 2026-12-14 新增：**终态覆盖**。
 *   上面那张表只量"每条判据被断言了几次"，量不到"聚合结论被断言了几次"。
 *   而后者曾经是零：26 个用例全部只断单条判据，verdict 只有 syn41 一条断言。
 *   于是补了 `expectVerdict`，并在这里把三个终态各自是否至少被走通一次钉住 ——
 *   不钉的话，下次谁把 syn45 删了，"BLOCKED 从没被走过"这件事不会再有人知道。
 *
 *   ★ 为什么不把"verdict 断言数 ≥ N"当判据：那和 known-gaps 第 9 条批评的
 *     "总数下限挡不住局部缺失"是同一个病。按**终态**逐项点名，缺哪个报哪个。
 */
const VERDICTS = ['COMPLETE', 'PARTIAL', 'BLOCKED'];
const verdictStat = new Map(VERDICTS.map((v) => [v, []]));
for (const name of fs.readdirSync(RUNS)) {
  const specPath = path.join(RUNS, name, 'case.json');
  if (!fs.existsSync(specPath)) continue;
  let spec;
  try { spec = JSON.parse(fs.readFileSync(specPath, 'utf8')); } catch { continue; }
  const v = spec.expectVerdict;
  if (!v) continue;
  if (!verdictStat.has(v)) {
    console.error(`case.json 的 expectVerdict 只能是 ${VERDICTS.join(' / ')}，实际是 "${v}"（${name}）`);
    process.exit(1);
  }
  verdictStat.get(v).push(name);
}
console.log('终态覆盖（聚合结论被断言过几次）：');
const verdictGaps = [];
for (const v of VERDICTS) {
  const names = verdictStat.get(v);
  if (!names.length) verdictGaps.push(v);
  console.log(`  ${pad(v, 10)} ${names.length ? '· ' + names.join(', ') : '★ 零断言 —— 这个终态从没被任何语料走过'}`);
}

console.log('─'.repeat(96));
if (!gaps.length && !verdictGaps.length) {
  console.log(`全部 ${checks.length} 条判据都有正反两侧断言；三个终态各至少被断言 1 次。`);
  process.exit(0);
}
if (verdictGaps.length) {
  console.log(`终态缺口 ${verdictGaps.length} 个：${verdictGaps.join('、')}`);
  console.log('  （补法：给一份会落到该终态的语料加 "expectVerdict": "<终态>"，别只加注释说明。）');
}

console.log(`缺口 ${gaps.length} 条：`);
for (const g of gaps) {
  console.log(`  ${pad(g.id, 34)} ${g.missing.join(' + ')}`);
  if (g.detail) console.log(`    已有：${g.detail}`);
}
console.log('');
console.log('补语料时请注意（这条不是形式要求，是防自欺）：');
console.log('  · 真机残留（有真实 run 的 tree）价值最高；没有真机残留时用合成语料也可以，');
console.log('    但必须在 case.json 里写 "synthetic": true，让报表把它和真机语料分开计。');
console.log('  · 合成语料验的是代码路径，验不了真实分布。别把它说成"真机验证过"。');

if (strict) {
  // 两类缺口分别报：一句笼统的"覆盖有缺口"会让人只去补判据、漏掉终态。
  if (gaps.length) console.error(`\n--strict：${gaps.length} 条判据缺正反某一侧 ⇒ 不算通过。`);
  if (verdictGaps.length) console.error(`\n--strict：${verdictGaps.length} 个终态零断言 ⇒ 不算通过。`);
  process.exit(1);
}
