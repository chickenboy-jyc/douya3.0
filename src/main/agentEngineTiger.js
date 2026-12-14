/**
 * 虎式交错三负重轮 —— Pro / Flash-Do / Flash-Check（2026-11-19 新规）。
 *
 * 流程（每次对话都按这个来）：
 *   用户 → Pro 对齐需求 → 输出【需求摘要（硬规约/软期望）】请用户确认
 *        → 用户确认 → 冻结基准快照（版本 ID 锁定）
 *        → Flash-Do 严格按基准产出 → Flash-Check 先查残缺、再做漂移差分
 *        → 无/轻微漂移交付（附备注）；严重漂移阻断；Do 离线/残缺终止；Check 离线强标记风险。
 *
 * 会话状态落盘 tiger-state，重启不丢；所有原始输出写 tiger-logs 并按版本 ID 关联。
 *
 * MVP 取舍：Flash-Do 复用现有 DSH 执行器（有工具、能写文件），不是独立进程；
 * Flash-Check 是纯模型调用，与 Do 不共享上下文。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const P = require('./agentEngineTigerPrompts');
const B = require('./tigerBaseline');

const DEFAULT_TIMEOUT_MS = 180 * 1000;
const DO_TIMEOUT_MS = 6 * 60 * 1000;
let _tigerCleanupDone = false;

function num(v, d) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; }
function truncate(s, n) { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n) + '\n…（已截断）' : t; }

function sseSender(res) {
  return (obj) => {
    if (!res || res.writableEnded) return;
    try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch { /* client gone */ }
  };
}

function lastUserText(payload) {
  const msgs = payload && Array.isArray(payload.messages) ? payload.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content.trim();
    if (Array.isArray(m.content)) return m.content.map((x) => (x && x.text) || '').join('\n').trim();
  }
  return '';
}

function contextTextOf(payload) {
  const c = payload && payload.context;
  if (!c) return '';
  if (typeof c === 'string') return truncate(c, 4000);
  try { return truncate(JSON.stringify(c), 4000); } catch { return ''; }
}

function conversationText(payload, maxChars) {
  const msgs = payload && Array.isArray(payload.messages) ? payload.messages : [];
  const lines = [];
  for (const m of msgs.slice(-10)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const c = typeof m.content === 'string' ? m.content : '';
    if (!c.trim()) continue;
    lines.push((m.role === 'user' ? '用户：' : '豆芽：') + truncate(c.trim(), 1200));
  }
  return truncate(lines.join('\n'), num(maxChars, 6000));
}

function parseJsonLoose(text) {
  const s = String(text || '').trim();
  const cleaned = s.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(cleaned); } catch { /* fallthrough */ }
  const a = cleaned.indexOf('{');
  const b = cleaned.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(cleaned.slice(a, b + 1)); } catch { /* ignore */ }
  }
  return null;
}

async function callModel(cfg, role, system, user, opts) {
  const o = opts || {};
  const base = String((cfg && cfg.baseURL) || '').replace(/\/+$/, '');
  if (!base) throw new Error('没有配置模型网关地址');
  const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions';
  const roleModels = (cfg && cfg.tigerModels) || {};
  const model = String(o.model || roleModels[role] || (cfg && cfg.model) || '').trim();
  if (!model) throw new Error('没有配置模型名');
  const headers = { 'Content-Type': 'application/json' };
  if (cfg && cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), num(o.timeoutMs, DEFAULT_TIMEOUT_MS));
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        temperature: o.temperature == null ? 0.2 : o.temperature,
        max_tokens: num(o.maxTokens, 4096),
        stream: false,
      }),
      signal: ac.signal,
    });
    if (!r.ok) throw new Error('模型网关 HTTP ' + r.status);
    const j = await r.json();
    const msg = j && j.choices && j.choices[0] && j.choices[0].message;
    const text = String((msg && msg.content) || '').trim();
    if (!text) throw new Error('模型返回空内容（finish=' + ((j.choices && j.choices[0] && j.choices[0].finish_reason) || '?') + '）');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function writeLog(cfg, sessionId, rows) {
  try {
    const dir = path.join(B.userDataDir(cfg), 'tiger-logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, new Date().toISOString().slice(0, 10) + '.jsonl');
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), sessionId: String(sessionId || ''), rows }) + '\n', 'utf8');
    return file;
  } catch { return ''; }
}

