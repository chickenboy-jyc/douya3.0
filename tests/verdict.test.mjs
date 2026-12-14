#!/usr/bin/env node
/**
 * 聚合结论（verdict）的守门人 —— 补的是"每一条单判据都对、拼起来却错了"这个洞。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要这个文件（起因：作者一句「verdict 从来没被断言过，那这个问题呢」）：
 *
 *   2026-12-14 之前的真实状态：27 条断言、26 个语料用例，其中**只有 1 条**断言了 verdict
 *   （syn41 全绿 ⇒ COMPLETE）。其余 26 个用例后面都跟着「整体 verdict=PARTIAL」，
 *   但没有任何断言管它 —— 没人知道那是对的，还是聚合逻辑坏了。
 *
 *   光看"只断言过 1 次"还不够狠。真正的问题是**那 1 次守的是最不容易错的一条路**。
 *   于是做了 6 次手工变异（把聚合逻辑逐条改坏，跑全量语料），实测结果：
 *
 *     ① 不看 failedChecks                 → 断言 27 条，失败 0 条  ★ 没抓到
 *     ② 不看 unverifiedMust               → 断言 27 条，失败 0 条  ★ 没抓到
 *     ③ 不看 configErrors                 → 断言 27 条，失败 0 条  ★ 没抓到
 *     ④ 整个阻断分支置 false              → 断言 27 条，失败 0 条  ★ 没抓到
 *     ⑤ 「全不适用」分支置 false          → 断言 27 条，失败 0 条  ★ 没抓到
 *     ⑥ 去掉 blockedReason ⇒ BLOCKED      → 断言 27 条，失败 0 条  ★ 没抓到
 *
 *   六条聚合路径，六次改坏，一次都没响。这不是"测试写得少"，是**聚合逻辑零守门员**：
 *   它当时的正确性完全依赖"没人动过那段代码"，而不是"动过就会红"。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么这个文件能测聚合，而不需要把整套 backend 搬进测试：
 *   聚合是 `(五态计数 + blockedReason) → {verdict, verdictReason}` 的**纯函数**，
 *   里面没有一个 backend 事实。syn41 之所以"要搬事实"，是因为它要走全部 10 条真实判据；
 *   而"结论怎么拼"只需要结论本身。两件事分开测，各自都不重。
 *   （聚合函数已从 evaluate 里提出来并导出，见 workflowRunner.js 的 aggregateVerdict。）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 两种打法，缺一不可：
 *   A. 纯函数打靶  —— 直接喂五态计数，验"规则本身对不对"（快、准、可穷举）
 *   B. 真实链路打靶 —— 走 evaluateStandalone 跑一份合成契约，验"规则接在链路上没有"
 *      （A 只证明函数对；如果 evaluate 忘了调它，A 依然全绿 —— 这正是 B 存在的理由）
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wr = require(path.join(ROOT, 'src/main/workflowRunner.js'));

/**
 * ★ 变异钩子：`DOUYA_MUTATE_AGG=<kind>` 时替换聚合实现。
 *
 * 手法与 checks.test.mjs 变异 `requiredChecks[i].run` **完全同源**：只改导出对象上的属性。
 * 之所以能生效，是因为 `evaluate` 内部走的是 `module.exports.aggregateVerdict(...)`
 * 而不是闭包内直调（见 workflowRunner.js 里那段注释）—— 那是刻意的间接层。
 *
 * 变异体不是"另写一套聚合"，而是**照抄原实现再改一处**：这样它等价于"有人手滑改坏了
 * 某一个条件"，才是真实的回归形态。自己另写一套去比对，等于用另一套实现给这套背书。
 */
