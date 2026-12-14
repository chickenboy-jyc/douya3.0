#!/usr/bin/env node
/**
 * 控制器层的守门人：**游标怎么推进 → 问题怎么计数 → 恢复从哪继续**。
 *
 * 三层关系（与已有测试文件的分工）：
 *   tests/stage-machine.test.mjs  账本**怎么被写**（markStage/waiveStage）+ 缺哪些阶段 + 结论
 *   tests/verdict.test.mjs        五态计数**怎么拼结论**
 *   本文件                        ★ 装配层：游标/修复计数/恢复方案 ——
 *                                「按什么顺序、在什么条件下调用前面那些零件」
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要这个文件（`docs/known-gaps.md` #15）：
 *
 *   上一轮补完账本与结论之后，剩下的风险形态是「零件都对、装配错了」。
 *   证据：`tests/` 里原本只有 `workspace-scan.test.mjs` 引了 `backend.js`，
 *   且只用它一个导出函数；`advanceCursor` / `recordIssue` / `closeIssue` /
 *   `planRecovery` 这四个**已导出的纯函数**在测试里一次都没被调用过。
 *
 *   我在 #15 里写过「补它要真文件系统、真 zip、状态落盘，会破坏零依赖几秒跑完」。
 *   这句话**说错了一半**：`planRecovery` 的签名本身就吃一组注入了回调的 `ev`
 *   （`exists` / `sizeOf` / `inspect` / `verify`…），也就是说它**天生可测**，
 *   根本不需要真磁盘。真正需要真文件系统的是 `backend.js` 那层编排（见文件末尾）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 本文件守的三件事，每一件都有真机事故支撑：
 *
 *   ① 游标单调不减（A 组）。旧实现 markStage 无条件 `stage = stage`，导致**每一次跨请求续跑**
 *      都把游标拉回 asset_inventory/build。实测后果：snapshot 一边写「已完成 …>build」
 *      一边写「下一步动作：build」，模型据此重跑了 ppt-generate（5 对 A/B 里 pair1/pair5 各 1 次）。
 *      这是"账本自己前后矛盾"这一类最贵的 bug，因为它不报错，只是让模型多干一遍活。
 *
 *   ② 修复计数到点必须换策略（B 组）。`maxAttemptsPerIssue: 3` 的真实语义是
 *      **第 4 次记录时才 needsStrategyChange**（首次记为 0 次尝试）。这个「差一」是注释里
 *      最容易写错的地方，也是"同一问题连续几轮没改善仍在原地打转"的唯一机器信号。
 *
 *   ③ 恢复方案不许信账本、只信证据（C 组）。账本说做完了、磁盘上产物读不到 ⇒
 *      必须把后面的阶段作废退回，而不是顺着账本判完成。这条与聚合/阶段两层同源：
 *      **没有证据不等于证据良好。**
 *
 * 变异钩子：`DOUYA_MUTATE_CTRL=<kind>`，由 `gates/mutation.mjs` 第四类变异驱动。
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wr = require(path.join(ROOT, 'src/main/workflowRunner.js'));

const MUT = process.env.DOUYA_MUTATE_CTRL || '';
const MUT_KINDS = [
  // ── 游标（advanceCursor）──
  'cursor-back',        // 游标不再取 max（重标早期阶段会把游标拖回去 —— 真机事故原形）
  'cursor-ignore-waived', // 游标只算 completed，漏算已豁免阶段
  // ── 修复计数（recordIssue）──
  'attempt-off-by-one', // needsStrategyChange 判断阈值差一
  'issue-no-cap',       // 不截断 openIssues（无限增长）
  // ── 恢复方案（planRecovery）──
  'recovery-trust-ledger', // 不信证据、直接信账本（账本说做完就算做完）
];
if (MUT) {
  /**
   * 变异体**包住原函数再篡改返回值**，不另写一份实现。
   * 理由同 verdict.test.mjs 的聚合变异体：另写一份等于用另一套实现给这套背书，
   * 照抄再改一处才等价于"有人手滑改坏了某一处"这个真实回归形态。
   */
  const origAdvance = wr.advanceCursor;
  wr.advanceCursor = function mutantAdvance(run, cfg, stage) {
    const out = origAdvance(run, cfg, stage);
    if (MUT === 'cursor-back') {
      // 事故原形：无条件把游标设成本次标记的阶段（不取 max）
      const idx = Math.max(0, cfg.stages.indexOf(stage));
      return Object.assign({}, out, {
        stage: cfg.stages[idx],
        nextAction: cfg.stages[Math.min(idx + 1, cfg.stages.length - 1)],
        cursorIdx: idx,
      });
    }
    if (MUT === 'cursor-ignore-waived') {
      // 漏算豁免：只在 completed 里算"做到哪儿了"
      const stages = cfg.stages;
      const stageIdx = (run && run.stage) ? stages.indexOf(String(run.stage)) : -1;
      const doneIdx = (run && Array.isArray(run.completedStages) ? run.completedStages : [])
        .map((s) => stages.indexOf(s)).filter((i) => i >= 0);
      const curIdx = Math.max(stageIdx, doneIdx.length ? Math.max(...doneIdx) : -1);
      const idx = stages.indexOf(stage);
      const cursorIdx = Math.max(curIdx, idx);
      const safe = Math.min(Math.max(cursorIdx, 0), stages.length - 1);
      return Object.assign({}, out, {
        stage: stages[safe],
        nextAction: stages[Math.min(safe + 1, stages.length - 1)],
        cursorIdx: safe,
        curIdx,
      });
    }
    return out;
  };

  const origRecord = wr.recordIssue;
  wr.recordIssue = function mutantRecord(run, cfg, issue) {
    const out = origRecord(run, cfg, issue);
    if (MUT === 'attempt-off-by-one') {
      // 阈值差一：把 >= 改成 >（第 5 次才换策略，晚一轮）
      const list = (out.openIssues || []).map((x) => {
        if (!x || x.issue_id !== issue.issue_id) return x;
        const maxA = (cfg.repairPolicy && cfg.repairPolicy.maxAttemptsPerIssue) || 3;
        return Object.assign({}, x, { needsStrategyChange: x.repair_attempts > maxA });
      });
      return Object.assign({}, out, { openIssues: list });
    }
    if (MUT === 'issue-no-cap') {
      // 不截断：把被截掉的历史强行留下（用入参拼回去，模拟"cap 那行被删"）
      const before = Array.isArray(run.openIssues) ? run.openIssues : [];
      const merged = before.concat((out.openIssues || []).filter((x) => !before.some((b) => b.issue_id === x.issue_id)));
      return Object.assign({}, out, { openIssues: merged });
    }
    return out;
  };

  const origPlan = wr.planRecovery;
  wr.planRecovery = function mutantPlan(run, cfg, ev) {
    const out = origPlan(run, cfg, ev);
    if (MUT === 'recovery-trust-ledger') {
      // 事故原形：账本说做完了就认为做完了（不回头看证据是否成立）
      const stages = (cfg && Array.isArray(cfg.stages)) ? cfg.stages : [];
      const done = new Set((run && Array.isArray(run.completedStages) ? run.completedStages : []).filter((s) => stages.includes(s)));
      const completed = stages.filter((s) => done.has(s));
      const gap = completed.length;
      return Object.assign({}, out, {
        gap,
        resumeStage: gap < stages.length ? stages[gap] : 'conclude',
        completedStages: completed,
        invalidated: [],
      });
    }
    return out;
  };
  console.log(`[变异] DOUYA_MUTATE_CTRL = ${MUT}`);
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
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