const CONFIRM_RE = /^(确认|可以|没问题|同意|按这个|就按这个|开始|开始吧|执行|做吧|改吧|行|好|好的|OK|ok|yes|嗯|对)[！!。.\s]*$/;

/** Pro 有时把「路径/文件名/内容」漏在 hard 外；从用户原话补一层可核验硬约束，防止 Check 无基准可比。 */
function deriveHard(userText) {
  const t = String(userText || '');
  const uniq = (a) => Array.from(new Set(a.filter(Boolean)));
  const paths = uniq((t.match(/[A-Za-z]:\\[^\s，。；;、]+/g) || []).map((x) => x.replace(/[。，；;、]+$/, '')));
  const files = uniq((t.match(/[A-Za-z0-9_\-\u4e00-\u9fa5]+\.(?:txt|md|markdown|docx?|xlsx?|pptx?|pdf|js|ts|json|csv)/gi) || []));
  const content = (t.match(/(?:内容|文本)(?:写|为|是|：|:)\s*([^，。；;\n]+)/) || [])[1];
  const forbidden = uniq((t.match(/(?:不要|禁止|不得|别)([^，。；;\n]{0,40})/g) || []).map((x) => x.trim()));
  const hard = { params: [], fields: [], interfaces: [], scope: [], forbidden };
  if (paths.length) hard.scope.push('绝对路径：' + paths.join('；'));
  if (files.length) hard.params.push('文件名：' + files.join('；'));
  if (content) hard.params.push('内容：' + content.trim());
  if (!paths.length && !files.length) hard.scope.push('按用户原话范围：' + truncate(t.trim(), 200));
  return hard;
}

function mergeHard(primary, fallback) {
  const out = {};
  for (const k of ['params', 'fields', 'interfaces', 'scope', 'forbidden']) {
    const a = primary && Array.isArray(primary[k]) ? primary[k] : [];
    const b = fallback && Array.isArray(fallback[k]) ? fallback[k] : [];
    out[k] = Array.from(new Set([...a, ...b].map((x) => String(x))));
  }
  return out;
}

function formatProposal(pro, userText) {
  const hard = pro.hard && typeof pro.hard === 'object' ? pro.hard : {};
  const lines = [];
  const s = String(pro.summary || '').trim();
  if (s) lines.push(s, '');
  lines.push('【硬规约（漂移即高危）】');
  const groups = [['参数', hard.params], ['字段', hard.fields], ['接口', hard.interfaces], ['范围', hard.scope], ['禁项', hard.forbidden]];
  let any = false;
  for (const [name, arr] of groups) {
    if (Array.isArray(arr) && arr.length) { any = true; lines.push(name + '：' + arr.map((x) => String(x)).join('；')); }
  }
  if (!any) lines.push('· 暂无可核验的硬性约束，按用户原话范围执行');
  lines.push('', '【软期望（仅参考）】');
  const soft = Array.isArray(pro.soft) ? pro.soft : [];
  if (soft.length) for (const x of soft) lines.push('· ' + String(x));
  else lines.push('· 无额外风格偏好');
  lines.push('', '确认后我会冻结这份基准（版本锁定），再交给 Flash-Do 执行、Flash-Check 核验。');
  lines.push('回复「确认」或「可以」开始；要改需求直接说，我会重新对齐。');
  return lines.join('\n');
}

