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

/**
 * ★★★ 变异钩子：`DOUYA_MUTATE=<checkId>` 时，把那一条判据的**结论整体反转**。
 *
 * 这套东西不是给日常跑用的，是给 `gates/mutation.mjs` 用的：
 * 一条判据如果"怎么改坏测试都发现不了"，那它就没有接线 —— 它是文档里的一行字，
 * 不是一条真的判据。这个方法不是我想出来的，是作者本人 2026-12-14 手工做的：
 * 他把 `general_stack_match` 的判断反转（`r.pass === true` → `!== true`），
 * 全量测试照样「断言 6 条，失败 0 条」—— 那一刻证明了当时 10 条判据里 7 条没接线。
 *
 * 手工做过一次就该自动化：一次性的手工验证会随时间失效（判据一改，上次的结论就不作数），
 * 而门禁每次 CI 都会重新问一遍"这些判据还接着线吗"。
 *
 * 反转规则（三档都要翻，漏一档就等于给自己留后门）：
 *   pass → fail   ·  fail → pass   ·  unverified → pass   ·  notApplicable → pass
 * why 里带 `[MUTANT]` 前缀，混进真实输出时一眼能认出不是判据说的话。
 */
const MUT = process.env.DOUYA_MUTATE;
if (MUT) {
  const target = (gv.requiredChecks || []).find((c) => c.id === MUT);
  if (!target) {
    console.error(`变异目标不存在：${MUT}（判据清单里没有这个 id）`);
    process.exit(1);
  }
  const orig = target.run;
  target.run = function mutated(ctx) {
    const r = orig.call(this, ctx);
    if (r && r.pass === true) return { pass: false, why: '[MUTANT] pass 翻成 fail' };
    if (r && r.unverified === true) return { pass: true, why: '[MUTANT] unverified 翻成 pass' };
    if (r && r.notApplicable === true) return { pass: true, why: '[MUTANT] notApplicable 翻成 pass' };
    return { pass: true, why: '[MUTANT] fail 翻成 pass' };
  };
  console.log(`【变异】${MUT} 的结论已整体反转 —— 若测试仍然全绿，说明这条判据没有接线。`);
}

const LINE = '─'.repeat(88);
let failed = 0;
let asserted = 0;

/**
 * 从用户原话走**真实抽取函数**得到 declaredFormat（见 ctx 里那段注释）。
 * 不在测试里另写一套正则：两套规则必然漂移，而漂移后测试会替错的那一套背书。
 */
const HANDWRITTEN_FMT = [];
function derivedDeclaredFormat(id, goalText, ex) {
  const derived = (typeof gv.declaredFormat === 'function')
    ? String(gv.declaredFormat(goalText) || '')
    : '';
  if (ex && ex.declaredFormat != null && String(ex.declaredFormat) !== derived) {
    HANDWRITTEN_FMT.push(`${id}: 手写 ${JSON.stringify(String(ex.declaredFormat))} / 实抽 ${JSON.stringify(derived)}`);
  }
  return derived;
}

