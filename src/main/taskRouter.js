'use strict';
/**
 * ═══════════════════════════════════════════════════════════════════════════
 * 任务路由（M8 · 2026-12-11）—— 模型负责识别，流转交给规则
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 老板的原话（2026-12-11）：
 *   「要不还是上下文吧。区分禁止自由发挥和禁止合理推理。加一套兜底完全匹配简单分类，
 *     直接乙自己闭环。超出乙的范围，甲做出结构化转发给乙，附带校验标签。
 *     拿不准→标记成不确定，而不是静默干活。模型负责识别，流转交给规则。」
 *
 * ── 为什么需要这个模块 ──────────────────────────────────────────────────
 * 152 个真实 trace 的读数：**每一条任务都无条件先调一次甲（buildContract）**，
 * 实测单次 85 秒（trace task_mxhfebpl_7tk0hv：contract 85.4s + verify 20.1s）。
 * 而其中大量任务是「建一个文件，内容 abc123」这种 3 轮就能干完的活 ——
 * 甲那 85 秒产出的 plan 是把一句话拆成三行，还附带一句「先确认是否覆盖」，
 * 对乙是干扰而不是帮助。这笔账两年前就该算：不是甲不好，是**没有人判断该不该叫它**。
 *
 * ── 三条设计纪律 ────────────────────────────────────────────────────────
 * 1. **本模块零依赖、纯函数**。不 require 任何东西，不读文件，不发请求。
 *    理由：流转规则必须是可单测、可变异、可回放的；接进主循环的判定一旦是
 *    "模型自由心证"，就没法证明它坏在哪（这正是 boundary.js 至今没接线的教训）。
 *
 * 2. **单向棘轮**：规则与模型不一致时，只能往"更重"的方向合并，绝不降级。
 *    simple < uncertain < project。规则说 project、模型说 simple ⇒ 取 project（保守）。
 *    模型说 project、规则说 simple ⇒ 也取 project（模型看到了语义，尊重它升级）。
 *    为什么只能升级：误判成 simple 的代价是"乙拿着劣质契约硬干，做坏了没人接住"；
 *    误判成 project 的代价只是"多花 85 秒"。两者不对称，所以棘轮只能往重走。
 *
 * 3. **保守优先**：SIMPLE 白名单宁可漏，不可错。漏判 = 走甲（多 85 秒）；
 *    错判 = 一个本该拆解的任务被当成一句话丢给乙。前者可接受，后者就是 3D CS 那 55 步。
 *
 * ── 与既有模块的分工（不许重复判）──────────────────────────────────────
 *   taskRouter.js  ← 本条任务**走哪条路**（要不要叫甲）
 *   askPolicy.js   ← 甲提出问题后**要不要停下来等用户**（L0-L5 定档）
 *   boundary.js    ← 乙的**每个动作**能不能做（L0-L5 动作级裁判）
 * 三层各管一段，不许互相代办：本模块不做"要不要问用户"的判断，只做"要不要叫甲"。
 */

// ── 档位 ───────────────────────────────────────────────────────────────────
const SCOPE = Object.freeze({
  CHAT: 'chat',           // 纯问答 ⇒ 直接答，不调甲、不注入契约、不许用工具
  SIMPLE: 'simple',       // 完全匹配简单分类 ⇒ 乙自己闭环，不调甲
  UNCERTAIN: 'uncertain', // 规则判不出 / 模型自己标了不确定 ⇒ 走甲，且强制显式标注
  PROJECT: 'project',     // 命中工程判据 ⇒ 甲出结构化契约 + 校验标签
});

// 合并用的权重。数字大小只表达"谁更重"，不表达优劣。
const RANK = Object.freeze({ chat: 0, simple: 1, uncertain: 2, project: 3 });

// ── 判据⓪：纯问答 ────────────────────────────────────────────────────────
// 这一类是被 152 条 trace 逼出来的：`用 120 字左右介绍一下你自己，只回答，不要用任何工具`
// 跑了 **5 轮 incomplete**，`三句话说清楚我是谁` 有 20 多条记录。
// 它们本该 0 轮回答完 —— 病因是**每一条都无条件走了甲的 85 秒定契约流程**，
// 然后拿到一份"要产出文件"的契约，于是开始找工具写文件。
// 对这类需求，正确做法是一个都不叫：不调甲、不注入 plan、明确禁止用工具。
//
// 判据必须窄：要么用户自己说了"不要用工具/只回答/直接答"，要么是极短的自我指涉问句。
const NO_TOOL_RE = /(不要用任何工具|不用工具|别用工具|不要调用工具|只回答|直接答|不要问我|别问我)/;
const SELF_QA_RE = /(我是谁|你是谁|介绍一下你自己|介绍下你自己|你是什么角色|你叫什么|你负责什么|我在公司负责|我给谁干活|我的角色是什么|豆芽是什么|你觉得自己|你在这个公司)/;
const CHAT_MAX_LEN = 40;
// ★ M11：第三类纯问答——明确的疑问句。
//   原来只有「明说别用工具」和「自我指涉问句」两类，于是
//   「为什么我的电脑这么卡」落到 uncertain ⇒ 被当成造物任务
//   ⇒ 弹出「做成什么形式给你？」。安全性由下面那个 if 保证：
//   project / compose / action 三个桶全空才可能进这一支，
//   所以「怎么做一个网页」（含"做"）不会被误判成闲聊。
const PURE_ASK_RE = /(为什么|为啥|什么原因|怎么回事|是什么|什么是|什么叫|是谁|有何区别|有什么区别|哪个更好|哪个好|能不能|是不是|可不可以|怎么读|怎么念|难不难)/;

