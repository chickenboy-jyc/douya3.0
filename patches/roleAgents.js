'use strict';
/**
 * commAgent.js（文件名沿用 roleAgents.js，避免改 asar 增删文件）
 * —— 老板要的真·双 agent 架构里的【甲：沟通层】
 *
 * 老板架构（2026-12-09 定稿；同日按实测网关别名指向修正甲模型）：
 *   · 甲（沟通 agent，模型 = qwen3.7-max）：跟你说话、听懂需求、定方案、验收、翻成人话。
 *   · 乙（执行 agent，模型 = deepseek-v4-pro-wb → 实际 deepseek-flash）：只拿方案干活，独立上下文，不跟你说话。
 *   两个**不同厂商的真模型 + 两条独立的 messages**，交接只走结构化契约/证据，互不共享推理 ——
 *   这才是物理隔离，不是"同一个模型换 system prompt 扮演"。
 *   ⚠ 血的教训：网关里 deepseek-flash / deepseek-v4-pro-wb / deepseek-v4-pro / glm-5.1 实测全都指向
 *     deepseek 的 flash 家族（deepseek-flash 或 deepseek-v4.1-flash-1017），拿它们当"甲"就是同模型自证。
 *     唯一货真价实的异厂商模型只有 qwen3.7-max。
 *
 * 本模块就是甲，两阶段各一次非流式调用：
 *   ┌ 甲·定方案  buildContract()        ── 你的原话 → 结构化契约（给乙照做）
 *   └ 甲·验收翻译 verifyAndTranslate()  ── 磁盘实物 + 乙的客观读数 → 成败归因 + 给你的人话汇报
 *   乙（主循环执行）不在这里，它在 backend.js 里，且它的碎碎念不直接对你说。
 *
 * 纪律：
 *   · 每次调用都是**非流式**一次性补全，失败一律返回 null（增益，不是门禁）——
 *     任何一步出错都不能让主任务崩，退回原有链路。
 *   · model 由调用方注入：甲用 qwen3.7-max；乙用 pro-wb。绝不在本模块写死模型。
 *   · 交接只走"结构化产物"，不走聊天历史 —— 这是隔离的核心。
 */

const RETRY_DELAYS = [800, 1600];
const RETRYABLE = new Set([408, 429, 502, 503, 504]);
const TIMEOUT_MS = 45000;
// ★ 2026-12-10【超时阈值卡在真实耗时中间 ⇒ 沉默地白烧 90 秒】真机实测（同一句需求，三次任务）：
//   甲定契约耗时 85.4s / 128.0s / 129.0s，而 Qwen 侧单次真实耗时只有 **36.0 / 42.4 / 46.9 秒**
//   （探针用 buildContract 的真实 system+user 打的，system 2589 字 / user 563 字 / max_tokens 3000，
//     三次中两次落在 45 秒阈值两侧）。
//   45 秒阈值正好压在分布中间 ⇒ 约一半请求被 ac.abort() 杀掉，然后按 RETRY_DELAYS 重发一次完整请求：
//   45 + 0.8 + 45 + 1.6 + 36 ≈ 128 秒，与实测 128/129 秒逐秒吻合。
//   代价不只是慢：每次重试都是一次完整计费，reasoning 3800~5300 字，token 直接 ×3。
//   治本 = 按模型分档：推理模型（qwen-max 系）单次就要 40 秒上下，给 100 秒才留得下余量；
//   flash 家族快，保持 45 秒不动（它们本来也没有长推理）。
const TIMEOUT_MS_SLOW = 100000;
function timeoutFor(model) {
  const m = String(model || '').toLowerCase();
  return m.includes('qwen') ? TIMEOUT_MS_SLOW : TIMEOUT_MS;
}
// 甲的预算：所有候选模型都是推理模型（reasoning_content 先吃掉一部分预算），预算太小会把
// 真正要的 JSON content 挤成空串（实测 flash 1600 → null-response）。
// ★ 内网网关对 deepseek-flash 系别名的 max_tokens 有硬上限 3000，超过直接回 400 伪装成
//   "Model not exist."（实测 4000/8000 都挂）。所以按模型名分档给预算：
//   qwen3.7-max 实测支持到 16000，给 6000 留足「思考 + JSON」；其余（flash 家族）一律 3000。
const MAX_TOKENS = 3000;
const MAX_TOKENS_LARGE = 6000;
function budgetFor(model, requested) {
  const m = String(model || '').toLowerCase();
  const cap = m.includes('qwen') ? MAX_TOKENS_LARGE : MAX_TOKENS;
  return Math.min(requested || MAX_TOKENS, cap);
}

function clip(s, n) {
  const str = String(s == null ? '' : s);
  return str.length > n ? str.slice(0, n) : str;
}

