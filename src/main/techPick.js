'use strict';

/**
 * techPick —— 技术选型裁决（M14）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 为什么需要这个模块（老板第二次报障，2026-12-11 15:40）
 * ═══════════════════════════════════════════════════════════════════════
 * 老板原话：「其实最大的问题是 他只问需求 没有自己去想办法是不是用 godot 来做更好」。
 *
 * 这不是"问得不够"，是**问错了对象**。复现事故需求
 * 「做一个 3D涂鸦跳跃 主角是一个猫咪 跳的是猫抓板」实测：
 *
 *   scope = project（why: 命中工程/超范围词 3D）
 *   clarifyQuestions →
 *     1. 做好之后你想怎么打开它？  blocking  default=「用浏览器打开网页玩」
 *     2. 画面视角想做成哪种？      blocking  default=「俯视看整张图，键盘控制」
 *     3. 先做到多大？              blocking  default=「先一关能玩通」
 *
 * 两处结构性错误，都在第 1 问里：
 *   · 「用什么做」被当成**需求问题**甩给用户。它不是 —— 用户是需求方，不是架构师。
 *     他答不出"网页还是 Godot"，答了也只是猜。这一问把工程判断的责任推给了不懂的人，
 *     而模型自己（完全有能力判断：3D + 帧循环 + 物理碰撞 + 要能玩 ⇒ 引擎）什么都不想。
 *   · 更糟的是默认值写死成「用浏览器打开网页玩」。M6 当时的本意是"选错就白干所以要问"，
 *     结果这次连问都没问成 —— 用户不在场/没注意，就按默认走了网页。
 *     **最差的那个选项被写成了兜底值。**
 *
 * 顺带暴露一个词表缺口：GAME_RE 里只有「平台跳跃」，没有单独的「跳跃」，
 * 所以「3D涂鸦跳跃」压根没被认成游戏，只是被 /3d/ 撞开了闸门。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 职责划分（这一层就是分界线）
 * ═══════════════════════════════════════════════════════════════════════
 *   **技术选型 = 豆芽自己定**（用哪个引擎/框架/语言/交付形态）
 *        —— 因为这是工程判断，有客观依据（需求特征 + 本机环境 + 交付要求）。
 *           代码能算出来，就不该问人。
 *   **产品需求 = 问用户**（视角、关卡数、给谁看、数据从哪来、多大算够）
 *        —— 因为这是他的偏好，没有客观答案，猜了就是替他定。
 *
 * 之前把前一类也塞进 questions，等于让用户当架构师 —— 他只会随便点一个，
 * 然后豆芽照着一个随便点的答案干三小时。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 设计约束
 * ═══════════════════════════════════════════════════════════════════════
 *   · **纯函数**：不读盘、不联网、不看模型自述。同输入同输出，可单测、可回放。
 *     环境读数由调用方（backend 的 probeEnvForTask）传进来，这一层不自己 IO。
 *   · **每个结论必须带理由，且理由要引需求里的原始特征词** —— 用户能据此反驳。
 *   · **高置信度就不问，低置信度才问**。但"问"不是退回原来的三问，
 *     而是问一句「你这东西更看重 A 还是 B」，且**永远不给"网页"当默认兜底**。
 *   · 选中的工具本机没装 ⇒ 不是降级理由，是 `needsInstall`（交给 envProbe 的补齐方案）。
 *     这是 M13 已经定下的纪律，这里只负责把它接上。
 */

// ─────────────────────────── 需求特征识别 ───────────────────────────

/**
 * 特征词表。
 * 每条都写清"为什么收它"—— 这套表将来要改，改的人得知道当初为什么这么定。
 */
