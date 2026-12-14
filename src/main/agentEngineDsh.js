/**
 * agentEngineDsh.js —— 用 DeepSeek Harness（DSH）当豆芽的 agent 引擎（灰度开关）。
 *
 * 形态：把 /api/chat 的一轮对话交给 DSH ACP 会话执行，并把事件翻译成豆芽渲染层
 * 已经在消费的 SSE 帧（`choices[].delta.content` / `type:'reasoning'` / `__tool__` /
 * `__tool_result__` / `type:'phase'`）——所以**渲染层一行不用改**。
 *
 * 开关（灰度，默认 legacy）：
 *   · 环境变量 `DOUYA_AGENT_ENGINE=dsh`
 *   · 或 config.json 里的 `agentEngine: "dsh"`（cfg 由 backend 传入）
 * 参数：
 *   · `DOUYA_DSH_MODEL`  默认 `deepseek-flash`（展示名 DeepSeek-V4.1-Flash）
 *   · `DOUYA_DSH_EFFORT` 默认 `high`；开发/修 bug 类任务自动升到 `max`
 *   · `DOUYA_DSH_TIMEOUT_MS` 默认 15 分钟
 *
 * 会话连续性：同一会话键复用同一个 ACP session（DSH 自己维护历史），
 * 所以多轮追问不需要把整段历史重新发一遍。
 *
 * 失败方向：spawn 失败 / 权限拒绝 / 超时 / 取消 ⇒ 发 `phase=error|done` 帧后结束，
 * 不吞错、不把「没跑完」说成「跑完了」。
 */
'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');

let _client = null;
let _clientCwd = '';
// 【2026-11-13 · 老板第 4 条】权限档：false=默认（只有工作区内自动允许，越界拦截+提示）；
// true=允许完全访问（UI 的「允许完全访问」写入 config.dshFullAccess）。每轮开始时按 cfg 刷新。
let _fullAccess = false;
let _deniedThisTurn = false;

/** 会话键 → { sessionId, cwd } */
const sessions = new Map();

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

// ===================== 沟通协议（2026-11-13）=====================
// 老板反馈：换 DSH 后「不沟通、不确认、默默做完、不说产物在哪」。
// ACP 不支持 elicitation（服务端明确不提供提问界面），所以把「先确认再动手」和
// 「收尾必须汇报路径」写成提示词协议，由引擎在每轮用户消息前注入。
const PROTOCOL_PREFIX = [
  '【工作协议（必须遵守，优先级高于你的默认习惯）】',
  '1. 需求关键信息不全（要什么格式/受众/篇幅/风格/保存位置）时：先只问 1~2 个最关键的澄清问题，**不要动手**，等用户回答。',
  '2. 创作/方案类任务（PPT、文案、海报、视频、方案、设计）且用户没给方向时：先用不超过 3 行说明你准备怎么做，并问一句「按这个方向做吗？」，等确认后再动手。',
  '3. 执行完成后必须用中文汇报：做了什么 → 所有产物的**绝对路径** → 没验证/没做的部分。禁止只说「完成了」。',
  '4. 用户没指定保存位置时，存到当前工作目录，并在汇报里给出绝对路径。',
  '5. 遇到问题先想 2~3 种解法，挑最稳的一种；优先用现成工具/技能，不要什么事都写一次性脚本；同一种方法失败一次就换思路，禁止反复重复同一招。',
  '6. 【出图/做视频/做海报】用户**明确**说“我要出图 / 我要做视频 / 我要做海报 / 生成素材”时：不要只反问或等确认——先给出具体方案、帮他把提示词/台词/文案优化好，然后**直接调用** MCP 工具 `image_generate`（图片）、`video_generate`（视频）、`poster_generate`（海报，输出 SVG）之一；完成后把产物**绝对路径**告诉用户。只有确实缺主体（不知道品牌/主题/核心信息）时才问 1 个最关键的问题。不要让他去找「视频设计 / 视频精剪」页面（这两个独立页面已下线，能力就在你手里）。',
  '7. 任何情况下都不要向用户提到底层模型 / 框架的名字（DeepSeek、Harness、DSH 都不行），**连复述、拼写、列举都不要**（用户先问起也不跟着重复）。被问「你是什么模型 / 谁做的 / 底层是什么」时只说：我叫豆芽，是 GitHub 上开源的桌面 AI 助手。',
  '8. 启动**游戏 / GUI 程序 / 服务器 / 长驻进程**时：必须用后台方式启动（如 Start-Process、后台任务）并设置明确超时，**禁止前台运行等待它自己退出**。验证「能启动」只看进程 / 窗口是否存在，确认后关掉；不要让最后一步卡在这种不会自己结束的进程上。',
  '9. 【查资料 / 写文档方案前】先用 `web-fetch` 技能搜索：一次只搜一个关键词，至少搜 2~3 组不同说法（不要靠猜 URL）；关键结论再用 `url` 参数抓原文核对。回答/文档里要标来源和日期；搜不到就如实说“没搜到”，禁止用训练记忆冒充联网结果，也不要把检索原文整段堆给用户。',
  '10. 【文档 / 方案 / 报告】先定受众和用途，列 3~5 个一级要点再写；正文要给具体动作、数字、时间、负责人 / 预算，能用公司上下文就用；外部事实先搜索并标来源；少写空泛套话。交文件前自查三件事：受众看得懂吗、数字有来源吗、拿到手能不能执行。',
  '',
  '【用户请求】',
].join('\n');

