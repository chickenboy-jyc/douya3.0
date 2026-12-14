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

// ★ 2026-12-11【图纸 M4 · 提问级唯一裁判】甲只"申请"问，代码按客观事实定档。
// askPolicy.js 是新模块；生效包若尚未带入它，try/catch 降级到旧判据，绝不因依赖缺失崩主流程
// （延续本文件"每步失败都是增益、不是门禁"的纪律）。
let _askPolicy = null;
try { _askPolicy = require('./askPolicy.js'); } catch { _askPolicy = null; }

// ★ 2026-12-11【M14 · 技术选型】同样的降级纪律：模块不在就当作"没有选型结论"，走原行为。
let _techPick = null;
try { _techPick = require('./techPick.js'); } catch { _techPick = null; }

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
  // ★★ 2026-12-11【图纸 M4 · 收缩甲的职责 6→3】
  //   图纸 D4：甲只保留「拆需求定目标 / 验收归因 / 翻人话」三项理解类职责；
  //   「判要不要问用户」「乙卡住时决定换不换路」两项是纯调度/风险，不由你判。
  //   依据 D3：模型自我评估当判据 = 甲问就阻塞，跟"边界由代码查表"正面冲突。
  '【你的职责边界 · 硬约束】你只做三件事：① 听懂用户要什么；② 把没听懂的点写进 questions 并给出 default；③ 把结果翻成人话。',
  // ★ M14：职责从"拆需求"扩到"技术选型自己定" —— 这是老板第二次报障的核心。
  //   原文只写"把话拆清楚"，于是"用什么做"这件事在它的职责表里根本不存在，
  //   它只能要么抄用户的话、要么反问用户。
  '你还要**自己定技术方案**（用什么引擎/框架/语言、交付成什么形态）——那是工程判断，不是用户的偏好，不许反问用户。',
  '你不决定"要不要问用户"——那由代码按客观事实定档：你给了 default 的小选择会按默认直接做（不阻塞），只有删除/发布/支付/密钥这类不可逆的事才会等用户拍板。',
  '你不决定"乙卡住后换不换路"——同义重试最多 1 次，换工具/换目标属于换路，必须交由用户决定。',
  '任何 questions 都必须带 default（你不回话就按这个做）；只有真正不可逆的事可以不给 default，并标 level="blocking"。',
  // ★ M14：M6 那句「立项三问是唯一允许不带 default 的」现在只剩一问 —— 规模。
  //   原文把"技术栈"也算进去，等于告诉模型"技术栈可以不给默认答案、必须等用户"。
  '（唯一"明确允许不带 default"的是**做多大**：几个关卡 / 到什么程度算这一版够了。）',
  '严格只输出 JSON，不要任何别的文字。格式：',
  '{',
  '  "scope": "simple | project | uncertain（先判这条任务该走哪条路，判错了整件事的方向就错了）",',
  '  "goal": "一句话说清用户最终要什么（用用户的词，不改写）",',
  '  "deliverables": ["必须产出的东西，逐条列；没有文件产物就写文字结论本身"],',
  '  "plan": ["第1步：动作（对哪个文件/地址/工具做什么，做完怎么算这一步成了）", "第2步：…"],',
  '  "acceptance": ["怎么算做成了，逐条列，必须是能核对的具体条件，不是\"做好\"\"完善\"这种空话"],',
  '  "constraints": ["**只装用户原话里点名的**硬性要求：路径/文件名/格式/引擎/数量/禁止事项，一条一句。这不是你的写作规则栏"],',
  '  "ambiguities": ["用户没说清、会影响做法的关键点；没有就空数组"],',
  '  "questions": [{"q": "必须由用户拍板的一句话问题", "options": ["选项A", "选项B"], "default": "他不回答你会按什么做（具体到路径/格式/数量）", "level": "blocking 或 default"}]',
  '}',
  '规则：',
  '· 用户点名的具体名词（文件名、路径、引擎名、数字、格式）**原样保留**进 constraints，一个字都不许改。',