const SIGNALS = {
  // 3D：直接决定"能不能用 2D 画布糊过去"
  d3: /\b3d\b|三维|立体|three\.?js|webgl|babylon/i,

  // 游戏 / 实时交互。
  // ★ 补「跳跃」单独一条：GAME_RE 里只有「平台跳跃」，
  //   于是「3D涂鸦跳跃」四字全不命中，事故就是这么漏的。
  // ★ 还补了玩法动词（躲/吃/撞/弹/跳）与游戏机制词（得分/生命/复活/刷怪），
  //   因为用户描述游戏时几乎不说"游戏"两个字，只说玩法。
  game: /(游戏|小游戏|贪吃蛇|俄罗斯方块|消消乐|扫雷|弹球|接球|射击|塔防|跑酷|打怪|怪物|关卡|闯关|fps|rpg|moba|roguelike|平台跳跃|跳跃|跳台|躲|吃豆|竞速|养成|卡牌|解谜|冒险|升级|得分|分数|生命值|血条|复活|刷怪|boss|金币|道具|主角)/i,

  // 物理 / 手感：这是"引擎 vs 手搓"最硬的分水岭。
  // 浏览器里做 3D 物理要自己接 cannon/ammo，Godot 内置 CharacterBody + 重力 + 碰撞形状。
  physics: /(物理|重力|碰撞|弹跳|惯性|摩擦|抛物线|刚体|跳跃手感)/,

  // 帧循环 / 动画：需要"每帧更新"的东西，用引擎比用 DOM/Canvas 省几个量级。
  frame: /(帧|fps\s*\d|流畅|动画|粒子|实时|手感)/i,

  // 交付形态：用户明确说要"双击就能跑"
  exe: /(exe|可执行|双击|安装包|安装程序|独立运行|绿色版|免安装|桌面程序|桌面应用|客户端|离线|不联网|不装浏览器|不依赖浏览器)/i,

  // 交付形态：用户明确说要"能发个链接"
  web: /(网页|网站|页面|站点|官网|落地页|链接|扫码|浏览器|线上|部署|html)/i,

  mobile: /(手机|安卓|android|ios|iphone|小程序|移动端|平板|触屏)/i,

  // 数据类。★ 拆成强弱两档，否则「市场分析报告」会被判成脚本 ——
  //   "分析"两个字在文档类需求里几乎必然出现，它不是"要跑代码处理数据"的证据。
  //   强档 = 产物本身就是表格；弱档 = 只是有批量/抓取这类操作。
  dataStrong: /(表格|清单|名单|报表|台账|excel|xlsx|csv|对账|采购表)/i,
  dataOps: /(批量|爬取|抓取|爬虫|数据清洗|统计一下|汇总一下|合并多个)/i,

  doc: /(文档|报告|方案|ppt|幻灯片|文章|论文|简历|文案|大纲|教案|总结|纪要)/i,

  // 桌面工具的典型形状（不是游戏，但有窗口 + 文件操作 + 复杂 UI）
  ui: /(界面|面板|管理器|编辑器|批量重命名|设置页|表单|看板|仪表盘|工具集)/i,
};

/** 任何一类"要造个东西"的特征 —— 全是 false 就说明这是查询/对话，用不着选型。 */
const BUILD_KEYS = ['d3', 'game', 'exe', 'web', 'mobile', 'dataStrong', 'dataOps', 'doc', 'ui'];

/** 用户点名了技术 —— 优先级最高，任何推理都不许覆盖它。 */
const NAMED = [
  { id: 'godot',   name: 'Godot 4',            re: /\bgodot\b/i },
  { id: 'unity',   name: 'Unity',              re: /\bunity\b/i },
  { id: 'unreal',  name: 'Unreal Engine',      re: /\bunreal\b|\bue[45]\b/i },
  { id: 'web3d',   name: '单页 HTML + three.js', re: /three\.?js|threejs|babylon/i },
  { id: 'electron',name: 'Electron',           re: /\belectron\b/i },
  { id: 'python',  name: 'Python',             re: /\bpython\b|pygame/i },
  { id: 'node',    name: 'Node.js',            re: /\bnode\.?js\b|\bnode\b/i },
  { id: 'html5',   name: '单页 HTML',          re: /\bhtml\b/i },
];

/**
 * 候选技术表。每条的 `cost` 是本机补齐成本（给"没装怎么办"用），
 * `form` 是默认交付形态，`canWeb` 表示这套东西还能退成网页（决定"可推翻路径"）。
 */