// ── 判据①：工程 / 超范围 ──────────────────────────────────────────────────
// 命中任一 ⇒ 这活儿超出"一句话能交代清楚"的范围，必须由甲拆。
// 每一类都是从真实 trace 的失败案例里反推出来的，不是凭空想的名词表：
//   游戏/3D/关卡  ← 3D CS（55 步烧光）、Godot 平台跳跃 ×2（33/38 轮）
//   app/系统/平台  ← iphone17 游戏、看板类
//   脚本/爬虫      ← 多次 incomplete
//   模型/贴图/素材  ← "建模尽量精美"这类要求，需要外部资源
const PROJECT_RE = new RegExp([
  // 成品名（用户说"做个 XX"，XX 是成品，就必然要拆）
  '游戏', '手游', '网游', '小游戏',
  'app', '\\bweb\\s?app\\b', '应用', '系统', '平台', '网站', '站点', '官网', '网页应用', 'web应用',
  '小程序', '公众号', '桌面程序', '桌面应用', '客户端', '安装包',
  '插件', '扩展程序', '脚本', '爬虫', '机器人', '\\bbot\\b',
  // 技术栈 / 引擎（用户点名了引擎，更是工程）
  '引擎', 'godot', 'unity', 'unreal', '\\bue[45]\\b', 'three\\.?js', 'webgl', 'babylon',
  '\\breact\\b', '\\bvue\\b', 'angular', '\\belectron\\b', '\\btauri\\b', 'flutter', '\\bexe\\b',
  // 形态 / 规模
  '3d', '三维', '虚拟现实', '\\bvr\\b', '\\bar\\b',
  '关卡', '联机', '多人对战', '多人游戏',
  '后台', '管理端', '管理系统', 'dashboard', '看板', '仪表盘',
  '数据库', '服务器', '部署', '上线', '接口文档',
  // 外部资源（要建模/贴图/音频，就不是"写个文件"）
  '建模', '贴图', '素材', '渲染',
  // ── 下面两组是审 152 条时补的，每一条都对应一个真实事故 ──
  // ① Office 格式依赖第三方库（openpyxl/python-docx），本机不一定装。
  //    事故：`我手上有 6 个产品的月度销量数据…生成一份 Excel 表格` → 最初被判成 SIMPLE（14 轮）。
  'excel', 'xlsx', '\\bdocx\\b', '\\bpptx\\b', 'word文档', 'excel表格',
  // ② 需要**本机不一定具备的能力**（视觉/听觉）。这类不是"要不要拆步"的问题，
  //    是"这台机器到底能不能做"的问题，必须让甲在方案里先把它当风险写出来。
  //    事故：`帮我看一下 xxx.png 这张图，主体是什么颜色？直接告诉我` →
  //    最初被判成 SIMPLE，同一句话跑了 5 / 12 / 13 / 23 轮，**全部 incomplete**，
  //    因为乙压根没有读图能力，它只能反复"看一下"，看不到任何东西。
  '这张图', '图片', '图像', '看图', '识图', '图里', '图中的', '图中', '照片',
  '录音', '语音', '音频', '视频', '二维码', '\\bocr\\b', '识别一下',
].join('|'), 'i');

// ── 判据②：内容组织 ───────────────────────────────────────────────────────
// 这些活儿"产出一个文件"只是形式，真正的工作量在**组织内容**：要定结构、要分节、
// 要达到字数。它们必须由甲出 plan，否则乙会写一段就交（实测"3000 字市场分析"24 轮 incomplete，
// 病因不是写不出，是没有结构可依）。
const COMPOSE_RE = new RegExp([
  '写一份', '做一份', '出一份', '起草', '撰写', '拟定', '编写',
  '生成一份', '生成一个', '整理成', '做成一张', '做成一个表',
  '分析', '方案', '报告', '规划', '设计', '总结', '调研', '教案', '文案', '文章', '论文',
  'ppt', '幻灯片', '演示文稿',
  '大纲', '提纲', '框架',
  '字数', '不少于.{0,6}字', '不低于.{0,6}字', '至少.{0,6}字',
].join('|'), 'i');

// ── 判据②.5：多步连接词 ───────────────────────────────────────────────────
// 一句话里出现"然后 / 接着 / 再用 / 最后"，说明有**先后依赖**，必须拆步。
// 这条是跑 152 条真实需求时补的：最初没有它，`在当前工作目录建一个 loop.txt，内容固定为 hello。
// 然后用 file-write 把同样的内容写第二遍` 这类被归进了 UNCERTAIN（"判不出来"），
// 而它其实判得很清楚 —— 两步，有依赖，必须拆。UNCERTAIN 从 36% 降到现在的水平全靠这条。
// 为什么不用"ACTION 命中次数 ≥2"当判据：一句话里"创建…写完读回确认"本身就有两个动作词，
// 但它是**同一个动作的验收**，不是两步活。连接词才是有序依赖的证据。
const MULTI_STEP_RE = /(然后|之后|接着|随后|再用|再写|再读|再跑|再把|然后再|最后再|并且|同时|顺便|顺带|另外再|先.{0,12}再)/;

// ── 判据③：单动作白名单 ───────────────────────────────────────────────────
// 只有"对一个已有对象做一个动作"，或"读取一个事实"，才算简单。
// 注意这里**没有**"写/做/建/生成/整理"这类造物动词 —— 造物天然需要拆解。
const ACTION_RE = new RegExp([
  // 单文件落盘（内容由用户给定）
  '创建.{0,8}文件', '新建.{0,8}文件', '建一个文件', '建立一个文件',
  '写入', '写到', '存到', '保存到', '落盘',
  // 读取 / 查询
  '读一下', '读一遍', '读取', '打开', '查看', '看一下', '看看', '列一下', '列出',
  '告诉我', '查一下', '查询', '是什么', '是多少', '是哪个', '有没有', '在不在',
  '数一下', '算一下', '统计一下',
  // 单对象操作
  '重命名', '改名', '移动到', '复制到', '删除', '删掉', '清空',
  // 格式转换
  '转成', '转换成', '格式化',
].join('|'), 'i');

// ── 判据③.5：多对象 ───────────────────────────────────────────────────────
// 换掉原来的"长度 ≤ 80"。跑 152 条时发现长度是个坏判据：
//   `帮我创建一个文件，文件名 teeth-path.txt，内容是 abc123，必须放在 D:/no-such-drive/x`
//   95 个字，但它就是一句话单动作，只是路径写得长 —— 按长度判会被踢出快速通道。
//   而 `帮我创建两个文件：a.md 写…；b.md 写…` 只有 116 字，却是两个对象两件事。
// 真正决定"能不能一句话交代完"的不是字数，是**对象个数**。
const MULTI_OBJ_RE = /(两个文件|三个文件|多个文件|两个|三个|多个|所有|每个|逐行|逐条|分别|各自|批量)/;

