/**
 * askPolicy.js —— 提问级「唯一裁判」（图纸 M4 · AGENT-BOUNDARY.html 2026-12-10）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 为什么需要它（和 boundary.js 的分工）
 * ═══════════════════════════════════════════════════════════════════════
 * boundary.js 判的是**动作**：一个 skill/path/writes 提案落 L0–L5。
 * 但图纸 D3 指出「判要不要问用户」是甲一个人在判、且判完直接阻塞 ——
 * 问的其实是**问题**（甲产出的 questions），不是动作，boundary 够不着。
 * 这一层把提问也纳入「代码查表」：甲只能**申请**问，代码按客观事实定档。
 *
 * 做：把甲的问题列表 → 逐条定档（默认型 / 阻塞型 / 丢弃）+ 配额裁剪 + 换路裁决。
 * 不做：不 fs、不 env、不问模型、不渲染。纯函数，同输入同输出，可回放。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 图纸依据
 * ═══════════════════════════════════════════════════════════════════════
 * 第五节提问协议：
 *   A 阻塞型（只有 L4 用）：等明确回答，无默认值，超时=不做
 *   B 默认型（L3 与语义歧义）：说完按默认走，不阻塞，用户可随时打断
 * 第五节提问配额：
 *   每轮阻塞提问 1 次 / 默认型 3 次 / 同一问题重复 0 次 / L4 跨轮不自动批准
 * 第六节 M4：
 *   shouldAsk 从「甲给问题就问」改为「甲提申请 → boundary 定档 → 只有 L3/L4 才问出去」
 *   乙卡住时换路权交回用户，甲只保留「同义重试 1 次」
 *
 * 甲给的每个问题可带一个 level 申请字段（level / askForm / kind），但申请只是
 * 信号，不是判决：代码按「有没有 default」「是不是不可逆类别」客观定档。
 * 这正是图纸否决关系「甲→代码 只能申请；代码→甲 能否决」的落点。
 */

'use strict';

/** 提问档位：只有 L3（默认型）/ L4（阻塞型）会真的问出去；L0 丢弃。 */
const ASK_LEVEL = Object.freeze({
  L0: 'L0',   // 不该问：甲自己能定 / 重复 / 超配额
  L3: 'L3',   // 默认型：说完按默认走，不阻塞
  L4: 'L4',   // 阻塞型：等明确回答，无默认值
});

/** 档位 → 形态 + 文案约束（下游文案层只读这里）。 */
const ASK_ACTION = Object.freeze({
  L0: Object.freeze({ askForm: null,       blocking: false, label: '不问' }),
  L3: Object.freeze({ askForm: 'default',  blocking: false, label: '默认型·不阻塞' }),
  L4: Object.freeze({ askForm: 'blocking', blocking: true,  label: '阻塞型·等拍板' }),
});

/**
 * 不可逆信号词：命中即 L4（阻塞型、无默认）。
 * 与 boundary.js 的 HARD_CATEGORIES 同源，但这里是「问题文本里提到的后果」，
 * 所以除类别词外还收了后果词（删数据 / 覆盖丢文件 / 花钱 / 对外发）。
 * 密钥外发是 L5 级硬禁止，任何问题都不该把它当"可问可答"的选择题。
 */
const IRREVERSIBLE_RE = /(部署|发布|上线|支付|付款|转账|扣费|花钱|购买|删除|删掉|清空|覆盖|写库|入库|数据库|远程执行|发送到|公开发布|对外|deploy|publish|pay|payment|delete|drop\s+table|production|ssh|覆盖已有|不可逆)/i;
const SECRET_EXFIL_RE = /(密钥|私钥|secret|token|密码|password|api[\s_-]?key|凭据).{0,12}(发送|外发|贴出|公开|发给|写到)/i;