/* ═══════════════════════════════════════════════════════════════════════════
 * A. 游标单调不减（advanceCursor）
 * ═══════════════════════════════════════════════════════════════════════════ */
const CFG5 = {
  workflowId: 'cursor-probe', version: 1,
  stages: ['brief', 'outline', 'asset_inventory', 'build', 'render', 'deliver'],
  requiredStages: ['brief', 'outline', 'asset_inventory', 'build', 'render', 'deliver'],
};
const RUN_MID = {
  stage: 'build',
  completedStages: ['brief', 'outline', 'asset_inventory', 'build'],
  waivedStages: [],
  openIssues: [],
};

console.log(LINE);
console.log('A. 游标单调不减（重标早期阶段不许把游标拖回去 —— 真机重跑事故的回归）');
console.log(LINE);

{
  // 正控：标下一步，游标真的前进
  const fwd = wr.advanceCursor(RUN_MID, CFG5, 'render');
  check('标「下一步」⇒ 游标前进到该阶段', fwd.stage === 'render' && fwd.cursorIdx === 4,
    JSON.stringify(fwd));
  check('标「下一步」⇒ movedForward 为 true', fwd.movedForward === true, JSON.stringify(fwd));
  check('游标的 stage 与 nextAction 由同一下标派生（永远不矛盾）',
    CFG5.stages.indexOf(fwd.nextAction) === fwd.cursorIdx + 1, JSON.stringify(fwd));
}
{
  // ★ 核心回归：重标更早的每个阶段，游标必须原地不动
  const early = ['brief', 'outline', 'asset_inventory'];
  let allHeld = true;
  const readings = [];
  for (const s of early) {
    const r = wr.advanceCursor(RUN_MID, CFG5, s);
    readings.push(`${s} => ${r.stage}/${r.nextAction}`);
    if (r.stage !== 'build' || r.nextAction !== 'render' || r.movedForward !== false) allHeld = false;
  }
  check('重标 brief / outline / asset_inventory ⇒ 游标一律停在 build，nextAction 仍是 render',
    allHeld, readings.join(' | '));
  check('重标已完成的当前阶段 ⇒ movedForward 为 false（不是"又前进了一次"）',
    wr.advanceCursor(RUN_MID, CFG5, 'build').movedForward === false);
}
{
  // ★ 豁免必须计入游标基准：render 被豁免后，标 deliver 不能被当成跳步
  const waivedRun = {
    stage: 'build',
    completedStages: ['brief', 'outline', 'asset_inventory', 'build'],
    waivedStages: [{ stage: 'render', reason: '本机无渲染器' }],
  };
  const r = wr.advanceCursor(waivedRun, CFG5, 'deliver');
  check('豁免 render 之后标 deliver ⇒ 游标算到 deliver（豁免占位，不算跳步）',
    r.stage === 'deliver' && r.cursorIdx === 5, JSON.stringify(r));

  /**
   * ★★ 上面那条测的是"允许前进"，**测不出"豁免计入游标"**——
   *    deliver 的下标(5)本来就大于游标，豁不豁免都会前进到 5。
   *    第一版就漏在这里：`cursor-ignore-waived` 变异体跑完 41 条全绿。
   *    要真的钉住"只看 completed 会漏算豁免"，必须让**本次标记不越过游标**，
   *    这样游标的位置就完全由"豁免算不算"决定。
   */
  const held = wr.advanceCursor(waivedRun, CFG5, 'build');
  check('★ 豁免 render 后重标 build ⇒ 游标停在 render（只看 completed 会退回 build）',
    held.stage === 'render' && held.nextAction === 'deliver' && held.cursorIdx === 4,
    JSON.stringify(held));

  const held2 = wr.advanceCursor({
    stage: 'outline',
    completedStages: ['brief', 'outline'],
    waivedStages: [{ stage: 'asset_inventory', reason: '无素材' }],
  }, CFG5, 'outline');
  check('★ completed 比豁免短时，游标仍停在豁免阶段（豁免是"位置过去了"，不是"什么都没发生"）',
    held2.stage === 'asset_inventory' && held2.cursorIdx === 2, JSON.stringify(held2));
}
{
  // 空 run：第一个阶段
  const r0 = wr.advanceCursor({}, CFG5, 'brief');
  check('空 run 标第一个阶段 ⇒ 游标为 0，curIdx 为 -1', r0.stage === 'brief' && r0.curIdx === -1,
    JSON.stringify(r0));
  check('空 run 时 movedForward 为 true（从"什么都没做"前进）', r0.movedForward === true);
}
{
  /**
   * 表征：`advanceCursor` 对**未知阶段**是静默回落，而 `markStage` 对同一输入**抛错**。
   * 两处口径不一致（口径问题记在 known-gaps #18，不在这里替产品定夺）。
   * 钉住现状的意义：将来若有人把 advanceCursor 改成抛错，这条会红，逼他去看有没有调用方
   * 依赖"静默回落"这个行为。
   */
  const unknown = wr.advanceCursor({}, CFG5, 'not_a_stage');
  check('表征：advanceCursor 未知阶段不抛错，静默回到第一段（与 markStage 抛错口径不同）',
    unknown.stage === 'brief' && unknown.movedForward === false, JSON.stringify(unknown));
  check('markStage 同一输入抛错（两处口径确实不同，不是我看错）',
    throws(() => wr.markStage({ completedStages: [], waivedStages: [], stage: 'brief' }, CFG5, 'not_a_stage', 'e')));
}