// ── 判据④：用户亲口说过的"不要" ──────────────────────────────────────────
// 用途见 splitConstraints()：检测甲有没有**自由发挥**出用户没说过的禁令。
// 这是老板那句「区分禁止自由发挥和禁止合理推理」里"自由发挥"的一半。
const USER_BAN_RE = /(不要|别|不许|不准|禁止|不能|不允许|切勿|别给我|别再)/;

// ── 判据⑤：禁令式约束的开头 ─────────────────────────────────────────────
const BAN_HEAD_RE = /^\s*(?:[-·•*]\s*)?(禁止|不要|别|不许|不准|不允许|切勿)\s*[:：]?/;

// SIMPLE 的长度上限。超过就说明需求里带了细节要求（多个条件、多个对象），
// 一句话契约装不下 —— 这种交给甲，别赌。
const SIMPLE_MAX_LEN = 80;

/**
 * 规则分类：只看文本，不看模型。
 * @param {string} text 用户原话（或"最初需求 + 本轮回答"的拼接）
 * @returns {{scope:string, why:string, hits:{project:string[],compose:string[],action:string[]}, len:number}}
 */
function classify(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const hits = { project: [], compose: [], action: [] };

  // 逐个模式收集命中词（只取前 3 个，够定位就行；不做全量枚举免得日志噪音）
  const collect = (re, bucket) => {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    let m;
    let n = 0;
    while ((m = g.exec(s)) !== null && n < 3) {
      hits[bucket].push(m[0]);
      n += 1;
      if (m[0].length === 0) g.lastIndex += 1;  // 防零宽死循环
    }
  };
  collect(PROJECT_RE, 'project');
  collect(COMPOSE_RE, 'compose');
  collect(ACTION_RE, 'action');
  const multiStep = MULTI_STEP_RE.exec(s);
  const multiObj = MULTI_OBJ_RE.exec(s);
  const noTool = NO_TOOL_RE.test(s);
  const selfQa = SELF_QA_RE.test(s);
  const pureAsk = PURE_ASK_RE.test(s) && s.length <= CHAT_MAX_LEN * 2;

  // ⓪ 纯问答：不调甲、不注入契约、不许用工具。
  // 前置条件：没有任何造物/工程/组织内容信号 —— 只要沾了一条，就说明用户不只是想聊天。
  // "只回答/不要用工具" 是用户亲口下的禁令，最强依据，无条件采信；
  // 自我指涉问句要再满足"短"（40 字内），否则可能是"介绍一下你自己，再写个 md"。
  if (!hits.project.length && !hits.compose.length && !hits.action.length
      && (noTool || (selfQa && s.length <= CHAT_MAX_LEN) || pureAsk)) {
    return {
      scope: SCOPE.CHAT,
      why: noTool ? '用户明说不要用工具/只回答'
        : (pureAsk ? '明确的疑问句，且无造物信号' : '极短的自我指涉问句，纯对话'),
      hits, len: s.length,
    };
  }

  // ① 工程判据最优先：命中就不可能是简单任务
  if (hits.project.length) {
    return { scope: SCOPE.PROJECT, why: '命中工程/超范围词：' + hits.project.join('/'), hits, len: s.length };
  }
  // ② 内容组织：要结构、要字数 ⇒ 甲出 plan
  if (hits.compose.length) {
    return { scope: SCOPE.PROJECT, why: '需要组织内容（拆结构/达字数）：' + hits.compose.join('/'), hits, len: s.length };
  }
  // ②.5 多步且有序依赖 ⇒ 必须拆（不是"拿不准"，是判得很清楚的两步活）
  if (multiStep) {
    return { scope: SCOPE.PROJECT, why: '一句话里有先后依赖（"' + multiStep[0] + '"），必须拆步', hits, len: s.length };
  }
  // ②.6 多对象 ⇒ 一件事变多件事，必须拆
  if (multiObj && hits.action.length) {
    return { scope: SCOPE.PROJECT, why: '多对象（"' + multiObj[0] + '"），不是单动作', hits, len: s.length };
  }
  // ③ 全部满足才走快速通道：有单动作 + 单对象
  if (hits.action.length) {
    return { scope: SCOPE.SIMPLE, why: '单动作 + 单对象：' + hits.action.slice(0, 2).join('/'), hits, len: s.length };
  }
  // ④ 兜底：判不出来就是"拿不准"，交给甲，但**必须**显式标注（不许静默）
  return {
    scope: SCOPE.UNCERTAIN,
    why: '规则判不出任务量级（无单动作、无工程词、无组织内容信号）',
    hits, len: s.length,
  };
}

/**
 * 单向棘轮：合并规则判定与模型判定，只能往"更重"走。
 * @param {string} ruleScope  classify() 的结果
 * @param {string} modelScope 甲在 JSON 里自报的 scope（可能为空/非法）
 * @returns {{scope:string, ratchet:boolean, from:string, source:string}}
 */
function reconcile(ruleScope, modelScope) {
  const r = SCOPE[String(ruleScope || '').toUpperCase()] || ruleScope;
  const base = RANK[r] === undefined ? SCOPE.UNCERTAIN : r;
  const m = String(modelScope || '').toLowerCase().trim();
  if (RANK[m] === undefined) {
    // 模型没报 / 报了个不认识的 ⇒ 不降级，用规则的
    return { scope: base, ratchet: false, from: base, source: 'rule-only' };
  }
  const pick = RANK[m] > RANK[base] ? m : base;
  return {
    scope: pick,
    ratchet: pick !== base,
    from: base,
    source: pick === m && m !== base ? 'model-upgraded' : (pick === base && m !== base ? 'rule-held' : 'agree'),
  };
}

/**
 * 校验甲的契约与客观判据是否自相矛盾。
 *
 * 这是"校验标签"里最硬的一条：甲说"这活儿很简单（simple）"，但它的 plan 里写了
 * "编译""安装依赖""用 Godot 打开" —— 那说明它嘴上说简单、手上在干工程。
 * 判据不看它嘴，看它手：plan/deliverables 文本重新跑一遍工程判据。
 *
 * @param {object} contract 甲的契约（已归一化）
 * @param {string} text     用户原话
 * @returns {{scope:string, upgraded:boolean, why:string}}
 */