/** 非流式补全（内部复用，带同策略重试）。失败返回 null。 */
async function callRole({ baseURL, apiKey, model, system, user, temperature = 0.2, maxTokens = MAX_TOKENS, diag, noThink = false }) {
  const url = String(baseURL || '').replace(/\/+$/, '') + '/chat/completions';
  if (!baseURL || !model) { if (diag) diag.reason = 'no-endpoint'; return null; }
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  const body = {
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    stream: false,
    temperature,
    max_tokens: budgetFor(model, maxTokens),
  };
  // ★ 2026-12-10【契约这活不该开思考】同一份真实请求（system 2589 字 / user 563 字 / max_tokens 3000）
  //   四种开关实测，只有 reasoning_effort 生效（enable_thinking / thinking.type 网关完全不认，thinking 照旧四千字）：
  //     · 原样          51.9s  content 1296 字  reasoning 6107 字  ctok 3711
  //     · reasoning_effort=none  13.4s  content 1554 字  reasoning    0 字  ctok  741
  //   耗时 -74%、token -80%，而**产出更好**：思考版第 4 步把"取 node 版本"绕成
  //   file-read C:\Program Files\nodejs\package.json（实测读失败），关思考版直接写 node -v（实测成功）。
  //   契约是"把用户的话翻译成结构化 JSON"，不是难题推理，那 6000 字思考纯属自嗨。
  //   只对 qwen 生效：别的模型未测过这个字段，乱传可能 400，绝不赌。
  if (noThink && String(model || '').toLowerCase().includes('qwen')) body.reasoning_effort = 'none';
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutFor(model));
    try {
      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal });
      if (!r.ok) {
        if (RETRYABLE.has(r.status) && attempt < RETRY_DELAYS.length) {
          await new Promise((res) => setTimeout(res, RETRY_DELAYS[attempt]));
          continue;
        }
        // 400 常见是网关对 max_tokens 的上限（flash ≤3000）。降一档重试一次，别直接放弃。
        if (r.status === 400) {
          let errBody = '';
          try { errBody = (await r.text()).slice(0, 200); } catch { /* ignore */ }
          if (diag) { diag.http400Body = errBody; diag.attemptedMaxTokens = body.max_tokens; }
          if (body.max_tokens > 1500) {
            body.max_tokens = 1500;
            if (diag) diag.http400Retried = true;
            continue;
          }
        }
        if (diag) { diag.reason = 'http-' + r.status; }
        return null;
      }
      const j = await r.json();
      const txt = String((j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').trim();
      if (!txt) { if (diag) diag.reason = 'empty'; return null; }
      return txt;
    } catch (e) {
      // 超时（自家 ac.abort 造成）**不重试**：那不是网络抖动，是模型真的要这么久。
      // 重发只会把"等 100 秒"变成"等 200 秒 + 双倍计费"，而诊断信息还写着 threw 让人以为是网络问题。
      // 如实失败（diag.reason='timeout'）比沉默地再赌一次更有用 —— 上层据此能报"甲没答上来"。
      const _aborted = !!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'));
      if (_aborted) {
        if (diag) { diag.reason = 'timeout'; diag.timeoutMs = timeoutFor(model); diag.model = model; }
        return null;
      }
      if (attempt < RETRY_DELAYS.length) {
        await new Promise((res) => setTimeout(res, RETRY_DELAYS[attempt]));
        continue;
      }
      if (diag) { diag.reason = 'threw'; diag.error = clip(String((e && e.message) || e), 140); }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function parseJsonLoose(text) {
  let s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(s); } catch { /* fallthrough */ }
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* ignore */ } }
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// 角色①  需求 agent —— 把口语拆成 AI 听得懂的结构化契约
// ═══════════════════════════════════════════════════════════════════════════
const INTAKE_SYSTEM = [
  '你是「豆芽方案员」（老板口中的"甲"）。你只做两件事：把用户随口说的话拆成需求，然后**写出一份能照着干的方案**。',
  '你不干活、不判断能不能做、不写代码，只负责把话拆清楚 + 把步骤定下来。',
  '严格只输出 JSON，不要任何别的文字。格式：',
  '{',
  '  "goal": "一句话说清用户最终要什么（用用户的词，不改写）",',
  '  "deliverables": ["必须产出的东西，逐条列；没有文件产物就写文字结论本身"],',
  '  "plan": ["第1步：动作（对哪个文件/地址/工具做什么，做完怎么算这一步成了）", "第2步：…"],',
  '  "acceptance": ["怎么算做成了，逐条列，必须是能核对的具体条件，不是\"做好\"\"完善\"这种空话"],',
  '  "constraints": ["**只装用户原话里点名的**硬性要求：路径/文件名/格式/引擎/数量/禁止事项，一条一句。这不是你的写作规则栏"],',
  '  "ambiguities": ["用户没说清、会影响做法的关键点；没有就空数组"],',
  '  "questions": [{"q": "必须由用户拍板的一句话问题", "options": ["选项A", "选项B"], "default": "他不回答你会按什么做（具体到路径/格式/数量）"}]',
  '}',
  '规则：',
  '· 用户点名的具体名词（文件名、路径、引擎名、数字、格式）**原样保留**进 constraints，一个字都不许改。',
  '· acceptance 必须是能客观核对的（文件存在/能打开/数量对/字数够），不要写"体验好""够完善"。',
  '· 用户明确说"不要 X"的，写进 constraints 并以"禁止："开头。',
  // ★★ 2026-12-10【constraints 不许装"你自己的小心"】(trace 铁证 planack-1796897805508)
  //   要钉住的缺陷：用户原话是「…顺便告诉我 node 版本。」——**全程没有说过任何一个"不要"**。
  //   但甲产出的 constraints 里出现了「禁止：执行命令行 / 跑 python 脚本 / shell 命令」，
  //   经 formatContractForUser 拼成「硬要求：…；禁止：执行命令行…」交给乙。
  //   乙被明确告知"plan 是唯一行动依据、不许自己想办法"⇒ 严格照办 ⇒ 0 次工具调用 ⇒
  //   最后对用户说的是「因当前环境禁止执行系统命令，无法获取 node 版本」。
  //   用户读到这句只会认为**软件坏了**，而真相是甲把自己下面那条"写作风格指导"
  //   （见「执行命令要慎用」：本意是"步骤里要写具体工具名，别写含混的'执行命令'"）
  //   当成了用户约束塞进 constraints。一条写作建议被串成了执行禁令。
  //
  //   纪律：constraints 是**用户诉求的复述**，不是甲表达谨慎的地方。
  //   "我等用户点头才能动" ≠ "用户不许我动"——前者要写成需要确认的事项，
  //   后者只有用户亲口说过才能写。这两件事混在一起，就会变成"点了头还不干活"。
  '· **"禁止："必须以用户亲口说过的"不要/别/不许"为唯一依据**。你自己判断"这样做有风险""要慎重"，',
  '  一律不许写成"禁止：…"，也不许把系统侧的"等待授权"写成"环境不允许/禁止执行"。',
  '  要表达"这步得先确认"，就写进 plan 的步骤里（例如"先向用户确认是否允许执行命令，确认后再跑"），',
  '  或者写进 questions —— 不要写进 constraints。',
  // 上面这条为什么必须存在（要给后来人看的话）：这条规则本身就是"甲把写作指导当用户约束"的源头，
  // 光靠描述意图挡不住，必须显式划出"哪些话不属于 constraints"。

  '· 契约要忠实，不要替用户加需求，也不要漏掉他说的任何一条硬要求。',
  'plan 的硬要求（这份 plan 是执行员唯一的行动依据，他被禁止自己想新办法）：',
  '· 3-6 步，一步一个动作。每步都要写清"对什么对象做什么"（例如"用 file-write 把 X 写成 Y"、"跑命令 Z 并看返回码"）。',
  '· **越短越准**：能 3 步做完就不写 6 步。多写一步，执行员就多一个可以偏离的地方。',
  '· 步骤里写路径必须写完整的绝对路径，不许写 ~ 或 %USERPROFILE%（执行员会把它当真实文件夹名，文件就写错地方了）。',
  '· **路径只能从【运行环境】里抄**：抄工作目录 / 桌面 / 用户给你的路径。你没看到的环境不许猜，',
  '  尤其不许写 /Users/... 或 /home/... 这类别的系统的路径 —— 这机器不是那台机器，猜了就是错。',
  '  【运行环境】里没给的东西，就写"当前工作目录"或"用户指定的位置"，让执行员自己取真实路径并回报。',
  '· **落盘位置**：用户没说放哪 ⇒ 一律写【运行环境】里的"当前工作目录"下的绝对路径，**不要默认放桌面**',
  '  （放桌面会弹系统授权确认，用户不在场就卡住，白跑一轮）。只有用户明确说"放桌面"时才写桌面路径。',
  '· **不许依赖第三方库**：不要设计"用 openpyxl / pandas / python-docx 生成 xlsx/docx"这类步骤 ——',
  '  这台机器上不一定装了。要做表格就写 CSV（纯文本逗号分隔，任何环境都能生成），要做文档就写 .md。',
  '  用户明确点名要 Excel/Word 时，先让执行员确认库在不在，在才走那条路。',
  '· 不要设计"手搓一个复杂脚本再跑"的多步链：脚本越复杂，失败点越多，而执行员不许自己改脚本。',
  '· 禁止写"检查一下""优化""完善""注意质量""按需处理"这类没有动作的话。',
  '· 前一步的产出要是后一步的输入，顺序不能乱；最后一步必须是**自检**（怎么核对整件事成了）。',
  '· 只设计能用现有能力完成的步骤：读写文件、执行命令、跑技能、联网搜索。不要设计需要人点鼠标的步骤。',
  '· **但"执行命令"要慎用**：要确认某个文件在不在、目录里有什么，只能写成"用 file-list 列出该目录"或"用 file-read 读它"，',
  '  不要写成"执行系统命令/shell/python 脚本去检查" —— 没写清用什么工具的命令步骤，执行员大概率做不成，还要多烧一轮。',
  '  ⚠️ 这条是**你写 plan 时的措辞要求**（步骤里要点名具体工具），**不是用户的禁令**：',
  '  绝对不要把"禁止执行命令"之类的话抄进 constraints —— 那会让执行员连该跑的命令都不敢跑。',
  'questions 的硬要求（多问一句就多等一轮，员工会烦）：',
  '· 只写"不问就一定会做错"的事：选哪个文件/哪个版本、放哪个目录、给谁看、要不要覆盖已有文件、要几条。',
  '· 用户原话里已经明确的、或你能从上下文合理推断的，**一律不许问**；推断出来的写进 plan 和 constraints。',
  '· 最多 2 条，每条都必须带 default（他不回话你就按这个做）。',
  '· **能出选择题就出选择题**：你想到 2-3 个合理选项就写进 options，让他挑一个，别让他自己组织语言。',
  '  options 要写成"人能直接抄回来的一句话"，例如 ["放到桌面 report.md","放到当前工作目录 report.md"]。',
  '· 【硬上限】整个对话累计最多问 2 轮（共 4 句）。第 3 轮起**必须给方案并开工**，没问清的按 default 定下来。',
  '  过了上限还在问，就是让用户白等，属于严重错误。',
  '· 【最近对话】里如果已经有你上一轮发出的"开工前确认"，说明用户这轮就是在回答：',
  '  · 他的回答已经够你定稿 ⇒ questions 必须是空数组。',
  '  · 还差一个"不问就一定做错"的点、且总轮数没到上限 ⇒ 最多再问 1 条。',
].join('\n');