async function executeBaseline({ cfg, payload, baseline, send, label, heartbeatLog }) {
  const versionId = baseline.versionId;
  const request = baseline.request || lastUserText(payload);
  const MG = require('./tigerMachineGate');
  const plan = MG.prepareDraftPlan(cfg, baseline, versionId);
  label('冻结基准 ' + versionId + '：Flash-Do 生成草稿（不写目标）');
  let doRes = null;
  let doText = '';
  try {
    const { runDshTask } = require('./agentEngineDsh');
    const doCfg = Object.assign({}, cfg, {
      // Flash-Do 用 flash 档；ACP 下 model 名跨 provider 重名，必须显式带 provider 路由。
      dshModel: (cfg && cfg.tigerDoModel) || '["deepseek-account","deepseek-flash"]',
      agentWorkspace: plan.files.length ? plan.draftDir : cfg.agentWorkspace,
    });
    doRes = await runDshTask({
      cfg: doCfg,
      payload: { messages: [{ role: 'user', content: P.buildDoPrompt(baseline, request, plan) }] },
      timeoutMs: DO_TIMEOUT_MS,
    });
    doText = String((doRes && doRes.text) || '').trim();
  } catch (e) {
    heartbeatLog({ versionId, role: 'do', status: 'offline', output: (e && e.message) || String(e) });
    MG.restoreTargets(plan);
    send({ choices: [{ delta: { content: '⚠️ Flash-Do 离线/执行失败，任务按规则告警终止。\n\n版本：' + versionId + '\n原因：' + ((e && e.message) || e) }, index: 0, finish_reason: null }] });
    send({ type: 'phase', phase: 'error', label: 'Flash-Do 离线，任务终止' });
    return;
  }
  const hasDraft = plan.files.some((f) => { try { return fs.existsSync(f.draft); } catch { return false; } });
  if (!doText && !hasDraft) {
    heartbeatLog({ versionId, role: 'do', status: 'empty', output: 'Flash-Do 没有输出、草稿也不存在' });
    MG.restoreTargets(plan);
    send({ choices: [{ delta: { content: '⚠️ Flash-Do 输出为空且没有草稿，任务按规则告警终止。\n\n版本：' + versionId }, index: 0, finish_reason: null }] });
    send({ type: 'phase', phase: 'error', label: 'Flash-Do 输出残缺，任务终止' });
    return;
  }
  heartbeatLog({ versionId, role: 'do', status: 'ok', output: doText });

  // ── 机器校验门（可编码硬规约）────────────────────────────────
  label('机器校验门：核对硬规约');
  const gate = MG.verifyDrafts(plan);
  const machineSummary = gate.checks.map((c) => c.result + ' | ' + c.name + ' | ' + (c.detail || '')).join('\n');
  heartbeatLog({ versionId, role: 'machine-gate', status: gate.status, output: JSON.stringify(gate) });
  if (gate.status === 'fail') {
    MG.restoreTargets(plan);
    send({ choices: [{ delta: { content: '⛔ 机器校验 fail：硬规约不通过，流水线熔断，不进入 LLM-Check。\n\n版本：' + versionId + '\n\n' + gate.checks.filter((c) => c.result === 'fail').map((c) => '· ' + c.name + '：' + (c.detail || '')).join('\n') }, index: 0, finish_reason: null }] });
    send({ type: 'phase', phase: 'error', label: '机器校验 fail，熔断' });
    return;
  }

  // ── LLM-Check（只看语义/逻辑/范围，不复核机器 fail）──────────
  label('LLM-Check：逻辑与范围漂移');
  const draftsText = MG.draftText(plan, 12000);
  const checkInput = draftsText || doText;
  let check = null;
  let checkOffline = false;
  try {
    const cText = await callModel(cfg, 'check', P.CHECK_SYSTEM,
      P.buildCheckPrompt(baseline, doText, machineSummary, checkInput),
      { model: (cfg && cfg.tigerCheckModel) || (cfg && cfg.model), maxTokens: 2500, timeoutMs: DEFAULT_TIMEOUT_MS });
    check = parseJsonLoose(cText);
    if (!check || typeof check !== 'object') { checkOffline = true; heartbeatLog({ versionId, role: 'check', status: 'invalid', output: cText }); }
    else heartbeatLog({ versionId, role: 'check', status: 'ok', output: cText });
  } catch (e) {
    checkOffline = true;
    heartbeatLog({ versionId, role: 'check', status: 'offline', output: (e && e.message) || String(e) });
  }

  if (check && check.complete === false) {
    const issues = Array.isArray(check.completeIssues) ? check.completeIssues : [];
    MG.restoreTargets(plan);
    send({ choices: [{ delta: { content: '⚠️ LLM-Check 判定草稿残缺/不可用，按规则终止，不提交。\n\n版本：' + versionId + (issues.length ? '\n· ' + issues.map(String).join('\n· ') : '') }, index: 0, finish_reason: null }] });
    send({ type: 'phase', phase: 'error', label: 'Do 草稿残缺，任务终止' });
    return;
  }
  const severe = check && Array.isArray(check.severe) ? check.severe : [];
  const minor = check && Array.isArray(check.minor) ? check.minor : [];
  if (severe.length) {
    MG.restoreTargets(plan);
    send({ choices: [{ delta: { content: '⛔ LLM-Check 发现严重漂移，阻断交付（草稿未落盘）。\n\n版本：' + versionId + '\n\n' + severe.map((x) => '· ' + String(x)).join('\n') + '\n\n请回到 Pro 重新对齐需求，生成新版本基准。' }, index: 0, finish_reason: null }] });
    send({ type: 'acceptance', deliverables: [], evidence: { writes: 0, reads: 0, commands: 0, others: 0, failed: 0, cancelled: 0, pending: 0, toolCount: 0, writePaths: 0, stopReason: 'blocked_by_drift' }, unverified: [] });
    send({ type: 'phase', phase: 'error', label: '严重漂移，阻断交付' });
    return;
  }

  // ── 两道校验通过后，才允许提交草稿到目标 ─────────────────────
  label('校验通过：提交草稿到目标');
  const commit = MG.commitDrafts(plan);
  heartbeatLog({ versionId, role: 'commit', status: commit.status, output: JSON.stringify(commit) });
  if (commit.status === 'fail') {
    send({ choices: [{ delta: { content: '⚠️ 草稿提交失败，已回滚。\n\n版本：' + versionId + '\n原因：' + (commit.error || '') }, index: 0, finish_reason: null }] });
    send({ type: 'phase', phase: 'error', label: '提交失败，已回滚' });
    return;
  }

  let finalText = '版本：' + versionId + '\n';
  if (gate.status === 'unverified') finalText += '【硬规约未机器核验】\n';
  if (checkOffline) finalText += '【缺少独立漂移校验，风险升高】\n';
  if (gate.status === 'unverified' || checkOffline) finalText += '\n';
  if (plan.files.length) {
    // 文件任务：Do 正文是「草稿阶段说明」，提交后再说“正式文件尚未创建”会误导；
    // 用户可见终稿由驱动轮按真实提交结果收口，Do 正文只进日志。
    finalText += '已通过机器校验 + LLM-Check，草稿已提交到目标路径。\n\n已提交产物：\n'
      + plan.files.map((f) => '· ' + f.target).join('\n')
      + '\n\n机器校验：' + gate.status + '（' + gate.checks.length + ' 项）';
  } else {
    finalText += doText;
  }
  if (minor.length) finalText += '\n\n【轻微漂移备注】\n' + minor.map((x) => '· ' + String(x)).join('\n');
  if (check && check.notes) finalText += '\n\n【LLM-Check 备注】\n' + String(check.notes);

  let acceptance = null;
  try {
    if (plan.files.length) {
      acceptance = {
        deliverables: plan.files.map((f) => ({ path: f.target, kind: 'write', status: 'pass', source: 'tiger', toolCallId: '' })),
        evidence: {
          writes: plan.files.length,
          reads: 0,
          commands: 0,
          others: 0,
          failed: 0,
          cancelled: 0,
          pending: 0,
          toolCount: doRes && Array.isArray(doRes.toolCalls) ? doRes.toolCalls.length : 0,
          writePaths: plan.files.length,
          stopReason: doRes ? (doRes.stopReason || 'unknown') : 'unknown',
        },
        unverified: [],
      };
    } else if (doRes) {
      const { buildAcceptance } = require('./dshAcceptance');
      acceptance = buildAcceptance({ toolCalls: doRes.toolCalls || [], updates: doRes.updates || [], stopReason: doRes.stopReason || 'unknown', userAskedForFile: true });
    }
  } catch { /* acceptance is best-effort */ }
  if (acceptance && gate.status === 'unverified') {
    acceptance.unverified = (acceptance.unverified || []).concat([{ status: 'unverified', code: 'hard_spec_unverified', why: '基准里没有可编码硬规约或无法机器核验，已显性标记，未按 pass 处理' }]);
  }

  send({ choices: [{ delta: { content: finalText }, index: 0, finish_reason: null }] });
  if (acceptance) {
    send({ type: 'acceptance', deliverables: acceptance.deliverables || [], evidence: acceptance.evidence || {}, unverified: acceptance.unverified || [] });
  }
  send({ type: 'phase', phase: 'done', label: '虎式三负重轮完成' });
}