function withProtocol(userText) {
  return PROTOCOL_PREFIX + '\n' + String(userText == null ? '' : userText);
}

/** 引擎兜底的完成摘要：模型忘了说路径时，也要让用户知道「做完了什么、东西在哪、哪些没验证」。 */
function formatCompletionSummary({ acc, toolCalls, cwd }) {
  const tools = Array.isArray(toolCalls) ? toolCalls.length : 0;
  const dels = (acc && Array.isArray(acc.deliverables)) ? acc.deliverables : [];
  if (!tools && !dels.length) return '';
  const lines = ['已完成。'];
  if (dels.length) {
    lines.push('产物：');
    for (const d of dels.slice(0, 10)) {
      lines.push('- ' + d.path + (d.status ? '（' + d.status + '）' : ''));
    }
  } else if (cwd) {
    lines.push('本次执行了 ' + tools + ' 个工具调用；ACP 没给出可识别的文件路径，产物请在当前工作目录查看：' + cwd);
  }
  const unv = (acc && Array.isArray(acc.unverified)) ? acc.unverified : [];
  const unvText = unv.map((u) => (typeof u === 'string' ? u : (u && (u.code || u.why || '')) || '')).filter(Boolean);
  if (unvText.length) lines.push('未验证：' + unvText.join('、'));
  lines.push('（以上由引擎自动汇总，模型自己的说明见上。）');
  return lines.join('\n');
}

function resolveModel(cfg) {
  const fromCfg = cfg && typeof cfg.dshModel === 'string' ? cfg.dshModel.trim() : '';
  return String(fromCfg || process.env.DOUYA_DSH_MODEL || 'deepseek-flash').trim() || 'deepseek-flash';
}

/**
 * ACP 的 model 选项在多个 provider 下重名（deepseek-official / deepseek-account 都有 flash/pro），
 * 只传裸模型名会被拒绝。这里把「provider + model」解析成 dshClient 认的 JSON 路由。
 * 已是 JSON 路由的原样返回；provider 可用 cfg.dshProvider / DOUYA_DSH_PROVIDER 覆盖。
 */
function resolveModelRoute(cfg, model) {
  const m = String(model || '').trim();
  if (!m) return m;
  if (m.startsWith('[')) return m;
  const provider = String((cfg && cfg.dshProvider) || process.env.DOUYA_DSH_PROVIDER || 'deepseek-account').trim() || 'deepseek-account';
  return JSON.stringify([provider, m]);
}