const MUT = process.env.DOUYA_MUTATE_AGG || '';
const MUT_KINDS = [
  'all-complete',      // 无论怎么判都 COMPLETE（"什么都没验"被洗成"验过了"）
  'all-partial',       // 无论怎么判都 PARTIAL
  'drop-failed',       // 聚合不再看「有检查判失败」
  'drop-unverified',   // 聚合不再看「证据不足」
  'drop-config',       // 聚合不再看「配置错误」
  'drop-missing',      // 聚合不再看「缺阶段」
  'all-skip-complete', // 「全不适用」判 COMPLETE
  'drop-blocked',      // BLOCKED 优先级被拿掉
];
function makeMutant(kind) {
  return function mutantAggregate(state) {
    const s = state || {};
    const n = (a) => (Array.isArray(a) ? a.length : 0);
    let verdict = 'COMPLETE';
    let verdictReason = '';
    const failed = kind === 'drop-failed' ? 0 : n(s.failedChecks);
    const unv = kind === 'drop-unverified' ? 0 : n(s.unverifiedMust);
    const cfg = kind === 'drop-config' ? 0 : n(s.configErrors);
    const miss = kind === 'drop-missing' ? 0 : n(s.missingStages);
    if (failed || unv || cfg || miss) verdict = 'PARTIAL';
    else if (kind !== 'all-skip-complete' && !n(s.passed) && n(s.skipped)) {
      verdict = 'PARTIAL';
      verdictReason = '全部 ' + n(s.skipped) + ' 个验收项都不适用于本次任务';
    }
    if (kind !== 'drop-blocked' && s.blockedReason) verdict = 'BLOCKED';
    if (kind === 'all-complete') verdict = 'COMPLETE';
    if (kind === 'all-partial') verdict = 'PARTIAL';
    return { verdict, verdictReason };
  };
}
if (MUT) {
  if (!MUT_KINDS.includes(MUT)) {
    console.error(`未知的聚合变异：${MUT}（可选：${MUT_KINDS.join(' / ')}）`);
    process.exit(1);
  }
  wr.aggregateVerdict = makeMutant(MUT);
  console.log(`【聚合变异】${MUT} —— 若测试仍然全绿，说明聚合逻辑没接线。`);
}