const CANDS = {
  godot: {
    name: 'Godot 4', form: 'exe', canWeb: true,
    whyShort: '3D/物理/帧循环原生支持，能直接导出单文件 exe',
    alt: '如果你其实想发个链接让人点开就玩，Godot 也能导 Web（首次加载约 20MB），但要为它多付一次导出成本',
    install: {
      tool: 'godot',
      cmd: 'winget install --id GodotEngine.GodotEngine --accept-source-agreements --accept-package-agreements',
      portable: 'https://github.com/godotengine/godot/releases/latest （下 win64 便携版 zip，解压即用，不需要管理员）',
    },
  },
  web3d: {
    name: '单页 HTML + three.js', form: 'web', canWeb: true,
    whyShort: '3D 展示不需要引擎的完整运行时，一个 html 打开就能看',
    alt: '要做成能双击运行的程序，就得套 Electron 或换 Godot，体积会从 8KB 变成 100MB',
    install: null,   // 浏览器自带，无需安装
  },
  html5: {
    name: '单页 HTML', form: 'web', canWeb: true,
    whyShort: '2D 小游戏用一个 html 就够，双击就能开，改起来最快',
    alt: '要双击独立运行/要手柄手感/要打包发人，换 Godot 更合适',
    install: null,
  },
  electron: {
    name: 'Electron', form: 'exe', canWeb: false,
    whyShort: '桌面工具要窗口 + 本地文件 + 复杂界面，Electron 一轮就位',
    alt: '纯网页能解决的话就别套 Electron（体积从 KB 级变百 MB 级）',
    install: {
      tool: 'electron',
      cmd: 'npm i -D electron  然后在工程里 npm exec electron .',
      portable: 'https://github.com/electron/electron/releases （下 electron-v*-win32-x64.zip，解压即用）',
    },
  },
  python: {
    name: 'Python 脚本', form: 'script', canWeb: false,
    whyShort: '数据处理/批处理/读写本地文件，脚本比界面程序省事',
    alt: '要给别人双击用，得用 PyInstaller 打包或换 Electron 套壳',
    install: {
      tool: 'python',
      cmd: 'winget install --id Python.Python.3.12 --accept-source-agreements --accept-package-agreements',
      portable: 'https://www.python.org/downloads/windows/ （win embeddable zip，解压即用）',
    },
  },
  node: {
    name: 'Node.js 脚本', form: 'script', canWeb: false,
    whyShort: '网络请求/文件批处理/起个小服务，node 比 python 少一层依赖',
    alt: '要图形界面就换 Electron',
    install: {
      tool: 'node',
      cmd: 'winget install --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements',
      portable: 'https://nodejs.org/en/download （zip 便携版，解压即用）',
    },
  },
  doc: {
    name: 'Markdown / CSV 文本', form: 'doc', canWeb: false,
    whyShort: '文档表格的正文本来就是文本，先出 md/csv 最稳，任何环境都能生成',
    alt: '用户点名要 .docx/.xlsx 时才去装 python-docx / openpyxl',
    install: null,
  },
};

const IS_WIN = process.platform === 'win32';

// ─────────────────────────── 特征读取 ───────────────────────────

/** 命中即返回命中词（供理由句引用原话，用户能一眼看出"你凭什么这么判"）。 */
function hit(re, s) {
  const m = re.exec(s);
  return m ? String(m[0]) : '';
}

function detect(s) {
  const out = {};
  for (const k of Object.keys(SIGNALS)) {
    const w = hit(SIGNALS[k], s);
    out[k] = !!w;
    if (w) out[k + '_w'] = w;
  }
  return out;
}

function detectNamed(s) {
  for (const n of NAMED) {
    if (n.re.test(s)) return n;
  }
  return null;
}

/** 用户是不是已经明确否定了某个形态（"我不要网页"）。 */
const NEG_WEB = /(不要|别|不用|不许)[^，。；,\n]{0,6}(网页|浏览器|html)/i;
const NEG_EXE = /(不要|别|不用|不许)[^，。；,\n]{0,6}(exe|安装包|客户端|桌面程序)/i;

