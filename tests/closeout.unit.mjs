// 收尾判定的单测：跑真实 trace，不造假数据。
// 判据只有一条不能破：**不许把「还在跑」说成「已经死了」**，也不许把「断了」说成「跑完了」。
import taskTrace from '../patches/taskTrace.js';

const DATA = 'C:/Users/kjmm-26050601/AppData/Roaming/douya-claw';
taskTrace.init({ dataDir: DATA });

let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (detail ? '  ' + detail : '')); }
  else { fail++; console.log('  ✗ ' + name + '  ' + detail); }
};

console.log('=== 1) 僵尸任务：有 279 事件、无 terminal/task_end ===');
const z = taskTrace.replay('teethstrict-d33fac2d', { isAlive: () => false });
check('closeout=abandoned', z.meta.closeout && z.meta.closeout.state === 'abandoned', JSON.stringify(z.meta.closeout && z.meta.closeout.label));
check('summary.closeout 同步', z.summary.closeout === 'abandoned', String(z.summary.closeout));
check('clue 里有 high/no-closeout', z.clues.some((c) => c.type === 'no-closeout' && c.level === 'high'), 'clues=' + z.clues.map((c) => c.type).join(','));
check('该 clue 排在最前', z.clues[0] && z.clues[0].type === 'no-closeout', z.clues[0] && z.clues[0].type);
check('提示里说清了"文件不保证完整"', /不保证完整/.test(z.meta.closeout.hint), '');
check('仍然保留原来的 no-response 线索', z.clues.some((c) => c.type === 'no-response'), '');

console.log('=== 2) 正常收尾：有 task_end 的任务 ===');
const f = taskTrace.replay('task_mxhhp970_lo0clf', { isAlive: () => false });
check('closeout=finished', f.meta.closeout && f.meta.closeout.state === 'finished', JSON.stringify(f.meta.closeout && f.meta.closeout.label));
check('不再报 no-closeout', !f.clues.some((c) => c.type === 'no-closeout'), '');

console.log('=== 3) 关键反例：同一个僵尸 trace，但运行表说它还活着 ===');
const r = taskTrace.replay('teethstrict-d33fac2d', { isAlive: () => true });
check('closeout=running（不许说死）', r.meta.closeout && r.meta.closeout.state === 'running', JSON.stringify(r.meta.closeout && r.meta.closeout.state));
check('提示是"快照，不是最终结果"', /快照/.test(r.meta.closeout.hint), '');
check('clue 是 mid 级仍在线', r.clues.some((c) => c.type === 'still-running' && c.level === 'mid'), '');
check('没有 high/no-closeout', !r.clues.some((c) => c.type === 'no-closeout'), '');

console.log('=== 4) 拿不到运行表（CLI 直调）：按闲置时长兜底 ===');
const now = Date.now();
const u1 = taskTrace.replay('teethstrict-d33fac2d', { nowMs: 1796804231806 + 30 * 1000 }); // 末事件后 30s
check('闲置 30s ⇒ unknown，不敢断言', u1.meta.closeout.state === 'unknown', u1.meta.closeout.state);
const u2 = taskTrace.replay('teethstrict-d33fac2d', { nowMs: 1796804231806 + 10 * 60 * 1000 }); // 末事件后 10min
check('闲置 10min ⇒ abandoned', u2.meta.closeout.state === 'abandoned', u2.meta.closeout.state);
check('unknown 也有 mid 线索', u1.clues.some((c) => c.type === 'no-closeout-unknown'), '');

console.log('=== 5) 文本回放：不再打印光秃秃的「终态：-」 ===');
const txt = taskTrace.replayText(z);
check('含"中途退出"字样', /中途退出/.test(txt), '');
check('不含"终态：- "', !/终态：-\s/.test(txt), '');
check('有 ⚠ 前置警告行', /⚠/.test(txt), '');
const txtOk = taskTrace.replayText(f);
check('正常任务不出现 ⚠ 警告', !/⚠/.test(txtOk), '');

console.log('=== 6) isAlive 抛异常时不许把整次回放搞挂 ===');
let t6 = null;
try { t6 = taskTrace.replay('teethstrict-d33fac2d', { isAlive: () => { throw new Error('boom'); } }); }
catch (e) { t6 = { err: e.message }; }
check('不抛异常', t6 && !t6.err, t6 && t6.err || '');
check('退化成时间兜底（此处应是 abandoned）', t6 && t6.meta && t6.meta.closeout && ['unknown', 'abandoned'].includes(t6.meta.closeout.state), t6 && t6.meta && t6.meta.closeout && t6.meta.closeout.state);

console.log('\n结果: ' + pass + '/' + (pass + fail) + ' 通过');
process.exit(fail ? 1 : 0);