/* ═══════════════════════════════════════════════════════════════════════════
 * B. 修复计数（recordIssue / closeIssue）
 * ═══════════════════════════════════════════════════════════════════════════ */
const CFG_R = {
  stages: ['a', 'b', 'c'],
  requiredStages: ['a', 'b', 'c'],
  repairPolicy: { maxAttemptsPerIssue: 3, maxOpenIssuesBeforeStop: 5 },
};

console.log(LINE);
console.log('B. 修复计数（同一问题连续几轮没改善，机器必须给出换策略信号）');
console.log(LINE);

{
  let r = { openIssues: [] };
  const seq = [];
  for (let i = 1; i <= 5; i += 1) {
    r = wr.recordIssue(r, CFG_R, { issue_id: 'x', evidence: { n: i } });
    const it = r.openIssues.find((z) => z.issue_id === 'x');
    seq.push(`${i}:${it.repair_attempts}/${it.needsStrategyChange === true}`);
  }
  check('首次记录 repair_attempts 为 0（首次是"报告"，不是"重试"）',
    r.openIssues[0].repair_attempts === 4, seq.join(' '));
  const it4 = { attempt: 4 };
  // 精确断言阈值：maxAttempts=3 时，第 4 次记录才 needsStrategyChange
  let r2 = { openIssues: [] };
  const flags = [];
  for (let i = 1; i <= 4; i += 1) {
    r2 = wr.recordIssue(r2, CFG_R, { issue_id: 'y' });
    flags.push(r2.openIssues[0].needsStrategyChange === true);
  }
  check('maxAttemptsPerIssue=3 ⇒ 第 1/2/3 次不换策略，第 4 次才换（阈值差一陷阱在此）',
    flags.join(',') === 'false,false,false,true', `实际 ${flags.join(',')}（条数 ${it4.attempt}）`);
}
{
  const first = wr.recordIssue({ openIssues: [] }, CFG_R, { issue_id: 'z', stage: 'b', failure: 'f', evidence: { k: 1 } });
  const it = first.openIssues[0];
  check('首次记录的字段齐全（issue_id/stage/failure/status=open）',
    it.issue_id === 'z' && it.stage === 'b' && it.failure === 'f' && it.status === 'open', JSON.stringify(it));
  check('首次记录 needsStrategyChange 不是 true（不许一报就喊换策略）', it.needsStrategyChange !== true,
    JSON.stringify(it));
}
{
  check('没有 issue_id ⇒ 抛错（没有 id 的失败记录无法追踪修复次数）',
    throws(() => wr.recordIssue({ openIssues: [] }, CFG_R, { stage: 'a' })));
  check('issue_id 是空白串 ⇒ 同样抛错（trim 后为空不算有 id）',
    throws(() => wr.recordIssue({ openIssues: [] }, CFG_R, { issue_id: '   ' })));
}
{
  // cap 截断：记 8 条不同 issue，只保留最后 cap 条
  let many = { openIssues: [] };
  for (let i = 0; i < 8; i += 1) many = wr.recordIssue(many, CFG_R, { issue_id: `i${i}` });
  check('maxOpenIssuesBeforeStop=5 ⇒ 记 8 条只保留最后 5 条（i3..i7）',
    many.openIssues.length === 5 && many.openIssues[0].issue_id === 'i3'
      && many.openIssues[4].issue_id === 'i7',
    many.openIssues.map((x) => x.issue_id).join(','));
  /**
   * 表征：截断是 `slice(-cap)`，即丢掉**最早**的问题、保留最近的。这是有意的
   * （最近的问题最相关），但代价是"最早那条一直没解决的问题会从账上消失"。
   * 钉住现状，不在测试里替产品定夺（记 known-gaps #18）。
   */
  check('表征：被截断的是最早的（i0/i1/i2 从账上消失，不是最近的）',
    !many.openIssues.some((x) => x.issue_id === 'i0'));
}
{
  const withIssue = wr.recordIssue({ openIssues: [] }, CFG_R, { issue_id: 'q' });
  const closed = wr.closeIssue(withIssue, 'q', '复验通过：3 页与规格一致');
  const it = closed.openIssues.find((x) => x.issue_id === 'q');
  check('closeIssue 带证据 ⇒ status 变 closed 且记录 closedBy', it.status === 'closed'
    && /复验通过/.test(String(it.closedBy)), JSON.stringify(it));
  check('closeIssue 不改动入参（纯函数）',
    withIssue.openIssues[0].status === 'open', JSON.stringify(withIssue.openIssues[0]));
  check('关闭问题不带证据 ⇒ 抛错（与 markStage「没有证据不能打勾」同一纪律）',
    throws(() => wr.closeIssue(withIssue, 'q', '')));
  check('关闭空白证据 ⇒ 同样抛错',
    throws(() => wr.closeIssue(withIssue, 'q', '   ')));
  const ghost = wr.closeIssue(withIssue, 'no_such', 'e');
  check('关闭不存在的 issue ⇒ 不抛错、也不凭空造出记录（幂等安全）',
    ghost.openIssues.length === 1 && ghost.openIssues[0].status === 'open',
    JSON.stringify(ghost.openIssues));
}