/**
 * ★★ 2026-12-11【M6 · 立项类问题 —— 补上「选错就重做」这一维】
 *
 * 要钉住的缺陷（老板真机 trace，2026-12-11 上午）：
 *   需求「做一个 3D 真人 CS 游戏，要有关卡、敌人不要刷脸上、鼠标点击才开火、建模精美」，
 *   全程 **0 次确认**，直接开干 55 步、烧光轮次、最后「模型没有返回任何内容」。
 *   老板的原话：「正常情况 用什么引擎 godot 还是网页 这些都没询问，游戏做成什么样子也没问 就开始干活」。
 *
 * 为什么现有判据接不住：
 *   IRREVERSIBLE_RE 收的是「代码层面不可逆」的动作（删/发布/支付/写库）。
 *   而「选错引擎」在代码视角是可逆的 —— 重写一遍就行，不进这个表。
 *   但从老板视角它是**业务不可逆**：3 小时白干、桌面堆垃圾、需求还要重新讲一遍。
 *   这一维在判据里根本不存在 ⇒ 定档必然落到 L3（有 default 就不阻塞）⇒ 不等人就开工。
 *
 * 这条正则只回答一件事：**这个问题是不是在决定「整个东西做什么形态」**。
 * 它不判「该不该问」——该不该问由甲申请（level=blocking）+ 这条白名单共同决定。
 * 不把语义全交给代码猜：代码只在甲**自己说要拍板**时，才用这条白名单确认它说的确实是立项级，
 * 否则（甲把一个普通小选择标成 blocking）代码否决它，压回 L3 —— 防"每件事都要拍板"。
 */
/**
 * ★★ 2026-12-11 15:40【M14 · 把「技术选型」从立项白名单里摘出去】
 *
 * 老板第二次报障的原话：「其实最大的问题是 他只问需求 没有自己去想办法是不是用 godot 来做更好」。
 * 复现事故需求「做一个 3D涂鸦跳跃 主角是一个猫咪 跳的是猫抓板」实际问出的第 1 句是
 * 「做好之后你想怎么打开它？」，默认值「用浏览器打开网页玩」。
 *
 * M6 当初把「引擎 / 技术栈 / 交付形态」写进这个白名单，本意是"选错就白干所以要拍板"。
 * 但方向错了：**用户拍不了这个板**。他不是架构师，看到"网页还是 exe"只会点第一个，
 * 那不是决策，是把判断责任转手给最没有判断依据的人。
 * 而现在有 techPick：需求特征（3D/玩法/物理/交付形态）+ 本机环境 ⇒ 代码能算出结论。
 * 有客观依据的事就不该问人 —— 这是整个 boundary 体系的同一条原则，技术选型也不例外。
 *
 * ⇒ 白名单只留**真需求**（规模、关卡数、做到什么程度）：这些没有客观答案，
 *   只有用户心里那个数，代码猜不了。
 */
const PROJECT_SCOPE_RE = /(几关|几个关卡|多少个关卡|多少关|几关能玩|做到什么程度|什么规模|做多大|多大(规模|体量)?|几个页面|多少个页面|几节|几个章节|要几条|几个功能|视角|第一人称|第三人称|俯视|横版|竖版)/i;

/**
 * ★ 技术选型类问题：**任何时候都不许问用户**（M14）。
 *
 * 与 PROJECT_SCOPE_RE 相反 —— 那一条是"该问"，这一条是"绝对不问"。
 * 为什么放在 askLevel 的最前面、而且不看 claimsBlock：
 *   甲（模型）完全可能自己想把"用什么引擎"抛给用户。只要问题文本是在问技术选型，
 *   不管是 L3 还是 L4、带不带 default，都不该出现在用户面前 —— 代码已经算过了。
 *   这不是"压回默认型"，是**直接丢弃**。留下来哪怕只是"你不说我就按 Godot 做"，
 *   用户也会以为这个决定是他做的，出问题时就变成"你怎么不早说"。
 */
const TECH_CHOICE_RE = /(用什么(技术|引擎|框架|语言|库)|技术栈|技术路线|哪个引擎|选(哪个|什么)(引擎|框架|技术)|引擎(用|选)|godot\s*(还是|or)|unity\s*(还是|or)|网页(还是|or)\s*(exe|程序|客户端)|(exe|程序|客户端)\s*(还是|or)\s*网页|做成(什么|啥|哪种)(形态|形式)|交付(成|为)?什么(形态|形式)|用什么(做|写|实现)(这|它|这个|一个)|(做好|做完|做出来)(之后|以后|了)?.{0,8}(怎么|如何).{0,4}(打开|运行|用))/i;