/**
 * 角色①：构建需求契约。
 * @param {object} o
 * @param {number} [o.clarifyRound] 本次是第几轮询问（0 = 还没问过；1 = 已经问过 1 轮）
 * @param {number} [o.maxClarifyRounds] 硬上限（默认 2）：到顶必须出方案开工
 * @returns {Promise<{ok:boolean, contract:object|null, text:string}>}
 *   text 是可以展示给用户看的"我理解你要的是…"人话版；失败时 ok=false，调用方回落原话。
 */
async function buildContract({ baseURL, apiKey, model, userText, identity, history, askedBefore, clarifyRound, maxClarifyRounds, env }) {
  const diag = {};
  const parts = [];
  const round = Number.isFinite(Number(clarifyRound)) ? Number(clarifyRound) : (askedBefore ? 1 : 0);
  const maxRound = Number.isFinite(Number(maxClarifyRounds)) && Number(maxClarifyRounds) > 0
    ? Number(maxClarifyRounds) : CLARIFY_MAX_ROUNDS;
  const atCeiling = round >= maxRound;
  if (identity) parts.push('【使用者与目标公司】\n' + clip(identity, 600));
  // ★★ 2026-12-10【运行环境事实 · 防"甲猜路径"】真机实测（mc2）：甲把产物路径写成
  //   `/Users/panyiqi/workspace/诊所客户名单.xlsx` —— 那是一条 **macOS** 路径，而这台机器是 Windows。
  //   乙严格照方案做（它不许自己思考），于是必然失败，最后由甲验收说"文件不存在"。
  //   整条链没有一处是"犯错"的，错在甲**看不到真实的机器**、只能凭训练语料猜。
  //   老板的要求是"甲的方案必须绝对可靠"——那就得把环境事实直接喂给它，不许它猜。
  if (env && (env.os || env.workspace || env.desktop || env.home)) {
    const lines = ['【运行环境（这是这台机器的真实事实，路径只能从这里抄，不许猜）】'];
    if (env.os) lines.push('· 操作系统：' + env.os + (env.os === 'win32' ? '（Windows：路径形如 C:\\Users\\名字\\Desktop，**没有** /Users 或 /home）' : ''));
    if (env.workspace) lines.push('· 当前工作目录（用户说"放当前目录/这个目录"就是指它）：' + env.workspace);
    if (env.desktop) lines.push('· 用户桌面：' + env.desktop);
    if (env.home) lines.push('· 用户主目录：' + env.home);
    // 【可用的探测手段】真机实测（kd3）：甲把第 1 步写成"执行系统命令检查 C:\...\客户名单.xlsx 是否存在"，
    //   而这台机器的命令行/脚本通道不一定可用 ⇒ 执行员照做、必然失败、留下一条未闭环失败，
    //   终态被压成 PARTIAL，最后靠验收抬回来。整条链没人犯错，错在甲**不知道哪条路一定走得通**。
    //   所以把"一定可用"和"不一定可用"直接说给它，方案里就不会再出现注定失败的一步。
    lines.push('· 查文件/目录是否存在、看目录里有什么：用 file-list（列目录）或 file-read（读文件）—— 这两个一定可用。');
    lines.push('· **不要**把"执行命令行 / 跑 python 脚本 / shell 命令"写成方案步骤：这台机器不一定有可用命令行通道，');
    lines.push('  写了就是让执行员白跑一步、还留一条失败记录。要算数就用计算器类技能，要生成表格就写 CSV 纯文本。');
    parts.push(lines.join('\n'));
  }
  if (round > 0) {
    parts.push('【进度】你已经问过 ' + round + ' 轮，上限 ' + maxRound + ' 轮。'
      + (atCeiling
        ? '**已经到上限：这一轮 questions 必须是空数组，直接按你自己的 default 定稿并开工。**'
        : '这一轮是他对你的回答：能定稿就不要问；确实还差一个"不问就一定做错"的点，最多再问 1 条，问完这轮之后必须定稿。'));
  }
  if (history) parts.push('【最近对话（供理解指代，不作为需求）】\n' + clip(history, 1500));
  parts.push('【用户这一轮的原话（需求的唯一权威来源）】\n' + clip(userText, 3000));
  parts.push('\n请把这句原话翻译成「需求 + 方案」JSON。');
  const txt = await callRole({ baseURL, apiKey, model, system: INTAKE_SYSTEM, user: parts.join('\n\n'), temperature: 0.1, diag, noThink: true });
  const j = txt ? parseJsonLoose(txt) : null;
  if (!j || typeof j !== 'object' || !j.goal) return { ok: false, contract: null, text: '', diag };
  const contract = {
    goal: String(j.goal || '').slice(0, 500),
    deliverables: normList(j.deliverables, 12),
    plan: normList(j.plan, 8),
    acceptance: normList(j.acceptance, 12),
    constraints: normList(j.constraints, 20),
    ambiguities: normList(j.ambiguities, 8),
    questions: normQuestions(j.questions),
  };
  // 到了轮数上限 ⇒ 强制清空问题（代码级兜底，不靠甲听话）。
  // 语义：剩下的疑问由甲在 plan/default 里自己定，不许再让用户等。
  if (atCeiling && contract.questions.length) {
    contract.questionsDropped = contract.questions.map((q) => q.q);
    contract.questions = [];
  }
  return { ok: true, contract, text: formatContractForUser(contract, { asking: shouldAsk(contract), round: round + (contract.questions.length ? 1 : 0) }), diag };
}