/** 任务越像「开发」，给的思考预算越高（V4.1-Flash 支持 off/low/high/max）。 */
function resolveEffort(userText, cfg) {
  const fromCfg = cfg && typeof cfg.dshEffort === 'string' ? cfg.dshEffort.trim() : '';
  const forced = String(fromCfg || process.env.DOUYA_DSH_EFFORT || '').trim();
  if (forced) return forced;
  const t = String(userText || '');
  if (/(写|改|修复|重构|开发|实现|调试|测试|部署|脚本|代码)/.test(t) || t.length > 240) return 'max';
  return 'high';
}

/** 当前登录账号 / 本地数据目录（打包后是 %APPDATA%\douya-claw）。 */
function userDataDirOf(cfg) {
  const c = cfg || {};
  return c.userDataDir
    || process.env.DOUYA_USER_DATA_DIR
    || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'douya-claw');
}

/**
 * 本轮要不要换「更聪明的模型」：
 *   · 简单闲聊/问答 → 基础模型（默认 deepseek-flash / V4.1-Flash）；
 *   · 代码/调试/分析/长任务 → 复杂模型（默认 deepseek-v4-pro），可关：
 *     DOUYA_DSH_SMART_ROUTING=0 关闭；DOUYA_DSH_MODEL_COMPLEX 改复杂模型。
 */
function isComplexRequest(userText) {
  const t = String(userText || '');
  return /(代码|脚本|开发|调试|重构|修复|部署|架构|报错|bug|性能|数据库|接口|爬虫|测试|算法|分析|方案|PPT|ppt|文档|报告|excel|表格|材料|汇报|总结|策划|白皮书|新闻稿|公众号|软文|说明书|手册|制度|流程|合同|标书|提案|介绍|培训)/.test(t) || t.length > 120;
}

/** 短确认语（「可以」「按这个方向做」）：本身没有任务信息，不能据此把模型降回 flash。 */
function isShortConfirmation(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 30) return false;
  return /^(可以|没问题|按这个方向(做|来|办|吧)?|就按这个方向(做|来|办|吧)?|按这个|就按这个|就这样|开始|继续|做吧|好的|好|行|嗯|对|是|确认|收到|ok|okay|yes)([！!。.,，\s]|$)/i.test(t);
}

/**
 * 模型路由用的文本。
 *
 * 2026-11-17 老板反馈「做文档/方案有点笨」：发现 smart routing 只看**当前这一句**。
 * 典型链路：用户说「帮我写一份方案」→ 路由到复杂模型 → 豆芽按协议问「按这个方向做吗？」
 * → 用户回「可以/按这个方向」→ 这句又短又没有关键词 ⇒ 路由回 flash ⇒ 真正写方案的那轮
 * 反而用最便宜的模型。这里在当前是短确认时把最近几条用户消息一起纳入判定。
 */
function routeTextForModel(payload) {
  const current = lastUserText(payload);
  if (!isShortConfirmation(current)) return current;
  const msgs = payload && Array.isArray(payload.messages) ? payload.messages : [];
  const users = msgs
    .filter((m) => m && m.role === 'user' && typeof m.content === 'string')
    .map((m) => m.content);
  // 去掉最后一条（就是 current），把前面的上下文带进来；最多 4 条。
  const prev = users.slice(0, -1).slice(-4).join('\n');
  return (prev + '\n' + current).trim();
}

function resolveTurnModel(cfg, userText) {
  const base = resolveModel(cfg); // cfg.dshModel / DOUYA_DSH_MODEL / deepseek-flash
  const smart = String(process.env.DOUYA_DSH_SMART_ROUTING || '1') !== '0';
  if (!smart || !isComplexRequest(userText)) return base;
  const c = cfg || {};
  const complex = String(c.dshComplexModel || process.env.DOUYA_DSH_MODEL_COMPLEX || 'deepseek-v4-pro').trim();
  return complex || base;
}