function auditScope(contract, text) {
  const fromText = classify(text);
  let scope = fromText.scope;
  let why = fromText.why;
  let upgraded = false;

  // 用甲的 plan/deliverables 再判一次：它自己写下的步骤就是最诚实的需求说明
  const hand = [].concat(
    (contract && contract.deliverables) || [],
    (contract && contract.plan) || [],
  ).join(' ');

  if (hand) {
    const h = classify(hand);
    if (h.scope === SCOPE.PROJECT && scope !== SCOPE.PROJECT) {
      scope = SCOPE.PROJECT;
      why = '原话判为 ' + fromText.scope + '，但甲的方案里出现工程动作：' + h.why;
      upgraded = true;
    }
  }
  // 模型自报的 scope（若甲按新提示词给了）也要参与 —— 同样单向
  const modelScope = contract && contract.scope;
  const rec = reconcile(scope, modelScope);
  if (rec.ratchet) {
    why = why + '；甲自报 ' + rec.from + '，按棘轮升为 ' + rec.scope;
    upgraded = true;
  }
  return { scope: rec.scope, upgraded, why };
}

/**
 * 拆分 constraints：把甲**自由发挥**出来的禁令挑出来。
 *
 * ── 这条是给谁看的 ────────────────────────────────────────────────────
 * 真实事故（trace planack-1796897805508，已写进 INTAKE_SYSTEM 注释）：
 *   用户原话「…顺便告诉我 node 版本。」——**全程没说过一个"不要"**。
 *   甲的 constraints 里却出现「禁止：执行命令行 / 跑 python 脚本 / shell 命令」。
 *   乙被明确告知"硬要求一个字都不许改"⇒ 严格照办 ⇒ **0 次工具调用** ⇒
 *   最后对用户说「因当前环境禁止执行系统命令，无法获取 node 版本」。
 *   用户读到这句只会认为软件坏了，而真相是甲把自己的写作小心当成了用户禁令。
 *
 * 所以规则很简单：
 *   · 用户原话里**有**"不要/别/不许/禁止" ⇒ 禁令是合法的，全部保留；
 *   · 用户原话里**没有** ⇒ 每一条禁令都要回到原话里查依据，查不到的就是自由发挥。
 *     查依据的做法：取禁令里除禁用词之外的实词片段，看是否在原话里出现。
 *
 * 被挑出来的条目**不是删除**，而是降级为"提示"（不注入乙的"硬性要求"）——
 * 因为它可能是甲看到真实风险后的合理提醒，只是不该有约束力。
 *
 * @param {object} contract
 * @param {string} text 用户原话
 * @returns {{kept:string[], demoted:Array<{text:string,why:string}>}}
 */
function splitConstraints(contract, text) {
  const list = (contract && Array.isArray(contract.constraints)) ? contract.constraints : [];
  const src = String(text || '');
  const userSaysNo = USER_BAN_RE.test(src);
  const kept = [];
  const demoted = [];

  for (const raw of list) {
    const c = String(raw == null ? '' : raw).trim();
    if (!c) continue;
    if (!BAN_HEAD_RE.test(c)) { kept.push(c); continue; }
    if (userSaysNo) { kept.push(c); continue; }   // 用户亲口说过"不要"，禁令合法

    // 用户没说"不要" ⇒ 查这条禁令的对象在原话里有没有出现
    const body = c.replace(BAN_HEAD_RE, '').replace(/[，。；;、\s]/g, '');
    // 取 2-4 字的连续片段作为指纹，任一命中即认为"用户提过这个对象"
    let grounded = false;
    const probe = [];
    for (let len = 4; len >= 2 && !grounded; len -= 1) {
      for (let i = 0; i + len <= body.length; i += 1) probe.push(body.slice(i, i + len));
    }
    for (const p of probe) {
      if (p.length >= 2 && src.indexOf(p) >= 0) { grounded = true; break; }
    }
    if (grounded) kept.push(c);
    else demoted.push({ text: c, why: '用户原话里没有这条禁令，也没提过它的对象（甲自己加的谨慎）' });
  }
  return { kept, demoted };
}

/**
 * "拿不准"的显式清单。
 *
 * 甲输出的 `ambiguities`（用户没说清、会影响做法的点）此前**全项目零消费**
 * （2026-12-11 核查：只在 roleAgents.js:305 被归一化，再无人读）。
 * 结果就是：甲诚实说了"这里我不确定"，代码把它扔了，乙照旧闷头干 ——
 * 这正是老板说的「拿不准→标记成不确定，而不是静默干活」缺的那一环。
 *
 * @param {object} contract
 * @returns {{items:string[], has:boolean}}
 */
function uncertainties(contract) {
  const raw = (contract && Array.isArray(contract.ambiguities)) ? contract.ambiguities : [];
  const items = raw.map((x) => String(x == null ? '' : x).trim()).filter(Boolean).slice(0, 8);
  // 甲自报 scope=uncertain 也算一条不确定（它说"我拿不准该走哪条路"）
  if (String((contract && contract.scope) || '').toLowerCase() === SCOPE.UNCERTAIN) {
    items.unshift('这条需求该拆多细，甲自己也拿不准（它自报 uncertain）');
  }
  return { items, has: items.length > 0 };
}

/**
 * SIMPLE 快速通道用的最小契约。
 *
 * 为什么必须有契约：乙收到的注入里写着「步骤由方案员定，不许自己增删步骤」，
 * 且 prompt 说 plan 是唯一行动依据。所以快速通道**不能**"不给契约让乙自由发挥"，
 * 那会让乙在"没有依据"和"不许自己想"之间死锁（真实 trace 里乙 11 轮说
 * 「卡住了，没有可用的写文件通道」就是这么来的）。
 *
 * 做法：把用户原话原封不动当目标 + 两条通用步骤。不做拆解、不加推断，
 * 因为对"建个文件内容是 abc123"这种需求，任何拆解都是噪音。
 *
 * @param {string} text
 * @param {object} route classify() 的结果
 * @returns {object} 与 buildContract 同构的契约
 */