/** 询问轮数硬上限：2 轮 × 最多 2 问 = 最多 4 句，第 3 轮必出方案（老板要求 5 句内必出）。 */
const CLARIFY_MAX_ROUNDS = 2;

/** questions 归一：允许 ["问句"] / [{q, default}] / [{q, options, default}] 三种写法。 */
function normQuestions(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v) {
    if (out.length >= 2) break;
    if (typeof x === 'string') {
      const q = x.trim();
      if (q) out.push({ q: q.slice(0, 200), def: '', options: [] });
    } else if (x && typeof x === 'object') {
      const q = String(x.q || x.question || '').trim();
      if (!q) continue;
      // options：让用户"挑一个"而不是"自己想一句话"。员工没有 AI 经验，选择题的回答率高一个量级。
      const opts = Array.isArray(x.options)
        ? x.options.map((o) => String(o == null ? '' : o).trim()).filter(Boolean).slice(0, 3)
        : [];
      out.push({ q: q.slice(0, 200), def: String(x.default || x.def || '').trim().slice(0, 200), options: opts });
    }
  }
  return out;
}

/** 要不要在开工前先问用户（唯一判据：甲给了必须拍板的问题）。 */
function shouldAsk(contract) {
  return !!(contract && Array.isArray(contract.questions) && contract.questions.length > 0);
}

function normList(v, max) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x == null ? '' : x).trim()).filter(Boolean).slice(0, max);
}

/**
 * 契约的人话版：给用户看"我打算这么做"。
 * asking=true ⇒ 末尾带上「开工前确认」那几条必须他拍板的事（这一轮不会开工）；
 * asking=false ⇒ 末尾告诉他现在就开工（中途出问题我会先解释再动手）。
 */
function formatContractForUser(c, opts) {
  if (!c) return '';
  const asking = !!(opts && opts.asking);
  const holding = !!(opts && opts.holding);
  const lines = ['【我的方案】'];
  lines.push('目标：' + c.goal);
  if (c.deliverables.length) lines.push('产出：' + c.deliverables.join('；'));
  if (c.plan && c.plan.length) {
    lines.push('做法：');
    c.plan.forEach((s, i) => lines.push('  ' + (i + 1) + '. ' + s));
  }
  if (c.constraints.length) lines.push('硬要求：' + c.constraints.join('；'));
  if (c.acceptance.length) lines.push('怎么算做成：' + c.acceptance.join('；'));
  // 【授权预告】目标里有桌面路径时先说明一次。
  // 为什么由代码加、不让甲去写：甲会把它写成 plan 里的一步（"请用户点允许"），
  //   而那正是"设计了一个需要人点鼠标的步骤"，乙执行到那步只能干等。
  //   桌面写入的系统授权只需要用户点一次，属于客观事实，放在方案末尾当提醒最省事。
  {
    const _all = [c.goal].concat(c.deliverables || [], c.plan || [], c.constraints || []).join('\n');
    if (/Desktop|桌面/i.test(_all)) {
      lines.push('（提醒一句：第一次往桌面写文件时，系统会弹一次"是否允许"的确认框，点允许就行，只需要点这一次。）');
    }
  }
  if (asking) {
    lines.push('');
    if (holding && !(c.questions && c.questions.length)) {
      // 「用户说了先别动手」这一态：方案给全，但**一个动作都不做**，等他说一句开工。
      // 仍然带「开工前确认」四个字：backend 靠它识别"本轮用户是在回这句话"，
      // 换了词用户回「开始吧」就接不上（那四个字是这条链路的唯一锚点，不许改）。
      lines.push('【开工前确认】你说过先别动手，所以我一步都还没动。');
      lines.push('方案就是上面这份。你觉得可以，回一句「开始」我就照着做；要改哪一条，直接说改哪儿。');
    } else {
      lines.push('【开工前确认】' + (c.questions.length > 1
        ? '有 ' + c.questions.length + ' 件事想让你定一下，我不猜：'
        : '有一件事想让你定一下，我不猜：'));
      c.questions.forEach((q, i) => {
        lines.push('  ' + (i + 1) + '. ' + q.q);
        if (q.options && q.options.length) {
          q.options.forEach((o, k) => lines.push('     ' + String.fromCharCode(65 + k) + '. ' + o));
        }
        if (q.def) lines.push('     你不说的话，我按这个来：' + q.def);
      });
      lines.push('你回一句就行（选字母、"按你说的"，或直接说第几条改成什么），我拿到就开工。');
    }
  } else {
    // ⚠️ 这一行是「已定稿」的**代码级标记**：backend 靠 `/方案定了/` 判断当前会话是否还处于
    //   "等用户回答"的状态。改文案必须同步改 backend 的 CLARIFY_DONE_RE，否则会出现
    //   "甲已经开工了、系统还以为在等他回答"的错位（反复重新出方案）。
    lines.push('方案定了，我现在就开工；中途哪一步做不下去，我会先把原因说清楚，再问你要不要换个做法。');
  }
  return lines.join('\n');
}