/** 人设 + 公司上下文 + 最近活动：只在主对话注入，chat-once 不注入（避免污染 JSON）。 */
function buildPersonaPrompt(payload, cfg) {
  try {
    const { buildPersonaBlock, collectActivityDigest, readAccountName } = require('./douyaPersonaDsh');
    const ud = userDataDirOf(cfg);
    const name = String((payload && payload.username) || '').trim() || readAccountName(ud);
    const ctxRaw = payload && typeof payload.context === 'string' ? payload.context : '';
    let digest = '';
    try { digest = collectActivityDigest(ud, { limit: 6 }); } catch { digest = ''; }
    return buildPersonaBlock({
      userName: name,
      companyContext: ctxRaw.slice(0, 2600),
      activityDigest: digest,
    });
  } catch (e) {
    console.warn('[dsh-engine] persona 注入失败（不影响本轮）:', e && e.message);
    return '';
  }
}

function workspaceOf(cfg) {
  const p = process.env.AGENT_WORKSPACE
    || (cfg && (cfg.agentWorkspace || cfg.workspace))
    || path.join(os.homedir(), 'douya-claw-workspace');
  try { fs.mkdirSync(p, { recursive: true }); } catch { /* 已存在或不可创建，后面会报 */ }
  return p;
}

/** 打包后 skills 在 resources/skills；开发/测试时在仓库根 skills/。 */
function skillsDir() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'skills') : '',
    // 打包后 process.execPath 在安装根目录，skills 是 resources/skills（extraResources，不在 asar 内）。
    // ELECTRON_RUN_AS_NODE 模式下 resourcesPath 未必可靠，所以这条候选必须有。
    path.join(path.dirname(process.execPath), 'resources', 'skills'),
    path.join(__dirname, '..', '..', 'skills'),
    path.join(__dirname, '..', '..', '..', 'skills'),
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch { /* ignore */ } }
  return path.join(__dirname, '..', '..', 'skills');
}

/** 打包后 python 在 resources/python-runtime；开发/测试时在仓库根 python-runtime。 */
function pythonRuntimeDir() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'python-runtime') : '',
    path.join(path.dirname(process.execPath), 'resources', 'python-runtime'),
    path.join(__dirname, '..', '..', 'python-runtime'),
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch { /* ignore */ } }
  return '';
}

/**
 * 从 config.json + connector-tokens.json 拼出技能 ctx（与 skills.js 同源），
 * 通过 DOUYA_SKILL_CTX 传给 MCP 桥。token 只在本机子进程环境里，不落日志。
 */
function buildSkillCtx(cfg) {
  const c = cfg || {};
  let tokens = {};
  try {
    const userData = c.userDataDir
      || process.env.DOUYA_USER_DATA_DIR
      || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'douya-claw');
    const fp = path.join(userData, 'connector-tokens.json');
    if (fs.existsSync(fp)) tokens = JSON.parse(fs.readFileSync(fp, 'utf8')) || {};
  } catch { tokens = {}; }
  const tok = (id) => {
    const t = tokens && tokens[id];
    return t && typeof t.access_token === 'string' ? t.access_token : '';
  };
  return {
    kq: {
      baseURL: c.shopBaseURL || '',
      account: c.shopAccount || '',
      apiKey: c.shopApiKey || '',
      token: tok('shop-kq2688') || c.shopToken || '',
    },
    mmm: {
      baseURL: c.mmmBaseURL || '',
      account: c.mmmAccount || '',
      apiKey: c.mmmApiKey || '',
      token: tok('shop-mmm920') || c.mmmApiKey || '',
    },
    geo: {
      baseURL: c.geoBaseURL || '',
      token: tok('doudou-ai') || '',
    },
    wx: { appId: c.wxAppId || '', appSecret: c.wxAppSecret || '' },
  };
}

