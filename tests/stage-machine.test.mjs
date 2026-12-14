#!/usr/bin/env node
/**
 * 阶段机的守门人：**账本怎么被写 → 缺哪些阶段 → 结论**。
 *
 * 三件事串成一条链，任何一环断了，"没做完"都会被报成"做完了"：
 *   D. 账本写入（`markStage` / `waiveStage`）—— 谁往 `completedStages` 里写
 *   A. 缺阶段计算（`missingStagesOf`）—— `completedStages` → 缺哪些
 *   B/C. 结论（`evaluate` / `summarize`）—— 缺阶段 → PARTIAL → 用户看到原因
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要这个文件：
 *
 *   2026-12-14 补完聚合守门员（tests/verdict.test.mjs）之后，聚合层已经能测
 *   「缺阶段 ⇒ PARTIAL」这条规则。但它测的是**规则**，不是**事实**：
 *   聚合测试自己把 `missingStages: ['s']` 塞进去，所以它永远发现不了一件事——
 *   `evaluate()` 到底有没有真的从 `run.completedStages` 算出缺哪些阶段。
 *
 *   实测（2026-12-14，把 `missingStagesOf` 的 filter 改成恒返回 false）：
 *
 *     npm test / tests/verdict.test.mjs / gate:coverage --strict / gate:mutation
 *       → 四道门禁全部 exit=0
 *
 *   也就是说「阶段永远算完整」这个改动没有任何东西会拦。后果不是理论问题：
 *   pptx 工作流声明了 9 个必需阶段，中断收尾、observer 模式、阶段守卫未进都会留下
 *   空缺口；把缺口算成 0，本该 PARTIAL 的结论会变成 COMPLETE ——
 *   又一次「把没做完报成做完」，与聚合那次完全同一个病，只是换了一层。
 *
 *   顺着这条线再往上问一层，还有更危险的一处（同一天实测）：
 *   把 `waiveStage` 改成**同时写进 `completedStages`**（豁免 = 把做不到洗成做完了），
 *   `npm test` / 本文件 / `gate:mutation` 三道**全部 exit=0**。
 *   这个方向没有任何可见征兆：报告里只会看到「全部完成」。
 *   所以 D 组（账本写入）不是锦上添花，它是这条链的源头。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 关于「run 里没有这个阶段」和「契约里没有这个阶段」的区别（A5/A6 守的就是它）：
 *   · 契约没声明 requiredStages（通用任务 lifecycle:'none'）⇒ **不存在缺阶段**，返回 []
 *   · 契约声明了但 run 没做完 ⇒ **缺**，返回该阶段名
 *   · 连 run 都没有 ⇒ 一个阶段都没做过 ⇒ **全部必需阶段都缺**（不许读成"都做完了"）
 *   第三种是反假绿纪律的落点：没有状态不等于状态良好。
 *
 * 变异钩子：`DOUYA_MUTATE_STAGE=<kind>` 替换导出对象上的 `missingStagesOf`，
 *   由 `gates/mutation.mjs` 第三类变异驱动。能这么注入，是因为 `evaluate()` 走的是
 *   `module.exports.missingStagesOf(...)` 而不是闭包直调（见 workflowRunner.js 那段注释）。
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wr = require(path.join(ROOT, 'src/main/workflowRunner.js'));

const MUT = process.env.DOUYA_MUTATE_STAGE || '';
const MUT_KINDS = [
  // ── 缺阶段计算（missingStagesOf）──
  'drop-missing',      // 恒返回 []（阶段永远算完整 —— 实测四道门禁全绿的那个改坏方式）
  'count-waived',      // 不排除豁免（把"环境不允许"算成"没做完"）
  'ignore-completed',  // completed 不算（做完了也报缺）
  'ignore-required',   // 不看 requiredStages，把全部 stages 当必需
  // ── 账本写入（markStage / waiveStage）──
  'mark-not-record',   // 打勾但不记（markStage 不写 completedStages）
  'mark-duplicate',    // 重复打勾重复追加（破坏幂等）
  'waive-as-done',     // 豁免同时记成完成（把做不到洗成做完了）
];
if (MUT) {
  const origMissing = wr.missingStagesOf;
  wr.missingStagesOf = function mutantMissing(run, cfg) {
    const r = run || {};
    const completed = Array.isArray(r.completedStages) ? r.completedStages : [];
    const waived = (Array.isArray(r.waivedStages) ? r.waivedStages : []).map((w) => w && w.stage);
    const required = (cfg && Array.isArray(cfg.requiredStages)) ? cfg.requiredStages : [];
    if (MUT === 'drop-missing') return [];
    if (MUT === 'count-waived') return required.filter((s) => !completed.includes(s));
    if (MUT === 'ignore-completed') return required.filter((s) => !waived.includes(s));
    if (MUT === 'ignore-required') {
      const all = (cfg && Array.isArray(cfg.stages)) ? cfg.stages : required;
      return all.filter((s) => !completed.includes(s) && !waived.includes(s));
    }
    return origMissing.call(wr, run, cfg);
  };
  /**
   * 账本层的变异体**包住原函数再篡改返回值**，而不是另写一份 markStage。
   * 理由与 verdict.test.mjs 的聚合变异体同源：另写一份等于用另一套实现给这套背书，
   * 照抄再改一处才等价于"有人手滑改坏了某一处"这个真实回归形态。
   */
  const origMark = wr.markStage;
  wr.markStage = function mutantMark(run, cfg, stage, evidence) {
    const out = origMark(run, cfg, stage, evidence);
    if (MUT === 'mark-not-record') {
      return Object.assign({}, out, { completedStages: (run.completedStages || []).slice() });
    }
    if (MUT === 'mark-duplicate') {
      return Object.assign({}, out, { completedStages: (out.completedStages || []).concat(stage) });
    }
    return out;
  };
  const origWaive = wr.waiveStage;
  wr.waiveStage = function mutantWaive(run, cfg, stage, reason) {
    const out = origWaive(run, cfg, stage, reason);
    if (MUT === 'waive-as-done') {
      return Object.assign({}, out, { completedStages: (out.completedStages || []).concat(stage) });
    }
    return out;
  };
  console.log(`[变异] DOUYA_MUTATE_STAGE = ${MUT}`);
}

