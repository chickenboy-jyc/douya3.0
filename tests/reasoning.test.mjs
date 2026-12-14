#!/usr/bin/env node
/**
 * 深度思考链路的守门人 —— 补的是「一次静默 lossy ⇒ 整个会话永久零思考」这个洞。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要这个文件（起因：2026-12-14 真机 test）
 *
 *   用户原话：「每次给到一个项目 他快速就把想法做出来了 这一步怀疑没有通过深度思考」。
 *   实测 trace（task_mxn00m65_4bbvug，第二轮 39 轮）：
 *
 *     turn | req.thinking | resp.thinkingLen | toolCalls
 *       0  |    true      |        0         |     2      ← 请求了思考，上游只回工具调用
 *       1  |   false      |        0         |     1
 *       …  |   false      |        0         |     …
 *      38  |   false      |        0         |     0
 *
 *   turn 0 那条「有 tool_calls 却没有 reasoning_content」的 assistant 消息进了上下文，
 *   旧 wantThink() 的 `!hasReasoningLossyToolTurn(conversation)` 就把它判成连坐理由，
 *   **之后 38 轮全部 thinking=false**。而且完全静默：不报错、不提示、trace 里只有一个 false。
 *
 *   第一轮同一形态：turn 0–10 有思考（累计 48,517 字符），turn 11 起永久关闭。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 修法与它为什么不能只靠「删守卫」
 *
 *   那条守卫不是多余的：thinking 契约要求「工具轮的 assistant.reasoning_content 需回传」，
 *   历史里有一条缺字段的，后续请求就可能 400。所以「删守卫」= 把 400 换回来。
 *   真正的修法是**在上行请求里把这几个轮次补成合法形态**（hardenReasoningHistory），
 *   让「契约合法」与「思考继续开着」同时成立；万一上游仍不认，runAgentLoop 里那条
 *   400 自愈重试（thinkForcedOff）会兜底降级。
 *
 *   本文件守的就是这条新不变量：
 *     harden(msgs) 的结果**永远** hasReasoningLossyToolTurn === false，
 *     且补的过程**绝不改写**真实的推理文本、**绝不污染** conversation。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const backend = require(path.join(ROOT, 'src/main/backend.js'));

const { hardenReasoningHistory, hasReasoningLossyToolTurn, REASONING_BACKFILL_TEXT } = backend;

let pass = 0;
const fails = [];
function ok(cond, label, detail) {
  if (cond) { pass += 1; return; }
  fails.push(detail ? `${label} —— ${detail}` : label);
}
function eq(actual, expected, label) {
  ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

// ── 语料构造：一律用真机 trace 的形状，不自己发明字段 ───────────────────────
const sysMsg = () => ({ role: 'system', content: '你是豆芽' });
const userMsg = (t) => ({ role: 'user', content: t });
/** 有推理的工具轮（正常形态） */
const thinkToolTurn = (reason, id) => ({
  role: 'assistant',
  content: null,
  reasoning_content: reason,
  tool_calls: [{ id: id || 'c1', type: 'function', function: { name: 'write_file', arguments: '{}' } }],
});
/** 真机 turn 0 的形态：请求了思考，上游只回 tool_calls */
const lossyToolTurn = (id) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: id || 'c1', type: 'function', function: { name: 'write_file', arguments: '{}' } }],
});
/** 上游给了字段但为空串 —— 同属「不可用」，不能当合规回传 */
const emptyReasoningToolTurn = (id) => ({
  role: 'assistant',
  content: null,
  reasoning_content: '',
  tool_calls: [{ id: id || 'c1', type: 'function', function: { name: 'write_file', arguments: '{}' } }],
});
const toolResult = (id) => ({ role: 'tool', tool_call_id: id || 'c1', content: 'ok' });
/** 纯文本助手轮（不调工具）：不需要 reasoning，也不该被补 */
const plainAssistant = () => ({ role: 'assistant', content: '做好了，文件在 workspace/' });