const LINE = '─'.repeat(88);
let asserted = 0;
let failed = 0;
function check(name, ok, detail) {
  asserted++;
  if (!ok) failed++;
  console.log(`  ${ok ? '·' : '✗'} ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

const agg = (o) => wr.aggregateVerdict(o);
const P = (n) => Array.from({ length: n }, (_, i) => ({ id: 'p' + i, severity: 'must' }));
const EMPTY = { failedChecks: [], unverifiedMust: [], configErrors: [], missingStages: [], passed: [], skipped: [], blockedReason: '' };

// ═══════════════════════════════════════════════════════════════════════════
// A. 纯函数：四条规则 + 优先级
// ═══════════════════════════════════════════════════════════════════════════
console.log(LINE);
console.log('A. 聚合规则（纯函数打靶）');
console.log(LINE);

{
  const r = agg(Object.assign({}, EMPTY, { passed: P(5), skipped: P(5) }));
  check('全绿（5 pass + 5 不适用）⇒ COMPLETE', r.verdict === 'COMPLETE', `实际 ${r.verdict}`);
}
{
  const r = agg(Object.assign({}, EMPTY, { passed: P(9), failedChecks: P(1) }));
  check('9 通过 + 1 判失败 ⇒ PARTIAL（一条坏就压下来）', r.verdict === 'PARTIAL', `实际 ${r.verdict}`);
}
{
  const r = agg(Object.assign({}, EMPTY, { passed: P(9), unverifiedMust: P(1) }));
  check('9 通过 + 1 证据不足(must) ⇒ PARTIAL', r.verdict === 'PARTIAL', `实际 ${r.verdict}`);
}
{
  const r = agg(Object.assign({}, EMPTY, { passed: P(9), configErrors: P(1) }));
  check('9 通过 + 1 配置错误 ⇒ PARTIAL', r.verdict === 'PARTIAL', `实际 ${r.verdict}`);
}
{
  const r = agg(Object.assign({}, EMPTY, { passed: P(9), missingStages: ['render'] }));
  check('9 通过 + 缺 1 个阶段 ⇒ PARTIAL', r.verdict === 'PARTIAL', `实际 ${r.verdict}`);
}
{
  // 规则②：一条通过都没有、但声明了验收项（全部不适用）
  //   ⇒ 不许 COMPLETE。这是"把什么都没验洗成验过了"的唯一入口。
  const r = agg(Object.assign({}, EMPTY, { skipped: P(3) }));
  check('全部不适用（0 通过）⇒ PARTIAL', r.verdict === 'PARTIAL', `实际 ${r.verdict}`);
  check('全部不适用 ⇒ verdictReason 必须说明原因（不许只给一个 PARTIAL 了事）',
    /全部 3 个验收项都不适用于本次任务/.test(String(r.verdictReason || '')),
    `实际 verdictReason=${JSON.stringify(r.verdictReason)}`);
}
{
  // 规则③的正控：有通过、没有阻断 ⇒ COMPLETE。没有这条，一个"永远 PARTIAL"的实现
  // 会把上面所有断言都骗过（它们只要求 PARTIAL）。
  const r = agg(Object.assign({}, EMPTY, { passed: P(1), skipped: P(9) }));
  check('1 通过 + 9 不适用 ⇒ COMPLETE（不适用不阻断）', r.verdict === 'COMPLETE', `实际 ${r.verdict}`);
}
{
  // 零项输入：真实链路上不可达（空契约会先产出 configError，见 B 组），
  // 但纯函数不能因此就认为"没有结果 = 全部通过"。这条是 2026-12-14 加 A2 不变量时
  // 当场抓出来的：改之前零项返回 COMPLETE。
  const r = agg(Object.assign({}, EMPTY));
  check('零项结果（连不适用都没有）⇒ PARTIAL，不是 COMPLETE', r.verdict === 'PARTIAL', `实际 ${r.verdict}`);
  check('零项结果 ⇒ verdictReason 说明"没有任何一项被执行过"',
    /没有任何一项被执行过/.test(String(r.verdictReason || '')), JSON.stringify(r.verdictReason));
}
{
  // 规则④：BLOCKED 优先级最高，且不受前三类因素影响
  const green = agg(Object.assign({}, EMPTY, { passed: P(5), blockedReason: '没有渲染器' }));
  check('全绿 + blockedReason ⇒ BLOCKED（外部缺失压过"都验过了"）', green.verdict === 'BLOCKED', `实际 ${green.verdict}`);
  const bad = agg(Object.assign({}, EMPTY, { failedChecks: P(2), passed: P(1), blockedReason: 'x' }));
  check('有失败 + blockedReason ⇒ BLOCKED（不是 PARTIAL）', bad.verdict === 'BLOCKED', `实际 ${bad.verdict}`);
  const blank = agg(Object.assign({}, EMPTY, { passed: P(5), blockedReason: '' }));
  check('blockedReason 为空串 ⇒ 不触发 BLOCKED（空串不是"有阻塞"）', blank.verdict === 'COMPLETE', `实际 ${blank.verdict}`);
  /**
   * ★ 这两条守的不是"结论"，是**返回对象的另一半**（verdictReason）。
   *   aggregateVerdict 的注释里写了"④ 放最后而不是 early-return，是为了不丢掉 ② 写下的说明"。
   *   那句注释如果没人守，等于一段自我表白：一次"把它改成 early-return"的重构
   *   （看起来完全等价、甚至更清晰）会静默丢掉 BLOCKED 场景下的原因说明，
   *   而所有只断言 verdict 的测试都不会红。
   */
  const blockedWithSkip = agg(Object.assign({}, EMPTY, { skipped: P(2), blockedReason: '没有渲染器' }));
  check('BLOCKED 与「全部不适用」同时成立时，verdictReason 仍保留（不许被 BLOCKED 抹掉）',
    blockedWithSkip.verdict === 'BLOCKED' && /全部 2 个验收项都不适用/.test(String(blockedWithSkip.verdictReason || '')),
    `verdict=${blockedWithSkip.verdict} reason=${JSON.stringify(blockedWithSkip.verdictReason)}`);
  const blockedGreen = agg(Object.assign({}, EMPTY, { passed: P(3), blockedReason: '没有渲染器' }));
  check('BLOCKED 与全绿同时成立时，verdictReason 为空（没有"为什么"可讲，不许编一句）',
    blockedGreen.verdict === 'BLOCKED' && blockedGreen.verdictReason === '',
    `verdict=${blockedGreen.verdict} reason=${JSON.stringify(blockedGreen.verdictReason)}`);
}
{
  // 结论的取值域：只有三档。多出一个值意味着下游 summarize/报告的分支会漏。
  const seen = new Set();
  for (let bits = 0; bits < 32; bits++) {
    const st = {
      failedChecks: bits & 1 ? P(1) : [],
      unverifiedMust: bits & 2 ? P(1) : [],
      configErrors: bits & 4 ? P(1) : [],
      missingStages: bits & 8 ? ['s'] : [],
      passed: bits & 16 ? P(1) : [],
      skipped: [],
      blockedReason: '',
    };
    seen.add(agg(st).verdict);
  }
  check('32 种输入组合下结论只落在 {COMPLETE,PARTIAL,BLOCKED}',
    [...seen].every((v) => ['COMPLETE', 'PARTIAL', 'BLOCKED'].includes(v)),
    `实际取值 ${[...seen].join(',')}`);
}

// ═══════════════════════════════════════════════════════════════════════════
// A2. 性质（properties）—— 不抄实现，只说业务上必须成立的约束
// ═══════════════════════════════════════════════════════════════════════════
console.log('');
console.log('A2. 不变量（不抄实现，只验"规则本身"）');

{
  // 不变量①：只要有 must 项 fail/证据不足/配置错误或缺阶段，结论一定不是 COMPLETE。
  //   这条是"不许把没做成/没验成洗成完成"的机器可读形态。
  const viol = [];
  for (let bits = 1; bits < 16; bits++) {
    const st = Object.assign({}, EMPTY, {
      failedChecks: bits & 1 ? P(1) : [],
      unverifiedMust: bits & 2 ? P(1) : [],
      configErrors: bits & 4 ? P(1) : [],
      missingStages: bits & 8 ? ['s'] : [],
      passed: P(3), // 故意给足通过项：通过再多也不许盖住阻断项
      skipped: P(3),
    });
    if (agg(st).verdict === 'COMPLETE') viol.push(bits);
  }
  check('任一阻断项存在 ⇒ 结论一定不是 COMPLETE（15 种组合全查）', viol.length === 0,
    `违反的组合位：${viol.join(',')}`);
}
{
  // 不变量②：COMPLETE 必须至少有一条真通过。
  //   反向读法：0 条通过却判完成 ⇒ "什么都没验"被洗了。
  const viol = [];
  for (let skip = 0; skip <= 3; skip++) {
    for (let pass = 0; pass <= 3; pass++) {
      const st = Object.assign({}, EMPTY, { passed: P(pass), skipped: P(skip) });
      const v = agg(st).verdict;
      if (v === 'COMPLETE' && pass === 0) viol.push(`pass=0,skip=${skip}`);
      if (v !== 'COMPLETE' && pass > 0 && skip >= 0) viol.push(`pass=${pass},skip=${skip} 被误压`);
    }
  }
  check('COMPLETE ⇔ 至少 1 条通过且无阻断（pass 0..3 × skip 0..3 全查）', viol.length === 0, viol.join('；'));
}
{
  // 不变量③：blockedReason 的单调性 —— 加上它只可能把结论变成 BLOCKED，不会变成别的。
  const bad = [];
  for (let bits = 0; bits < 32; bits++) {
    const base = Object.assign({}, EMPTY, {
      failedChecks: bits & 1 ? P(1) : [],
      unverifiedMust: bits & 2 ? P(1) : [],
      configErrors: bits & 4 ? P(1) : [],
      missingStages: bits & 8 ? ['s'] : [],
      passed: bits & 16 ? P(1) : [],
      skipped: P(2),
    });
    if (agg(Object.assign({}, base, { blockedReason: 'x' })).verdict !== 'BLOCKED') bad.push(bits);
  }
  check('任取输入，只要带 blockedReason ⇒ 恒为 BLOCKED（32 种组合全查）', bad.length === 0, bad.join(','));
}

// ═══════════════════════════════════════════════════════════════════════════
// B. 真实链路：evaluateStandalone 走完整 evaluate（含契约完整性检查）
//    A 组只证明"函数对"。如果 evaluate 忘了调它，A 组依然全绿 —— 所以必须跑这一组。
// ═══════════════════════════════════════════════════════════════════════════
console.log('');
console.log('B. 真实链路（evaluateStandalone，验"接在链路上没有"）');
console.log(LINE);

const SKILL = (run) => ({ id: 'probe', severity: 'must', run });
const evalOne = (entry, ctx) => wr.evaluateStandalone(entry, ctx || {});
const has = (ev, id, outcome) => (ev.results || []).some((r) => r.id === id && r.outcome === outcome);

{
  const ev = evalOne({ workflowId: 'probe', version: 1, requiredChecks: [] });
  check('空契约（requiredChecks: []）⇒ PARTIAL，不是"没有验收项所以完成"',
    ev.verdict === 'PARTIAL', `实际 ${ev.verdict}`);
  check('空契约会显式产出一条 acceptance_contract_checks 配置错误（不是静默 PARTIAL）',
    has(ev, 'acceptance_contract_checks', 'config-error'), JSON.stringify((ev.results || []).map((r) => r.id + ':' + r.outcome)));
}
{
  const ev = evalOne({ workflowId: 'probe', version: 1, requiredChecks: [{ id: 'noimpl', severity: 'must' }] });
  check('声明了 id 却没有 run 实现 ⇒ PARTIAL + config-error（未注册不许静默忽略）',
    ev.verdict === 'PARTIAL' && has(ev, 'noimpl', 'config-error'), `verdict=${ev.verdict}`);
}
{
  const ev = evalOne({ workflowId: 'probe', version: 1, requiredChecks: [SKILL(() => { throw new Error('boom'); })] });
  check('检查实现抛错 ⇒ PARTIAL + config-error（崩了不等于通过）',
    ev.verdict === 'PARTIAL' && has(ev, 'probe', 'config-error'), `verdict=${ev.verdict}`);
}
{
  const ev = evalOne({ workflowId: 'probe', version: 1, requiredChecks: [SKILL(() => ({}))] });
  check('检查返回没有 pass 字段的对象 ⇒ PARTIAL + config-error（没说话不等于通过）',
    ev.verdict === 'PARTIAL' && has(ev, 'probe', 'config-error'), `verdict=${ev.verdict}`);
}
{
  const ev = evalOne({
    workflowId: 'probe', version: 1,
    requiredChecks: [SKILL(() => ({ pass: true, why: 'ok' }))],
    deliverable: { format: 'pptx', extensions: ['.pptx'] },
  });
  check('声明了交付格式却没有任何检查 coversFormat ⇒ PARTIAL + acceptance_contract_format',
    ev.verdict === 'PARTIAL' && has(ev, 'acceptance_contract_format', 'config-error'),
    `verdict=${ev.verdict} ids=${(ev.results || []).map((r) => r.id + ':' + r.outcome).join(',')}`);
}
{
  const ev = evalOne({ workflowId: 'probe', version: 1, requiredChecks: [SKILL(() => ({ pass: true, why: 'ok' }))] });
  check('一条真通过 ⇒ COMPLETE', ev.verdict === 'COMPLETE', `实际 ${ev.verdict}`);
}
{
  const ev = evalOne({ workflowId: 'probe', version: 1, requiredChecks: [SKILL(() => ({ pass: false, why: '没做到' }))] });
  check('一条判失败 ⇒ PARTIAL', ev.verdict === 'PARTIAL', `实际 ${ev.verdict}`);
}
{
  const ev = evalOne({ workflowId: 'probe', version: 1, requiredChecks: [SKILL(() => ({ notApplicable: true, why: '这次没有' }))] });
  check('唯一一条不适用 ⇒ PARTIAL 且带原因', ev.verdict === 'PARTIAL' && /不适用/.test(String(ev.verdictReason || '')),
    `verdict=${ev.verdict} reason=${JSON.stringify(ev.verdictReason)}`);
}
{
  // ★ 表征（characterization）：锁住当前"严重级别在聚合里不对称"的行为。
  //   `failedChecks` **不过滤** severity ⇒ best-effort 失败也压结论；
  //   `unverifiedMust` **过滤** 了 severity ⇒ best-effort 证据不足不压结论。
  //   两处口径不一致，而同一份语义在 `mustProblems()` 里是过滤 must 的（三种口径）。
  //   这里不替产品做选择，只把现状钉住：**任何一侧被改动，下面必有一条红**，
  //   改的人必须显式面对"best-effort 到底算不算问题"。见 docs/known-gaps.md。
  const evBestFail = evalOne({
    workflowId: 'probe', version: 1,
    requiredChecks: [
      SKILL(() => ({ pass: true, why: 'ok' })),
      { id: 'soft', severity: 'best-effort', run: () => ({ pass: false, why: '尽力了没成' }) },
    ],
  });
  check('[表征] best-effort 判失败 ⇒ 当前 PARTIAL（聚合不过滤 severity）',
    evBestFail.verdict === 'PARTIAL', `实际 ${evBestFail.verdict}`);
  const evBestUnv = evalOne({
    workflowId: 'probe', version: 1,
    requiredChecks: [
      SKILL(() => ({ pass: true, why: 'ok' })),
      { id: 'soft', severity: 'best-effort', run: (c) => c.unverified('尽力了但没法核验') },
    ],
  });
  check('[表征] best-effort 证据不足 ⇒ 当前 COMPLETE（聚合只对 must 的证据不足施压）',
    evBestUnv.verdict === 'COMPLETE', `实际 ${evBestUnv.verdict}`);
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('');
console.log(LINE);
console.log(`聚合断言 ${asserted} 条，失败 ${failed} 条`);
if (asserted < 20) {
  // 防假绿：断言被删空时 `failed=0` 也会"通过"。
  console.error(`断言数 ${asserted} < 下限 20 —— 有用例被删掉了，不是"通过"。`);
  process.exit(1);
}
if (failed) {
  console.error('聚合结论与规则不一致 —— 要么聚合逻辑回归了，要么这里的期望写错了。');
  process.exit(1);
}
console.log('全部通过');