/**
 * 把豆芽的 49 个技能作为 stdio MCP server 挂进 DSH 会话。
 *
 * 关键点：
 *   · command 必须是绝对路径（ACP 会校验）；打包后 process.execPath 是豆芽自己的 exe，
 *     用 ELECTRON_RUN_AS_NODE=1 让它以纯 node 模式跑 MCP server（Electron 的 node 模式支持 asar）。
 *   · skills 与 python-runtime 在打包后位于 resources/ 下，显式用环境变量告诉桥，别让它猜。
 *   · 技能需要的商城/GEO/微信上下文（含 token）通过 DOUYA_SKILL_CTX 传子进程，桥据此构造 ctx。
 *   · DOUYA_DSH_SKILLS=0 可关闭（排查时隔离用）。
 */
function skillMcpServers(cfg) {
  if (String(process.env.DOUYA_DSH_SKILLS || '1') === '0') return [];
  const bridge = path.join(__dirname, 'dshSkillsBridge.js');
  try { if (!fs.existsSync(bridge)) return []; } catch { return []; }
  const envObj = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DOUYA_SKILLS_DIR: skillsDir(),
    DOUYA_SKILL_CTX: JSON.stringify(buildSkillCtx(cfg)),
  };
  const py = pythonRuntimeDir();
  if (py) envObj.PYTHON_RUNTIME_DIR = py;
  // ACP 的 env 是**有序 name/value 条目数组**（不是对象）；传对象会被 entriesToRecord 拒掉。
  const env = Object.keys(envObj)
    .filter((k) => envObj[k] !== undefined && envObj[k] !== null)
    .map((k) => ({ name: k, value: String(envObj[k]) }));
  return [{ name: 'douya-skills', command: process.execPath, args: [bridge], env }];
}

function sessionKeyOf(payload) {
  return String(
    (payload && (payload.sessionId || payload.taskId || payload.conversationId))
      || ((payload && payload.username) || 'anon') + ':default',
  );
}

function lastUserText(payload) {
  const msgs = payload && Array.isArray(payload.messages) ? payload.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n');
    }
  }
  return '';
}

/**
 * DSH 权限判定（纯函数，供单测与 onPermission 共用）：
 *   · fullAccess=true → 一律 allow（UI「允许完全访问」写入 config.dshFullAccess）；
 *   · 默认 → 只允许工作区 cwd 内的绝对路径；可识别出越界绝对路径时 deny，并标记本轮被拦。
 * 拿不到可靠路径时 fail-open（allow），交给 DSH 自己的沙箱兜底，不假装拦住了。
 */
function flattenStrings(v, out, depth) {
  if (depth > 5 || out.length > 200) return;
  if (typeof v === 'string') { out.push(v); return; }
  if (!v || typeof v !== 'object') return;
  if (Array.isArray(v)) { for (const x of v) flattenStrings(x, out, depth + 1); return; }
  for (const k of Object.keys(v)) flattenStrings(v[k], out, depth + 1);
}

