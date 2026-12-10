// 端到端反例：任务正在跑的时候回放，必须判 running 而不是 abandoned。
// 这是本次改动最危险的失败模式 —— 修好"僵尸装完成"却新增"活人被说成死了"，
// 那只是把谎话掉了个方向。
//
// 做法：发一个真实 /api/chat（纯聊天，约 20s），趁它跑着反复回放它自己的 trace。
import fs from 'fs';
import path from 'path';

const BASE = 'http://127.0.0.1:10119';
const TRACE_DIR = 'C:/Users/kjmm-26050601/AppData/Roaming/douya-claw/traces';

const j = async (u, opt) => {
  const r = await fetch(BASE + u, opt);
  const t = await r.text();
  try { return { status: r.status, json: JSON.parse(t) }; } catch { return { status: r.status, text: t }; }
};

// 1) 记下发请求前 trace 目录里最新的 mtime，用来识别"这个请求新建的那个 trace"
const before = new Set(
  fs.readdirSync(TRACE_DIR).filter((f) => f.endsWith('.jsonl')).map((f) => f)
);
console.log('发请求前已有 trace:', before.size, '个');

// 2) 发一个会慢一点的请求（要求它思考后再答，纯聊天不调工具）
const chat = fetch(BASE + '/api/chat', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    messages: [{ role: 'user', content: '用 120 字左右介绍一下你自己，只回答，不要用任何工具。' }],
    // ⚠️ 必须带 tools（哪怕是空数组）：handleChat 第 3739 行 `if (Array.isArray(payload.tools))`
    //    才进 agent 模式，才走到 runAgentLoopInner 里的 taskTrace.begin。
    //    不带 tools ⇒ 走纯聊天旁路 ⇒ 一个 trace 都不写（我第一版就踩了这个，
    //    "没测到"被误读成"trace 功能坏了"，实际是量具问题）。
    //    渲染层真实请求带的是 tools: Ue()，所以真实用户路径永远进 agent 模式。
    tools: [],
  }),
}).then((r) => r.text()).catch((e) => 'ERR ' + e.message);

// 3) 轮询：找到本次新建的 trace，在它还没结束的时候回放
let probed = [];
let found = null;
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 500));
  const now = fs.readdirSync(TRACE_DIR).filter((f) => f.endsWith('.jsonl'));
  const fresh = now.filter((f) => !before.has(f));
  if (!fresh.length) continue;
  const f = fresh.sort((a, b) => fs.statSync(path.join(TRACE_DIR, b)).mtimeMs - fs.statSync(path.join(TRACE_DIR, a)).mtimeMs)[0];
  const tid = f.replace(/\.jsonl$/, '');
  if (!found) { found = tid; console.log('发现本次任务 trace:', tid); }
  const rp = await j('/api/trace/replay?taskId=' + encodeURIComponent(found));
  if (!rp.json || !rp.json.ok) continue;
  const co = rp.json.meta && rp.json.meta.closeout;
  const hasEnd = !!(rp.json.summary && (rp.json.summary.terminal || rp.json.summary.end));
  probed.push({ t: i * 0.5, state: co && co.state, events: rp.json.eventCount, hasEnd });
  if (hasEnd) break; // 任务收尾了，停止探测
}
const reply = await chat;

// 请求已经结束 ⇒ 任务必然已收尾。再单独回放一次，确认状态会从 running 翻成 finished。
// （第一版没有这一步，探测窗口只有 30s，而这次请求跑了 30s+，于是"任务结束后"读到的是
//   仍在运行的快照 —— 是采样窗口不够，不是判定错。差一点又把自己的量具问题当成产品缺陷。）
let finalState = null, finalHasEnd = false, finalEvents = 0;
if (found) {
  for (let i = 0; i < 20; i++) {
    const rp = await j('/api/trace/replay?taskId=' + encodeURIComponent(found));
    if (rp.json && rp.json.ok) {
      finalHasEnd = !!(rp.json.summary && (rp.json.summary.terminal || rp.json.summary.end));
      finalState = rp.json.meta && rp.json.meta.closeout && rp.json.meta.closeout.state;
      finalEvents = rp.json.eventCount;
      if (finalHasEnd) break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
console.log('\n请求结束后回放:', JSON.stringify({ state: finalState, hasEnd: finalHasEnd, events: finalEvents }));
console.log('\n=== 探测序列（每 0.5s 一次）===');
for (const p of probed) console.log(`  +${p.t.toFixed(1)}s  ${p.events} 事件  closeout=${p.state}  hasEnd=${p.hasEnd}`);

// 4) 断言
const duringRun = probed.filter((p) => !p.hasEnd);
const statesDuring = [...new Set(duringRun.map((p) => p.state))];
console.log('\n运行中观察到的状态:', JSON.stringify(statesDuring));
console.log('任务收尾后最终状态:', JSON.stringify(probed.length ? probed[probed.length - 1].state : null));

let pass = 0, fail = 0;
const check = (n, c, d) => { if (c) { pass++; console.log('  ✓ ' + n + '  ' + (d || '')); } else { fail++; console.log('  ✗ ' + n + '  ' + (d || '')); } };
console.log('\n=== 断言 ===');
check('探测到了任务运行中的时刻', duringRun.length > 0, duringRun.length + ' 个采样');
check('运行中绝不允许出现 abandoned', !statesDuring.includes('abandoned'), JSON.stringify(statesDuring));
check('运行中判定为 running', statesDuring.includes('running'), JSON.stringify(statesDuring));
check('任务结束后转为 finished', finalState === 'finished', JSON.stringify({ state: finalState, hasEnd: finalHasEnd, events: finalEvents }));
check('/api/chat 正常返回内容', !/^ERR/.test(reply) && reply.length > 20, reply.length + ' 字节');

console.log('\n结果: ' + pass + '/' + (pass + fail) + ' 通过');
process.exit(fail ? 1 : 0);