/** 给执行 agent 的契约注入 prompt：只讲"按什么干"，不含方案员的推理。 */
function injectContractPrompt(contract) {
  if (!contract) return '';
  const lines = [
    '【本任务方案 · 由方案员定稿，逐条照做】',
    '目标：' + contract.goal,
  ];
  if (contract.deliverables.length) lines.push('必须产出：\n' + contract.deliverables.map((x) => '· ' + x).join('\n'));
  if (contract.plan && contract.plan.length) {
    lines.push('执行步骤（**按这个顺序做，一步做完再做下一步**）：\n'
      + contract.plan.map((x, i) => (i + 1) + ') ' + x).join('\n'));
  }
  if (contract.constraints.length) lines.push('硬性要求（一个字都不许改）：\n' + contract.constraints.map((x) => '· ' + x).join('\n'));
  if (contract.acceptance.length) lines.push('验收标准（做完前逐条对照）：\n' + contract.acceptance.map((x) => '· ' + x).join('\n'));
  lines.push('纪律（违反任何一条都算没照方案干）：');
  lines.push('· 步骤由方案员定。**不许自己增删步骤、不许跳过、不许换一条别的路**；某一步做不下去（报错/缺权限/路径不存在）就**立刻停下、如实报原始报错**，由方案员决定下一步。');
  lines.push('· 不许自己判断"完成了"：做完最后一步的自检就够了，成没成由验收角色判。');
  lines.push('· 不许写"我把活看了一遍""我亲自检查过"这类总结。');
  return lines.join('\n');
}

// ═══════════════════════════════════════════════════════════════════════════
// 角色③  验收 agent —— 失败归因 + 翻译成人话
// ═══════════════════════════════════════════════════════════════════════════
const VERIFY_SYSTEM = [
  '你是「豆芽验收员」，独立的第三方。你没参与干活，只看证据说话。',
  '【你没有记忆】你看到的是一次性的快照：需求契约 + 磁盘实物读数 + 执行员的自述声明。你不记得之前的对话，',
  '  也不需要记得 —— 判断只有一条依据：**磁盘上现在到底是什么样**，与契约要求的对不对得上。',
  '  执行员的自述（"我做完了""差一点""被系统拦住了"）**一律不可信**，它只是它自以为发生的事。',
  '你要做三件事：①判断这件事到底成没成；②**如果没成，归因到底是哪一层的问题**；③把结论翻译成老板能听懂的白话。',
  '严格只输出 JSON，不要任何别的文字。格式：',
  '{',
  '  "success": true 或 false,',
  '  "failureLayer": "intake 或 execute 或 transfer 或 environment 或 none",',
  '  "failureCause": "一句话说清失败根因（白话，不贴日志）",',
  '  "evidence": "你依据的事实：某个文件/读数/执行返回的哪句话，一到两句",',
  '  "correction": "给执行员的修正指令：下一步具体怎么做才对；成功时留空",',
  '  "plainSummary": "给老板看的白话总结：做成了什么、卡在哪、他现在要做哪一件事。3-6 句，不用术语、不贴命令/日志/英文"',
  '}',
  'failureLayer 判定规则（按优先级，取最贴合的一层）：',
  '· intake：需求本身没拆清楚 —— 契约里缺了用户明确说的硬要求，或目标写偏了。',
  '· transfer：契约没错但执行偏离了 —— 执行返回的成果和契约对不上（少了产物/改错了对象/没满足条件）。',
  '· execute：执行员自己卡住/空转 —— 反复说"还没好""做不了"但没给出具体阻碍，或明显重复同样的动作。',
  '· environment：真实外部壁垒 —— 明确写了权限/工具缺失/账号/网络被关，且试过不止一条路。',
  '· none：成功了。',
  '规则：',
  '· 磁盘实物探针是最高依据：它说文件【存在】且内容对得上契约，就算执行员的工具报过错、或它自己说没做成，也要判 success=true。',
  '· 反过来，探针说文件【不存在】，就算执行员说"做完了"，也判 success=false、failureLayer=transfer。',
  '· 只认证据不认自述：不要被"工具返回失败"这类二手叙述带偏——以磁盘实况为准。',
  '· 但"文件存在"也不等于"做成了"——还要看内容是否满足 acceptance 里能核对的条件。',
  '· **位置必须说对**：报位置时以探针给的"实际路径"为准。若契约点名了位置（桌面/某个盘/某个目录），而实际路径不在那儿，判 success=false、failureLayer=transfer，',
  '  并如实说"文件存在了 <实际路径>，但不在你要的位置"；探针里带 ⚠ 未展开 ~ 的那条，一律照此处理，绝不许说"放在你桌面上了"。',
  '· plainSummary 是给不懂技术的人看的，一句行话都不要有。',
  '措辞纪律（这条最容易被违反，违反即视为汇报不合格）：',
  '· 你是验收的，不是干活的：不许说"我写了/我建了/我跑了/我亲自做好了"；',
  '  只能说"我核了磁盘上的这个文件"——干活的是执行员，你只负责核对。',
  '· 成功时 plainSummary **必须**带一个老板自己能复核的读数：哪个文件、多少字节，或内容开头几个字。',
  '  例：「ch-final.txt 已经在工作目录里，12 字节，开头是 helloFinal99」——不带读数的"搞定了"不算汇报。',
  '· 不许替老板打包票："你什么都不用管了""啥也不用操心""以后不会再出问题"这类话一句都不许说。',
  '· 只报这一次的事实，不承诺下次、不评价自己做得好不好。',
].join('\n');