// ─────────────────────────── 裁决 ───────────────────────────

/**
 * 需求文本 → 技术选型结论。**纯函数**。
 *
 * @param {string} text 用户原话（或"原始需求 + 本轮答复"的拼接）
 * @param {object} [env] envProbe.probe() 的返回值（可选；不给也能判，只是没有"本机已装"的读数）
 * @returns {{
 *   ok:boolean, pick:string|null, name:string, form:string,
 *   confidence:number, source:string, reason:string,
 *   alternatives:Array<{id:string,name:string,why:string}>,
 *   needsInstall:object|null, envNote:string, canWeb:boolean,
 *   askUser:boolean, askQuestion:string, signals:object, why:string
 * }}
 */
function infer(text, env) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const g = detect(s);
  const named = detectNamed(s);
  const negWeb = NEG_WEB.test(s);
  const negExe = NEG_EXE.test(s);

  /** 统一出口：把"选了谁"包装成完整结论。 */
  const out = (pick, confidence, source, reason, alternatives) => {
    const c = CANDS[pick] || null;
    const r = {
      ok: !!c,
      pick: pick,
      name: c ? c.name : '',
      form: c ? (negWeb ? 'exe' : c.form) : '',
      confidence: Math.round(confidence * 100) / 100,
      source: source,
      reason: reason,
      alternatives: alternatives || [],
      canWeb: c ? !!c.canWeb : false,
      needsInstall: null,
      envNote: '',
      askUser: false,
      askQuestion: '',
      signals: g,
      why: reason,
    };
    // ── 环境仲裁：本机有没有 · 没装要不要补 ──────────────────────────
    // 这一段**不降级选型**。M13 已经钉死：缺工具 = 先装上，不是换路的理由。
    // 这里只负责把"补什么、怎么补"填进结论，让执行员拿到可执行的下一步。
    if (c && c.install) {
      const items = (env && Array.isArray(env.items)) ? env.items : [];
      const it = items.find((x) => x && x.id === c.install.tool);
      if (it && it.found) {
        r.envNote = '本机已有 ' + (it.version || c.install.tool) + '：' + it.path
          + (it.via === 'path' ? '' : '（不在 PATH，调它要用全路径）');
      } else if (it) {
        r.needsInstall = Object.assign({ missing: true }, c.install);
        r.envNote = '本机没装 ' + c.install.tool + ' —— 这不是换方案的理由，开工前先按下面的命令补上';
      } else {
        // env 没探这一项（例如没给 env）⇒ 不下结论，让执行员按 envProbe 的读数走
        r.envNote = '';
      }
    } else if (c) {
      r.envNote = '不需要额外安装（浏览器/文本就能跑）';
    }
    return r;
  };

  // ══ S-1 前置：这不是"造东西"的需求 ⇒ 不选型 ═══════════════════════
  // 为什么必须在所有判定之前：点名规则（S0）会误伤查询类需求 ——
  //   「node 版本是多少」里确实有 "node"，但不是"用 node 做点什么"。
  //   判据是客观的：任何一种"要造个东西"的特征都没有命中。
  // 例外：点名的是引擎/应用框架（Godot/Unity/three.js/Electron），
  //   说这话本身就等于"我要造个程序"，哪怕没提游戏/网页（"用 Godot 做个东西"）。
  const BUILD_NAMED = { godot: 1, unity: 1, unreal: 1, web3d: 1, electron: 1 };
  const anyBuild = BUILD_KEYS.some((k) => g[k]);
  if (!anyBuild && !(named && BUILD_NAMED[named.id])) {
    return {
      ok: false, pick: null, name: '', form: '', confidence: 0,
      source: 'not-a-build-task',
      reason: '需求里没有任何"要造个东西"的特征 —— 这是查询/对话类任务，不需要技术选型',
      alternatives: [], canWeb: false, needsInstall: null, envNote: '',
      askUser: false, askQuestion: '', signals: g, why: '不需要选型',
    };
  }

  // ══ S0 用户点名 ══════════════════════════════════════════════════════
  // 用户说"用 Godot 做"就照着做，一个字都不改。这条是唯一能压过所有推理的。
  if (named) {
    const id = CANDS[named.id] ? named.id : 'godot';
    const r = out(id, 0.99, 'user-named',
      '你在需求里点名了 ' + named.name + '，直接照你说的用它，不再问也不改方案');
    // 点名了但本机没装 ⇒ 依然是"先装上"，不是"换个能做的东西"
    if (!CANDS[named.id]) {
      r.reason = '你在需求里点名了 ' + named.name + '，照你说的用；这一项本机大概率没有，开工前先确认/安装';
    }
    return r;
  }

  // ══ S1 3D + 游戏/物理 ⇒ Godot ══════════════════════════════════════
  // 这是本次事故需求走的那条路。判据全是客观的：
  //   3D（要真三维空间）+ 玩法词（"跳跃"）+ 物理（碰撞/重力）
  // 浏览器里做这三样，要自己拼 three.js 渲染管线 + 接物理引擎 + 手写角色控制器，
  // 而 Godot 的 CharacterBody3D 天生就是干这个的。选 Godot 不是"更高级"，是**更少活**。
  if (g.d3 && (g.game || g.physics)) {
    const feats = [];
    if (g.d3_w) feats.push('三维（"' + g.d3_w + '"）');
    if (g.game_w) feats.push('有玩法（"' + g.game_w + '"）');
    if (g.physics_w) feats.push('要物理（"' + g.physics_w + '"）');
    const r = out('godot', 0.93, 'feature-scored',
      feats.join(' + ') + ' ⇒ 这三样在浏览器里都得手搓（渲染管线／碰撞体／角色控制器），'
      + 'Godot 原生就有；而且能直接导出双击运行的单文件 exe',
      [
        { id: 'web3d', name: '单页 HTML + three.js',
          why: '3D 能画，但物理碰撞和 exe 打包要额外接工具链，同样的东西要多写不少胶水代码' },
      ]);
    // 用户明说"要发链接/就要网页"⇒ 尊重，改 web3d（Godot 也能导 Web，但用户既然点名网页就别绕）
    if (g.web && !g.exe) {
      return out('web3d', 0.80, 'feature-scored+form-asked',
        '三维（"' + g.d3_w + '"）+ 你明确说了要网页形式 ⇒ 单页 HTML + three.js，'
        + '发布就是给个链接，不需要装东西',
        [{ id: 'godot', name: 'Godot 4', why: '要做出真正的手感和物理，Godot 更稳，但交付会变成安装包而不是链接' }]);
    }
    return r;
  }

  // ══ S2 3D 但非游戏（展示/可视化/模型预览）⇒ 单页 web3d ════════════
  if (g.d3) {
    return out('web3d', 0.84, 'feature-scored',
      '三维（"' + g.d3_w + '"）但不需要玩法/物理 ⇒ 单页 HTML + three.js，一个文件就能打开看',
      [{ id: 'godot', name: 'Godot 4', why: '只有要做成交互式游戏/程序时才值得上引擎，纯展示用它太重' }]);
  }

  // ══ S3 游戏 + 明确要 exe ⇒ Godot ══════════════════════════════════
  if (g.game && g.exe && !negExe) {
    return out('godot', 0.90, 'feature-scored',
      '有玩法（"' + g.game_w + '"）+ 要双击运行的独立程序（"' + g.exe_w + '"）⇒ Godot 导出单文件 exe，双击就玩',
      [{ id: 'electron', name: 'Electron',
        why: '套壳也能出 exe，但游戏循环/输入/音效都得自己搭，等于用做网页的工具做游戏' }]);
  }

  // ══ S4 游戏 + 明确要网页 ⇒ 单页 html5 ══════════════════════════════
  if (g.game && g.web && !negWeb) {
    return out('html5', 0.86, 'feature-scored',
      '有玩法（"' + g.game_w + '"）+ 你说了要网页形式（"' + g.web_w + '"）⇒ 单页 HTML，打开就能玩',
      [{ id: 'godot', name: 'Godot 4', why: '要更强的手感/物理/打包才换它，纯网页玩用不上' }]);
  }

  // ══ S5 游戏，没说形态 ⇒ Godot（★ 这里以前默认给的是"网页"，是事故的直接成因）══
  // 为什么默认引擎而不是网页：
  //   ① 游戏 = 帧循环 + 输入 + 碰撞 + 音效 + 存档，这五样引擎一轮就位，网页里全是重复劳动；
  //   ② 双向可退：Godot 既能导 exe，也能导 Web。反过来"先做网页再想要 exe"就得整套重写；
  //   ③ 说"做个游戏"的人，八成想双击就玩 —— 不是想开个浏览器标签页。
  // 但置信度只给 0.78：确实有人只是想发个链接。所以理由里明确写了推翻路径。
  if (g.game) {
    return out('godot', 0.78, 'feature-scored',
      '有玩法（"' + g.game_w + '"）但没说交付形态 ⇒ 默认用 Godot 做成能双击运行的 exe：'
      + '游戏要的帧循环/输入/碰撞/音效/存档它都自带，而且它也能导 Web，'
      + '万一你其实想发链接，这条还能退回去，不白做',
      [{ id: 'html5', name: '单页 HTML',
        why: '如果你要的是"发个链接点开就玩、不下载"，这个更轻 —— 说一句我就改走这条' }]);
  }

  // ══ S6 要 exe 但非游戏 ⇒ Electron ═════════════════════════════════
  if (g.exe && !negExe) {
    return out('electron', 0.82, 'feature-scored',
      '要双击运行的独立程序（"' + g.exe_w + '"）但不是游戏 ⇒ Electron：'
      + '用你熟悉的网页技术做界面，再套成 exe 发出去',
      [{ id: 'godot', name: 'Godot 4', why: '只有需要 3D/物理/游戏循环时才换它，工具类应用用它反而绕' }]);
  }

  // ══ S6.5 桌面工具形状（窗口 + 面板 + 文件操作）⇒ Electron ═════════
  // 「桌面壁纸管理器，能批量重命名」这类：没有"游戏"没有"exe"，
  // 只有 ui 词（管理器/批量重命名）—— 它就是个小桌面工具，Electron 一轮到位。
  if (g.ui && !g.web) {
    return out('electron', 0.80, 'feature-scored',
      '带界面 + 文件操作（"' + (g.ui_w || '') + '"）的桌面工具 ⇒ Electron：'
      + '界面用网页技术写，打包成 exe 双击运行',
      [{ id: 'python', name: 'Python 脚本', why: '只跑一遍出结果可以，但要做成能点的窗口就得套 GUI 框架，比 Electron 麻烦' }]);
  }

  // ══ S7 网页 ⇒ 单页 HTML ════════════════════════════════════════════
  if (g.web && !negWeb) {
    return out('html5', 0.88, 'feature-scored',
      '你说了要网页/页面（"' + g.web_w + '"）⇒ 单页 HTML，浏览器直接打开',
      []);
  }

  // ══ S8 文档类 ⇒ 文本 ═══════════════════════════════════════════════
  // ★ 顺序必须在 S9 数据类之前：文档需求的产物是"一份能读的东西"，
  //   哪怕里面要算数/做分析，也不是"跑个脚本"能交差的。
  if (g.doc) {
    return out('doc', 0.85, 'feature-scored',
      '要产出文档/报告（"' + g.doc_w + '"）⇒ 先出 md/csv 纯文本，最稳；点名要 docx/xlsx 再装库',
      []);
  }

  // ══ S9 数据/表格类 ⇒ Python ════════════════════════════════════════
  if (g.dataStrong || g.dataOps) {
    const w = g.dataStrong_w || g.dataOps_w;
    return out('python', 0.78, 'feature-scored',
      '要处理数据/表格（"' + w + '"）⇒ Python 脚本，读写和统计比界面程序省事',
      [{ id: 'node', name: 'Node.js', why: '同样是脚本，node 在 Windows 上装起来比 python 稍干净，但表格类库少' }]);
  }

  // ══ S10 平手兜底 ⇒ 才问，但只问一句、且不给"网页"当默认 ════════════
  // 走到这里说明：确实有造物特征（前置的 anyBuild 已为真），但没有任何一条规则能定下来。
  // 只问一句 × 三选一，且**没有默认值** —— 因为"默认成网页"正是本次事故的成因。
  const r = out(null, 0, 'undecided', '需求里有造物信号，但没有任何一条规则能定下技术方案');
  r.ok = false;
  r.askUser = true;
  r.askQuestion = '这个东西你打算怎么用：双击打开 / 发个链接给人看 / 就是自己跑一下出结果？';
  r.alternatives = [
    { id: 'godot', name: 'Godot 4', why: '要交互、要画面、要能双击玩' },
    { id: 'html5', name: '单页 HTML', why: '要发链接、谁都能打开' },
    { id: 'python', name: 'Python 脚本', why: '不用界面，跑一遍出结果就行' },
  ];
  return r;
}