// ═══ A. 零拷贝与不污染 ═══════════════════════════════════════════════════
{
  const clean = [sysMsg(), userMsg('做个游戏'), thinkToolTurn('先想清楚引擎选型'), toolResult(), plainAssistant()];
  ok(!hasReasoningLossyToolTurn(clean), 'A1 前置：这份语料本身不含 lossy 轮');
  eq(hardenReasoningHistory(clean), clean, 'A2 无 lossy 时原样返回入参（同一引用，零拷贝不变量）');
}
{
  const dirty = [sysMsg(), userMsg('做个游戏'), lossyToolTurn('c1'), toolResult('c1')];
  const out = hardenReasoningHistory(dirty);
  ok(out !== dirty, 'A3 有 lossy 时返回新数组（不原地改）');
  eq(dirty[2].reasoning_content, undefined, 'A4 原数组那条消息未被写入 reasoning_content（conversation 不被污染）');
  eq(out[2].reasoning_content, REASONING_BACKFILL_TEXT, 'A5 复制体上补了占位文本');
  eq(out[0], dirty[0], 'A6 不需要补的消息保持同一引用（不做无谓拷贝）');
  eq(out[1], dirty[1], 'A7 user 消息保持同一引用');
  eq(out[3], dirty[3], 'A8 tool 消息保持同一引用');
}

// ═══ B. 补齐正确性 ═══════════════════════════════════════════════════════
{
  const out = hardenReasoningHistory([lossyToolTurn()]);
  ok(typeof out[0].reasoning_content === 'string' && out[0].reasoning_content.length > 0,
    'B1 缺字段的工具轮被补成非空文本（空串仍会被判不可用）');
}
{
  const out = hardenReasoningHistory([emptyReasoningToolTurn()]);
  eq(out[0].reasoning_content, REASONING_BACKFILL_TEXT, 'B2 空串 reasoning 也算缺，同样被补');
}
{
  const real = '这是模型真实的推理，一个字都不能改';
  const out = hardenReasoningHistory([thinkToolTurn(real)]);
  eq(out[0].reasoning_content, real, 'B3 已有非空 reasoning 绝不覆盖（真实思考必须逐字保留）');
  eq(out.length, 1, 'B4 不需要补时数组长度不变');
}
{
  const out = hardenReasoningHistory([plainAssistant()]);
  eq(out[0].reasoning_content, undefined, 'B5 不调工具的文本轮不补（它本来就不需要 reasoning）');
}
{
  const mixed = [
    sysMsg(), userMsg('继续'),
    thinkToolTurn('真思考 A', 'c1'), toolResult('c1'),
    lossyToolTurn('c2'), toolResult('c2'),
    emptyReasoningToolTurn('c3'), toolResult('c3'),
    plainAssistant(),
  ];
  const out = hardenReasoningHistory(mixed);
  eq(out[2].reasoning_content, '真思考 A', 'B6 混合语料里真实思考保持不变');
  eq(out[4].reasoning_content, REASONING_BACKFILL_TEXT, 'B7 混合语料里缺字段的轮次补上');
  eq(out[6].reasoning_content, REASONING_BACKFILL_TEXT, 'B8 混合语料里空串的轮次补上');
  eq(out[8].reasoning_content, undefined, 'B9 混合语料里纯文本轮仍不补');
  eq(out[0], mixed[0], 'B10 system 消息引用不变');
  eq(out[1], mixed[1], 'B11 user 消息引用不变');
}

// ═══ C. 契约不变量（这是整件事的要点）═════════════════════════════════════
{
  const dirty = [sysMsg(), userMsg('做个 3D 游戏'), lossyToolTurn('c1'), toolResult('c1'), lossyToolTurn('c2'), toolResult('c2')];
  ok(hasReasoningLossyToolTurn(dirty) === true, 'C1 前置：这份语料确实是 lossy 的（否则 C2 是空转）');
  const out = hardenReasoningHistory(dirty);
  ok(hasReasoningLossyToolTurn(out) === false, 'C2 ★ harden 之后不再有 lossy 轮 —— 契约合法，思考可以继续开着');
}