/**
 * 把「开工前确认」的答案原文，翻译成**能进 plan 的硬设定条目**。
 *
 * 起因（2026-12-14 真机）：用户在第一轮卡片里填了 89 个字符（trace 有 len 记录），答案也确实
 * 进了上下文（那条"重新开始"消息 len=271 里能看到），但**方案一个字都没变** —— 因为
 * `minimalContract` 只用「用户原话」生成 plan，答案被降级成 constraints 末尾的一句备注。
 * 于是用户看到的是："我填了，它根本没照着做。"
 *
 * 答案原文形态（前端 W_() 拼出来的）：
 *   • 画面视角想做成哪种？\n  → 第三人称跟着角色走\n• 先做到多大？\n  → 三关\n补充：主角是恐龙娘
 * 这里把它洗成 ["画面视角想做成哪种？=第三人称跟着角色走", "先做到多大？=三关", "补充：主角是恐龙娘"]。
 * 用户没答的项（→ (未选)）直接丢掉 —— 别把"没答"写成"要求"。
 */
function answersToSettings(answers) {
  const raw = String(answers || '').trim();
  if (!raw) return [];
  const out = [];
  let curQ = '';
  for (const line of raw.split(/\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('•')) {
      curQ = t.replace(/^•\s*/, '').replace(/[（(]不说我就按：.*?[）)]\s*$/, '').trim();
      continue;
    }
    const m = t.match(/^→\s*(.*)$/);
    if (m) {
      const a = m[1].trim();
      if (!a || /^\(未选\)$/.test(a) || a === '其他') {
        // 「→ 其他」后面通常跟「补充：xxx」，单独这一行没有信息量
        continue;
      }
      out.push((curQ ? curQ + '=' : '') + a);
      continue;
    }
    const s = t.match(/^补充[:：]\s*(.*)$/);
    if (s) {
      const a = s[1].trim();
      if (a) out.push('补充：' + a);
      continue;
    }
    // 用户直接打字（不带任何标记）
    if (t.length >= 2) out.push(t);
  }
  return out;
}

function minimalContract(text, route, pick, answers) {
  const goal = String(text || '').trim();
  const scope = (route && route.scope) || SCOPE.SIMPLE;
  // ★ M11：按档位分。PROJECT/UNCERTAIN 加"先探环境"这一步 —— 39 轮那次的真凶：
  //   乙照着甲的方案写了 38 轮 Godot 代码，一次都没查本机有没有 Godot（其实装着）。
  // ★ M13 修正：环境**已经由系统探过了**（backend.probeEnvForTask 真跑命令，读数注入成
  //   【本机环境读数】system 消息）。这里再让模型自己"用 file-list 确认"只会让它白跑一轮，
  //   所以第一步改成「直接用那份读数，缺的按给的命令补」。
  const isProject = scope === SCOPE.PROJECT || scope === SCOPE.UNCERTAIN;
  // ★ M14：技术选型结论进 plan 第一条 —— 它决定了后面所有步骤怎么做，
  //   所以必须是第一步，且措辞是"已经定了"而不是"建议"。措辞一软，执行员就会自己再挑一遍。
  const pickLine = (pick && pick.ok)
    ? ('技术方案已经定了：用 ' + pick.name + '，做成' + ({
        exe: '双击就能运行的独立程序', web: '能在浏览器打开的页面',
        script: '能跑起来的脚本', doc: '文本文件',
      }[pick.form] || pick.form) + '。理由：' + String(pick.reason || '').replace(/\s+/g, ' ').slice(0, 160))
    : '';
  const settings = answersToSettings(answers);
  // ★ 2026-12-14：用户确认过的设定必须写进 plan 本体，而不是 constraints 末尾的一句备注 ——
  //   备注会被"只依据上面 system 里的方案，之前历史一律不算数"这句话直接压过去。
  //   措辞写"以此为准、不许改"：执行员没有判断力，语气一软它就会自己重挑一遍。
  const settingStep = settings.length
    ? '用户在开工前确认过的设定（以此为准，逐条落实，**不许替换成你自己的偏好**）：' + settings.join('；')
    : '';
  const plan = isProject
    ? [
        ...(pickLine ? [pickLine] : []),
        ...(settingStep ? [settingStep] : []),
        '动手前先看上下文里的【本机环境读数】—— 那是系统刚刚真跑命令探测出来的结果，'
          + '里面写明了要用的工具在不在、装在哪、什么版本。有就直接用它的全路径；'
          + '缺就按它给的命令先装上（包管理器装不了就下便携版解压即用），装完跑一次 --version 把读数记下来；'
          + '真要换路，不许改产物形态（用户要 exe 就得是 exe）',
        '照用户原话做：' + goal,
        '做完把产物读回来核对一遍：路径对不对、能不能打开、用户原话里的每一条要求逐条对得上',
      ]
    : [
        ...(settingStep ? [settingStep] : []),
        '照用户原话原样执行（这句话没有歧义，不拆步）：' + goal,
        '做完把产物读回来核对一遍，确认内容和用户说的逐字一致',
      ];
  const acceptance = isProject
    ? [
        '产物存在，而且用户能真的打开它',
        '用户原话里提到的每一条要求都落实了（没说清的地方按用户确认过的答复来）',
        ...(settings.length ? ['开工前确认的设定逐条兑现了：' + settings.join('；')] : []),
      ]
    : [
        '产物存在、能打开，内容与用户原话里的要求逐字对得上',
        ...(settings.length ? ['开工前确认的设定逐条兑现了：' + settings.join('；')] : []),
      ];
  return {
    goal,
    deliverables: [],
    plan,
    acceptance,
    constraints: settings.length ? ['用户已确认：' + settings.join('；')] : [],
    ambiguities: [],
    questions: [],
    scope,
    // ★ M14：契约必须带上选型结论 —— 下游 formatContractForUser 用它生成
    //   「用什么做：Godot 4（做成双击运行的 exe）」这一行，让用户能一眼反驳。
    //   不带这个字段，选型就只活在 system 提示里，用户永远看不到"它替我定了什么"。
    ...(pick && pick.ok ? { techChoice: pick } : {}),
    _route: { scope, why: (route && route.why) || '规则生成契约', fastPath: !isProject },
  };
}