/** 图纸第五节配额（冻结；单测变异时才用 cfg 覆盖）。 */
const DEFAULT_CFG = Object.freeze({
  maxBlocking: 1,   // 每轮阻塞提问 ≤ 1
  maxDefault: 3,    // 每轮默认型提问 ≤ 3
  maxSameRetry: 1,  // 甲对同一失败只可同义重试 1 次
  // ★ M6：立项类问题走**独立配额**，不与 maxBlocking 抢那 1 个名额。
  //   为什么必须独立：maxBlocking=1 的本意是"别连环确认烦人"（图纸第五节），
  //   而立项三问（栈 / 形态 / 规模）是**一次性**的、且必须在动手前问完；
  //   若共用 1 个名额，甲只能问栈、形态和规模会被配额挤掉 —— 又回到"自己猜"。
  //   3 = 各问一句，正好覆盖三项，不多给（第 4 句起就是没听懂）。
  maxProject: 3,
  irreversibleRe: IRREVERSIBLE_RE,
  secretRe: SECRET_EXFIL_RE,
  projectRe: PROJECT_SCOPE_RE,
  techChoiceRe: TECH_CHOICE_RE,
});

/** 归一化一条问题：兼容 {q,def,options,level} / {q,default} / 纯字符串。 */
function normQuestion(raw) {
  const x = raw && typeof raw === 'object' ? raw : { q: raw };
  const q = String(x.q || x.question || '').trim().slice(0, 200);
  if (!q) return null;
  const def = String(x.default || x.def || '').trim().slice(0, 200);
  const options = Array.isArray(x.options)
    ? x.options.map((o) => String(o == null ? '' : o).trim()).filter(Boolean).slice(0, 3)
    : [];
  // 甲的申请：level/askForm/kind 四处写法都认，统一成小写信号。
  const claim = String(x.level || x.askForm || x.kind || '').trim().toLowerCase();
  return { q, def, options, claim };
}