// ═══ D. 真机场景回归（照着 trace 的形状搬）═══════════════════════════════
{
  // 第二轮 turn 0：thinking=true 请求、thinkingLen=0、toolCalls=2
  const secondRound = [
    sysMsg(), userMsg('把地鼠娘改成恐龙'),
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"main.gd"}' } },
        { id: 'call_b', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } },
      ],
    },
    toolResult('call_a'), toolResult('call_b'),
  ];
  const out = hardenReasoningHistory(secondRound);
  ok(out[2].tool_calls.length === 2, 'D1 两个 tool_calls 原样保留（补的只是 reasoning，不动调用本身）');
  ok(out[2].reasoning_content === REASONING_BACKFILL_TEXT, 'D2 真机 turn 0 形态被补上占位');
  ok(hasReasoningLossyToolTurn(out) === false, 'D3 补完这一轮，后续轮次不必再被永久关掉思考');
}
{
  // 第一轮形态：前 10 轮有真思考，第 11 轮起 lossy —— 补的时候前面一个字都不能动
  const firstRound = [sysMsg(), userMsg('做一个 3D 打地鼠')];
  for (let i = 0; i < 10; i++) {
    firstRound.push(thinkToolTurn('第 ' + i + ' 轮真实推理', 't' + i));
    firstRound.push(toolResult('t' + i));
  }
  for (let i = 0; i < 20; i++) {
    firstRound.push(lossyToolTurn('l' + i));
    firstRound.push(toolResult('l' + i));
  }
  const out = hardenReasoningHistory(firstRound);
  let realUntouched = true;
  for (let i = 0; i < 10; i++) {
    if (out[2 + i * 2].reasoning_content !== '第 ' + i + ' 轮真实推理') realUntouched = false;
  }
  ok(realUntouched, 'D4 20 轮 lossy 被补的同时，前 10 轮真实推理逐字未变');
  let backfilled = 0;
  for (let i = 0; i < 20; i++) {
    if (out[22 + i * 2].reasoning_content === REASONING_BACKFILL_TEXT) backfilled += 1;
  }
  eq(backfilled, 20, 'D5 20 轮 lossy 全部补齐');
  ok(hasReasoningLossyToolTurn(out) === false, 'D6 补完 30 轮的工具历史整体合法');
}

// ═══ E. 幂等 ═════════════════════════════════════════════════════════════
{
  const dirty = [lossyToolTurn()];
  const once = hardenReasoningHistory(dirty);
  const twice = hardenReasoningHistory(once);
  eq(twice, once, 'E1 对已补齐的数组再补一次原样返回（同一引用，幂等）');
}

// ═══ F. 防回归：守卫不许被人加回来 ═══════════════════════════════════════
{
  const src = fs.readFileSync(path.join(ROOT, 'src/main/backend.js'), 'utf8');
  const def = src.match(/const wantThink = \(\) =>[^;]+;/);
  ok(!!def, 'F1 源码里能找到 wantThink 定义（否则本断言失效）');
  if (def) {
    ok(!def[0].includes('hasReasoningLossyToolTurn'),
      'F2 ★ wantThink 不再拿 hasReasoningLossyToolTurn 当连坐理由（加回来就是这次事故复发）');
    ok(def[0].includes('thinkForcedOff'),
      'F3 wantThink 仍保留 thinkForcedOff 兜底（真撞 400 才降级，这是最后一道安全阀）');
  }
  ok(/const sendMessages = hardenReasoningHistory\(pv\.messages\);/.test(src),
    'F4 上行请求体确实经过 hardenReasoningHistory（只加函数不接线，等于没修）');
}

// ── 汇总 ─────────────────────────────────────────────────────────────────
if (fails.length) {
  console.error(`reasoning: 断言 ${pass + fails.length} 条，失败 ${fails.length} 条`);
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`reasoning: 断言 ${pass} 条，失败 0 条`);
