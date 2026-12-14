/**
 * 摘录：判据在生产代码里的调用点
 * 来源：src/main/backend.js 的 runStandaloneAcceptance（本仓库 src/ 里全文可读）
 *
 * 为什么单独摘出来：这套判据最常见的误读是"只在测试里跑"。摘出来是为了让读者
 * 三十秒内看到它在真实链路上的接法 —— 不必先读完 16 502 行主进程。
 * 定位方式给函数名而不是行号：行号会漂，函数名不会。
 * 这段是它在真实链路上的接法 —— 三个决定都在这里：
 *   ① 与控制器路径结构性互斥（`if (wfCtl) return null`），不允许同一轮出现两份裁决；
 *   ② 没有可执行验收项就不产出裁决（空契约不算合格机器，也不许猜一份）；
 *   ③ **判据自己抛异常时记 UNVERIFIED，不许当成通过** —— 裁决缺失本身就是缺口。
 *
 * 第 ③ 条是这份代码最少见的地方：大多数实现会在 catch 里 `return null` 然后上游
 * 把 null 当"没有异议"放过去。这里的 null 会连带一条 trace，让"没判"留下痕迹。
 */

const runStandaloneAcceptance = (ctx) => {
  if (wfCtl) return null;                    // full 工作流：走控制器，绝不双判
  const entry = (wfSel && wfSel.entry) ? wfSel.entry : null;
  if (!entry) return null;                   // 选择失败 ⇒ 没有契约可依（不猜一份）
  const checks = Array.isArray(entry.requiredChecks) ? entry.requiredChecks : [];
  if (!checks.length) return null;           // 没有可执行验收项 ⇒ 不产出裁决
  let ev = null;
  try {
    ev = workflowRunner.evaluateStandalone(entry, ctx);
  } catch (e) {
    // 判据自己崩了**不许**当成"通过"：如实记成"未核验"。裁决缺失本身就是缺口。
    try {
      taskTrace.record(taskId, 'acceptance/end', {
        workflowId: String(entry.workflowId || ''),
        verdict: 'UNVERIFIED',
        error: String((e && e.message) || e),
        why: 'evaluateStandalone 抛异常 ⇒ 本次验收未核验（不许当成通过）',
        statePersisted: false,
      });
    } catch { /* 旁路 */ }
    return null;
  }
  return ev;
};