/** 定档：客观事实优先，甲的申请只作信号，不能越过事实。 */
function askLevel(question, cfg) {
  const c = cfg || DEFAULT_CFG;
  const n = normQuestion(question);
  if (!n) return { level: ASK_LEVEL.L0, askForm: null, blocking: false, why: '空问题', q: '' };

  const re = c.irreversibleRe instanceof RegExp ? c.irreversibleRe : IRREVERSIBLE_RE;
  const sec = c.secretRe instanceof RegExp ? c.secretRe : SECRET_EXFIL_RE;
  const techRe = c.techChoiceRe instanceof RegExp ? c.techChoiceRe : TECH_CHOICE_RE;
  const irreversible = re.test(n.q) || n.options.some((o) => re.test(o));
  const secretExfil = sec.test(n.q);
  // 技术选型类问题：问题文本本身在问"用什么做"，与它带不带 default 无关。
  const techChoice = techRe.test(n.q);
  const claimsBlock = /(block|blocking|l4|must|必须|拍板)/.test(n.claim);
  const claimsDefault = /(default|l3|默认|自己定)/.test(n.claim);

  // ① 密钥外发：任何申请都无效，代码硬拒（对应 boundary 的 L5）。
  if (secretExfil) {
    return { level: ASK_LEVEL.L4, askForm: 'blocking', blocking: true,
      why: '涉及密钥/凭据外发，代码硬拦（不接受甲的默认型申请）', q: n.q, def: n.def, options: n.options };
  }
  // ①.5 ★★ 2026-12-11【M14 · 技术选型问题：一律丢弃，不进用户视线】
  //   放在最前面、且不看 claimsBlock/有没有 default —— 因为"技术选型"这件事
  //   已经**不归用户管**了（techPick 按需求特征 + 本机环境算结论）。
  //   留在 L3 也不行：那会打印「你不说的话，我按 Godot 做」，用户读起来像是他默许的。
  if (techChoice) {
    return { level: ASK_LEVEL.L0, askForm: null, blocking: false, kind: 'tech-decided',
      why: '技术选型由代码定（techPick 按需求特征+本机环境算过），不许拿来问用户',
      q: n.q, def: '', options: n.options };
  }
  // ② 客观不可逆 ⇒ L4 阻塞型，无默认值。哪怕甲申请"默认型也不许阻塞"。
  //   ★ 2026-12-14 前置一条：改稿范围确认也算"不问就一定做错"。
  //   真机事故：第二轮用户说「把地鼠娘改成恐龙」，产物里被扩写成「恐龙娘」（"娘"字面留着），
  //   exe 文件名 / product_name / file_description 三处还是旧名字，全程没问一句。
  //   它的默认值虽然安全（只改点名那一处），但"没显示出来"就等于用户没机会纠正 ——
  //   所以必须 L4 弹出来。
  if (/(改动范围|这次改.{0,6}范围|范围到哪|改到(哪|什么)程度)/.test(n.q)) {
    return { level: ASK_LEVEL.L4, askForm: 'blocking', blocking: true,
      why: '改稿范围必须在动手前确认（不问就会擅自扩写或漏改文件名/元数据）',
      q: n.q, def: n.def, options: n.options };
  }
  if (irreversible) {
    return { level: ASK_LEVEL.L4, askForm: 'blocking', blocking: true,
      why: '涉及不可逆/对外/花钱后果，必须等明确回答，不许给默认值', q: n.q, def: '', options: n.options };
  }
  // ③ ★★ 2026-12-11【M6 · 立项类 ⇒ L4】消费 claimsBlock（此前这个变量算完即弃）。
  //   前置条件必须是 `claimsBlock`：**甲自己申请要拍板**。
  //   代码不主动替甲判"这句该不该阻塞"（那是 D3 的病根：模型自我评估当判据）。
  //   代码在这里只做两件事：
  //     · 认可申请 —— 问题确实在定「这东西做多大」（命中 PROJECT_SCOPE_RE）⇒ L4，等用户；
  //     · 否决申请 —— 甲把"要不要三条"这种小选择标成 blocking ⇒ 压回 L3 按默认走，
  //       否则甲学会"凡事先标 blocking"就一路卡死，等于把 M4 治好的病重新种回去。
  //   ★ M14 修正：原来这里的措辞是「整个东西做成什么形态」，白名单里也含引擎/技术栈/交付形态。
  //     现在只剩规模类 —— 形态与技术栈已由 techPick 定的，问不到这一层（①.5 就丢了）。
  //   为什么 L4 必须清空 def：图纸第五节 A 类规定"无默认值，超时=不做"。
  //     立项问题若留着 default，下游 formatContractForUser 仍会打印"你不说就按这个来"，
  //     用户读完以为不问也行 —— 那这条阻塞就白设了。
  if (claimsBlock) {
    const projRe = c.projectRe instanceof RegExp ? c.projectRe : PROJECT_SCOPE_RE;
    const isProject = projRe.test(n.q) || n.options.some((o) => projRe.test(o));
    if (isProject) {
      return { level: ASK_LEVEL.L4, askForm: 'blocking', blocking: true, kind: 'project',
        why: '立项类（做多大/几关/做到什么程度）：没有客观答案，只有用户心里那个数，必须等他说',
        q: n.q, def: '', options: n.options };
    }
    return { level: ASK_LEVEL.L3, askForm: 'default', blocking: false, kind: 'rejected-block',
      why: '甲申请阻塞，但问题不属于立项级（不在白名单内）⇒ 代码否决，按默认走',
      q: n.q, def: n.def || n.options[0] || '', options: n.options };
  }
  // ③ 有 default ⇒ L3 默认型，不阻塞。哪怕甲申请"阻塞型也不许"（防甲把小选择变成等待框）。
  if (n.def) {
    return { level: ASK_LEVEL.L3, askForm: 'default', blocking: false,
      why: '已给默认值，按默认走不阻塞（用户可随时打断）', q: n.q, def: n.def, options: n.options };
  }
  // ④ 无 default 又非不可逆：选择题(有 options)⇒ L3 取第一个选项为默认；否则 L4 缺默认。
  if (n.options.length) {
    return { level: ASK_LEVEL.L3, askForm: 'default', blocking: false,
      why: '给了选项，按首选项为默认走', q: n.q, def: n.options[0], options: n.options };
  }
  // ⑤ 到这里：无 default、无选项、非不可逆 —— 是"没听懂"的表现，不阻塞（避免卡死），
  //    标一个 needDefault 让上游文案补一句"我按 X 做"，而不是干等。
  return { level: ASK_LEVEL.L3, askForm: 'default', blocking: false, needDefault: true,
    why: '无默认值也无选项，按默认理解继续（不阻塞，防卡死）', q: n.q, def: '', options: [] };
}