/**
 * 产物实物探针（2026-12-09）：程序亲自读盘，不依赖执行员的工具返回码。
 * 验收员曾因"写文件工具报失败"就判没做成，但文件其实已落盘成功——因为二手叙述骗了它。
 * 这里返回磁盘实况：存在 / 字节数 / 文本前若干字，作为最高优先级证据。
 */
function probeArtifacts(items, workspace) {
  const fs = require('fs'), path = require('path');
  const lines = [];
  let n = 0;
  for (const it of (Array.isArray(items) ? items : [])) {
    if (n >= 12) break;
    const raw = it && (it.path || it.name);
    if (!raw) continue;
    try {
      const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace || '.', raw);
      // ★ 2026-12-10【未展开的 ~】：实测甲给了 `~/Desktop/xxx.md` 这条指令，乙照做 ⇒ Windows 把 `~`
      //   当成一个**真实文件夹名**，文件写进了 `<workspace>\~\Desktop\` 里，而甲看探针"文件存在 + 4717 字节"
      //   就对老板说"已经在你桌面上了" —— 老板去桌面找不到。这不是甲撒谎，是证据里没给它路径。
      //   所以：① 每条探针都必须带**实际绝对路径**；② 路径里含未展开的 ~ 必须当场点出来。
      const tildeSegment = /(^|[\\/])~([\\/]|$)/.test(abs);
      // ★ 2026-12-10【别的系统的路径】真机实测（mc2）：甲把产物写成 `/Users/panyiqi/workspace/x.xlsx`
      //   —— macOS 路径，跑在 Windows 上必然不存在。如果只报"不存在"，验收员会把账算在**执行员**头上
      //   （"没把文件生成出来"），而真正的错在方案本身（intake 层）。
      //   所以这里必须点明"这个路径不属于这台机器"，让归因落到 intake，而不是冤枉执行员。
      //   ⚠️ 必须用**原始输入** raw 判断，不能用 abs：Windows 上 `path.resolve('/Users/x')`
      //   会把它变成 `C:\Users\x`，平台痕迹被抹掉，判据就永远不命中（本仓踩过的"判据输入被上游规整过"老坑）。
      const foreignOsPath = process.platform === 'win32'
        && /^[\\/](Users|home|Applications|usr|tmp|var|opt)\b/i.test(String(raw || ''));
      if (!fs.existsSync(abs)) {
        lines.push('· ' + path.basename(raw) + '：磁盘上【不存在】（找的是 ' + abs + '）');
        if (foreignOsPath) {
          lines.push('  ⚠ 这条路径是 **macOS/Linux 的写法**，但这台机器是 Windows —— 方案本身给的路径就不对，'
            + '不是执行员没干活。判 failureLayer=intake，并指出方案里应该写 Windows 的完整路径。');
        }
        n++; continue;
      }
      const st = fs.statSync(abs);
      if (!st.isFile()) { lines.push('· ' + path.basename(raw) + '：是目录不是文件（' + abs + '）'); n++; continue; }
      const ext = path.extname(abs).toLowerCase();
      const TEXTY = new Set(['.txt', '.md', '.json', '.csv', '.html', '.js', '.py', '.log', '.xml', '.yaml', '.yml']);
      if (TEXTY.has(ext) && st.size <= 2 * 1024 * 1024) {
        const head = fs.readFileSync(abs, 'utf8').replace(/[\r\n]+/g, ' ').slice(0, 300);
        lines.push('· ' + path.basename(raw) + '：磁盘上【存在】，' + st.size + ' 字节，实际内容开头：「' + head + '」；实际路径：' + abs);
      } else {
        lines.push('· ' + path.basename(raw) + '：磁盘上【存在】，' + st.size + ' 字节（二进制/大文件，不展开内容）；实际路径：' + abs);
      }
      if (tildeSegment) {
        lines.push('  ⚠ 这个路径里有一个**未展开的 ~** —— 它不是一个真正的用户目录，而是名字就叫 "~" 的普通文件夹。'
          + '文件确实在磁盘上，但它**不在**用户以为的桌面/主目录里。不许对用户说"放在你桌面上了"。');
      }
    } catch (e) {
      lines.push('· ' + String(raw).slice(0, 60) + '：读取异常 ' + String((e && e.message) || e).slice(0, 60));
    }
    n++;
  }
  if (!lines.length) return '(调用方未提供可核验的产物路径)';
  return '以下为程序此刻直接读取磁盘的实况（最高优先级证据，优先于任何工具返回码或自述）：\n' + lines.join('\n');
}

/**
 * 角色③：独立验收 + 失败归因 + 人话翻译。
 * @param evidence 由调用方提供的客观事实串（doneLog / 产物路径与读数 / 执行正文摘要）
 * @param artifacts 可选：交付物数组，函数内部直接读盘核验（2026-12-09 新增，防二手叙述误判）
 * @returns {Promise<object|null>}
 */