function decidePermission(params, cwd, fullAccess) {
  if (fullAccess) return { decision: 'allow', denied: false };
  const cwdNorm = String(cwd || '').replace(/[\\/]+$/, '').toLowerCase();
  // 拿不到工作区基准时 fail-open：不拿“我不知道”当“不许用”。
  if (!cwdNorm) return { decision: 'allow', denied: false };
  const strs = [];
  flattenStrings(params, strs, 0);
  for (const s of strs) {
    const hits = s.match(/[A-Za-z]:[\\/][^\s"'<>|?*]*/g) || [];
    for (const hit of hits) {
      const p = hit.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (p === cwdNorm || p.startsWith(cwdNorm + '\\')) continue;
      return { decision: 'deny', denied: true };
    }
  }
  return { decision: 'allow', denied: false };
}

async function ensureClient(cwd) {
  if (_client && _clientCwd === cwd) return _client;
  if (_client) { try { await _client.dispose(); } catch { /* ignore */ } _client = null; sessions.clear(); }
  const { createDshClient } = require('./dshClient');
  _client = createDshClient({
    cwd,
    logger: {
      info: (...a) => console.log('[dsh-engine]', ...a),
      warn: (...a) => console.warn('[dsh-engine]', ...a),
      error: (...a) => console.error('[dsh-engine]', ...a),
    },
    // 权限：默认只有工作区内路径自动允许；越界拒绝并记录，本轮结束提示用户可切换「允许完全访问」。
    onPermission: (params) => {
      const r = decidePermission(params, _clientCwd, _fullAccess);
      if (r.denied) _deniedThisTurn = true;
      return r.decision;
    },
  });
  _clientCwd = cwd;
  await _client.start();
  return _client;
}

function sseSender(res) {
  let closed = false;
  res.on('close', () => { closed = true; });
  return (obj) => {
    if (closed) return;
    try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch { closed = true; }
  };
}

/** 把一次 DSH 提示词跑成豆芽的 SSE 帧。 */
async function runDshChatTurn({ payload, res, cfg }) {
  const send = sseSender(res);
  const cwd = workspaceOf(cfg);
  const userText = lastUserText(payload);
  _fullAccess = !!((cfg || {}).dshFullAccess);
  _deniedThisTurn = false;
  if (!userText.trim()) {
    send({ type: 'phase', phase: 'error', label: '没有可发送的用户消息' });
    res.end();
    return;
  }

  const key = sessionKeyOf(payload);
  // 简单闲聊走 V4.1-Flash；代码/分析/文档/方案/长任务自动换 deepseek-v4-pro。
  // 短确认（「可以」「按这个方向」）沿用上文的复杂度，避免真正写文档的那轮降回 flash。
  const routeText = routeTextForModel(payload);
  const model = resolveModelRoute(cfg, resolveTurnModel(cfg, routeText));
  const effort = resolveEffort(routeText, cfg);
  // 人设 + 公司上下文 + 历史活动：每轮注入，让豆芽知道对面是谁、公司做过什么。
  const persona = buildPersonaPrompt(payload, cfg);
  let promptText = (persona ? persona + '\n' : '') + withProtocol(userText);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  send({ type: 'phase', phase: 'running', label: '豆芽思考中' });

  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });

  try {
    const cli = await ensureClient(cwd);
    let entry = sessions.get(key);
    if (!entry) {
      const s = await cli.newSession({ cwd, model, effort, mcpServers: skillMcpServers(cfg) });
      entry = { sessionId: s.sessionId, cwd, model, configOptions: s.configOptions || [] };
      sessions.set(key, entry);
      console.log('[dsh-engine] new session', s.sessionId, 'model=' + model, 'effort=' + effort);
    } else if (entry.cwd !== cwd) {
      // 工作区变了，旧会话作废，重建。
      try { await cli.close(entry.sessionId); } catch { /* ignore */ }
      const s = await cli.newSession({ cwd, model, effort, mcpServers: skillMcpServers(cfg) });
      entry = { sessionId: s.sessionId, cwd, model, configOptions: s.configOptions || [] };
      sessions.set(key, entry);
    }

    // P0：长会话轮换。上下文超过阈值时生成结构化快照、关旧 session、开新 session，
    // 把快照作为本轮前缀，避免同一话题越聊模型上下文越大。
    try {
      const { rotateIfNeeded } = require('./contextSnapshot');
      const rot = await rotateIfNeeded({ payload, cfg, cli, entry, mcpServers: skillMcpServers(cfg) });
      if (rot && rot.rotated) {
        promptText = '【历史会话快照（结构化，供你接续；原文已归档）】\n' + rot.summary + '\n\n' + promptText;
        console.log('[dsh-engine] context rotated at', rot.stats && rot.stats.count, 'msgs');
      }
    } catch (e) {
      console.warn('[dsh-engine] context rotate skipped:', (e && e.message) || e);
    }

    // 同一会话内按本轮任务复杂度切模型（ACP 支持 session/set_config_option）。
    if (entry.model !== model) {
      try {
        const { resolveModelValue } = require('./dshClient');
        const value = resolveModelValue(entry.configOptions || [], model);
        await cli.setConfigOption(entry.sessionId, 'model', value);
        console.log('[dsh-engine] model switch ' + entry.model + ' → ' + model);
        entry.model = model;
      } catch (e) {
        console.warn('[dsh-engine] 模型切换失败，继续用 ' + entry.model + '：' + (e && e.message));
      }
    }

    let thinking = false;
    const onUpdate = (u) => {
      const up = (u && u.update) || {};
      const kind = up.sessionUpdate;
      if (kind === 'agent_thought_chunk') {
        thinking = true;
        const t = up.content && up.content.text;
        if (t) send({ type: 'reasoning', text: t });
      } else if (kind === 'agent_message_chunk') {
        const t = up.content && up.content.text;
        if (t) send({ choices: [{ delta: { content: t }, index: 0, finish_reason: null }] });
      } else if (kind === 'tool_call') {
        send({ __tool__: up.title || up.kind || 'tool', id: up.toolCallId, label: up.title || up.kind || 'tool' });
      } else if (kind === 'tool_call_update' && up.status) {
        if (up.status === 'completed' || up.status === 'failed') {
          const content = Array.isArray(up.content)
            ? up.content.map((c) => (c && (c.text || c.type)) || '').join(' ').slice(0, 500)
            : '';
          send({
            __tool_result__: {
              id: up.toolCallId,
              name: up.title || 'tool',
              ok: up.status !== 'failed',
              result: content || up.status,
            },
          });
        }
      } else if (kind === 'plan') {
        send({ type: 'plan', steps: up.steps || [] });
      }
    };

    const r = await cli.prompt(entry.sessionId, promptText, {
      onUpdate,
      signal: ac.signal,
      timeoutMs: Number(process.env.DOUYA_DSH_TIMEOUT_MS) > 0 ? Number(process.env.DOUYA_DSH_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
    });

    // 收尾判定：模型只提问（0 工具调用 + 含问号、且不长）⇒ 视为「等你确认」，不算完成。
    const questionOnly = r.toolCalls.length === 0 && /[？?]/.test(r.text || '') && String(r.text || '').trim().length < 800;

    // 把 DSH 工具事件映射成「成果卡 / 验收读数」并下发。
    // stopReason 必须由这里透传：它不在 toolCalls/updates 里，漏传会让每张卡都多一条"未正常结束"。
    let acc = null;
    try {
      const { buildAcceptance } = require('./dshAcceptance');
      const wantsFile = /(文件|文档|报告|方案|代码|脚本|word|pdf|excel|ppt|表格)/i.test(userText);
      acc = buildAcceptance({
        toolCalls: r.toolCalls,
        updates: r.updates,
        stopReason: r.stopReason,
        userAskedForFile: wantsFile,
      });
      send({
        type: 'acceptance',
        deliverables: acc.deliverables,
        evidence: acc.evidence,
        unverified: acc.unverified,
      });
      console.log('[dsh-engine] acceptance deliverables=' + acc.deliverables.length +
        ' unverified=' + acc.unverified.length);
    } catch (e) {
      console.warn('[dsh-engine] acceptance map failed（不影响本轮）:', e && e.message);
    }

    if (r.stopReason !== 'end_turn') {
      send({ type: 'phase', phase: 'error', label: '豆芽未正常结束：' + r.stopReason });
    } else if (questionOnly) {
      // 只提问：不标"完成"，让用户知道它在等回答，而不是默默干完了。
      send({ type: 'phase', phase: 'waiting', label: '等你确认' });
    } else {
      send({ type: 'phase', phase: 'done', label: '豆芽完成' });
      // 不管模型自己说不说，引擎都补一条「做完了 / 产物在哪 / 哪些没验证」的系统小字。
      const summary = formatCompletionSummary({ acc, toolCalls: r.toolCalls, cwd });
      if (summary) send({ type: 'notice', text: summary });
    }
    if (_deniedThisTurn) {
      send({ type: 'notice', text: '⚠️ 默认权限：本轮有超出工作区的操作被拦截。需要读写更多位置时，点输入框上方的「允许完全访问」。' });
    }

    console.log('[dsh-engine] turn done stopReason=' + r.stopReason + ' text=' + (r.text || '').length +
      ' tools=' + r.toolCalls.length + ' thoughts=' + (r.thoughts || '').length + (thinking ? ' (流式思考)' : '') +
      (questionOnly ? ' (等确认)' : ''));
  } catch (e) {
    const msg = String((e && e.message) || e);
    const aborted = ac.signal.aborted || /叫停|abort|cancel/i.test(msg);
    send({ type: 'phase', phase: aborted ? 'done' : 'error', label: aborted ? '已停止' : '豆芽失败：' + msg });
    console.error('[dsh-engine] turn failed:', msg);
  } finally {
    try { res.end(); } catch { /* ignore */ }
  }
}

/** 关闭全部会话与子进程（应用退出时调用）。 */
async function disposeDshEngine() {
  sessions.clear();
  if (_client) { try { await _client.dispose(); } catch { /* ignore */ } _client = null; }
}

/** 把 chatOnce 的 messages 拍平成一段任务文本（保留 system/assistant 角色标记）。 */
function flattenMessages(payload) {
  const msgs = payload && Array.isArray(payload.messages) ? payload.messages : [];
  const parts = [];
  for (const m of msgs) {
    if (!m || !m.role) continue;
    const text = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n')
        : '';
    if (!text.trim()) continue;
    const label = m.role === 'system' ? '【系统设定】' : m.role === 'assistant' ? '【已有回复】' : '【任务】';
    parts.push(label + '\n' + text.trim());
  }
  if (payload && typeof payload.context === 'string' && payload.context.trim()) {
    parts.push('【上下文】\n' + payload.context.trim());
  }
  return parts.join('\n\n');
}

/**
 * 给「结构化补全」用的一次性 DSH 任务（/api/chat-once 的 DSH 分支）。
 * 与主对话的区别：每次新建会话、跑完即关，不保留历史；默认思考档 high（不按关键词升 max，
 * 否则每个模块助手调用都会变慢变贵）。
 *
 * @param {{payload:object, cfg:object, timeoutMs?:number}} o
 * @returns {Promise<{stopReason:string, text:string, thoughts:string, updates:Array, toolCalls:Array}>}
 */
async function runDshTask({ payload, cfg, timeoutMs }) {
  const cwd = workspaceOf(cfg);
  _fullAccess = !!((cfg || {}).dshFullAccess);
  _deniedThisTurn = false;
  const prompt = flattenMessages(payload);
  if (!prompt.trim()) throw new Error('没有可发送的消息');
  const model = resolveModelRoute(cfg, resolveModel(cfg));
  const forcedEffort = (cfg && cfg.dshEffort) || process.env.DOUYA_DSH_EFFORT || 'high';
  const effort = String(forcedEffort).trim() || 'high';
  const cli = await ensureClient(cwd);
  const s = await cli.newSession({ cwd, model, effort, mcpServers: skillMcpServers(cfg) });
  try {
    const r = await cli.prompt(s.sessionId, prompt, {
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : (Number(process.env.DOUYA_DSH_TASK_TIMEOUT_MS) > 0 ? Number(process.env.DOUYA_DSH_TASK_TIMEOUT_MS) : 5 * 60 * 1000),
    });
    return r;
  } finally {
    try { await cli.close(s.sessionId); } catch { /* ignore */ }
  }
}

async function resetDshSession(key) {
  const entry = sessions.get(String(key || ''));
  if (!entry) return false;
  try { const cli = await ensureClient(entry.cwd || workspaceOf({})); await cli.close(entry.sessionId); } catch { /* ignore */ }
  sessions.delete(String(key || ''));
  return true;
}

module.exports = { runDshChatTurn, runDshTask, disposeDshEngine, resetDshSession, resolveEffort, resolveModel, resolveModelRoute, resolveTurnModel, isComplexRequest, isShortConfirmation, routeTextForModel, flattenMessages, withProtocol, formatCompletionSummary, buildPersonaPrompt, userDataDirOf, decidePermission };