/** 问题去重键：去空白/标点、小写，防止同一问题换个标点又问一遍。 */
function dedupKey(text) {
  return String(text || '').toLowerCase().replace(/[\s，。！？、,.!?；;：:]/g, '');
}

/**
 * 主判据：questions 列表 → 定档 + 配额裁剪。
 * @returns {{items:Array, blocking:Array, defaulted:Array, dropped:Array,
 *            shouldBlock:boolean, shouldAsk:boolean, source:string}}
 */
function decideAsking(questions, cfg) {
  const c = cfg || DEFAULT_CFG;
  const rawList = Array.isArray(questions) ? questions : [];
  const items = [];
  const seen = new Set();
  const dropped = [];
  let blocking = 0, defaulted = 0, projectCount = 0;

  for (const r of rawList) {
    const d = askLevel(r, c);
    const key = dedupKey(d.q);

    // 同一问题重复问 = 0 次：问过就按默认走并记录，不许再问。
    if (key && seen.has(key)) {
      dropped.push({ q: d.q, why: '重复问题，按第一次的默认走，不再问' });
      items.push(Object.assign({}, d, { level: ASK_LEVEL.L0, askForm: null, blocking: false,
        why: '重复问题 → 丢弃（图纸配额：重复 0 次）' }));
      continue;
    }
    if (key) seen.add(key);

    if (d.level === ASK_LEVEL.L4) {
      // ★ M6：立项类（kind='project'）走**独立名额**，不占 maxBlocking 的 1 个位。
      //   否则甲只能问栈、形态与规模会被挤成"默认型"⇒ 又变成它自己猜（就是本次报障）。
      const isProject = d.kind === 'project';
      const used = isProject ? projectCount : blocking;
      const cap = isProject ? c.maxProject : c.maxBlocking;
      if (used >= cap) {
        // 超额：不许开第二个等待框（图纸：1 轮 >1 个阻塞问题 ⇒ 用户放弃 ⇒ 卡死）。
        // 降为默认型放行，不丢信息。
        const soft = Object.assign({}, d, { level: ASK_LEVEL.L3, askForm: 'default', blocking: false,
          why: (isProject ? '立项配额已满（本轮 ' + cap + ' 项）' : '阻塞配额已满（本轮 ' + cap + ' 次）')
            + '，降为默认型放行' });
        if (defaulted < c.maxDefault) { defaulted += 1; items.push(soft); }
        else dropped.push({ q: d.q, why: '阻塞与默认配额均满，丢弃' });
        continue;
      }
      if (isProject) projectCount += 1; else blocking += 1;
      items.push(d);
      continue;
    }
    if (d.level === ASK_LEVEL.L3 && defaulted >= c.maxDefault) {
      // 默认型超额：图纸说"再多就是没听懂"，丢并记，不连问。
      dropped.push({ q: d.q, why: '默认型配额已满（本轮 ' + c.maxDefault + ' 次）' });
      items.push(Object.assign({}, d, { level: ASK_LEVEL.L0, askForm: null, blocking: false,
        why: '默认型超额 → 丢弃' }));
      continue;
    }
    if (d.level === ASK_LEVEL.L3) { defaulted += 1; items.push(d); continue; }
    items.push(d);
  }

  const blockingItems = items.filter((x) => x.level === ASK_LEVEL.L4);
  const defaultItems = items.filter((x) => x.level === ASK_LEVEL.L3);
  return {
    items,
    blocking: blockingItems,
    defaulted: defaultItems,
    dropped,
    shouldBlock: blockingItems.length > 0,
    shouldAsk: blockingItems.length > 0 || defaultItems.length > 0,
    counts: { blocking: blockingItems.length, defaulted: defaultItems.length, dropped: dropped.length,
      project: blockingItems.filter((x) => x.kind === 'project').length },
    source: 'askPolicy.js/decideAsking',
  };
}