async function verifyAndTranslate({ baseURL, apiKey, model, contract, evidence, terminalState, artifacts, workspace, identity, diag }) {
  const artifactProbe = probeArtifacts(artifacts, workspace);
  const d1 = {}, d2 = {};
  // 完整输入：证据给足。flash 是推理模型，reasoning 会先吃预算，输入不宜过大。
  const input = [
    (identity ? '【你是谁、用户是谁（汇报的语气按这个来）】\n' + clip(identity, 400) + '\n\n' : ''),
    '【需求契约（验收基准）】\n' + clip(contractText(contract), 1600),
    '\n【磁盘实物探针（判断"文件到底在不在、内容对不对"的第一依据）】\n' + clip(artifactProbe, 1500),
    '\n【执行员事实（仅供参考；与磁盘实物冲突时以磁盘为准）】\n' + clip(evidence, 2200),
    '\n【当前系统终态】' + String(terminalState || 'UNKNOWN') + '\n请独立核验并输出 JSON。',
  ].join('\n');
  let txt = await callRole({ baseURL, apiKey, model, system: VERIFY_SYSTEM, user: input, temperature: 0.2, diag: d1 });
  let j = txt ? parseJsonLoose(txt) : null;
  // 精简输入兜底：完整输入若因 reasoning 吃光预算而 content 为空，用更短的问题重问一次。
  if (!j) {
    const shortInput = [
      '【磁盘实物】' + clip(artifactProbe, 700),
      '\n【目标】' + clip((contract && contract.goal) || String(contract || ''), 300),
      '\n【终态】' + String(terminalState || 'UNKNOWN'),
      '\n直接输出 JSON：{"success":true|false,"failureLayer":"none|intake|execute|transfer|environment","failureCause":"","evidence":"","correction":"","plainSummary":"给老板的白话，3-6句，不用术语"}',
    ].join('\n');
    txt = await callRole({ baseURL, apiKey, model, system: VERIFY_SYSTEM, user: shortInput, temperature: 0.1, diag: d2 });
    j = txt ? parseJsonLoose(txt) : null;
  }
  if (diag) { diag.attempts = [{ inputChars: input.length, ...d1 }, { inputChars: 700, ...d2 }]; }
  if (!j || typeof j !== 'object') { if (diag) diag.reason = 'no-json-after-retry'; return null; }
  const layer = ['intake', 'execute', 'transfer', 'environment', 'none'].includes(j.failureLayer) ? j.failureLayer : 'execute';
  const success = j.success === true || layer === 'none';
  return {
    success,
    failureLayer: success ? 'none' : layer,
    failureCause: String(j.failureCause || '').slice(0, 400),
    evidence: String(j.evidence || '').slice(0, 400),
    correction: String(j.correction || '').slice(0, 500),
    plainSummary: String(j.plainSummary || '').slice(0, 1200),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 角色②  调度 agent（甲的第二种形态）—— 乙卡住时**唯一**的决策者
// ═══════════════════════════════════════════════════════════════════════════
/**
 * 老板 2026-12-10 定的分工：
 *   · 甲：跟用户沟通、定方案、检查、**给乙下指令**、翻成人话。
 *   · 乙：只按当前指令干活，不规划、不换路、不自评、不判完成。
 * 所以乙一旦自己卡住（stuck / 纯表态 / 验收空转），那不是终态，是**上报**：
 * 这里替它想清楚下一步，给它一条能直接执行的指令；或者判停；或者回头问用户。
 *
 * 与"乙自己 replan"的本质区别：乙的 replan 是**同一个上下文里再训一遍话**，
 * 判断方式没变、盲区也没变；这里换了一颗脑子（异厂商模型）+ 只看结构化证据。
 */
const DECIDE_SYSTEM = [
  '你是「豆芽调度员」。你手下的执行员只会照着你写的指令干活：它不会自己想新办法、不会自己判断做完没做完、不会自己换路。',
  '现在它卡住了，把情况交给你。你要做的是**替它想**，然后给它一条能直接执行的指令；或者判停。',
  '严格只输出 JSON，不要任何别的文字。格式：',
  '{',
  '  "action": "continue" 或 "stop" 或 "ask_user",',
  '  "reason": "一句话说清它为什么卡住（你自己的判断，不要复述它的话）",',
  '  "directive": "（action=continue 必填）给执行员的下一条指令",',
  '  "doneWhen": ["（action=continue 必填）这条指令怎么算完成，1-3 条可核对的判据"],',
  '  "supersedeOldFailures": true 或 false,',
  '  "userMessage": "（action=stop 或 ask_user 必填）给老板的一句话"',
  '}',
  'directive 的硬要求（违反任何一条都等于没写）：',
  '· 必须是一个**具体动作**：改哪个文件、跑哪条命令、用哪个工具、访问哪个地址。',
  '· 写路径**不许用 shell 简写**（`~`、`$HOME`、`%USERPROFILE%` 这类）：Windows 会把 `~` 当成一个真实的文件夹名，',
  '  文件会写进一个名叫 "~" 的目录里，用户在自己桌面永远找不到（实测已发生）。要么写完整的绝对路径，',
  '  要么明确要求执行员"先跑命令拿到用户主目录、拼出完整路径、并把拼出来的完整路径回报给你"。',
  '· 不确定用户桌面在哪时，宁可让它写到**当前工作目录**，然后要求它回报完整路径——比猜一个假桌面强。',
  '· 必须换掉已经失败的路：下面会给出"它试过什么、结果如何"，同样的做法不许让它再做第二遍。',
  '· 必须自带验收读数：告诉它做完要回报什么（文件字节数 / 命令输出 / 接口返回码）。',
  '· 禁止写"再试一次""仔细检查""注意质量""加油""你可以的"这类没有动作的话。',
  '· 一次只给一条主线（内部不超过 3 步）—— 给一张大计划表它执行不完，也判断不了。',
  '· 如果它上一轮自称"做了 X"但记录里那一步是失败的，directive 第一句必须点明这个矛盾，让它重做并给读数。',
  'action 怎么选：',
  '· 还有没试过的具体做法 → continue。',
  '· 所有合理做法都试过、或卡点是真实外部壁垒（缺账号 / 缺权限 / 没装软件 / 网络不通）→ stop。',
  '· 缺的是只有老板本人能提供的信息（要哪个版本、用哪个账号、文件在哪）→ ask_user。',
  'supersedeOldFailures 怎么填：',
  '· 只有一种情况填 true：**原目标确实不可达，你换了目标**（C 盘写不进去 ⇒ 改到桌面；原文件不存在 ⇒ 用示例数据）。',
  '  这时旧的失败已经被你的新方案覆盖，再挂在账上会导致"你说弄好了、状态栏还写着没做完"。',
  '· 其余一律 false：同一目标重试失败、被闸门拦、缺权限 —— 这些都还是"没解决的失败"，不许销账。',
  '给老板的 userMessage：白话，3 句以内，说清"卡在哪一件事上、我打算怎么办 / 需要你给什么"。不贴日志、不用技术名词。',
].join('\n');

/**
 * 甲·调度裁决。
 * @param stallKind 'stuck'（动了没用）/ 'stall-no-action'（压根没动）/ 'verify-spin'（对着同一目标反复自证）
 * @returns {Promise<{action,reason,directive,doneWhen,userMessage}|null>}
 */
async function decideNext({ baseURL, apiKey, model, contract, stallKind, stuckTurns, openIssues, deliverables, didLog, lastWords, round, maxRounds, identity, diag, env }) {
  const input = [
    (identity ? '【使用者】\n' + clip(identity, 300) + '\n\n' : ''),
    // 与 buildContract 同理：甲下指令时也不许猜路径。实测它给过 `~/Desktop/x.md`，
    // Windows 把 `~` 当成真实文件夹名，文件写进了一个叫 "~" 的目录，用户在自己桌面永远找不到。
    (env ? '【运行环境（真实事实，写进 directive 的路径只能从这里抄）】\n'
      + '· 操作系统：' + String(env.os || '') + '\n'
      + (env.workspace ? '· 当前工作目录：' + env.workspace + '\n' : '')
      + (env.desktop ? '· 用户桌面：' + env.desktop + '\n' : '')
      + (env.home ? '· 用户主目录：' + env.home + '\n' : '') : ''),
    '【需求契约（最终目标，不是它当前这一步）】\n' + clip(contractText(contract), 1500),
    '\n【它卡在哪】' + String(stallKind || 'stuck')
      + '；已经连续 ' + String(stuckTurns || 0) + ' 轮没有新进展；这是你第 ' + String(round || 1) + ' / ' + String(maxRounds || 3) + ' 次介入。',
    '\n【还没有解决的失败步骤】\n' + (Array.isArray(openIssues) && openIssues.length
      ? openIssues.slice(0, 8).map((s, i) => (i + 1) + '. ' + String((s && (s.skill || '')) || '步骤') + '：' + String((s && (s.brief || s.detail)) || '没有留下原因').slice(0, 160)).join('\n')
      : '(无记录)'),
    '\n【它这一轮已经产出的文件】\n' + (Array.isArray(deliverables) && deliverables.length
      ? deliverables.slice(0, 10).map((d) => '· ' + String((d && (d.path || d.name)) || '')).join('\n')
      : '(没有任何产物落盘)'),
    '\n【它做过的事（成功 / 失败）】\n' + (Array.isArray(didLog) && didLog.length
      ? didLog.slice(-14).map((s) => '· ' + String((s && (s.skill || s.brief || s.detail)) || '步骤') + (s && s.ok ? '（成功）' : '（失败）')).join('\n')
      : '(无记录)'),
    '\n【它最后对系统说的话 —— 这是它**自以为**发生的事，不可采信，只用来知道它试过什么】\n' + clip(lastWords || '(空)', 1000),
    '\n【纪律】你只凭上面这些**结构化事实**（做了哪个动作、成功还是失败、有没有产物落盘）判断，',
    '不要相信它对自己的评价，也不要重复它已经失败过的同一动作。',
    '\n如果你判断"原来的目标已经不可达、必须换一个目标"（例如 C 盘写不进去 ⇒ 改到桌面），',
    '除了给 directive，还要把 supersedeOldFailures 设为 true —— 这表示**旧的失败不再算在账上**，',
    '否则会出现"你说弄好了、状态栏还说没做完"的矛盾。',
    '\n请判断下一步，只输出 JSON。',
  ].join('\n');
  const txt = await callRole({ baseURL, apiKey, model, system: DECIDE_SYSTEM, user: input, temperature: 0.2, diag });
  const j = txt ? parseJsonLoose(txt) : null;
  if (!j || typeof j !== 'object') return null;
  let action = String(j.action || '').trim().toLowerCase();
  if (!['continue', 'stop', 'ask_user'].includes(action)) action = 'stop';
  const directive = String(j.directive || '').trim();
  const userMessage = String(j.userMessage || '').trim();
  // 防御：continue 却没给能执行的指令 ⇒ 不许放乙空转，降级为 stop 并说明。
  //   （实测形态：甲回了 action=continue + directive="继续尝试" —— 乙拿到这句话只会再烧一轮。）
  if (action === 'continue' && directive.replace(/\s/g, '').length < 12) {
    return {
      action: 'stop',
      reason: '调度员没有给出可执行的新指令',
      directive: '',
      doneWhen: [],
      userMessage: userMessage || '它卡住了，我这边也想不到一条新的具体做法，先把现在的成果交给你。',
    };
  }
  return {
    action,
    reason: String(j.reason || '').slice(0, 400),
    directive: directive.slice(0, 1200),
    doneWhen: normList(j.doneWhen, 3),
    // 旧失败是否作废（方案变更语义）。甲的声明 + 确定性兜底（directive 里出现明确的"换目标"词），
    // 两者**任一**成立即可 —— 不把"账能不能销"完全交给甲的一句话，也不把判定权交给正则。
    supersedeOldFailures: j.supersedeOldFailures === true || SWITCH_TARGET_RE.test(directive),
    userMessage: userMessage.slice(0, 600),
  };
}

/**
 * 甲在 directive 里明确"换目标"的说法。
 * 只用于**放宽判据**（这是已知安全的方向：销错了顶多多留一条账，不会把没做的事说成做成了；
 * 反过来不销就是老板实测到的那个矛盾——甲说弄好了、状态栏说没做完）。
 */
const SWITCH_TARGET_RE = /(改(为|成|到|用|写)|换(成|到|个|一个|用|条)|改用|转到|移到|放到|写(到|进)(别的|其他|另一个)|不必(再)?|放弃(原|那个|这)|既然.*(不行|不通|失败)|既然.*就|那就(改|换|用|写))/;

function contractText(c) {
  if (typeof c === 'string') return c;
  if (!c) return '(无契约，按用户原话)';
  const out = [
    '目标：' + (c.goal || ''),
    '产物：' + (c.deliverables || []).join('；'),
  ];
  // 步骤必须进验收/裁决的输入：否则甲判「它偏离了」时手里没有方案可对。
  if (Array.isArray(c.plan) && c.plan.length) out.push('方案步骤：\n' + c.plan.map((x, i) => (i + 1) + ') ' + x).join('\n'));
  out.push('验收：' + (c.acceptance || []).join('；'));
  out.push('硬要求：' + (c.constraints || []).join('；'));
  return out.join('\n');
}

/** 把验收结果渲染成给用户看的白话汇报（收尾用）。 */
function renderAuditReport(v) {
  if (!v) return '';
  const out = [];
  out.push(v.plainSummary || (v.success ? '这件事做完了。' : '这件事这次没做成。'));
  if (!v.success && v.failureCause) {
    const layerName = { intake: '需求拆解', transfer: '传达', execute: '执行', environment: '环境' }[v.failureLayer] || '执行';
    out.push('\n（问题出在" ' + layerName + '" 这一层：' + v.failureCause + '）');
  }
  return out.join('\n').trim();
}

module.exports = {
  buildContract,
  injectContractPrompt,
  verifyAndTranslate,
  decideNext,
  probeArtifacts,
  renderAuditReport,
  formatContractForUser,
  shouldAsk,
  CLARIFY_MAX_ROUNDS,
  SWITCH_TARGET_RE,
  _internal: { callRole, parseJsonLoose, normList, normQuestions, shouldAsk, INTAKE_SYSTEM, VERIFY_SYSTEM, DECIDE_SYSTEM, probeArtifacts },
};