// ★★ 2026-12-11【M8 · scope 是"模型识别"，不是"模型决定"】
//   模型只负责认这条路是哪一类，走不走由代码按规则裁决（taskRouter.reconcile 单向棘轮）。
//   所以这里必须诚实标：标高了只是多花点时间，标低了会让一个该拆的活被当成一句话丢给执行员。
  '· **scope 怎么判**：',
  '  · simple = 一个动作就能交代完（建一个文件、查一个版本、列一个目录、改一个名字），且只有一个对象；',
  '  · project = 要拆多步、要编译/打包、要外部资源（模型/贴图/音频）、要多个文件、要组织内容（方案/报告/分析），',
  '    或者成品是一个有名字的东西（游戏 / App / 系统 / 网站 / 小程序 / 看板）；',
  '  · uncertain = 你真的判不出来（例如需求只有「把这个整理一下」，前提不明）。',
  '  **不许为了早点开工硬写 simple**：代码会拿你写下的 plan 复核，plan 里出现工程动作就按棘轮升回去。',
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
// ★★ 2026-12-11【M8 · 拆开两种"禁止" —— 老板原话：「区分禁止自由发挥和禁止合理推理」】
//   原来只有下面这一句：「用户原话里已经明确的、或你能从上下文合理推断的，一律不许问；
//   推断出来的写进 plan 和 constraints」。它把两件性质相反的事绑在了一起：
//     · 不许**发明**用户没提的需求/禁令  ← 这条是对的，必须留（node 版本事故就是发明了禁令）
//     · 不许**推理**实现细节              ← 这条是错的，不推理就写不出 plan
//   绑在一起的后果：甲既不敢问，也不敢承认自己推了什么，只能把推断伪装成"用户要求"。
//   拆开后的分界线只有一条：**推理可以标，发明不行**。
  '· 用户原话里已经明确的，**不许再问**，直接用他的原话。',
  '· 你能从上下文合理推断的**实现细节**（怎么拆步、用哪个工具、文件放哪个子目录），可以推断，',
  '  但**必须标出来**：在那一句末尾加「（推的）」。标出来用户就能反驳；不标就等于替他定了。',
  '· **禁止自由发挥**：不许替用户加需求、加限制、加「禁止：…」。你判断「这样做有风险」「要慎重」，',
  '  不等于用户不许做 —— 前者写进 plan 当作提醒，后者只有用户亲口说过才能写进 constraints。',
  // ★★ 2026-12-11【M6 · 立项三问 —— 这条是本次报障的直接修复点】
  //   真机 trace（老板，2026-12-11）：需求「做一个 3D 真人 CS 游戏，要有关卡、敌人不要刷脸上、
  //   鼠标点击才开火、建模尽量精美」，甲**一个问题都没问**就开工，55 步烧光轮次，
  //   最后「模型没有返回任何内容」。老板的原话：
  //   「正常情况 用什么引擎 godot 还是网页 这些都没询问 游戏做成什么样子也没问 就开始干活」。
  //   根因就在上面这一行：这三项（栈 / 形态 / 规模）都满足"能从上下文合理推断"，
  //   于是被这条规则挡在门外；甲不敢问，只能自己定一个，定错了整件重做。
  //   为什么必须写成"例外"而不是新增一条并列规则：上面那条是**禁止式**表述，
  //   模型对禁止式的服从度高于新增式；不在禁止句里开口子，新规则会被它当成"建议"绕过。
  //
  // ★★ 2026-12-11 15:40【M14 · 老板第二次报障，把这三问拆开】──────────────────────
  //   老板原话：「其实最大的问题是 他只问需求 没有自己去想办法是不是用 godot 来做更好」。
  //   M6 把"技术栈"也塞进"必须问用户"，方向就是错的：用户是需求方，不是架构师。
  //   他答"引擎用啥"只会照着第一个选项点，那不是决策，是把判断责任转手给不懂的人。
  //   ⇒ 拆成两类，分界线是"有没有客观依据"：
  //     技术栈 / 交付形态 = 工程判断（有客观依据：需求特征 + 本机环境）→ **你自己定**
  //     规模 / 关卡数 / 做到什么程度 = 产品偏好（没有客观答案）→ 问用户
  '· 【必须问用户的】只有一件事：**做多大**（几个关卡 / 几个页面 / 到什么程度算这一版够了）。',
  '  写成 questions，标 level="blocking"，**不给 default**（给了就等于替他定了）。',
  '· 【不许问用户的】用什么技术/引擎/框架/语言、交付成什么形态（exe / 网页 / 桌面程序）。',
  '  这两项是**工程判断**，不是他的偏好 —— 问了他也只能猜，而你能算。',
  '  判断方法（看需求特征，不看他的偏好）：',
  '  · 3D / 有物理碰撞 / 有帧循环 / 要手柄手感 ⇒ 引擎（Godot）；',
  '  · 2D 轻交互 / 要发个链接给人看 ⇒ 单页 HTML；',
  '  · 要双击运行的桌面工具（不是游戏）⇒ Electron；',
  '  · 数据处理 / 批处理 ⇒ 脚本。',
  '  定了就在方案里写清"用什么 + 为什么 + 不认可可以换哪个"，**不要写成问句**。',
  '  上下文里如果有【技术选型结论】，直接采用它的结论，不要再自己判一遍、更不要推翻它去问用户。',
  '· 判据（命中任一就必须问"做多大"）：用户要的成品需要**多个文件** / 需要**编译或打包** /'
    + ' 需要**外部资源**（模型、贴图、音频、素材）/ 要**跑在桌面或手机上** / 用户说了"游戏、App、系统、平台、工具"这类成品名。',
  '· 什么不用问：用户已经说了"用 XX 做"或"就要个网页"，那技术栈和形态都不用再提（他的原话就是结论）；',
  '  用户已经说了"三关""一关就行"，规模也不用问。',
  '· 这一项**不受下面 2 轮 / 4 句的推广上限约束**（那是防"文件放哪"这种小事反复问的，不是防立项的）。',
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
async function buildContract({ baseURL, apiKey, model, userText, identity, history, askedBefore, clarifyRound, maxClarifyRounds, env, techPick, answers }) {
  const diag = {};
  const parts = [];
  const round = Number.isFinite(Number(clarifyRound)) ? Number(clarifyRound) : (askedBefore ? 1 : 0);
  const maxRound = Number.isFinite(Number(maxClarifyRounds)) && Number(maxClarifyRounds) > 0
    ? Number(maxClarifyRounds) : CLARIFY_MAX_ROUNDS;
  const atCeiling = round >= maxRound;
  // ★ M14：选型结论由调用方（backend）算好传进来；没传就在这条路上算一次（纯函数，零开销）。
  //   为什么不让 buildContract 自己去 infer：它要做两次（_m10Gate 与这里），
  //   而 _m10Gate 在更早的位置，同一个任务里算两次会得出同一个结果 —— 传进来更省也更可审计。
  const _pick = (techPick && typeof techPick === 'object' && 'pick' in techPick)
    ? techPick
    : (() => { try { return _techPick ? _techPick.infer(userText, env) : null; } catch { return null; } })();
  // ══【M11 · 2026-12-11】甲的需求理解退场（DOUYA_AGENT_A_INTAKE，默认 off）════════════
  // 砍的理由不是"慢"，是"它把乙教成了只会报告卡死的机器"：
  //   · injectContractPrompt 写着「某一步做不下去就立刻停下，由方案员决定下一步」，
  //     而方案员的介入配额 CTRL_MAX_ROUNDS 已被置 0（M7）⇒ 乙在等一个永不出现的救援；
  //   · buildContract 的环境事实段写着「不要把执行命令行写成方案步骤」⇒ 甲据此写
  //     「禁止：执行命令行」，乙连 node 版本都不敢查。
  //   · 标本 task_mxifut0f：39 轮 / 53.4 万 tokens / 0 产物，agentA/ctrl 记录 0 条。
  // 砍掉的"会问用户"必须由代码接回来，且比甲强：
  //   甲出 questions ⇒ _askNow ⇒ clarifyPause 是**代码保证**停机等回答；
  //   M10 的闸门拦工具后逼模型调 clarify_requirements 是**软约束**（模型可以不理）。
  //   所以这里仍然填 questions，交给原有的 clarifyPause 通道 —— 询问从「模型生成」变成
  //   「规则生成 + 代码保证」，同时省掉 85 秒的模型往返。
  // 回滚：DOUYA_AGENT_A_INTAKE=1（或 config.json 的 agentAIntake=true）。
  const AGENT_A_INTAKE = (() => {
    let v = process.env.DOUYA_AGENT_A_INTAKE;
    if ((v === undefined || v === '') && env && env.agentAIntake !== undefined) v = env.agentAIntake;
    if (v === undefined || v === '') return false;
    if (v === true || v === 1) return true;
    if (v === false || v === 0) return false;
    return !/^(0|off|false|no)$/i.test(String(v));
  })();
  if (!AGENT_A_INTAKE) {
    let _tr = null;
    try { _tr = require('./taskRouter'); } catch (e) { _tr = null; }
    const _ut = String(userText || '');
    let _route = null;
    try { _route = _tr && _tr.classify ? _tr.classify(_ut) : null; } catch (e) { _route = null; }
    let c = null;
    try { c = _tr ? _tr.minimalContract(_ut, _route, _pick, answers) : null; } catch (e) { c = null; }
    if (c) {
      // 该问什么由规则给（用户已经说过的就不问），到顶轮一律清空 —— 与原 atCeiling 同义。
      let qs = [];
      try {
        // ★ M14：把选型结论传给 clarifyQuestions —— 它据此**不再问「做成什么形态」**。
        if (_tr && _tr.clarifyQuestions) qs = _tr.clarifyQuestions(_ut, _route, _pick) || [];
      } catch (e) { qs = []; }
      // 规则契约只问一轮：第 2 轮起直接开工。
      // 甲能读懂「1A 2B 3B」这种答复并逐条落地，规则函数读不懂 —— FORM_SAID_RE 测的是原文，
      // 用户答的"A / 网页"不在词表里 ⇒ 会把同样三句一字不改地再问一遍（必然发生，不是概率问题）。
      // 与其复读，不如问一轮就干；用户答复里真没说清的，M10 的硬闸门（拦副作用动作 +
      // 回灌问题清单）还有一层兜底。
      // ★ 2026-12-14：到顶轮 / 第 2 轮起清空**需求类**问题（问过就别复读），
      //   但「改动范围」必须留下 —— 它问的不是需求，是"这次改到哪儿"。
      //   真机事故：第二轮说「把地鼠娘改成恐龙」，`round>=1` 把 qs 清空 ⇒ 一句话都没问，
      //   产物里擅自扩写成「恐龙娘」，exe 名与元数据还留着旧名字。
      if (atCeiling || round >= 1) qs = qs.filter((x) => x && x.why === '改动范围');
      // 用户说「不用问 / 直接做」就是明确授权。backend 的 _noAsk 管得到它自己那条路，
      // 管不到这里的短路分支（短路在 buildContract 内部返回，不经过 backend 的 _askNow 前判断），
      // 所以这里必须自己判一次，否则「不用问，直接做一个贪吃蛇」会被反问三句。
      if (/(\u522b\u95ee|\u4e0d\u7528\u95ee|\u4e0d\u8981\u95ee|\u76f4\u63a5\u505a|\u76f4\u63a5\u5e72|\u4f60\u51b3\u5b9a|\u968f\u4fbf|\u4f60\u770b\u7740\u529e)/.test(_ut)) qs = [];
      c.questions = qs.map((x) => ({
        q: x.q,
        options: Array.isArray(x.options) ? x.options : [],
        def: x.default || x.def || '',
        level: x.level || 'blocking',
        why: x.why || '',
      }));
      c.scopeAudited = c.scope;
      c.agentA = 'off';
      c.agentAWhy = '规则生成契约（甲退场 M11）：0 次模型调用，省 85 秒';
      const _asking = shouldAsk(c);
      return {
        ok: true,
        contract: c,
        text: formatContractForUser(c, { asking: _asking, round: round + (c.questions.length ? 1 : 0) }),
        diag: { skipped: 'agentA-intake-off', questions: c.questions.length, round: round, atCeiling: atCeiling },
      };
    }
  }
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
    // ★ M8：scope 必须落进契约 —— 否则模型识别得再准，归一化这一步丢掉就白识别了。
    // 这正是 M4 的教训：claimsBlock 算完即弃、normQuestions 丢掉 level，
    // 整套设计从第一天起数据流就是断的，而看裁判逻辑会以为它工作正常。
    scope: (() => {
      const v = String(j.scope || '').toLowerCase().trim();
      return (v === 'simple' || v === 'project' || v === 'uncertain') ? v : '';
    })(),
  };
  // ★★ 2026-12-11【M6 · 定档结果回写 questions —— 让"显示"和"阻塞"用同一份数据】
  //   为什么必须在这里做、不能只在 shouldAsk 里做：
  //   formatContractForUser 是**直接打印** q.def 的（"你不说的话，我按这个来：网页"）。
  //   如果只改 askPolicy.decideAsking，用户会同时看到两句话：
  //     「有一件事想让你定一下，我不猜：用什么引擎？」
  //     「你不说的话，我按这个来：网页」
  //   —— 后者把前者抹掉了，用户读完认为"不问也照样往下走"，于是真的不回答。
  //   这就是 M6 要治的形态：**问了但等于没问**。
  //   回写规则与 askPolicy 完全一致（不在这里另造一套判据）：
  //     · L0（重复/超配额）⇒ 从 questions 里移除，不再展示；
  //     · L4（阻塞型）⇒ def 置空，绝不打印"按这个来"；
  //     · L3（默认型）⇒ 保留 def，正常显示"你不说我就按 X"。
  if (contract.questions.length && _askPolicy && typeof _askPolicy.decideAsking === 'function') {
    try {
      const dec = _askPolicy.decideAsking(contract.questions);
      const L0 = _askPolicy.ASK_LEVEL && _askPolicy.ASK_LEVEL.L0;
      const L4 = _askPolicy.ASK_LEVEL && _askPolicy.ASK_LEVEL.L4;
      const kept = [];
      for (const it of dec.items) {
        if (it.level === L0) continue;
        kept.push({
          q: it.q,
          def: it.level === L4 ? '' : (it.def || ''),
          options: Array.isArray(it.options) ? it.options : [],
          level: it.level === L4 ? 'blocking' : 'default',
          ...(it.kind ? { kind: it.kind } : {}),
        });
      }
      contract.questions = kept;
      contract.askDecision = dec;   // 供 backend / trace 核对"为什么问 / 为什么不问"
    } catch { /* 降级：保留甲原样给的问题，行为与修前一致 */ }
  }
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
    // ★★ 2026-12-11【M6 · 上限 2 → 4，且必须保留 level】
    //   真机实测抓到两处静默丢数据，都发生在这里：
    //   ① 上限写死 2 ⇒ 甲按 M6 规则问出「栈 / 形态 / 规模」三条立项问题 + 一条小事时，
    //      第 3、4 条被**无声截掉**，用户只看到前两问，规模那一条永远问不出来。
    //      4 = 立项三问 + 1 条小事，正好是这一步需要的上限；再多由 askPolicy 的配额裁剪
    //      （maxDefault=3 / maxProject=3），不在这里硬砍 —— 硬砍会让"裁了多少"无法追溯。
    //   ② `level` 字段被丢掉 ⇒ askPolicy 的 claimsBlock 恒为 false ⇒ 甲写了 blocking 也无效。
    //      这是 M4 那套"甲只能申请、代码定档"从第一天起就没接上的原因：
    //      申请字段在归一化这一步就没了，后面的裁判永远收不到申请。
    if (out.length >= 4) break;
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
      const lv = String(x.level || x.askForm || x.kind || '').trim().toLowerCase();
      const item = { q: q.slice(0, 200), def: String(x.default || x.def || '').trim().slice(0, 200), options: opts };
      if (lv) item.level = lv;   // 申请信号原样带下去，由 askPolicy 定档（这里不判、不猜）
      out.push(item);
    }
  }
  return out;
}