/* ═══════════════════════════════════════════════════════════════════════════
 * C. 恢复方案（planRecovery）
 * ═══════════════════════════════════════════════════════════════════════════ */
console.log(LINE);
console.log('C. 恢复方案（账本说做完、证据不成立 ⇒ 必须作废退回，不许顺着账本判完成）');
console.log(LINE);

// 干净的"全部成立"契约：只有 brief / outline 两步，且都可以在纯函数层验成立
const CFG2 = { workflowId: 'pptx', version: 1, stages: ['brief', 'outline'], requiredStages: ['brief', 'outline'] };
const GOOD_RUN = () => ({
  requests: [{ textLen: 12 }],
  spec: { slideCount: 3 },
  workflowId: 'pptx',
  version: 1,
  completedStages: ['brief', 'outline'],
  waivedStages: [],
  openIssues: [],
});

{
  const r = wr.planRecovery(GOOD_RUN(), CFG2, {});
  check('正控：账本与证据都成立 ⇒ resume=conclude、gap=阶段数、changed=false',
    r.resumeStage === 'conclude' && r.gap === 2 && r.changed === false, JSON.stringify(r).slice(0, 200));
}
{
  const run = GOOD_RUN();
  run.spec = {};   // 页数规格丢了
  const r = wr.planRecovery(run, CFG2, {});
  check('页数规格丢失 ⇒ 退回 outline（outline 的账不再成立）',
    r.resumeStage === 'outline' && r.gap === 1, `resume=${r.resumeStage} gap=${r.gap}`);
  check('页数规格丢失 ⇒ completedStages 被截断成 [brief]',
    r.completedStages.join(',') === 'brief', JSON.stringify(r.completedStages));
  check('页数规格丢失 ⇒ changed=true（有东西被改了，调用方必须知道）', r.changed === true);
}
{
  const run = GOOD_RUN();
  run.version = 2;   // 验收标准变了
  const r = wr.planRecovery(run, CFG2, {});
  check('工作流版本变了 ⇒ 退回 outline（验收标准变了必须重做）',
    r.resumeStage === 'outline', `resume=${r.resumeStage}`);
  check('版本变更 ⇒ invalidated 里点名了被作废的阶段（不是静默丢弃）',
    Array.isArray(r.invalidated) && r.invalidated.includes('outline'), JSON.stringify(r.invalidated));
}
{
  const run = GOOD_RUN();
  run.workflowId = 'another-workflow';
  const r = wr.planRecovery(run, CFG2, {});
  check('换到另一个工作流 ⇒ 退回 outline（不能拿别的工作流的账继续）',
    r.resumeStage === 'outline', `resume=${r.resumeStage}`);
}
{
  // ★ 最核心的一条：账本说做完了，但产物证据读不到
  const CFG_B = {
    workflowId: 'pptx', version: 1,
    stages: ['brief', 'outline', 'build'], requiredStages: ['brief', 'outline', 'build'],
    buildStage: 'build', buildExts: ['.pptx'],
  };
  const run = Object.assign(GOOD_RUN(), { completedStages: ['brief', 'outline', 'build'], artifacts: ['/x/a.pptx'] });
  const evGone = {
    exists: () => false, sizeOf: () => 0,
    inspect: () => ({ openable: false, slideCount: 0, duplicateGroups: [] }),
  };
  const r = wr.planRecovery(run, CFG_B, evGone);
  check('★ 账本记「build 完成」但产物被删 ⇒ 退回 build，绝不顺着账本判完成',
    r.resumeStage === 'build' && r.gap === 2, `resume=${r.resumeStage} gap=${r.gap}`);
  check('★ 被作废的 build 出现在 invalidated 里（用户能看到"这一笔不算了"）',
    Array.isArray(r.invalidated) && r.invalidated.includes('build'), JSON.stringify(r.invalidated));

  const evGood = {
    exists: () => true, sizeOf: () => 10240,
    inspect: () => ({ openable: true, slideCount: 3, duplicateGroups: [] }),
  };
  const r2 = wr.planRecovery(run, CFG_B, evGood);
  check('同一份账本，产物真在且真解析通过 ⇒ resume=conclude（正控，防止"永远退回"骗过上面两条）',
    r2.resumeStage === 'conclude', `resume=${r2.resumeStage}`);
}
{
  // 前缀不变量：中间缺口后面的都要作废
  const CFG5b = { workflowId: 'w', version: 1, stages: ['brief', 'outline', 'build'], requiredStages: ['brief', 'outline', 'build'] };
  const run = { requests: [{ textLen: 5 }], completedStages: ['brief', 'build'], waivedStages: [], openIssues: [] };
  const r = wr.planRecovery(run, CFG5b, {});
  check('跳过 outline 直接做 build ⇒ 从 outline 继续（前缀不变量）',
    r.resumeStage === 'outline' && r.gap === 1, `resume=${r.resumeStage} gap=${r.gap} firstGap=${r.firstGap}`);
  check('跳过的缺口后面的 build 被作废', r.invalidated.includes('build'), JSON.stringify(r.invalidated));
}
{
  /**
   * 豁免占位：中间豁免后，后面的阶段仍算"位置过去了"。
   *
   * 用自定义阶段名（`custom_mid`）而不是 `deliver`，理由：`stageEvidence` 对 `deliver`
   * 有专门的产物判定，没有交付证据时会判不成立 ⇒ 被前缀截断排除，
   * 于是测不到"互斥"这件事，测到的是"截断"。未覆盖的阶段走 `kind:'unknown'`（维持原状、ok），
   * 才能让这段位留在前缀里，专测互斥这一条规则。
   * （第一版就是用了 `deliver`，结果断言红在截断上 —— 测试自己也需要对照，不能想当然。）
   */
  const CFG3 = {
    workflowId: 'w', version: 1,
    stages: ['brief', 'outline', 'custom_mid'], requiredStages: ['brief', 'outline', 'custom_mid'],
  };
  const run = {
    requests: [{ textLen: 5 }], spec: { slideCount: 2 }, workflowId: 'w', version: 1,
    completedStages: ['brief', 'outline', 'custom_mid'],
    // 脏数据：同一阶段既记完成又记豁免
    waivedStages: [{ stage: 'custom_mid', reason: '无交付通道' }],
    openIssues: [],
  };
  const r = wr.planRecovery(run, CFG3, {});
  check('同一阶段既在 completed 又在 waived ⇒ 只算豁免、不进 completed（互斥）',
    !r.completedStages.includes('custom_mid') && (r.waivedStages || []).some((w) => w.stage === 'custom_mid'),
    `completed=${JSON.stringify(r.completedStages)} waived=${JSON.stringify(r.waivedStages)}`);
  check('互斥成立时阶段仍在前缀里（不是靠截断把它删掉才"互斥"）',
    r.gap === 3 && r.invalidated.length === 0,
    `gap=${r.gap} invalidated=${JSON.stringify(r.invalidated)}`);
}
{
  // 被作废阶段上的 openIssue 必须标 stale（不许当"已修复"）
  const CFG_B = {
    workflowId: 'pptx', version: 1,
    stages: ['brief', 'outline', 'build'], requiredStages: ['brief', 'outline', 'build'],
    buildStage: 'build', buildExts: ['.pptx'],
  };
  const run = Object.assign(GOOD_RUN(), {
    completedStages: ['brief', 'outline', 'build'],
    artifacts: ['/x/a.pptx'],
    openIssues: [{ issue_id: 'q', stage: 'build', status: 'open' }],
  });
  const evGone = { exists: () => false, sizeOf: () => 0, inspect: () => ({ openable: false, slideCount: 0 }) };
  const r = wr.planRecovery(run, CFG_B, evGone);
  const q = r.openIssues.find((x) => x.issue_id === 'q');
  check('被作废阶段上的 openIssue 标 stale（不 close —— 恢复时并没有复验过）',
    q && q.stale === true && q.status === 'open', JSON.stringify(q));
  check('stale 的理由非空（说清为什么不能当已修复）', q && String(q.staleReason || '').length > 0,
    JSON.stringify(q));
  check('notes 里点了 issue-stale（这不是静默行为）',
    (r.notes || []).some((n) => /issue-stale/.test(n)), JSON.stringify(r.notes));
}
{
  // 空 run：从第一段开始，不算"改过账"
  const r = wr.planRecovery({}, CFG2, {});
  check('空 run ⇒ resume 为第一阶段、changed=false（没有账可改，不许说"改了"）',
    r.resumeStage === 'brief' && r.gap === 0 && r.changed === false, JSON.stringify(r).slice(0, 160));
}

/* ═══════════════════════════════════════════════════════════════════════════ */
console.log(LINE);
console.log(`控制器断言 ${asserted} 条，失败 ${failed} 条`);
if (failed) process.exit(1);