const LINE = '─'.repeat(76);
let asserted = 0;
let failed = 0;
function check(name, ok, detail) {
  asserted++;
  if (!ok) failed++;
  console.log(`  ${ok ? '·' : '✗'} ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

const CFG2 = {
  workflowId: 'probe-stage', version: 1,
  stages: ['draft', 'deliver'],
  requiredStages: ['draft', 'deliver'],
  // 一条恒通过的验收项：让"缺阶段"成为结论里**唯一**的阻断源。
  // 没有它，空契约会先产出 acceptance_contract_checks 的 config-error，
  // 于是 PARTIAL 有了第二种解释，断言就分不清到底是谁压的。
  requiredChecks: [{ id: 'ok_check', severity: 'must', run: () => true }],
};
const runOf = (completed, waived) => ({ completedStages: completed, waivedStages: waived || [] });
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const FRESH = () => ({ completedStages: [], waivedStages: [], openIssues: [], stage: 'draft' });

console.log(LINE);
console.log('D. 账本写入（markStage / waiveStage：谁往 completedStages 里写）');
console.log(LINE);

{
  const r0 = FRESH();
  const r1 = wr.markStage(r0, CFG2, 'draft', '产物已落盘');
  check('markStage 打勾后 completedStages 含该阶段', r1.completedStages.includes('draft'),
    JSON.stringify(r1.completedStages));
  check('markStage 不改动入参（纯函数，返回新对象）', r0.completedStages.length === 0,
    JSON.stringify(r0.completedStages));
  const r2 = wr.markStage(r1, CFG2, 'draft', '再打一次');
  check('重复打勾幂等（不重复追加）', r2.completedStages.length === 1, JSON.stringify(r2.completedStages));
}
{
  /**
   * ★ 本文件最重要的一条断言。
   *
   * 2026-12-14 实测：把 `waiveStage` 改成**同时**写 `completedStages`
   * （即"豁免 = 做完了"），`npm test` / 本文件 / `gate:mutation` 三道全部 exit=0。
   * 这个方向的失败没有任何可见征兆 —— 报告里只会显示"全部完成"。
   *
   * 语义上两者必须互斥：豁免 = "环境不允许 / 没有可执行动作"，完成 = "这件事做了、证据在这"。
   * 混在一起，"9 个阶段里 7 个真做了、2 个被豁免"这个事实就永久丢失
   * （waiveStage 的头注里写了这句话，这条断言就是它的机器可读形态）。
   */
  const cfgW = Object.assign({}, CFG2, { waivableStages: ['deliver'] });
  const r = wr.waiveStage(runOf(['draft']), cfgW, 'deliver', '本机无导出能力');
  check('waiveStage 写进 waivedStages 且带原因',
    (r.waivedStages || []).length === 1 && r.waivedStages[0].stage === 'deliver'
    && r.waivedStages[0].reason === '本机无导出能力', JSON.stringify(r.waivedStages));
  check('★ waiveStage 绝不写 completedStages（豁免 ≠ 完成；写进去就是"把做不到洗成做完了"）',
    !r.completedStages.includes('deliver'), JSON.stringify(r.completedStages));
}
{
  check('markStage 没有证据 ⇒ 抛错（不许无凭据打勾）',
    throws(() => wr.markStage(FRESH(), CFG2, 'draft', '  ')));
  check('waiveStage 白名单外的阶段 ⇒ 抛错（build/validate 这类不许豁免）',
    throws(() => wr.waiveStage(runOf(['draft']), CFG2, 'deliver', '想跳过')));
  const cfgW = Object.assign({}, CFG2, { waivableStages: ['deliver'] });
  check('waiveStage 没有理由 ⇒ 抛错（不许静默跳过）',
    throws(() => wr.waiveStage(runOf(['draft']), cfgW, 'deliver', '')));
  check('markStage 跳步（draft 还没做就标 deliver）⇒ 抛错',
    throws(() => wr.markStage(FRESH(), CFG2, 'deliver', '证据')));
}
{
  // 端到端第一组：**真实账本**（不是手写的 completedStages）喂给 evaluate。
  // A/B 两组用的是手写 run，这一组补的是"advance 出来的账真的能推出 COMPLETE"。
  //
  // ★ 打勾过程用 try/catch 包住：账本被改坏时 markStage 会抛「不允许跳步」
  //   （第一下没记，第二下就成了跳步）。不包的话整个测试崩在这里、没有断言汇总行，
  //   而 `gate:mutation` 明确把"跑崩了"判为**不算抓到**（崩溃可能是环境问题，
  //   不能等价于"断言守住了"）。崩溃要变成一条指名道姓的失败断言才算数。
  let run = FRESH();
  let markErr = '';
  try {
    run = wr.markStage(run, CFG2, 'draft', '大纲已落盘');
    run = wr.markStage(run, CFG2, 'deliver', '成稿已落盘');
  } catch (e) { markErr = String((e && e.message) || e); }
  const r = markErr ? null : wr.evaluate(run, CFG2, {});
  check('真实账本：两个阶段都打勾 ⇒ COMPLETE', !!r && r.verdict === 'COMPLETE',
    markErr ? '打勾过程抛错：' + markErr : `实际 ${r.verdict}`);
}
{
  /**
   * 端到端第二组：豁免占位。
   * 三阶段里中间那个被豁免，前后两个真做 —— 结论必须是 COMPLETE（豁免不是缺失），
   * 且 waivedStages 里留着"为什么没做"。这一组同时守住两个方向：
   * 把豁免当缺失（waive→COMPLETE 会红）与把豁免当完成（上面 ★ 那条会红）。
   */
  const cfg3 = {
    workflowId: 'probe-stage3', version: 1,
    stages: ['a', 'b', 'c'], requiredStages: ['a', 'b', 'c'], waivableStages: ['b'],
    requiredChecks: [{ id: 'ok_check', severity: 'must', run: () => true }],
  };
  let run = { completedStages: [], waivedStages: [], openIssues: [], stage: 'a' };
  let stepErr = '';
  try {
    run = wr.markStage(run, cfg3, 'a', '证据 a');
    run = wr.waiveStage(run, cfg3, 'b', '本机缺能力');
    run = wr.markStage(run, cfg3, 'c', '证据 c');
  } catch (e) { stepErr = String((e && e.message) || e); }
  const r = stepErr ? null : wr.evaluate(run, cfg3, {});
  check('真实账本：中间阶段豁免 + 前后完成 ⇒ COMPLETE（豁免占位，不算缺）',
    !!r && r.verdict === 'COMPLETE',
    stepErr ? '推进过程抛错：' + stepErr : `实际 ${r.verdict} missing=${JSON.stringify(r.missingStages)}`);
  check('真实账本：豁免记录保留在结论里（"7 个真做 + 2 个豁免"这个事实不许丢）',
    !!r && (r.waivedStages || []).some((w) => w.stage === 'b'), JSON.stringify(r && r.waivedStages));
  check('真实账本：豁免阶段没有混进 completedStages',
    !run.completedStages.includes('b'), JSON.stringify(run.completedStages));
}

console.log(LINE);
console.log('A. missingStagesOf（纯函数：缺哪些阶段）');
console.log(LINE);

{
  const got = wr.missingStagesOf(runOf(['draft', 'deliver']), CFG2);
  check('两个必需阶段都完成 ⇒ []', Array.isArray(got) && got.length === 0, `实际 ${JSON.stringify(got)}`);
}
{
  const got = wr.missingStagesOf(runOf(['draft']), CFG2);
  check('缺 deliver ⇒ ["deliver"]',
    Array.isArray(got) && got.length === 1 && got[0] === 'deliver', `实际 ${JSON.stringify(got)}`);
}
{
  // 中间缺口：completed=['a','c'] 缺 b。
  // 一个"只看前缀"或"只看最后一个"的实现会返回 []，这条专抓它。
  const cfg3 = Object.assign({}, CFG2, { stages: ['a', 'b', 'c'], requiredStages: ['a', 'b', 'c'] });
  const got = wr.missingStagesOf(runOf(['a', 'c']), cfg3);
  check('中间缺口（a、c 完成，b 没做）⇒ ["b"]（顺序无关，缺口就是缺口）',
    Array.isArray(got) && got.length === 1 && got[0] === 'b', `实际 ${JSON.stringify(got)}`);
}
{
  // 豁免 = 「环境不允许 / 没有可执行动作」，不是「没做完」。
  // 算成缺阶段 ⇒ 本机没渲染器这个正常情况会把结论永久压成 PARTIAL。
  const got = wr.missingStagesOf(runOf(['draft'], [{ stage: 'deliver', reason: '本机无导出能力' }]), CFG2);
  check('被豁免的阶段不算缺 ⇒ []（豁免 ≠ 没做完）',
    Array.isArray(got) && got.length === 0, `实际 ${JSON.stringify(got)}`);
}
{
  // 通用任务没有阶段机。「没有 requiredStages」不等于「所有阶段都缺」。
  const got = wr.missingStagesOf(runOf([]), { requiredChecks: [] });
  check('契约没有 requiredStages（无阶段机）⇒ []（不许把"没有阶段"读成"全部都缺"）',
    Array.isArray(got) && got.length === 0, `实际 ${JSON.stringify(got)}`);
}
{
  // stages（工作流声明的全部阶段）与 requiredStages（本案必需）是两个字段，
  // 语义不同：**只有必需阶段才可能"缺"**，可选阶段没做不算缺。
  // 这条是 2026-12-14 补的：上面几条的 stages 与 requiredStages 恰好相同，
  // 于是"不看 requiredStages、把全部 stages 当必需"这种改坏方式一条都没响
  // （DOUYA_MUTATE_STAGE=ignore-required 实测 exit=0）。pptx-v1 目前两者全等，
  // 所以这个差别在真实链路上还没显形 —— 正因为没显形，才必须在这里钉住。
  const cfgOpt = Object.assign({}, CFG2, {
    stages: ['draft', 'deliver', 'publish'],
    requiredStages: ['draft', 'deliver'],
  });
  const got = wr.missingStagesOf(runOf(['draft']), cfgOpt);
  check('可选阶段（publish）没做不算"缺" ⇒ 只报必需的 deliver',
    Array.isArray(got) && got.length === 1 && got[0] === 'deliver', `实际 ${JSON.stringify(got)}`);
}
{
  // 反假绿：没有 run = 一个阶段都没做过，不是"都做完了"。
  // evaluate(null, cfg) 会走到这里（runNow = {}），所以这条同时守真实链路。
  const a = wr.missingStagesOf(null, CFG2);
  const b = wr.missingStagesOf({}, CFG2);
  check('run 为 null ⇒ 全部必需阶段都缺（没有状态 ≠ 状态良好）',
    Array.isArray(a) && a.length === 2, `实际 ${JSON.stringify(a)}`);
  check('run 为空对象 ⇒ 同上',
    Array.isArray(b) && b.length === 2, `实际 ${JSON.stringify(b)}`);
}

console.log(LINE);
console.log('B. evaluate（真实链路：缺阶段真的压住了结论）');
console.log(LINE);

const ev = (run) => wr.evaluate(run, CFG2, {});

{
  // 正控。没有这条，下面"缺 deliver ⇒ PARTIAL"可能只是因为这个最小契约恒 PARTIAL，
  // 而不是因为缺阶段 —— 那类断言看着对，其实什么都没验。
  const r = ev(runOf(['draft', 'deliver']));
  check('正控：两阶段都完成 + 唯一判据通过 ⇒ COMPLETE（这套最小契约本身不是恒 PARTIAL）',
    r.verdict === 'COMPLETE', `实际 ${r.verdict}`);
  check('正控：missingStages 为空', (r.missingStages || []).length === 0, JSON.stringify(r.missingStages));
}
{
  const r = ev(runOf(['draft']));
  check('缺 deliver ⇒ PARTIAL', r.verdict === 'PARTIAL', `实际 ${r.verdict}`);
  check('缺 deliver ⇒ 结论里带着这个阶段名',
    (r.missingStages || []).length === 1 && r.missingStages[0] === 'deliver',
    JSON.stringify(r.missingStages));
  // 关键：证明 PARTIAL 的唯一原因是缺阶段，不是判据挂了 / 契约错了。
  const otherBlockers = (r.failedChecks || []).length + (r.unverifiedChecks || []).length
    + (r.configErrors || []).length;
  check('且那一条判据确实通过、无其他阻断源（把"因为缺阶段"和"因为判据挂了"分开）',
    otherBlockers === 0 && (r.results || []).some((x) => x.id === 'ok_check' && x.outcome === 'pass'),
    `failed=${(r.failedChecks || []).length} unverified=${(r.unverifiedChecks || []).length}`
    + ` configErr=${(r.configErrors || []).length} results=${JSON.stringify((r.results || []).map((x) => x.id + ':' + x.outcome))}`);
}
{
  const r = ev(runOf(['draft'], [{ stage: 'deliver', reason: '本机无导出能力' }]));
  check('deliver 被豁免 ⇒ COMPLETE（豁免不许把结论压下去）', r.verdict === 'COMPLETE', `实际 ${r.verdict}`);
  check('被豁免 ⇒ missingStages 为空', (r.missingStages || []).length === 0, JSON.stringify(r.missingStages));
}
{
  const r = ev({});
  check('run 为空对象 ⇒ PARTIAL（一个阶段都没做过不许判完成）', r.verdict === 'PARTIAL', `实际 ${r.verdict}`);
  check('run 为空对象 ⇒ 两个必需阶段都列在 missingStages 里',
    (r.missingStages || []).length === 2, JSON.stringify(r.missingStages));
}
{
  // 接线一致性：evaluate 报出来的缺阶段，必须与直接算的一致。
  // 守的是"evaluate 内部另算一套"或"传错了参数"（例如把 cfg 传成 run）。
  const run = runOf(['draft']);
  const direct = wr.missingStagesOf(run, CFG2);
  const r = ev(run);
  check('evaluate 返回的 missingStages 与 missingStagesOf 直接算的完全一致（没有第二套实现）',
    JSON.stringify(r.missingStages) === JSON.stringify(direct),
    `evaluate=${JSON.stringify(r.missingStages)} direct=${JSON.stringify(direct)}`);
}

console.log(LINE);
console.log('C. 用户能不能看到原因（verdictReason 为空时的补偿路径）');
console.log(LINE);

{
  const r = ev(runOf(['draft']));
  const s = wr.summarize(r);
  check('缺阶段型 PARTIAL：summarize 里必须点名缺了哪个阶段（否则用户只看到一个"未通过"）',
    /缺少阶段/.test(s) && /deliver/.test(s), JSON.stringify(s));
  check('缺阶段型 PARTIAL：verdictReason 为空是刻意的（原因由 missingStages 承载，不重复写两遍）',
    String(r.verdictReason || '') === '',
    `实际 verdictReason=${JSON.stringify(r.verdictReason)}`);
  // 上面两条合起来钉住一件事：**"空"是设计，不是漏写**。
  // 如果哪天有人把 missingStages 从 summarize 里删掉，第一条会红；
  // 如果有人给 verdictReason 补一句重复的话，第二条会红 —— 两种都不许悄悄发生。
}

console.log(LINE);
console.log(`阶段断言 ${asserted} 条，失败 ${failed} 条`);
if (failed) process.exit(1);