/**
 * 一次调用把"该怎么流转"算完（给 backend 用的门面）。
 * @param {string} text 用户原话
 * @param {object|null} contract 甲的契约（SIMPLE 快速通道传 null）
 * @returns {{scope:string, why:string, fastPath:boolean, modelNeeded:boolean,
 *            constraintsToKeep:string[], constraintsDemoted:Array, uncertain:object}}
 */
function route(text, contract) {
  const c = classify(text);
  if (!contract) {
    const fast = c.scope === SCOPE.SIMPLE || c.scope === SCOPE.CHAT;
    return {
      scope: c.scope,
      why: c.why,
      fastPath: fast,
      modelNeeded: !fast,
      constraintsToKeep: [],
      constraintsDemoted: [],
      uncertain: { items: [], has: false },
    };
  }
  const a = auditScope(contract, text);
  const sp = splitConstraints(contract, text);
  const un = uncertainties(contract);
  return {
    scope: a.scope,
    why: a.why,
    fastPath: false,
    modelNeeded: false,
    constraintsToKeep: sp.kept,
    constraintsDemoted: sp.demoted,
    uncertain: un,
  };
}

// ══【M10 · 2026-12-11】该问什么 —— 「要不要问」的判据在 gateTier，「问哪几句」在这里 ══
//
// 为什么需要这个函数：闸门拦住「先别动手」之后，如果模型不知道该问什么，它只会说一句
// 「请问你想要什么样的？」—— 用户答不上来，等于没问。所以必须给出**具体到能听懂**的选项。
//
// 判据按需求类型分支，且**用户已经说过的就不问**（说了"网页"就不问形态，说了"几关"就不问规模）：
//   · 游戏类：形态（exe / 网页）· 视角（俯视 / 第三人称 / 第一人称）· 规模
//       这三项直接决定"做出来像不像你要的那东西"，缺一项就是白做。
//       实测标本：「贪吃蛇做一个 3D的」—— 视角是俯视还是第一人称，是两份完全不同的代码。
//   · 网页/站点：给谁看 · 要不要存数据
//   · 表格/报表：数据从哪来
//   · 其他造物：交付形态 · 做到什么程度
//
// 纯函数：不读盘、不看模型自述，只吃（原话 + 路由结论）。
// ★ M14：补「跳跃 / 闯关 / 主角 / 得分」等玩法词 —— 事故需求「3D涂鸦跳跃 主角是一个猫咪」
//   原先一个都命不中（只有"平台跳跃"五个字连写才算），于是它压根没被认成游戏，
//   只是被 /3d/ 撞开了闸门，接着才问出「你想怎么打开它」那句致命的话。
const GAME_RE = /(游戏|小游戏|贪吃蛇|俄罗斯方块|消消乐|扫雷|弹球|接球|射击|塔防|跑酷|打怪|怪物|关卡|fps|rpg|moba|roguelike|平台跳跃|跳跃|跳台|闯关|躲|吃豆|竞速|解谜|冒险|主角|得分|生命值|复活|刷怪)/i;
// 3D 造物：视角是硬需求；但 3D 图表/模型/打印件不算游戏，别问"第一人称"。
const IS_3D_CREATE = /3d/i;
const NOT_GAME_3D_RE = /(模型|打印|图表|柱状图|饼图|折线|散点|可视化|渲染图|户型|建模)/;
const FORM_SAID_RE = /(网页|网站|页面|html|exe|可执行|安装包|客户端|双击|小程序|命令行|终端|\bapp\b)/i;
const VIEW_SAID_RE = /(第一人称|第三人称|俯视|顶视|顶视角|侧视|横版|竖版|鸟瞰|视角|2d|2\.5d)/i;
// ★ 2026-12-14：美术风格与剧情。判据只看"用户有没有自己说过"，说过就不问（别复读他刚讲的话）。
const ART_SAID_RE = /(像素|pixel|低多边形|low.?poly|卡通|二次元|写实|手绘|水墨|赛博|蒸汽波|极简|卡通渲染|toon)/i;
const STORY_SAID_RE = /(剧情|故事|情节|叙事|对白|台词|开场|结局|不需要剧情|不要剧情|直接玩|直接开玩)/i;
// ★ M11：补中文数字。「三关」「一关」匹不上 \\d+关，于是用户明明说了规模
//   还被追问一句（单测抓到：「做个 3D 贪吃蛇，双击 exe，第一人称，三关」）。
const SCALE_SAID_RE = /(\d+\s*关|[一二三四五六七八九十]+关|几关|关卡数|关数|多少关|难度|规模|多大|几步|几张|几页|几节|章节|一局)/i;
const AUDIENCE_SAID_RE = /(给|面向)(客户|老板|领导|同事|用户|学生|小孩|家长|医生|患者|家属)/;
const DATA_SAID_RE = /(后台|数据库|登录|注册|账号|表单|存数据|接口)/i;
const SOURCE_SAID_RE = /(从|根据|按).{0,10}(文件|表|数据|名单|截图|系统)/;