// ─────────────────────────── 注入文本 ───────────────────────────

/**
 * 把选型结论翻成可注入 system 的文本。
 * 措辞必须是"已经定了"，不能是"建议" —— 否则模型会再问一遍用户，
 * 那就回到了「只问需求」的老毛病。
 */
function brief(pick) {
  if (!pick || !pick.ok) return '';
  const L = [];
  L.push('【技术选型结论 —— 这是代码按需求特征 + 本机环境算出来的，已经定了，请直接采用】');
  L.push('· 用 ' + pick.name + '（置信度 ' + pick.confidence + '，依据：' + pick.source + '）');
  L.push('· 为什么是它：' + pick.reason);
  if (pick.envNote) L.push('· 本机情况：' + pick.envNote);
  if (pick.needsInstall) {
    L.push('· 怎么补：① 先试这个命令 —— ' + pick.needsInstall.cmd);
    L.push('           ② 装不了就下便携版（解压即用、不需要管理员）—— ' + pick.needsInstall.portable);
    L.push('           ③ 补完跑一次 --version 把读数记下来再继续。**不许因为没装就换方案**。');
  }
  if (pick.alternatives && pick.alternatives.length) {
    for (const a of pick.alternatives) {
      L.push('· 否决了 ' + a.name + '：' + a.why);
    }
  }
  L.push('· 交付形态：' + ({
    exe: '双击就能运行的独立程序（不是网页）',
    web: '一个能在浏览器直接打开的页面',
    script: '一个能跑的脚本 + 使用说明',
    doc: '文本文件（md/csv）',
  }[pick.form] || pick.form));
  L.push('⚠ 这一条**已经替你决定了，不要再问用户"要 exe 还是网页""用什么做"**。');
  L.push('  用户如果不认可，他会自己说；他没说就按这个做。');
  if (pick.canWeb) {
    L.push('  另外：' + (CANDS[pick.pick] ? CANDS[pick.pick].alt : ''));
  }
  return L.join('\n');
}

/** 只给用户看的一行摘要（放进【我的方案】开头，让他能一眼反驳）。 */
function headline(pick) {
  if (!pick || !pick.ok) return '';
  const formText = ({
    exe: '双击运行的 exe', web: '网页', script: '脚本', doc: '文本文件',
  }[pick.form] || pick.form);
  return '用什么做：' + pick.name + '（做成' + formText + '）—— '
    + '这是按需求特征选的，不认可就直说换哪个';
}

/** 平手时的那一句问话（只在 infer 判不出来时用）。 */
function tieQuestion(pick) {
  if (!pick || !pick.askUser) return null;
  return {
    q: pick.askQuestion,
    options: (pick.alternatives || []).map((a) => a.name + '（' + a.why + '）'),
    default: '',
    level: 'blocking',
    why: '技术方案',
    kind: 'tech',
  };
}

module.exports = {
  infer,
  brief,
  headline,
  tieQuestion,
  SIGNALS,
  NAMED,
  CANDS,
  TECH_PICK_VERSION: '14.0',
};