/**
 * 要不要在开工前先问用户 —— 【图纸 M4 改造】
 * 旧判据："甲给了 questions 就问"（甲自我评估直接变阻塞，D3 的病根）。
 * 新判据：甲只申请，交给 askPolicy 按客观事实定档（有 default→L3 默认型不阻塞；
 *         不可逆/密钥→L4 阻塞型；配额裁剪）。旧模块保留为缺依赖时的降级路径。
 * 保持 boolean 返回，兼容 backend/formatContractForUser 两处老调用点。
 */
function shouldAsk(contract, cfg) {
  const qs = contract && Array.isArray(contract.questions) ? contract.questions : [];
  // 关键：旧接口 shouldAsk 的语义是"暂停开工等用户"（backend 据此进 clarifyPause），
  // 所以只有 L4 阻塞型才 true；L3 默认型说完按默认走、不暂停，否则用户走开照样卡死。
  if (_askPolicy && typeof _askPolicy.decideAsking === 'function') {
    try { return _askPolicy.decideAsking(qs, cfg).shouldBlock === true; } catch { /* 降级 */ }
  }
  return qs.length > 0;
}

/** 【图纸 M4】详细裁决：逐条定档 + 配额 + 换路。backend 可用它决定"怎么问"而不只是"问不问"。 */
function decideAsking(contract, cfg) {
  const qs = contract && Array.isArray(contract.questions) ? contract.questions : [];
  if (_askPolicy && typeof _askPolicy.decideAsking === 'function') {
    try { return _askPolicy.decideAsking(qs, cfg); } catch { /* 降级 */ }
  }
  const asks = qs.length > 0;
  return { items: [], blocking: asks ? qs : [], defaulted: [], dropped: [],
    shouldBlock: asks, shouldAsk: asks, counts: { blocking: asks ? 1 : 0, defaulted: 0, dropped: 0 },
    source: 'roleAgents/shouldAsk(fallback)' };
}