async function runTigerChatTurn({ payload, res, cfg }) {
  if (!_tigerCleanupDone) {
    _tigerCleanupDone = true;
    try { require('./tigerMachineGate').cleanupTigerData(cfg); } catch { /* cleanup is best-effort */ }
  }
  const send = sseSender(res);
  const userText = lastUserText(payload);
  if (!userText) {
    send({ type: 'phase', phase: 'error', label: '没有可发送的用户消息' });
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const label = (s) => send({ type: 'phase', phase: 'running', label: s });
  const rows = [];
  const addLog = (row) => rows.push(row);
  let heartbeat = null;
  try {
    heartbeat = setInterval(() => {
      try { send({ type: 'heartbeat', thinking: true }); } catch { /* client gone */ }
    }, 15000);
    if (heartbeat.unref) heartbeat.unref();

    const state = B.loadState(cfg, payload);
    const contextText = [contextTextOf(payload), conversationText(payload, 6000)].filter(Boolean).join('\n\n');
    const sid = payload && payload.sessionId;

    // T06：先判断这轮是「纠错」还是「重问」。
    // 纠错（不对/错了/重新答…）会删掉上一条缓存，并让本轮跳过缓存直接走 Pro —— 这是 exact 命中的逃生口。
    let cacheCorrected = false;
    try {
      const nt = require('./intentCache').noteTurn(cfg, Object.assign({}, payload, { lastUserText: userText }), userText);
      cacheCorrected = !!(nt && nt.corrected);
    } catch { /* cache is best-effort */ }

    // T12：当前信息类问题先联网检索（窄触发）；命中则本轮既不读缓存、也不写缓存。
    let liveNeeded = false;
    try { liveNeeded = require('./tigerSearch').needsLiveSearch(userText); } catch { liveNeeded = false; }

    // 用户确认：冻结 pending 基准，开始 Do/Check，不再调用 Pro。
    if (state.pending && CONFIRM_RE.test(userText.trim())) {
      const baseline = B.freezePending(state, payload, B.nextVersion(state, payload));
      B.saveState(cfg, payload, state);
      addLog({ versionId: baseline.versionId, role: 'baseline', status: 'frozen', output: JSON.stringify(baseline) });
      await executeBaseline({ cfg, payload, baseline, send, label, heartbeatLog: addLog });
      const logFile = writeLog(cfg, sid, rows);
      if (logFile) send({ type: 'phase', phase: 'running', label: '虎式日志：' + logFile });
      res.end();
      return;
    }

    // P1/P2：短期结果缓存 + 意图去重（只在没有待确认基准、非动态/非交付任务时命中）。
    // 纠错轮（cacheCorrected）不进缓存：用户已经说这条答案不对了，必须重新生成。
    if (!state.pending && !cacheCorrected && !liveNeeded) {
      try {
        const IC = require('./intentCache');
        const hit = IC.lookup(cfg, Object.assign({}, payload, { lastUserText: userText }));
        if (hit.hit) {
          // 命中信息走结构化事件，不写进正文：正文会被存进会话历史，下一轮 conversationText()
          // 还会把它拼进 Pro 的 prompt（实测模型会模仿这句提示语）。
          send({ type: 'cache', kind: hit.kind, similarity: hit.similarity || 1, question: String(hit.entry && hit.entry.text || ''), norm: String(hit.entry && hit.entry.norm || '') });
          send({ type: 'phase', phase: 'running', label: '意图缓存：命中' + (hit.kind === 'exact' ? '相同问题' : '相似问题') });
          addLog({ role: 'intent-cache', status: hit.kind, output: String(hit.entry && hit.entry.text || '') });
          send({ choices: [{ delta: { content: String(hit.entry.answer || '').slice(0, 8000) }, index: 0, finish_reason: null }] });
          send({ type: 'phase', phase: 'done', label: '豆芽完成（缓存）' });
          const lf = writeLog(cfg, sid, rows);
          if (lf) send({ type: 'phase', phase: 'running', label: '虎式日志：' + lf });
          res.end();
          return;
        }
      } catch { /* cache is best-effort */ }
    }

    // T12：需要联网时先检索；失败/超时直接降级，绝不阻塞 answer 路径。
    let search = { ok: false, reason: 'not_needed' };
    if (liveNeeded) {
      try { search = await require('./tigerSearch').searchForConsultation(userText); } catch { search = { ok: false, reason: 'exception' }; }
      addLog({ role: 'search', status: search.ok ? 'ok' : 'fail', output: search.ok ? ('n=' + search.count + ' via=' + search.providers.join(',')) : String(search.reason || '') });
      if (search.ok) label('已联网检索 ' + search.count + ' 条');
    }

    // Pro 外侧轮：对齐需求 / 回答咨询 / 生成待确认摘要。
    label('Pro 外侧轮：对齐需求');
    let pro = null;
    try {
      const pText = await callModel(cfg, 'pro', P.PRO_SYSTEM, P.buildProPrompt(userText, contextText, state, search.ok ? search.block : ''), { maxTokens: 3000, timeoutMs: DEFAULT_TIMEOUT_MS });
      pro = parseJsonLoose(pText);
      if (!pro || typeof pro !== 'object') pro = null;
      addLog({ role: 'pro', status: pro ? 'ok' : 'invalid', output: pText });
    } catch (e) {
      addLog({ role: 'pro', status: 'error', output: (e && e.message) || String(e) });
    }

    if (pro && pro.action === 'answer') {
      let answer = String(pro.answer || pro.summary || '').trim()
        || '我需要你再说明一下具体要做什么、交付物是什么，才能开始对齐需求。';
      // T12：标注由外层代码加，不指望模型自觉；注入了检索结果的回答一律不写缓存。
      if (search.ok) answer += require('./tigerSearch').searchSuffix(search);
      else {
        if (liveNeeded) answer += require('./tigerSearch').searchFailSuffix(search.reason);
        try { require('./intentCache').remember(cfg, Object.assign({}, payload, { lastUserText: userText }), answer); } catch { /* ignore */ }
      }
      send({ choices: [{ delta: { content: answer }, index: 0, finish_reason: null }] });
      send({ type: 'phase', phase: 'done', label: 'Pro 已答复' });
      const logFile = writeLog(cfg, sid, rows);
      if (logFile) send({ type: 'phase', phase: 'running', label: '虎式日志：' + logFile });
      res.end();
      return;
    }

    const proposal = {
      summary: String((pro && pro.summary) || userText).trim(),
      hard: mergeHard((pro && pro.hard) || {}, deriveHard(userText)),
      soft: (pro && Array.isArray(pro.soft)) ? pro.soft : [],
      request: userText,
      createdAt: new Date().toISOString(),
    };
    state.pending = proposal;
    B.saveState(cfg, payload, state);
    addLog({ role: 'pro', status: 'propose', output: JSON.stringify(proposal) });
    send({ choices: [{ delta: { content: formatProposal(proposal, userText) }, index: 0, finish_reason: null }] });
    send({ type: 'phase', phase: 'done', label: '等待你确认基准' });
    const logFile = writeLog(cfg, sid, rows);
    if (logFile) send({ type: 'phase', phase: 'running', label: '虎式日志：' + logFile });
    res.end();
  } catch (e) {
    try { send({ type: 'phase', phase: 'error', label: '虎式集群失败：' + ((e && e.message) || e) }); } catch { /* ignore */ }
    try { res.end(); } catch { /* ignore */ }
  } finally {
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
  }
}

module.exports = { runTigerChatTurn, callModel, parseJsonLoose, formatProposal, deriveHard, mergeHard, CONFIRM_RE };