function runCase(dir) {
  const id = path.basename(dir);
  const spec = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8'));
  const goal = fs.readFileSync(path.join(dir, 'goal.txt'), 'utf8').trim();

  // 复制到临时目录：要在副本上改 mtime，fixture 本身必须保持不可变
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'accept-'));
  const tree = path.join(tmp, 'tree');
  const treeSrc = path.join(dir, 'tree');
  /**
   * 没有 tree 的用例是合法的（例如只断言回复文本的那几条）。
   * 原来这里无条件 cpSync ⇒ 目录不存在直接抛 ENOLNT ⇒ 整轮测试崩在一个"本来不需要文件"的用例上。
   */
  if (fs.existsSync(treeSrc)) fs.cpSync(treeSrc, tree, { recursive: true });
  else fs.mkdirSync(tree, { recursive: true });

  // 重建真实时间关系（git 不存时间戳，所以由 case.json 的相对秒数重建）
  const now = Date.now() / 1000;
  for (const [rel, offset] of Object.entries(spec.mtime || {})) {
    const p = path.join(tree, rel);
    if (!fs.existsSync(p)) { console.log(`  ! 缺文件，无法设时间: ${rel}`); continue; }
    const t = now + Number(offset);
    fs.utimesSync(p, t, t);
  }

  /**
   * ★★★ 2026-12-14【脚手架缺口 —— 10 条判据只有 3 条被测到的根因】
   *
   * 这里原来把 ctx 写死成 5 个字段：goalText / artifacts / claimedArtifacts /
   * responseText / expectsArtifact。于是另外 7 条判据读的
   * `attribution` / `runtime` / `evidence` / `toolFailures` / `declaredFormat` /
   * `expectsRuntime` **根本没有入口** —— 它们在这套测试里恒为 undefined，
   * 无论 case.json 怎么写都只会落进「没有拿到事实 ⇒ unverified」那一档。
   *
   * 结论要分清：那 7 条判据零断言，**不是"没人写测试"，是"写不出来"**。
   * 一个连传参都做不到的测试脚手架，比没有测试更危险 —— 它会让人以为
   * "测试都绿了，所以判据都对"。
   *
   * 现在的做法：case.json 多一个可选 `ctx` 对象，键名与 `evaluate` 的 ctx 同形，
   * 原样交给判据。**不做字段翻译**，翻译层是第二个真相源。
   *
   * 另一个必须在这里处理的事：判据比对产物归属用的是**字符串相等**
   * （`String(r.path || '') === p`，而 p 来自 `c.artifacts`，是绝对路径）。
   * 所以 attribution 里的 path 若写成相对路径，永远对不上 ⇒ 每个用例都在测试里
   * 判 fail，而真实链路上是对的。这种"测试自己写错"的失败最容易被误读成
   * "判据回归了"，然后有人去改判据 —— 越改越坏。统一在这里映射成 tree 内绝对路径。
   */
  const abs = (p) => (p == null ? p : path.join(tree, String(p)));
  const remapAtt = (a) => {
    if (!a || typeof a !== 'object') return null;
    const withPath = (x) => (x && typeof x === 'object' ? Object.assign({}, x, { path: abs(x.path) }) : x);
    return {
      paths: Array.isArray(a.paths) ? a.paths.map(abs) : [],
      accepted: Array.isArray(a.accepted) ? a.accepted.map(withPath) : [],
      rejected: Array.isArray(a.rejected) ? a.rejected.map(withPath) : [],
    };
  };

  const ex = (spec.ctx && typeof spec.ctx === 'object') ? spec.ctx : {};
  const relArts = (Array.isArray(spec.artifacts) ? spec.artifacts : (spec.artifact ? [spec.artifact] : [])).filter(Boolean);
  const artifacts = relArts.map(abs);
  const claimedArtifacts = (Array.isArray(spec.claimedArtifacts) ? spec.claimedArtifacts : []).filter(Boolean).map(abs);

  const ctx = {
    goalText: goal,
    artifacts,
    claimedArtifacts,
    // backend 在真实链路上会带这个判断（"用户到底要不要文件"）。语料里如实带上，
    // 否则"该交没交"会被退化成"这任务是问答类"。
    expectsArtifact: spec.expectsArtifact === true,
    responseText: ex.responseText == null ? '' : String(ex.responseText),
    attribution: remapAtt(ex.attribution),
    runtime: ex.runtime && typeof ex.runtime === 'object' ? ex.runtime : null,
    evidence: ex.evidence && typeof ex.evidence === 'object' ? ex.evidence : null,
    toolFailures: ex.toolFailures && typeof ex.toolFailures === 'object' ? ex.toolFailures : null,
    /**
     * ★ 2026-12-14：`declaredFormat` **不许在 case.json 里手写**，一律走真实抽取函数。
     *
     *   原因（用户一句「造料 这是假的吗」逼出来的自查）：
     *   真实链路是 `declaredFormatOf(intentText)`（general-v1 里 260 行，含 kd1 真机事故的教训）
     *   → 判据。原来语料直接写 `"declaredFormat": "xlsx"`，等于把这一步的**输出**抄给判据，
     *   把那 260 行整个跳过 —— 语料验的是"判据×事实→结论"，不是"用户原话→事实→结论"。
     *   这类语料是**实现的镜像**：它只能覆盖实现已经想到的写法，覆盖不到实现没想到的输入。
     *   实测反例：用户说「整理成一张 Excel 表格」，抽取函数返回 ''（刻意的，不认类别词），
     *   于是格式判据给 pass —— 用户要 Excel 交了 docx 也过。我的 25 份语料里，
     *   没有一份写的是这种真实口语，因为那些 goalText 是我看着正则倒推出来的。
     *
     *   所以这里强制从 goalText 抽。手写了不一致的值 ⇒ 打警告并以抽取结果为准
     *   （不是静默忽略：静默忽略会让人以为语料还生效）。
     */
    declaredFormat: derivedDeclaredFormat(id, goal, ex),
    expectsRuntime: ex.expectsRuntime === true,
    /**
     * ★ 2026-12-14：让语料能表达"这次是被外部条件阻塞"（verdict 的第三个终态）。
     *   在 syn45 之前，27 个用例的 verdict 只出现过 COMPLETE 和 PARTIAL，
     *   BLOCKED 一次都没有 —— 也就是说三个终态里有一个从来没被任何语料走到过。
     *   空串语义与真实链路一致：没有阻塞就是 ''，不是 undefined（`if (c.blockedReason)` 两者等价，
     *   但空串能让人一眼看出"这个字段被显式填过、值为空"，而不是"忘了填"）。
     */
    blockedReason: ex.blockedReason == null ? '' : String(ex.blockedReason),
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
  /**
   * ★ 2026-12-14：聚合结论也要能断言。
   *   在此之前 24 个用例全部只断言单条判据，**`verdict` 从来没被断言过一次** ——
   *   每个用例后面都跟着一句「整体 verdict=PARTIAL」，没人知道那是对的、还是聚合逻辑坏了。
   *   单条判据都对、聚合却错，是这类系统最典型的失败方式（也是最难发现的一种：
   *   每一条单测都绿，只有最终结论错）。
   *   `expectVerdict` 只在语料显式声明时断言：绝大多数用例是"单判据靶场"，
   *   它们的 verdict 没有意义（其余 9 条判据没喂事实 ⇒ 必然 PARTIAL），
   *   硬给它们写期望等于把"测试路径的副作用"固化成"业务结论"。
   */
  if (spec.expectVerdict) {
    const ok = ev.verdict === spec.expectVerdict;
    asserted++;
    if (!ok) failed++;
    rows.push({
      checkId: '(整体 verdict)',
      want: spec.expectVerdict,
      got: String(ev.verdict || 'MISSING'),
      ok,
      why: '聚合结论：pass/不适用 之外只要有一条 must 项 fail 或 unverified，就不是 COMPLETE',
    });
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  return { id, note: spec.note, verdict: ev.verdict, rows, synthetic: spec.synthetic === true };
}

const dirs = fs.readdirSync(RUNS).map((n) => path.join(RUNS, n)).filter((p) => fs.statSync(p).isDirectory()).sort();

/**
 * 真机语料与合成语料分开计数，且**印在表头上**。
 * 为什么要在输出里显式区分：两种语料的证明力不一样（合成语料是照着判据注释造的，
 * 只能证明"判据按它自己声称的规则工作"）。混成一个数字报出去，
 * 等于用"23 个用例"暗示"23 份真机验证"——那是最容易滑过去的一种失实。
 */
const realCount = dirs.filter((d) => {
  try { return JSON.parse(fs.readFileSync(path.join(d, 'case.json'), 'utf8')).synthetic !== true; } catch { return true; }
}).length;
console.log(LINE);
console.log(`判据回归：${dirs.length} 个用例（真机 ${realCount} + 合成 ${dirs.length - realCount}）`);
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
 *
 * ★ 2026-12-14：下限从"硬编码 6"改成"按判据数算"。
 *   原来是 MIN_CASES=6 / MIN_ASSERTS=6，正好等于当时的实际值 ——
 *   它只能防"变少"，防不住真正会发生的退化：**判据从 10 条加到 15 条，
 *   断言数一条不加，这里照样绿**。那正是这个仓库当时的状态：
 *   10 条判据、6 条断言、实际只覆盖到 3 条。
 *   现在要求断言总数 ≥ 判据数 × 2。
 *
 * ★★ 但**总数下限本身就挡不住局部缺失** —— 这条是实测出来的，不是推论：
 *   我删掉 3 份语料（20 条断言）后本测试**照样绿**，因为 20 ≥ 10×2 仍然成立。
 *   它和我自己在 known-gaps 第 2 条里批评的毛病是同一个：
 *   **统计密度不等于统计覆盖**。总数够了，不代表每条判据都有人守。
 *   所以这一层只当粗筛（防语料目录被整体清空），**逐条覆盖由
 *   `gates/check-coverage.mjs --strict` 保证**（缺哪条判据就指名道姓地红）。
 *   两层都要跑，少一层就会留下"看起来测过了"的空档。
 */
const CHECK_COUNT = (gv.requiredChecks || []).length;
if (!CHECK_COUNT) {
  console.error('拿不到判据清单（requiredChecks 为空）—— 判据模块的导出变了，先修这里。');
  process.exit(1);
}
const MIN_CASES = CHECK_COUNT + 1;
const MIN_ASSERTS = CHECK_COUNT * 2;
if (dirs.length < MIN_CASES) {
  console.error(`用例数 ${dirs.length} < 下限 ${MIN_CASES}（判据 ${CHECK_COUNT} 条）—— 语料缺失，不是"通过"。`);
  process.exit(1);
}
if (asserted < MIN_ASSERTS) {
  console.error(`断言数 ${asserted} < 下限 ${MIN_ASSERTS}（判据 ${CHECK_COUNT} 条 × 2 侧）—— 有判据没被两侧断言到，不是"通过"。`);
  process.exit(1);
}
if (failed) {
  console.error('判据与语料不一致 —— 要么判据回归了，要么 case.json 的期望写错了。先去读 why，别改期望。');
  process.exit(1);
}
/**
 * ★ 绕过真实抽取层的用例要点名报出来。
 *   手写了 `declaredFormat` 又与 goalText 实抽结果不一致 ⇒ 那条语料验的不是真实链路。
 *   现在脚手架会以实抽结果为准，但"曾经想过手写"这件事本身要留痕：
 *   它说明造语料时脑子里是判据实现，不是用户原话。
 */
if (HANDWRITTEN_FMT.length) {
  console.log(`\\n注意：${HANDWRITTEN_FMT.length} 条用例的 declaredFormat 手写值与实抽不一致（已按实抽执行）：`);
  for (const x of HANDWRITTEN_FMT) console.log('  ' + x);
}
console.log('全部通过');