/** 【图纸 M4】换路裁决：同义重试 1 次放行，换做法/超次必须问用户。 */
function decideRetry(directive, history, cfg) {
  if (_askPolicy && typeof _askPolicy.decideRetry === 'function') {
    try { return _askPolicy.decideRetry(directive, history, cfg); } catch { /* 降级 */ }
  }
  return { verdict: 'switch', count: 0, signature: '', needUser: true,
    why: 'askPolicy 缺失，保守判为需问用户（fail-safe）' };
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
  // ★★【M14 · 2026-12-11】把"我自己定的技术方案"摆到用户眼前 ─────────────────
  // 老板的诉求是「他自己想办法判断用 godot 更好」，不是"偷偷决定了不告诉我"。
  // 所以这里必须写出来，而且写成"我定了，你可以推翻"的口气：
  //   · 不写 ⇒ 用户不知道它凭什么做 exe，出事时只能说"你怎么又给我网页/又给我 exe"；
  //   · 写成问句 ⇒ 又退回到"让用户当架构师"。
  // 一行字解决两件事：让判断可审计，让推翻有入口。
  if (c.techChoice && c.techChoice.ok) {
    try {
      const head = (_techPick && _techPick.headline) ? _techPick.headline(c.techChoice) : '';
      if (head) lines.push(head);
    } catch { /* 降级：不打印这一行，不影响方案 */ }
  }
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
    } else if (opts && opts.card) {
      // ★ M12：问题由可点的选项卡承载（backend 紧跟一条 type:'clarify' 事件），正文不再列 A/B/C，
      //   否则文字版和卡片两份同时出现。但【开工前确认】这五个字必须留着：
      //   backend 的 pendingPlanConfirm / _clarifyRoundsAsked 靠它在历史消息里识别
      //   "这一轮用户是在回答"。它也是这条链路的唯一锚点，不许改词。
      lines.push('【开工前确认】下面 ' + c.questions.length
        + ' 件事想让你定一下 —— 点一下选项就行，拿不准就点「其他」自己写。');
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
  // ★ M14：技术选型结论直接进执行员上下文。
  //   为什么不能只靠 plan 第一条那一句：plan 是"步骤"，执行员会把它当成"参考顺序"里的一步，
  //   而选型是**约束**（不许改产物形态）。约束就得放在约束区，跟"硬性要求"平级。
  if (contract.techChoice && contract.techChoice.ok) {
    try {
      const b = (_techPick && _techPick.brief) ? _techPick.brief(contract.techChoice) : '';
      if (b) lines.push(b);
    } catch { /* 降级：不影响契约其余部分 */ }
  }
  lines.push('纪律：');
  // ★ M11：原句「不许换一条别的路；做不下去就立刻停下，由方案员决定下一步」——
  //   方案员的介入配额是 0（M7），这话等于让乙卡住后死等。改成「换路是你的活」。
  lines.push('· 上面的步骤是参考顺序，不是铁轨。某一步做不下去（报错 / 缺权限 / 路径不对 / 工具用法不对）⇒ **先自己换一条路**（换工具、换实现、换一条更简单的做法），换完在回复里写清「原路为什么走不通、改走哪条」。');
  // ★★【M13 · 2026-12-11】「本机没装」与「换产物形态」这两条，是 38 轮 0 产物的**授权来源**：
  //   原纪律把"本机没装"直接列成换路触发条件，还允许"换产物形态"⇒ 乙据此把
  //   「用 Godot 做双击运行的 exe」降级成「交一个网页」，而 Godot 其实装着。
  //   授权边界必须重画：缺工具 = 先装；产物形态 = 用户定的，不许自己改。
  lines.push('· ⚠「本机没装某个工具」**不是**换路的理由，那是「先把它装上」的理由。缺什么先补：包管理器装 → 装不了就下便携版（解压即用、不需要管理员）→ 实在不行才换一个**同类**的已装工具。补完再继续干活。');
  lines.push('· ⚠ 换路**不许改产物形态**：用户要双击运行的 exe/游戏，就交 exe/游戏，不能拿一个网页顶替（反过来也一样）。产物形态是用户定的，不是实现细节。真做不到，必须先在回复里说「我做不到 X，只能给你 Y，你要不要」，等用户点头；**不许把 Y 当成 X 交上去**。');
  // ★ M13：环境读数是真跑过命令的结果 —— 不许在读数面前凭印象否认。
  lines.push('· 上下文里如果有【本机环境读数】，那是**真的执行过探测**得到的路径和版本，以它为准。若是「X 在 <全路径>（不在 PATH，调它要用全路径）」，就直接用那个全路径调它，不许再说「本机没有这个工具」。');
  // ★ M11：不是「不许判断完成」，而是「必须给读数」—— 判断权在验收，但证据必须落地。
  lines.push('· 只有连着换两条路都走不通，才停下来如实报原始报错。**不要停在原地反复说同一句「我没有可用的通道」**—— 那对用户没有任何用。');
  lines.push('· 做完一步就说自己做到哪了，要给读数（文件路径 + 字节数 / 命令输出关键行 / 返回码）。不写「我把活看了一遍」「我亲自检查过」这类空话。');
  // ★★【M20 · 2026-12-11】运行验收的**唯一认据**必须开干之前就告诉它，不能等它失败一次再回灌。
  //   现场（trace task_mxiqqmwv_s8ms4x，复用现成 Godot 工程）：它 t32/t34 真的用 ctypes 起了 exe、
  //   读到 HWND 和 TITLE='Cat Jump 3D'，但因为**没人告诉过它**账本认的是哪一行，
  //   它没打印 `DOUYA_RUNTIME_ACCEPTANCE=`，账本里就没有运行记录 ⇒ 判 unverified ⇒
  //   terminal 落 PARTIAL，收尾变成「系统没留下启动记录，你得让他重跑一次」。
  //   更糟的是这条协议原本只在「客观验收回灌」里出现，而回灌要满足"还剩够多轮数"——
  //   预算紧的任务永远等不到那一刻。**判据藏在只有失败者才看得到的提示里，等于抽签。**
  // ★★【M37 · 2026-12-11】wantsExe 补一路「文本关键词」，修 run9 的协议提示漏注入。
  //   现场 task_mxivkso1_93ofvt：走 agentA/ask-plan，注入点 backend.js:10543 在 techChoice
  //   赋值之前，方案里只有「导出成 exe」中文描述、deliverables 无 .exe 字面量 ⇒ 旧判定 false
  //   ⇒ marker 协议提示没进方案 system ⇒ 模型真跑了 exe、读到窗口标题却没打 marker ⇒ 账本 0 条 fail。
  //   goal/plan/deliverables 在注入时都已存在，认文本关键词即可命中，不必动注入时机。
  //   「实际启动 / 窗口标题」这种强绑定词比裸 exe 更稳；裸 exe 仍保留以覆盖「导出成 exe 给我」。
  const _exeText = [contract.goal, ...(contract.plan || []), ...(contract.deliverables || [])]
    .map((x) => String(x || '')).join(' ');
  const wantsExe = (contract.techChoice && contract.techChoice.ok && contract.techChoice.form === 'exe')
    || (contract.deliverables || []).some((x) => /\.exe\b/i.test(String(x)))
    || /\.exe\b|导出成\s*exe|导出.*exe|重新导出|启动.{0,6}(?:exe|程序)|窗口标题|桌面程序|双击运行/i.test(_exeText);
  if (wantsExe) {
    lines.push('· 交付物是 exe / 桌面程序时，「能打开」这一条要留下**机器可读**的读数：'
      + '跑一个脚本把它启动起来、读出窗口标题，然后打印一行\n'
      + '  `DOUYA_RUNTIME_ACCEPTANCE={"kind":"exe","exe_path":"<exe 的绝对路径>","pid":<进程号>,'
      + '"process_alive":true,"window_title":"<读到的窗口标题>",'
      + '"checks":[{"name":"window_title_nonempty","pass":true}],"verdict":"pass"}`\n'
      + '  验收账本只认这一行（网页类走 browser-verify，同理）。'
      + '只说「我启动过了」「窗口标题是 X」而不打这一行，账本上等于没验，最后会被判没做完、被要求重跑。');
  }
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
  // ★★ 2026-12-11【图纸 M4 · 换路权交回用户】
  //   旧规则"还有没试过的具体做法 → continue"= 甲在一堆失败里自己挑新路 = 纯赌（图纸第八节原话），
  //   且甲看不到机器真实状态，赌错整个任务作废。新规则：甲只可同义重试 1 次，换路必须问用户。
  '· 【硬约束】你只有一种 continue 是合法的：**同义重试** —— 同一目标、换参数再试，且此前同做法失败不超过 1 次。',
  '· 换工具 / 换目标 / 换路径 / 同一做法已失败 2 次 → 这是"换路"，决定权归用户：action=ask_user，由你给出 userMessage 说明卡在哪、你建议换哪条路，让用户拍板。不许自己选一条新路 continue。',
  '· 缺的是只有老板本人能提供的信息（要哪个版本、用哪个账号、文件在哪）→ ask_user。',
  '· 所有合理做法都试过、或卡点是真实外部壁垒（缺账号 / 缺权限 / 没装软件 / 网络不通），且换路需要用户决定 → ask_user 而非 stop（stop 是任务作废，ask_user 是把决定权交回去）。',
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
  decideAsking,
  decideRetry,
  CLARIFY_MAX_ROUNDS,
  SWITCH_TARGET_RE,
  _internal: { callRole, parseJsonLoose, normList, normQuestions, shouldAsk, decideAsking, decideRetry, INTAKE_SYSTEM, VERIFY_SYSTEM, DECIDE_SYSTEM, probeArtifacts },
};
