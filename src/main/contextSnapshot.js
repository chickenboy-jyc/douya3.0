/**
 * 会话上下文快照 / DSH 会话轮换（P0，2026-11-20）。
 *
 * 问题：同一话题聊很久时，DSH 会一直沿用旧 session，历史在模型侧不断累积；
 *   前端也一直带全量 messages。这里在达到阈值时：
 *   1) 用一次轻量模型调用生成**结构化 JSON 快照**（目标/约束/决定/产物/失败/待办）；
 *   2) 关闭旧 DSH session，开新 session，把快照作为前缀带给模型；
 *   3) 旧原文仍由 sessions.events.jsonl 归档，不在 prompt 里。
 *
 * 阈值不用 1200 token（太低）：默认 12 轮或 12000 字符，约 6k 中文 token。
 */
'use strict';

const SNAPSHOT_PROMPT = [
  '你是豆芽的会话快照器。把较早的对话压成机器可读的 JSON，供后续 Agent 接着做，不要写解释。',
  '必须保留：用户目标、硬约束/边界、已确认的决定、产物绝对路径、失败过的方案与原因、待办、当前版本号。',
  '输出严格 JSON：',
  '{"goal":"","constraints":[],"decisions":[],"artifacts":[],"failures":[],"todos":[],"baselineVersion":""}',
].join('\n');

function num(v, d) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; }

function messageStats(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  let chars = 0;
  for (const m of msgs) {
    if (!m) continue;
    const c = typeof m.content === 'string' ? m.content : '';
    chars += c.length;
  }
  return { count: msgs.length, chars, tokensApprox: Math.round(chars / 2) };
}

function shouldRotate(messages, cfg) {
  const s = messageStats(messages);
  const maxCount = num(cfg && cfg.contextMaxTurns, 12);
  const maxChars = num(cfg && cfg.contextMaxChars, 12000);
  return s.count > maxCount || s.chars > maxChars;
}

function fallbackSnapshot(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  const users = msgs.filter((m) => m && m.role === 'user').map((m) => String(m.content || '').trim()).filter(Boolean);
  const assistants = msgs.filter((m) => m && m.role === 'assistant').map((m) => String(m.content || '').trim()).filter(Boolean);
  const artifacts = [];
  for (const t of assistants) {
    const m = t.match(/[A-Za-z]:\\[^\s，。；;、）)\]】"']+/g) || [];
    for (const p of m) artifacts.push(p.replace(/[。，；;、]+$/, ''));
  }
  return JSON.stringify({
    goal: users.slice(-2).join(' / ').slice(0, 500),
    constraints: [],
    decisions: assistants.slice(-2).map((x) => x.slice(0, 300)),
    artifacts: Array.from(new Set(artifacts)).slice(0, 20),
    failures: [],
    todos: [],
    baselineVersion: '',
  });
}

async function callSnapshotModel(messages, cfg) {
  const base = String((cfg && cfg.baseURL) || '').replace(/\/+$/, '');
  const model = String((cfg && (cfg.tigerSummaryModel || cfg.model)) || '').trim();
  if (!base || !model) throw new Error('没有可用的摘要模型配置');
  const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions';
  const headers = { 'Content-Type': 'application/json' };
  if (cfg && cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
  const convo = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .slice(-40)
    .map((m) => (m.role === 'user' ? '用户：' : '豆芽：') + String(m.content || '').slice(0, 1500))
    .join('\n');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30000);
  try {
    const r = await fetch(url, {
      method: 'POST', headers, signal: ac.signal,
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: SNAPSHOT_PROMPT }, { role: 'user', content: convo }],
        temperature: 0.1, max_tokens: 1200, stream: false,
      }),
    });
    if (!r.ok) throw new Error('摘要模型 HTTP ' + r.status);
    const j = await r.json();
    const text = String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').trim();
    if (!text) throw new Error('摘要模型空输出');
    return text;
  } finally { clearTimeout(timer); }
}

/**
 * @returns {Promise<{rotated:boolean, summary?:string, stats?:object, reason?:string}>}
 */
async function rotateIfNeeded({ payload, cfg, cli, entry, mcpServers }) {
  const messages = payload && Array.isArray(payload.messages) ? payload.messages : [];
  if (!entry || !shouldRotate(messages, cfg)) return { rotated: false, stats: messageStats(messages) };
  let summary = '';
  try { summary = await callSnapshotModel(messages, cfg); } catch { summary = fallbackSnapshot(messages); }
  try { await cli.close(entry.sessionId); } catch { /* ignore */ }
  const s = await cli.newSession({
    cwd: entry.cwd,
    model: entry.model,
    effort: (cfg && cfg.dshEffort) || process.env.DOUYA_DSH_EFFORT || 'high',
    mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
  });
  entry.sessionId = s.sessionId;
  entry.configOptions = s.configOptions || entry.configOptions || [];
  console.log('[dsh-engine] context rotated; summary chars=', summary.length);
  return { rotated: true, summary, stats: messageStats(messages) };
}

module.exports = { shouldRotate, messageStats, rotateIfNeeded, fallbackSnapshot, callSnapshotModel };