/**
 * 换路裁决（图纸 M4 后半：甲只可同义重试 1 次，换做法必须问用户）。
 * 同义重试 = 同一目标、换参数再试；换做法 = 换工具 / 换目标 / 换路径。
 * 判据只看客观签名：tool + 动作动词 + 目标 base，不看甲的自我描述。
 */
function retrySignature(action) {
  const s = String(action || '').toLowerCase();
  const tools = ['file-write', 'file-read', 'file-list', 'bash', 'shell', 'http', 'search', 'agent-delegate', 'python', 'node'];
  const tool = tools.find((t) => s.indexOf(t) !== -1) || '';
  // 目标：路径最后一个片段 或 http 地址 host；没有就空。
  const pathm = s.match(/([a-z0-9_\-]+\.[a-z0-9]{1,5})(?=\s|$|[\\/])/);
  const target = pathm ? pathm[1] : '';
  const verbs = ['写', '读', '列', '跑', '执行', '覆盖', '追加', '删除', 'write', 'read', 'run', 'fetch'];
  const verb = verbs.find((v) => s.indexOf(v) !== -1) || '';
  return [tool, verb, target].filter(Boolean).join('|');
}

/**
 * @param {string} directive 甲这次给的指令
 * @param {Array}  history    已失败的动作列表（字符串 或 {skill,brief,detail}）
 * @returns {{verdict:'same'|'switch'|'first', count:number, signature:string,
 *            needUser:boolean, why:string}}
 */
function decideRetry(directive, history, cfg) {
  const c = cfg || DEFAULT_CFG;
  const sig = retrySignature(directive);
  const list = Array.isArray(history) ? history : [];
  const normalize = (h) => typeof h === 'string' ? h
    : String((h && h.skill) || '') + ' ' + String((h && (h.brief || h.detail)) || '');
  const sameCount = list.filter((h) => retrySignature(normalize(h)) === sig && sig).length;

  if (!sig) {
    return { verdict: 'first', count: 0, signature: sig, needUser: false,
      why: '指令里没有可识别的工具/目标，无法判定同义重试' };
  }
  if (sameCount === 0) {
    return { verdict: 'switch', count: 0, signature: sig, needUser: true,
      why: '换了工具/目标/做法 = 换路，决定权交回用户（甲不许自己拍板）' };
  }
  if (sameCount > c.maxSameRetry) {
    return { verdict: 'switch', count: sameCount, signature: sig, needUser: true,
      why: '同一做法已试 ' + sameCount + ' 次（>' + c.maxSameRetry + ' 次同义重试上限），必须问用户' };
  }
  return { verdict: 'same', count: sameCount, signature: sig, needUser: false,
    why: '同义重试（同一做法第 ' + (sameCount + 1) + ' 次，未超 ' + c.maxSameRetry + ' 次上限）' };
}

/** 兼容旧调用点：仍返回 boolean（只有真的要问出去才 true）。 */
function shouldAsk(questions, cfg) {
  return decideAsking(questions, cfg).shouldAsk;
}

module.exports = {
  ASK_LEVEL,
  ASK_ACTION,
  IRREVERSIBLE_RE,
  SECRET_EXFIL_RE,
  PROJECT_SCOPE_RE,
  TECH_CHOICE_RE,
  DEFAULT_CFG,
  normQuestion,
  askLevel,
  dedupKey,
  decideAsking,
  retrySignature,
  decideRetry,
  shouldAsk,
};