function clarifyQuestions(text, route, pick) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return [];
  let r = route;
  if (!r || !r.scope) {
    try { r = classify(s); } catch (e) { r = { scope: SCOPE.UNCERTAIN }; }
  }
  if (r.scope === SCOPE.CHAT) return [];
  // ★ 2026-12-14：用户明确说「不用问 / 直接做」⇒ 零提问。
  //   这条判据原来只写在 roleAgents.buildContract 里，clarifyQuestions 自己不认 ——
  //   于是任何一个直接调用它的地方（包括测试与将来的新入口）都会照旧弹 5 张卡。
  //   「要不要问」的判据只能有一处真相，放在这里。
  if (/(别问|不用问|不要问|直接做|直接干|你决定|随便|你看着办)/.test(s)) return [];
  // ★ 2026-12-14：没有任何"造物/动作"信号的短句 ⇒ 零提问。
  //   实测：「你好」「谢谢你」「今天天气不错」的 classify 都落到 UNCERTAIN（这是既有行为，
  //   不去动它），然后被 ④ 通用造物分支接住，问出「做成什么形式/先做到什么程度」——
  //   对一个打招呼的人问这两句，比不问更糟。判据用任务信号正则，不看句子长短。
  //   ★ 改稿类（「把 X 改成 Y」）不含造物词，但它是明确的任务 —— 必须放行，否则改稿一题不问。
  const hasTaskSignal = PROJECT_RE.test(s) || COMPOSE_RE.test(s) || ACTION_RE.test(s)
    || /(改成|改为|换成|替换|修改|调整|重写|升级)/.test(s);
  if (!hasTaskSignal) return [];
  const out = [];
  // ⓪ 已经点名了「什么文件 + 里面放什么」⇒ 没有方向性歧义，一条都不用问。
  //   反例（本次单测抓到）：「建个文件内容 abc123」落到 UNCERTAIN 兜底后仍问了"做到什么程度"——
  //   这类需求一句话就干完了，多问一句都是打扰。
  if (/文件/.test(s) && /(内容|里面|写入|存入|放)/.test(s)) return [];
  const add = (q, options, def, why) => out.push({ q: q, options: options, default: def, level: 'blocking', why: why });

  // ⓪·5【改稿优先于造物】「把 X 改成 Y」必须先确认改动范围 —— 且必须在游戏/网页/程序分支**之前**判。
  //   踩过的坑：`把游戏里的主角改成恐龙` 先被 ① 游戏分支接住，问出「技术方案/美术风格/剧情/规模」
  //   四道需求题 —— 人家只是改个角色，被当成要重做一个新游戏。
  //
  //   真机事故（2026-12-14）：用户说「把地鼠娘改成恐龙」，产物里被改成「恐龙娘」（"娘"字面留着），
  //   而 exe 文件名还是「打地鼠娘3D.exe」、product_name 还是「Mole Girl 3D」、file_description
  //   还是「mole girls」—— 一处都没跟着改，全程也没问一句。改稿最常见的两种翻车就是
  //   「只改了看得见的那处」和「顺手把别的也改了」，所以这一题问的是范围，不是需求。
  const EDIT_SAID_RE = /(改成|改为|润色|优化|校对|检查|修订|重写|翻译|排版|调整|修改|换成|缩短|扩写|改一下|润一下|替换)/;
  // 纯文本类（润色一段话/改个邮件）问"范围"是纯打扰 —— 它本来就没有"其它地方"。
  const PURE_TEXT_EDIT_RE = /(这段话|这句话|这封邮件|文案|措辞|语法|错别字|语气|格式|标点)/;
  if (EDIT_SAID_RE.test(s)) {
    // 纯文本改动（润色一段话）没有"其它地方"，问了就是打扰 —— 也绝不能掉进下面的造物分支
    if (PURE_TEXT_EDIT_RE.test(s)) return out;
    add('这次改，范围到哪？（默认只动你点名的那一处）',
      [
        '只改我点名的那一处，别的地方都别动',
        '和它直接相关的一起改（名字/素材/文案/文件名）',
        '我要重新做一版',
      ],
      '只改我点名的那一处，别的地方都别动', '改动范围');
    return out.slice(0, 1);
  }

  // ★★【M14 · 2026-12-11】选型已定时，不再问"做成什么形态" ────────────────
  // 事故现场（老板真机，需求「做一个 3D涂鸦跳跃 主角是一个猫咪 跳的是猫抓板」）：
  //   第 1 问就是「做好之后你想怎么打开它？」，默认值写死成「用浏览器打开网页玩」。
  //   老板的原话：「其实最大的问题是 他只问需求 没有自己去想办法是不是用 godot 来做更好」。
  // 判据：techPick.infer() 已经从需求特征（3D + 玩法 + 物理）算出高置信度结论。
  //   既然代码能算出来，就不该把它当偏好问题问用户 —— 用户是需求方，不是架构师。
  //   他答「网页」也只是因为那是默认选项，不是因为他真的分析过 three.js 和 Godot 的取舍。
  // 阈值 0.75：低于这个说明 techPick 自己也不确定，那就该问（问法见 techPick.tieQuestion，
  //   问的是"你怎么用"而不是"用什么引擎"，且不给"网页"当默认）。
  const decided = !!(pick && pick.ok && Number(pick.confidence) >= 0.75);
  const pickName = decided ? String(pick.name || '') : '';

  // ① 游戏类（含 3D 造物）：技术方案 / 视角 / 美术风格 / 剧情 / 规模
  const is3dGame = IS_3D_CREATE.test(s) && !NOT_GAME_3D_RE.test(s);
  const isGame = GAME_RE.test(s) || is3dGame;
  if (isGame) {
    // ★★ 2026-12-14【技术方案也进卡片，但把推荐写在选项里】★★
    //   老板吐槽原话：「他给到的选择范围窄到爆，比如游戏引擎，godot还是网页，美术风格，
    //   需不需要剧情，都没问题直接做出来」。也就是说：不是"问了烦"，是"没问就自己定了"。
    //   但 M14 的另一条原话也不能违背：「他只问需求，没有自己去想办法是不是用 godot 来做更好」。
    //   两者的交集只有一个做法：**把结论摆上桌让他否决**，而不是把取舍题扔给他做。
    //   所以选项第一项永远是 techPick 的推荐（带理由），他点一下就能换，不点就按推荐做。
    if (!FORM_SAID_RE.test(s)) {
      const rec = pickName || 'Godot 4';
      add('用什么做？（我按需求选了推荐项，你不想改就点第一个）',
        [
          rec + '（推荐，做成双击就能玩的程序）',
          '网页版，浏览器直接打开（方便分享，手机上也能玩）',
          '我不懂这些，你定',
        ],
        rec, '技术方案');
    }
    // ★ M14：视角只在 3D 时问 —— 2D 游戏（消消乐/贪吃蛇）没有相机复杂度，
    //   问"第一人称还是俯视"是纯粹的骚扰。3D 才真的"选错就重做"（相机和控制器完全不同）。
    if (IS_3D_CREATE.test(s) && !VIEW_SAID_RE.test(s)) {
      add('画面视角想做成哪种？',
        ['俯视看整张图，键盘控制', '第三人称跟着角色走', '第一人称亲手操作'],
        decided && /跳跃|跑酷|横版|平台/.test(s) ? '侧视跟着角色走，键盘控制左右和跳' : '俯视看整张图，键盘控制',
        '视角');
    }
    // ★ 2026-12-14：美术风格是"选错就得全部重做素材"的项 —— 做完了才说想要像素风，
    //   等于所有贴图白画。用户明确点过这条没被问，所以固定问。
    if (!ART_SAID_RE.test(s)) {
      add('美术风格想要哪种？',
        ['像素风（复古，体量小）', '低多边形 low-poly（清爽，3D 常用）', '卡通渲染（颜色鲜亮）', '写实一点'],
        '低多边形 low-poly（清爽，3D 常用）', '美术风格');
    }
    // ★ 2026-12-14：要不要剧情决定"要不要写对话/关卡叙事"这一步做不做，用户明确点过。
    if (!STORY_SAID_RE.test(s)) {
      add('需不需要剧情？',
        ['不用，打开就能直接玩', '一句话设定就行（比如"你是只地鼠，要躲开锤子"）', '要简单开场剧情'],
        '不用，打开就能直接玩', '剧情');
    }
    if (!SCALE_SAID_RE.test(s)) {
      add('先做到多大？',
        ['先一关能玩通', '三关', '越多越好'],
        '先一关能玩通', '规模');
    }
    return out.slice(0, 6);
  }

  // ② 网页 / 站点：给谁看 / 要不要存数据
  if (/(网页|网站|页面|站点|官网|落地页|主页)/.test(s)) {
    if (!AUDIENCE_SAID_RE.test(s)) {
      add('这个页面主要给谁看？',
        ['给客户看，要正式一点', '给自己/内部用', '先做个草稿看效果'],
        '先做个草稿看效果', '受众');
    }
    if (!DATA_SAID_RE.test(s)) {
      add('需不需要存数据或后台？',
        ['不用，纯展示', '要能提交表单', '要能登录并保存数据'],
        '不用，纯展示', '数据');
    }
    return out.slice(0, 2);
  }

  // ③ 表格 / 报表：数据从哪来
  if (/(表格|excel|清单|名单|报表|台账|汇总)/i.test(s)) {
    if (!SOURCE_SAID_RE.test(s) && !/\.(xlsx?|csv)\b/i.test(s)) {
      add('数据从哪来？',
        ['我随后发给你', '先按示例假数据做个样子', '从现有文件里读'],
        '先按示例假数据做个样子', '数据源');
    }
    return out.slice(0, 1);
  }

  // ③·5 程序 / 工具类（老板原话：「那我如果做别的方面的工作的开发一个程序之类的呢？」）
  //   非游戏类也要问清"怎么运行 / 给谁用 / 做到什么程度"，否则同样会闷头做错形态。
  if (/(程序|软件|工具|脚本|爬虫|批处理|自动化|插件|客户端|系统|exe|命令行)/i.test(s)
      && !/(网页|网站|页面|站点)/.test(s)) {
    if (!FORM_SAID_RE.test(s)) {
      const rec = pickName || 'Python 脚本';
      add('做成什么形态？（我按需求选了推荐项）',
        [rec + '（推荐）', '双击运行的窗口程序（exe）', '在命令行里跑就行'],
        rec, '形态');
    }
    if (!AUDIENCE_SAID_RE.test(s) && !DATA_SAID_RE.test(s)) {
      add('这个工具主要谁用、怎么用？',
        ['就我自己用，随手跑一下', '要让同事也能用（要简单点）', '给客户用（要像正式软件）'],
        '就我自己用，随手跑一下', '使用场景');
    }
    if (!SCALE_SAID_RE.test(s)) {
      add('先做到什么程度？',
        ['能跑通的最小可用版本', '基本完整，常见情况都覆盖', '尽量完整，边界情况也处理'],
        '能跑通的最小可用版本', '规模');
    }
    return out.slice(0, 3);
  }

  // ④ 文档 / 报告类：结构、长度、给谁看
  //   起因同上：报告类不问清结构，做出来 3000 字散文，用户要的是三段式清单。
  if (/(报告|方案|文档|总结|周报|日报|策划|文案|ppt|幻灯片|简历|分析)/i.test(s)) {
    if (!AUDIENCE_SAID_RE.test(s)) {
      add('这份东西给谁看？',
        ['给老板/领导看，要结论先行', '给客户看，要正式一点', '给我自己看，能看懂就行'],
        '给老板/领导看，要结论先行', '受众');
    }
    if (!/（?(\d+\s*(字|页|张)|篇幅|多少字|多长)/.test(s)) {
      add('大概要多长？',
        ['一页纸搞定（要点式）', '两三页（有说明有细节）', '详细版，越长越全'],
        '一页纸搞定（要点式）', '篇幅');
    }
    return out.slice(0, 2);
  }

  // ④ 通用造物：只说「做个 X」没说形态
  // ★ M11：「改已有的东西」不属于造物 —— 改稿已在上面的 ⓪·5 分支提前返回，不会走到这里。
  if (r.scope === SCOPE.PROJECT || r.scope === SCOPE.UNCERTAIN) {
    // ★ M14：同上 —— 形态已由 techPick 定下就不问；默认值不再兜"一个网页"。
    if (!decided && !FORM_SAID_RE.test(s) && !/(文档|报告|方案|ppt|幻灯片|表格|简历|文件)/i.test(s)
        && !/\.(txt|md|json|csv|xlsx?|docx?|pptx?|html|js|py)\b/i.test(s)) {
      add('做成什么形式给你？',
        ['一个能双击打开的程序', '一个网页', '一份文档'],
        '', '形态');
    }
    if (!SCALE_SAID_RE.test(s)) {
      add('先做到什么程度？',
        ['能跑通的最小版本', '基本完整', '尽量完整'],
        '能跑通的最小版本', '规模');
    }
  }
  return out.slice(0, 3);
}

module.exports = {
  SCOPE,
  RANK,
  PROJECT_RE,
  COMPOSE_RE,
  ACTION_RE,
  MULTI_STEP_RE,
  MULTI_OBJ_RE,
  NO_TOOL_RE,
  SELF_QA_RE,
  USER_BAN_RE,
  BAN_HEAD_RE,
  CHAT_MAX_LEN,
  classify,
  reconcile,
  auditScope,
  splitConstraints,
  uncertainties,
  minimalContract,
  answersToSettings,
  route,
  clarifyQuestions,
};
