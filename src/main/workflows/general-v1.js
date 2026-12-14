/**
 * general-v1 —— 「没有专用工作流命中」时的**通用任务契约**。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ★★★ 2026-10-26【第三阶段】本文件改过一次定位，先读完这段再动它。
 *
 * 【改之前】它是「**没有标准**」的兜底标记：`lifecycle:'none'` + 什么都不声明。
 *   理由当时是对的：一份空 cfg 不是 no-op，而是一台**永远判合格的机器**
 *   （`evaluate()` 见空 requiredStages ⇒ 一开始就"全部阶段完成"⇒ 收尾判 COMPLETE）。
 *
 * 【问题】把它做成"没有标准"的直接后果不是"不乱判"，而是**根本不判**：
 *   `backend.js` 对 `lifecycle:'none'` 的项不建控制器，`evaluate()` 的两处调用点都在
 *   控制器内部 ⇒ 通用任务**没有任何 verdict**。于是老板点名的两条同时成立且都没被满足：
 *     · 「不能因为没专属工作流就**天然无法完成**」—— 它连"完成"都判不出来；
 *     · 「不能因为没专属工作流就**自动完成**」—— 它连"自动完成"都没发生，因为没判。
 *   用户看到的是一个既不能说完成、也不能说没完成的空洞。
 *
 * 【现在】它是一套**按任务目标分流**的最小通用验收契约：
 *   · 有交付物的任务 ⇒ 核"产物存在/可读/非空 + 归属本任务 + 格式符合声明"；
 *   · 没有交付物的任务 ⇒ 核"回复是否存在且不是占位 + 检查有没有真读数"，
 *     **绝不**因为"没文件"就判失败（那是把文件生成器当成通用 Agent）；
 *   · 执行型任务 ⇒ "一个非空文件不能证明用户要求的工作全部完成"：
 *     工具失败未补救 / 声明了产物却没落地 ⇒ 一律不许 COMPLETE；
 *   · 一切都对不上时（全部不适用）⇒ `not-applicable` ⇒ 聚合判 **PARTIAL**（不是 COMPLETE）。
 *
 * 【刻意不声明的东西（声明了就会有人把它当 cfg 用）】
 *   · stages / requiredStages / waivableStages —— **仍然没有阶段机**。
 *     有阶段机 ⇒ backend 会为它建控制器、open 持久化状态、武装复用闸门，
 *     27 个 `wfCtl.*` 调用点全部从 null 变非 null（blast radius 远超本阶段射程）。
 *     验收走 `workflowRunner.evaluateStandalone(entry, ctx)`（不建控制器、不落盘）。
 *   · repairPolicy / renderPolicy / defaultSlideCount —— 没有修复、渲染、页数概念。
 *   · 任何 PPT 专属的 check id —— `general_*` 前缀是刻意的：它们是**另一套标准**，
 *     不是"一套很宽松的 PPT 标准"。
 *
 * 【无法自动核验的情况（必须让用户看见，不许装成通过）】
 *   ① 用户要的东西"对不对/好不好"（内容质量、结论真伪）：本契约只核**有没有、是不是、属不属于**，
 *      不核判断力。这一项由 `general_goal_evidence` 的读数把边界说清：有检查类调用但没有任何
 *      可对上验收项的读数 ⇒ **unverified**（不是 fail）。见 REPORT.md §13。
 *   ② 任务声明的格式：只有**显式**写出来的格式（`.pdf` / `.docx` / … 或裸词 `pdf`）才认；
 *      说"给我一份报告"这种没写格式的 ⇒ `declaredFormat=''` ⇒ 格式比对**不参与否决**。
 *   ③ 用户的隐性期望（"顺便把上次那个也改了"）：任何契约都核不了，如实记为未验证。
 *
 * 【"已响应"与"内容已验证"（2026-10-26 追加）】
 *   六项检查判的是"有没有、是不是、属不属于"，而 `general_response_present` 通过**只**说明
 *   "产生了一段非空回复"。为了让报告能区分这两件事，本文件另外导出一个 `assuranceOf()`，
 *   把结论定性成 `generated-only / source-checked / goal-verified` 三档（推导只用客观事实：
 *   归属产物数 + 检查读数）。它**不参与 verdict**（问答类任务的 COMPLETE 依然合法），
 *   只决定"这份结论能被怎样引用"。见该函数头注。
 *
 *   ⚠ 中间那一档的 id 名不副实（已知，不打算在本阶段改名）：
 *   `source-checked` 的 id 是历史命名；本档含义是「有可核读数、未做任何验收项比对」，
 *   不是「来源已核对」。为什么改不动：`general-v1` 的 `lifecycle='none'` ⇒ backend 不给
 *   控制器（`wfCtl===null`）⇒ 拿不到 `requiredChecks` 清单 ⇒ `gradeVerifyEvidence` 走
 *   `no-checks-lenient`，**没有任何验收项被比过**。要让 id 名副其实就得新造一套检查项来源，
 *   那是另一轮改动。当前处置：id 保留（改 id 会波及 22 处引用，其中 9 处在别人的探针目录），
 *   但 summary/why **只陈述可数事实**，并强制带上"未做比对"的局限句。
 *   —— 详见 REPORT.md §8 的 UNVERIFIED 条目（真实路径上无比对对象）。
 * ═══════════════════════════════════════════════════════════════════════════
 */

'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// 数值一致性（2026-12-11 M28）：目标里带"调高/降低 N%"这类**数值要求**时，
// 交付文本必须给出「改前读数 → 改后读数」，且这个读数与它自己声称的百分比要算得通。
// 判据只用算术，不需要知道被改的量与目标指标是什么物理关系。
// 见 CHECKS 里 general_goal_numeric_consistent 的头注。
// ─────────────────────────────────────────────────────────────────────────────
const NR_FS = require('fs');
const NR_PATH = require('path');

/** 能被当"读数来源"读的文本类扩展名（exe 本体读不出数字，读数通常写在源码注释/说明里）。 */
const NR_TEXT_EXTS = new Set([
  '.gd', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.cs', '.py', '.lua',
  '.md', '.txt', '.cfg', '.json', '.xml', '.html', '.sh', '.ps1', '.yml', '.yaml',
]);
/** 扫源码时跳过的目录（不跳会扫进 node_modules）。 */
const NR_SKIP_DIRS = new Set([
  'node_modules', '.git', '.godot', 'build', 'dist', 'out', 'release',
  'target', 'vendor', '.cache', 'coverage', '__pycache__',
]);
const NR_MAX_FILES = 40;
/** 过程脚本扩展名：这些文件里出现的数字**不是交付证据**（见 numericTextBlobs 的 kind 头注）。 */
const NR_SCRIPT_EXTS = new Set(['.py', '.ps1', '.sh', '.bat', '.cmd']);
/** 「只有口头幅度」的形态：`已+20%` / `提高了 20%`。用来解释"为什么读不到读数"。 */
const BARE_PCT_RE = /(?:已|已经)\s*\+?\s*(\d+(?:\.\d+)?)\s*[%％]|(?:提高|提升|增加|调高|降低|减少|缩小)\s*(?:了)?\s*(\d+(?:\.\d+)?)\s*[%％]/;
const NR_MAX_BYTES = 256 * 1024;

/**
 * 从用户原话里抽「数值型要求」。
 * 只认百分比（"调高 20%"）；`N 倍` 这类暂不认，因为"2 倍"与"提高 200%"歧义大。
 * @param {string} goalText
 * @returns {Array<{raw:string, dir:'up'|'down', pct:number}>}
 */
function numericRequirements(goalText) {
  const t = String(goalText || '');
  const out = [];
  const re = /(调高|提高|增加|放大|提升|上调|加快|降低|减少|缩小|下调|压缩|缩减|缩短|放缓)\s*(?:到|至)?\s*(\d+(?:\.\d+)?)\s*(?:%|％)/g;
  let m;
  while ((m = re.exec(t)) !== null) {
    const dir = /降低|减少|缩小|下调|压缩|缩减|缩短|放缓/.test(m[1]) ? 'down' : 'up';
    const pct = Number(m[2]);
    if (isFinite(pct) && pct > 0) out.push({ raw: m[0], dir, pct });
  }
  return out;
}

/**
 * 指标族（2026-12-14 M45）。
 *
 * 为什么需要"族"而不是"词"：用户说「跳跃高度」，表里写「跳高」或「普通跳跃」；用户说「帧率」，
 * 表里写「fps」。逐字比对一定漏。这里按族归一，只用于回答一个问题：
 * **这一行的指标，是不是用户点名要改的那个指标？**
 * ★ 只在形态 G 里用；形态 A~F 是既有行为，不动（动它们就是拿老语料重新赌一次）。
 */
const METRIC_FAMILIES = [
  { id: 'height', re: /跳高|跳跃高度|起跳高度|最高点|弹跳|跳跃|高度|\bheight\b/i },
  { id: 'distance', re: /水平距离|跳跃距离|射程|距离|\bdistance\b/i },
  { id: 'score', re: /得分|分数|命中率|准确率|\bscore\b/i },
  { id: 'fps', re: /帧率|\bfps\b|帧数/i },
  { id: 'latency', re: /耗时|时延|延迟|响应时间|加载时间/i },
];
function metricFamilyOf(label) {
  const s = String(label || '');
  for (const f of METRIC_FAMILIES) { if (f.re.test(s)) return f.id; }
  return '';
}
function metricFamiliesIn(text) {
  const s = String(text || '');
  const out = [];
  for (const f of METRIC_FAMILIES) { if (f.re.test(s) && out.indexOf(f.id) < 0) out.push(f.id); }
  return out;
}

/**
 * 从一段文本里抽「带改前/改后读数的百分比声称」。
 *
 * 只认**同一句/相邻片语里同时给出两个读数**的形态 —— 这是本判据能做算术的前提。
 * 只写"已+20%"而没有读数的，不算声称（要单独走 fail-closed 分支）。
 * @param {string} text
 * @param {string} [goalText]  用户原话：用来判断"表里这一行的指标，是不是用户要的那个指标"
 * @returns {Array<{before:number, after:number, claim:number, src:string, group?:string, item?:string}>}
 */
function numericClaims(text, goalText) {
  const t = String(text || '');
  const out = [];
  // 形态 A（实测最常见）：≈ 5.33，较基线 14.4 的 3.70 提高 20%
  //   after=5.33  before=3.70  claim=20
  const A = /(?:≈|约|大约)\s*(\d+(?:\.\d+)?)[^\n]{0,30}?较\s*(?:基线|改前|原来|原值|起点)[^\n]{0,10}?(\d+(?:\.\d+)?)\s*的\s*(\d+(?:\.\d+)?)[^\n]{0,8}?(提高|增加|提升|降低|减少|缩小)\s*(?:了)?\s*(\d+(?:\.\d+)?)\s*[%％]/g;
  let m;
  while ((m = A.exec(t)) !== null) {
    out.push({
      after: Number(m[1]), before: Number(m[3]),
      claim: Number(m[5]) * (/降低|减少|缩小/.test(m[4]) ? -1 : 1),
      src: m[0].slice(0, 120),
    });
  }
  // 形态 D（2026-12-11 补）：基线在前、介词「比/较」、动词「高/提高/…」
  //   实测原句：`≈ 4.44，比基线 3.70 高 20%`（run6 的 main.gd 注释）
  //   与形态 A 的差别只在「的」和动词：A 是「较基线 14.4 **的** 3.70 **提高**」，
  //   D 是「比基线 3.70 **高**」。缺一字就认不出，而认不出会让做对的被判 unverified。
  //   ★ 改前值必须**紧挨着**「比/较基线」出现（`(\d+)\s*[，,]?\s*(?:比|较)`）：
  //     第一版把「≈」写成可选，于是 `v^2/(2*28) ≈ 9.00` 里的那个 `2` 被当成了改后值，
  //     算出 -73%、判了 FAIL —— **做对的被自己的正则判死**（实测 run6 语料）。
  //     数字与「比/较」之间只允许空白和一个逗号，别的什么都不许有。
  //   ★ 基线数字与动词之间用 `[^\d\n]{0,8}?`：**中间不许再出现数字**。
  //     否则形态 A 的句子会被 D 二次匹配（把 14.4 当改前值 ⇒ 算出 -63% ⇒ 误判失败）。
  const D = /(\d+(?:\.\d+)?)\s*[，,]?\s*(?:比|较)\s*(?:基线|改前|原来|原值|起点)[^\d\n]{0,6}?(\d+(?:\.\d+)?)[^\d\n]{0,8}?(高|提高|增加|提升|多|降低|减少|缩小)\s*(?:了)?\s*(\d+(?:\.\d+)?)\s*[%％]/g;
  while ((m = D.exec(t)) !== null) {
    out.push({
      after: Number(m[1]), before: Number(m[2]),
      claim: Number(m[4]) * (/降低|减少|缩小/.test(m[3]) ? -1 : 1),
      src: m[0].slice(0, 120),
    });
  }
  // 形态 E（2026-12-11 M34）：带标签的成对读数 —— `改前 … 跳高 = 3.7029` / `改后 … 跳高 = 4.4434`
  //   ★ 行内必须出现指标词才取数，且取**行末最后一个数字**。
  //     只写参数的（`改前 JUMP_V = 14.4`）不取 —— 参数 +20% 不等于指标 +20%（run7 的假通过就是这么来的）。
  {
    const METRIC_RE = /跳高|跳跃高度|高度|最高点|height/i;
    const lines = t.split(/\r?\n/);
    /**
     * ★★【M40 · 2026-12-11】标签只认**变更词**，不许用「之前/之后」。
     *   现场：run12 的 contentAcc（不是"最终回复"，是**整轮累积正文**）里有一行
     *     「…窗口标题读到 Cat Jump 3D，**之后**已关闭」
     *   「之后」是时间副词，被旧词表 `/改后|修改后|之后/` 当成"改后读数"，
     *   取行末数字后与另一行「跳跃高度…4.4434」拼成 4.4434 → 4.4434 ⇒ 算出 +0.00%
     *   ⇒ **交付完全正确却判 fail**（JUMP_HEIGHT_READINGS.txt 里明明写着 3.7029 → 4.4434）。
     *   同时旧词表认不出那份文件的「旧高度 / 新高度」写法 —— 两头都错。
     */
    const idxOf = (tagRe) => {
      for (let i = 0; i < lines.length; i++) {
        if (!tagRe.test(lines[i]) || !METRIC_RE.test(lines[i])) continue;
        return i;
      }
      return -1;
    };
    const lastNum = (ln) => {
      const nums = ln.match(/\d+(?:\.\d+)?/g);
      return (nums && nums.length) ? Number(nums[nums.length - 1]) : null;
    };
    const iB = idxOf(/改前|修改前|改动前|改之前|旧值|旧读数|旧高度|原值/);
    const iA = idxOf(/改后|修改后|改动后|改之后|新值|新读数|新高度/);
    const before = iB >= 0 ? lastNum(lines[iB]) : null;
    const after = iA >= 0 ? lastNum(lines[iA]) : null;
    /**
     * ★ M40：一对读数必然是**同一张表里相邻两行**（改前在上面、改后在下面）。
     *   间距 > 5 行 ⇒ 不是一对；after 在 before 上面 ⇒ 顺序不对。
     *   两个数**相等** ⇒ 不是"改前/改后"，多半是同一行被两个标签各扫到一次（run12 就是这么来的）。
     */
    if (before > 0 && isFinite(after) && after > 0 && after !== before && iA > iB && (iA - iB) <= 5) {
      out.push({
        before, after,
        // 没有口头声称时，claim 就用它自己两个读数算出来的值 ——
        // 自洽性由构造保证，**幅度是否达到用户要求由调用方拿 req.pct 再判**。
        claim: (after / before - 1) * 100,
        src: '改前/改后成对读数：' + before + ' → ' + after,
      });
    }
  }
  // 形态 F（2026-12-11 M34）：比值式 —— `4.4434 / 3.7029 = 1.199999  =>  +20.0%`
  //   分子=改后、分母=改前，并声称百分比。三者可互算，是最硬的一种自洽。
  const F = /(\d+(?:\.\d+)?)\s*[/／]\s*(\d+(?:\.\d+)?)\s*[=＝]\s*(\d+(?:\.\d+)?)[^\n]{0,12}?[+＋]?\s*(\d+(?:\.\d+)?)\s*[%％]/g;
  while ((m = F.exec(t)) !== null) {
    out.push({
      after: Number(m[1]), before: Number(m[2]),
      claim: Number(m[4]),
      src: m[0].slice(0, 120),
    });
  }
  // 形态 B：3.70 → 5.33，提高 20%
  /**
   * ★★【M41 · 2026-12-11】「参数变动」不是「指标变动」：改前值左侧必须紧邻**指标词**。
   *   现场（run12 第 1 轮 acceptance/feedback 逐字）：
   *     「14.4 改为 15.7744，跳起高度从约 3.70 米提高到约 4.44 米，正好增加 20.0%」
   *   前半截 14.4 → 15.7744 是 **JUMP_V 参数**（+9.54%），后半截 3.70 → 4.44 才是**跳高指标**（+20%）。
   *   旧正则从左往右扫，先咬住参数对，再把 24 字外的「增加 20.0%」当它的声称
   *   ⇒ 算出 +9.54% vs claim +20% ⇒ 差 10.46 点 ⇒ **整条判 fail**，
   *   而那一句里明明写着正确读数。模型被迫去"改一句正确的话"，
   *   改了 425 秒，改出 run12 的终态（那次是形态 E 的假 fail，已由 M40 修）。
   *   判据不会算 h ∝ v²，也不需要会 —— 它只需要**别把参数当指标**。
   *   ⇒ 要求：m.index 之前 14 个字符内出现指标词，否则这条不算读数。
   *   代价（故意的）：只改参数、不写指标读数的交付 —— 从 FAIL 降成 UNVERIFIED。
   *   那才是诚实答案：读数根本不存在，判据没有资格说它"算不通"。
   */
  const B_METRIC_LEAD = /跳高|跳跃高度|高度|最高点|水平距离|距离|得分|分数|帧率|\bfps\b|帧数|耗时|延迟|\bheight\b/i;
  const B = /(\d+(?:\.\d+)?)\s*(?:→|->|提高到|增加到|变成|改为)\s*(\d+(?:\.\d+)?)[^\n]{0,30}?(提高|增加|提升|降低|减少|缩小)\s*(?:了)?\s*(\d+(?:\.\d+)?)\s*[%％]/g;
  while ((m = B.exec(t)) !== null) {
    const lead = t.slice(Math.max(0, m.index - 14), m.index);
    if (!B_METRIC_LEAD.test(lead)) continue;
    out.push({
      before: Number(m[1]), after: Number(m[2]),
      claim: Number(m[4]) * (/降低|减少|缩小/.test(m[3]) ? -1 : 1),
      src: m[0].slice(0, 120),
    });
  }
  // 形态 C：old 3.70 new 5.33 ratio 1.44（模型自查脚本的打印）
  const C = /old\s*(\d+(?:\.\d+)?)\s*(?:new|now)\s*(\d+(?:\.\d+)?)[^\n]{0,24}?ratio\s*(\d+(?:\.\d+)?)/gi;
  while ((m = C.exec(t)) !== null) {
    const r = Number(m[3]);
    if (!isFinite(r) || r <= 0) continue;
    out.push({ before: Number(m[1]), after: Number(m[2]), claim: (r - 1) * 100, src: m[0].slice(0, 120) });
  }
  /**
   * 形态 G（2026-12-14 M45）：**读数表行** —— `标签   …若干数字…   ±x.xx%`（或尾列写**倍率**）
   *
   * ★ 为什么必须读它：run17 的交付方把读数写成了表，旧六种形态一种都认不出，
   *   于是"表就在文件里"被判成"没有任何读数" ⇒ 判据失明。
   *   表是最规范的读数呈现，认不出它等于只认散句、不认表格。
   *
   * ★ 单位不止一种：run21 那份交付是**完全正确**的（14.400→15.774，3.703→4.443），
   *   但表尾写的是 `倍率 1.1999` 而不是 `20.00%` ⇒ 只认百分号就会把它判成"没有读数"。
   *   1.1999 与 +19.99% 是同一件事的两种写法，所以两条都认。
   *
   * ★ 为什么不写成一条大正则：列数不固定。实测同一天里出现过三列
   *   （run17：项目/改前/改后/变化）和五列（run20：项目/改前v0/改后v0/改前跳高/改后跳高/增幅），
   *   写死两列必漏。所以按单元格切：列分隔 = ≥2 个空格，或 markdown 管道。
   *
   * ★ 多列怎么配对：**不猜列语义，只认算术** ——
   *   取 |(y/x − 1)*100 − 声称%| 最小的那一对。五列表里 14.4/15.7744 是参数（+9.54%），
   *   3.7029/4.4434 才与声称的 +20% 对得上。判据不懂物理，也不需要懂：
   *   交付方说这一行 +20%，就一定有一对数能算出 20%，否则就是它自己算不通。
   *
   * ★ 三道否决（宁可不读，不可读错）：
   *   · 首列必须是文字标签（数字开头的行不是读数表）；
   *   · 首列含参数词（初速度/重力/系数…）⇒ 不取 —— 参数 +20% 不是指标 +20%（M41）；
   *   · 首列的指标族与 goalText 的族对不上 ⇒ 不取（否则「帧率 −3%」判死跳高任务）。
   */
  {
    const NUM = /^[+\-\u2212\u2013]?\d+(?:\.\d+)?$/;
    const PCT = /^[+\-\u2212\u2013]?\d+(?:\.\d+)?\s*[%％]$/;
    const PARAM_RE = /初速|速度|重力|加速度|系数|参数|阈值|velocity|gravity|speed/i;
    const goalFams = metricFamiliesIn(String(goalText || ''));
    const cellsOf = (ln) => (ln.indexOf('|') >= 0
      ? ln.split('|').map((x) => x.trim())
      : ln.trim().split(/[ \t\u3000]{2,}/).map((x) => x.trim())
    ).filter((x) => x !== '');
    for (const ln of String(t).split(/\r?\n/)) {
      const cells = cellsOf(ln);
      if (cells.length < 3) continue;
      const label = cells[0];
      if (NUM.test(label)) continue;
      if (PARAM_RE.test(label)) continue;
      // 连续数字块，其后可能跟一个百分比列
      let i = 1;
      const nums = [];
      while (i < cells.length && NUM.test(cells[i])) { nums.push(Number(cells[i])); i++; }
      if (nums.length < 2) continue;
      let pct = null;
      if (i < cells.length && PCT.test(cells[i])) {
        pct = Number(String(cells[i]).replace(/[%％\s]/g, '').replace(/[\u2212\u2013]/g, '-'));
        if (!isFinite(pct)) continue;
      } else if (nums.length >= 3) {
        /**
         * ★ 没有百分比列，但最后一列可能是**倍率**（run21 实测表尾是 `… 4.443 1.1999`）。
         *   1.1999 就是 +19.99%，是同一种事实的另一种写法。只认百分号等于只认一种写法，
         *   而 run21 那份交付**完全正确**，却因为单位写成倍率被判"没有任何读数"。
         *   判法还是算术：这一行里必须**真有一对**数字的比值等于它 —— 否则那只是另一个读数，
         *   不是倍率（`质量 10 12 15` 这种行不会因为末尾像是倍率就被读成读数）。
         */
        const r = nums[nums.length - 1];
        if (!(r > 0)) continue;
        let found = false;
        for (let a = 0; a < nums.length - 1 && !found; a++) {
          for (let b = a + 1; b < nums.length - 1; b++) {
            if (!(nums[a] > 0)) continue;
            if (Math.abs(nums[b] / nums[a] / r - 1) <= 0.005) { found = true; break; }
          }
        }
        if (!found) continue;
        pct = (r - 1) * 100;
      } else {
        continue;
      }
      const fam = metricFamilyOf(label);
      if (!fam) continue;
      if (goalFams.length && goalFams.indexOf(fam) < 0) continue;
      const vals = nums;
      let bi = 0, bj = 1, bd = Infinity;
      for (let a = 0; a < vals.length; a++) {
        for (let b = a + 1; b < vals.length; b++) {
          if (!(vals[a] > 0)) continue;
          const d = Math.abs((vals[b] / vals[a] - 1) * 100 - pct);
          if (d < bd) { bd = d; bi = a; bj = b; }
        }
      }
      if (!(vals[bi] > 0)) continue;
      out.push({
        before: vals[bi], after: vals[bj], claim: pct,
        src: String(ln).replace(/[ \t\u3000]+/g, ' ').trim().slice(0, 120),
        group: fam,
        // 归一化的"这一项叫什么"，给"改前值前后不一致"那条规则用
        item: label.replace(/[\s\u3000]/g, ''),
      });
    }
  }
  return out.filter((c) => c.before > 0 && isFinite(c.after) && isFinite(c.claim));
}

/**
 * 收集"可当读数来源"的文本：模型最终回复 + 交付物里的文本 + 交付物所在工程的源码/说明。
 *
 * 为什么必须扫工程目录：本轮的交付物是 exe，数字全写在 `main.gd` 的注释里；
 * 只读 exe 或只读回复，读到的都是"大小 109101544 字节"这种无关读数。
 * 扫描是有界的（向下 2 层、最多 NR_MAX_FILES 个、单文件 ≤ 256KB），且跳过构建/依赖目录。
 *
 * @param {object} c 检查上下文
 * @returns {Array<{src:string, text:string}>}
 */
function numericTextBlobs(c) {
  const blobs = [];
  const seen = new Set();
  /**
   * ★ 2026-12-11【M32】每块文本都带 `kind`：`reply` / `artifact` / `source` / `script`。
   *   为什么要分：run7 的假通过就是"证据源不分主次"造成的 ——
   *   模型的一次性脚本 `patch_jump.py` 里写着正确的 3.7 → 4.44，而**交付的** main.gd 里
   *   写的是错的 14.4 → 17.28，判据采信了脚本、放行了交付。
   *   过程脚本是"动手手段"，不是交付物（与 BUILD_EXTS 头注同一条纪律），不许当证据。
   */
  const push = (src, txt, kind) => {
    const s = String(txt == null ? '' : txt);
    if (!s.trim()) return;
    blobs.push({ src, text: s, kind: String(kind || 'source') });
  };
  push('模型最终回复', c.responseText, 'reply');

  const addFile = (p, src, kind) => {
    const key = String(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    try {
      const st = NR_FS.statSync(p);
      if (!st.isFile() || st.size <= 0 || st.size > NR_MAX_BYTES) return;
      if (!NR_TEXT_EXTS.has(NR_PATH.extname(p).toLowerCase())) return;
      const ext = NR_PATH.extname(p).toLowerCase();
      // 交付物本身永远是交付物；其余 .py/.ps1/.sh/.bat/.cmd 一律算"过程脚本"。
      const k2 = (kind === 'artifact') ? 'artifact'
        : (NR_SCRIPT_EXTS.has(ext) ? 'script' : String(kind || 'source'));
      push(src + '：' + NR_PATH.basename(p), NR_FS.readFileSync(p, 'utf8'), k2);
    } catch (_e) { /* 读不到就不算来源 */ }
  };

  const paths = [].concat(c.artifacts || [], c.claimedArtifacts || []).map(String).filter(Boolean);
  for (const p of paths) addFile(p, '交付物', 'artifact');

  // 交付物所在目录 + 其父目录（exe 在 dist/，源码在上一层工程根）
  const dirs = [];
  for (const p of paths) {
    try {
      let d = NR_PATH.dirname(NR_PATH.resolve(p));
      for (let i = 0; i < 2 && d; i++) {
        dirs.push(d);
        const up = NR_PATH.dirname(d);
        if (up === d) break;
        d = up;
      }
    } catch (_e) { /* ignore */ }
  }
  let budget = NR_MAX_FILES;
  for (const d of uniq(dirs)) {
    if (budget <= 0) break;
    let ents = [];
    try { ents = NR_FS.readdirSync(d, { withFileTypes: true }); } catch (_e) { continue; }
    for (const e of ents) {
      if (budget <= 0) break;
      if (!e.isFile()) continue;
      if (NR_SKIP_DIRS.has(String(e.name).toLowerCase())) continue;
      if (!NR_TEXT_EXTS.has(NR_PATH.extname(e.name).toLowerCase())) continue;
      budget--;
      addFile(NR_PATH.join(d, e.name), '工程文件', 'source');
    }
  }
  return blobs;
}

/**
 * 「算产物」的扩展名（`buildExts`）—— 通用 Agent 的产物类型清单。
 *
 * ★ 为什么必须是清单而不能是空数组：空数组等于"永远没有产物" ⇒ 文件任务也会被
 *   当成问答任务 ⇒ 交付物存在性检查永远 not-applicable ⇒ **做了也白做**。
 * ★ 为什么不能只写一种格式：豆芽是通用 Agent，不是 pptx 生成器。
 * ★ 为什么**不含** `.py/.js/.sh` 这类过程脚本：它们是"动手手段"，不是"交付物"
 *   （`deliveryProtocol.isRealArtifact` 已经先筛过一遍；这里再声明一次是为了让
 *   "本工作流的产物契约"自己说得清 —— 两处都是同一口径，不是两套判据）。
 */
const BUILD_EXTS = [
  '.pptx', '.docx', '.xlsx', '.pdf',
  '.txt', '.md', '.csv', '.json', '.xml',
  '.html', '.htm',
  '.png', '.jpg', '.jpeg', '.gif', '.svg',
  '.mp4', '.mp3', '.zip', '.exe',
];

/**
 * 「交付格式」的扩展名（`deliverable.extensions`）。
 * ★ 与 `buildExts` 的分工（上一阶段定的口径，**不许合并**）：
 *   `buildExts` 回答"哪些文件算本工作流的产物"（阶段认定 / 归属取证读它）；
 *   本字段回答"哪些格式可以当交付格式"（格式比对读它）。
 *   今天同值、语义不同 —— 合并成一个字段，将来只改一处的那天就会同时改掉另一处。
 */
const DELIVERABLE_EXTS = [
  '.pptx', '.docx', '.xlsx', '.pdf',
  '.txt', '.md', '.csv', '.json', '.xml',
  '.html', '.htm',
  '.png', '.jpg', '.jpeg', '.gif', '.svg',
  '.mp4', '.mp3', '.zip', '.exe',
];

/**
 * 去重保序。
 * @param {string[]} list
 * @returns {string[]}
 */
function uniq(list) {
  const out = [];
  for (const x of (Array.isArray(list) ? list : [])) {
    const s = String(x == null ? '' : x);
    if (s && out.indexOf(s) < 0) out.push(s);
  }
  return out;
}

/**
 * ── 构建新鲜度（M44）────────────────────────────────────────────────────────
 * 交付了可执行产物，但源码比产物新 ⇒ 交的是**旧构建**。判据只读磁盘时间戳，
 * 不读模型自述（"我已经重新导出过了"不算证据：run16 就是边说这句话边交旧包）。
 *
 * ★ 工程类型决定"什么算构建输入"，这是本判据唯一需要判断的地方，也是唯一会错的地方：
 *   Godot 工程里 .py 是**过程脚本**（验证/解析工具），不是构建输入 —— 把它算进去，
 *   一切"先构建、后写脚本"的正常流程都会被判成旧构建（run15/run16 实测）。
 *   所以按类型取扩展名，而不是"所有源码一起取最大 mtime"。
 */
const BUILD_ROOT_MARKERS = [
  { file: 'project.godot', kind: 'Godot', exts: ['.gd', '.tscn', '.tres', '.godot', '.shader', '.cfg'] },
  { file: 'package.json', kind: 'Node/Electron', exts: ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte'] },
  { file: 'Cargo.toml', kind: 'Rust', exts: ['.rs', '.toml'] },
  { file: 'go.mod', kind: 'Go', exts: ['.go'] },
  { file: 'pyproject.toml', kind: 'Python', exts: ['.py', '.pyw'] },
  { file: 'setup.py', kind: 'Python', exts: ['.py', '.pyw'] },
];
/** 构建产物目录 & 依赖目录不参与扫描（进去只会拿到自己上一次的产物）。 */
const BUILD_INPUT_SKIP = new Set([
  'node_modules', '.git', '.godot', 'build', 'dist', 'out', 'release', 'target',
  'vendor', '.cache', 'coverage', '__pycache__', '.venv', 'venv', '.tox', 'bin', 'obj',
  '.idea', '.vscode', '.gradle',
]);
/** 2 秒：文件系统时间戳粒度 + 构建器写文件的先后抖动，不做任何"宽容"。 */
const BUILD_TOL_MS = 2000;
const BUILD_MAX_FILES = 600;
const BUILD_MAX_DEPTH = 4;

function _mtimeOf(p) {
  try { const st = NR_FS.statSync(p); return st.isFile() ? (Number(st.mtimeMs) || 0) : 0; } catch (_e) { return 0; }
}
function _isRegularFile(p) {
  try { return NR_FS.statSync(p).isFile(); } catch (_e) { return false; }
}
function _clockOf(ms) {
  try {
    const d = new Date(ms);
    const p2 = (n) => (n < 10 ? '0' + n : String(n));
    return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
  } catch (_e) { return String(ms); }
}

/**
 * 判定一个可执行产物是否落后于它的构建输入。
 * @returns {{skip:boolean, why?:string, root?:string, kind?:string, exeAbs?:string,
 *            exeMt?:number, maxMt?:number, maxPath?:string, scanned?:number}}
 */
function buildFreshnessOf(exePath) {
  const exeAbs = NR_PATH.resolve(String(exePath));
  const exeMt = _mtimeOf(exeAbs);
  if (!exeMt) return { skip: true, why: '产物读不到或不是文件：' + exePath };
  // ① 向上找工程根（含产物所在目录本身：有的工程直接把 exe 放在根下）
  let dir = NR_PATH.dirname(exeAbs);
  let root = '';
  let spec = null;
  for (let i = 0; i < 4 && dir; i++) {
    for (const s of BUILD_ROOT_MARKERS) {
      if (_isRegularFile(NR_PATH.join(dir, s.file))) { root = dir; spec = s; break; }
    }
    if (!root) {
      let names = [];
      try { names = NR_FS.readdirSync(dir); } catch (_e) { names = []; }
      if (names.some((n) => /\.(csproj|sln|uproject)$/i.test(String(n)))) {
        root = dir;
        spec = { file: '(dotnet/ue)', kind: 'C#/UE', exts: ['.cs', '.cpp', '.cc', '.h', '.hpp', '.csproj', '.sln', '.uproject'] };
      }
    }
    if (root) break;
    const up = NR_PATH.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (!root) {
    return { skip: true, why: '交付物所在目录向上 4 层内没有构建工程（project.godot / package.json / *.csproj 等）⇒ 无法判断它是不是当前源码构建的' };
  }
  // ② 按工程类型求最新构建输入
  const exts = spec.exts;
  let maxMt = 0;
  let maxPath = '';
  let scanned = 0;
  const scan = (d, depth) => {
    if (depth > BUILD_MAX_DEPTH || scanned >= BUILD_MAX_FILES) return;
    let ents = [];
    try { ents = NR_FS.readdirSync(d, { withFileTypes: true }); } catch (_e) { return; }
    for (const e of ents) {
      if (scanned >= BUILD_MAX_FILES) return;
      const nm = String(e.name);
      const full = NR_PATH.join(d, nm);
      if (e.isDirectory()) {
        if (BUILD_INPUT_SKIP.has(nm.toLowerCase())) continue;
        scan(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      if (exts.indexOf(NR_PATH.extname(nm).toLowerCase()) < 0) continue;
      scanned++;
      const mt = _mtimeOf(full);
      if (mt > maxMt) { maxMt = mt; maxPath = full; }
    }
  };
  scan(root, 0);
  if (!maxMt) {
    return { skip: true, why: '「' + spec.kind + '」工程里没有找到构建输入（' + exts.join(' ') + '）⇒ 无法判断产物新旧' };
  }
  return { skip: false, root, kind: spec.kind, exeAbs, exeMt, maxMt, maxPath, scanned };
}

/**
 * 本次任务里"被当成交付物"的那些文件 = 模型自报的 ∪ 已确认归属的，再按交付格式清单过滤。
 *
 * ★ 为什么两个来源都要看：
 *   · 只看 `artifacts`（已归属）⇒「模型声称写了、其实没写」这种失败根本看不见
 *     （它不在归属结果里），于是"文件缺失"会被静默放行；
 *   · 只看 `claimedArtifacts`（自报）⇒ 工作区里那份**本任务真的产出、但模型没交清单**的文件
 *     会被漏掉 ⇒ 做对了被判没做（假红）。
 *   两个来源合起来，"该有的没有"与"有的没被认领"才都能被判到。
 * @param {object} c 检查上下文
 * @returns {string[]}
 */
function deliverableFiles(c) {
  const want = (Array.isArray(c.deliverableExtensions) && c.deliverableExtensions.length)
    ? c.deliverableExtensions : null;
  const all = uniq((c.claimedArtifacts || []).concat(c.artifacts || []));
  return want ? all.filter((p) => want.indexOf(c.extOf(p)) >= 0) : all;
}

/**
 * 纯占位回复（"好的/收到/稍等"）—— 它们**不构成**"回复存在"。
 * 判法：去掉标点空白后很短、且整串完全由确认词构成。任何带实质内容的句子都不在此列
 * （所以「好的，已写入 out.txt」不会被误杀）。
 */
const PLACEHOLDER_RE = /^(好的?|好嘞|行|嗯+|收到|明白了?|了解|知道|ok|okay|done|完成|已处理|已处理完|稍等|请稍等|马上)$/i;

/**
 * 一段文字里出现了哪些"格式词"（带点扩展名，或独立成词的裸格式名）。
 * 只给 declaredFormatOf 判"要求是否唯一"用，不参与产物归属。
 */
function extsIn(text) {
  const t = String(text == null ? '' : text);
  const out = [];
  for (const e of DELIVERABLE_EXTS) {
    const ext = e.slice(1);
    if (new RegExp('\\.' + ext + '\\b', 'i').test(t)
      || new RegExp('(?:^|[^a-z0-9])' + ext + '(?:[^a-z0-9]|$)', 'i').test(t)) out.push(ext);
  }
  return uniq(out);
}

/**
 * 用户在这句话里**显式**声明了交付格式吗？返回归一化扩展名（不含点），没声明返回 `''`。
 *
 * ★ 只认三种写法，且都要求"明确"：显式扩展名（`.pdf`）、裸词 `pdf`。
 *   刻意**不**认"报告 / 文档 / 表格 / 图片"这类**类别词**：它们既可能是 .docx 也可能是 .pdf，
 *   猜一个格式就是把"用户没说的话"写进标准里，然后拿它去否决用户的成果。
 * ★ 多个不同格式同时出现 ⇒ 返回 `''`（要求不唯一 ⇒ 不做格式否决），并把这件事记在无法自动核验那一栏。
 * @param {string} text 用户原话
 * @returns {string}
 */
function declaredFormatOf(text) {
  const t = String(text == null ? '' : text);
  // ★★ 2026-12-10【第一优先：产物动词引导的格式声明】
  //   真机实测（kd1）：用户原话「先看下桌面有没有叫 客户名单.xlsx 的文件…整理成一张表**存成 CSV**」
  //   ⇒ 老逻辑只给 pdf 做了裸词兜底，`存成 CSV` 里的 CSV 认不出来；
  //   而句子里那个 `.xlsx` 是**要读取的输入文件**的名字，却被当成了唯一的格式声明
  //   ⇒ 验收项 `general_format_matches` 判「用户要的是 .xlsx，实际产物是 .csv」⇒ 终态 PARTIAL。
  //   产物本身完全合规（用户要的就是 CSV），是**验收器把用户没说过的要求写进了标准**。
  //   所以先认"造物动词 + 格式"这个位置关系：格式跟着"存成/导出为/做成"出现，才是对产物的要求；
  //   输入文件名无论叫什么，都不会紧跟在这些动词后面。
  const PRODUCE_FMT_RE = /(?:存成|存为|保存成|保存为|导出成|导出为|输出成|输出为|写成|写为|做成|转成|转为|格式为|格式是|整理成|汇总成|统计成|合并成|拼成|生成|导出|输出)\s*[.．]?\s*(?:[^\s，。；、,;：:]{0,20}?\.)?(pptx|docx|xlsx|pdf|txt|md|csv|json|xml|html|htm|png|jpe?g|gif|svg|mp4|mp3|zip|exe)(?![a-z0-9])/gi;
  const produced = [];
  let mm;
  while ((mm = PRODUCE_FMT_RE.exec(t)) !== null) {
    const e = String(mm[1] || '').toLowerCase();
    if (e && produced.indexOf(e) < 0) produced.push(e);
  }
  // 产物动词处出现多个不同格式 ⇒ 要求不唯一，不做否决（与老规则同一口径）。
  if (produced.length > 1) return '';
  if (produced.length === 1) {
    // 单一声明还要看它**之后**：同一句里跟着"和 .csv""、.xlsx"这类并列，等于要求不唯一
    //   （「存成 .txt 和 .csv」只取到 txt 就会拿 txt 去否决 csv 产物）。
    //   只看后文、不看前文：前面的格式词常常是输入物（kd1 那个 `.xlsx` 就在前面）。
    let tailFrom = 0;
    const re2 = new RegExp(PRODUCE_FMT_RE.source, 'gi');
    let m4;
    while ((m4 = re2.exec(t)) !== null) tailFrom = m4.index + m4[0].length;
    if (tailFrom > 0 && extsIn(t.slice(tailFrom)).length) return '';
    return produced[0];
  }

  const found = [];
  for (const e of DELIVERABLE_EXTS) {
    const ext = e.slice(1);
    // 显式带点：`.pdf` / `.docx`（大小写不敏感）
    if (new RegExp('\\.' + ext + '\\b', 'i').test(t)) found.push(ext);
  }
  if (/\bpdf\b/i.test(t)) found.push('pdf');
  const u = uniq(found);
  // ★ 2026-12-10【兜底路径也要排掉输入物】：剩下的带点扩展名如果都出现在"读取/检查/有没有…"旁边，
  //   那是**原料**的文件名，不是对产物的格式要求。典型：「读取 客户名单.xlsx 整理成一张表」
  //   —— 用户一个字没提输出格式，老逻辑会把 xlsx 当标准去否决 csv 产物。
  //   只认强输入动词（不认"根据/基于/参考"：那是常见句式，排除它们会误伤真产物）。
  if (u.length) {
    const INPUT_CTX_RE = /(检查|查看|看看|看一眼|读取|读一下|打开|导入|是否存在|有没有|源文件|输入文件|原件)/;
    const kept = u.filter((ext) => {
      const m2 = new RegExp('\\.' + ext + '\\b', 'i').exec(t);
      if (!m2) return true;
      // 回看窗口按**匹配位置**取，不能靠捕获组：捕获组遇到空格就断，
      //   「读取 a.docx」里捕获到的是 "a"，"读取"两个字根本进不了组内（实测踩过）。
      const back = t.slice(Math.max(0, m2.index - 12), m2.index);
      return !INPUT_CTX_RE.test(back);
    });
    if (kept.length !== u.length) return kept.length === 1 ? kept[0] : '';
  }
  return u.length === 1 ? u[0] : '';
}

/**
 * ★ 2026-11-09 新增：**技术栈契约**
 *
 * 要钉住的缺陷（实测）：用户说「用 Godot 做一个愤怒小鸟」，最终交付的是
 * `angry-birds-web/index.html` + 一个只有 icon.svg 的 Godot 空目录，却因为
 * 「网页能验证、Godot 跑不起来」而把**可验证的替代品**当成主交付。
 *
 * 根因不是模型偷懒，是系统**没有把"用 X 技术栈"变成可判定项**：
 * `general_format_matches` 只比对文件扩展名，而 "Godot" 不是扩展名，是一类工程形态。
 *
 * 判据方向：从需求原文抽出点名的技术栈 ⇒ 要求产物里出现该栈的**特征文件**。
 * 只认"点名即契约"：没点名就不判（not-applicable），绝不因为产物像什么就反推要求。
 */
const STACK_SPECS = [
  { id: 'godot', name: 'Godot', hit: /\bgodot\b/i, proof: [/project\.godot$/i, /\.tscn$/i, /\.gd$/i] },
  { id: 'unity', name: 'Unity', hit: /\bunity\b/i, proof: [/\.unity$/i, /Assets[\\/]/i, /\.cs$/i] },
  { id: 'electron', name: 'Electron', hit: /\belectron\b/i, proof: [/electron-builder\.ya?ml$/i, /package\.json$/i] },
  { id: 'miniprogram', name: '微信小程序', hit: /小程序/, proof: [/app\.json$/i, /project\.config\.json$/i, /\.wxml$/i] },
  { id: 'python', name: 'Python', hit: /\bpython\b/i, proof: [/\.py$/i] },
];

/** 需求原文里点名的技术栈（没有则 null）。只认第一处，避免一句话里塞两个栈时乱判。 */
function detectStack(goalText) {
  const s = String(goalText || '');
  if (!s) return null;
  for (const spec of STACK_SPECS) if (spec.hit.test(s)) return spec;
  return null;
}

/**
 * 技术栈契约的纯判定（导出给单测；不读环境、不碰 fs）。
 * @param {string} goalText 需求原文
 * @param {string[]} files  产物路径
 * @returns {{notApplicable?:boolean, pass?:boolean, why:string}}
 */
function stackMatch(goalText, files) {
  const spec = detectStack(goalText);
  if (!spec) return { notApplicable: true, why: '用户没有点名技术栈 ⇒ 技术栈这一项不适用' };
  const list = (Array.isArray(files) ? files : []).map(String).filter(Boolean);
  if (!list.length) {
    return { pass: false, why: '用户点名了 ' + spec.name + '，但这次没有任何产物文件（主交付缺失）' };
  }
  const hit = list.filter((p) => spec.proof.some((re) => re.test(p)));
  if (!hit.length) {
    /**
     * ★ 2026-12-11【编译成品：不许判"确定不是"，只许判"无法确认"】
     *   实测 task_mxiuoq98_4cjxoj：用户原话是「用 Godot 4 做（做成双击运行的 exe）…
     *   重新导出成 exe」，交付物就是 dist/CatJump3D.exe —— 正是用户要的形态，
     *   却被这条判成「没有任何 Godot 特征文件（另一种形态的成品不能顶替）」。
     *   本判据的靶子是「说好用 Godot，结果交了个网页」，不是「交了个 exe」。
     *
     *   为什么也不能判 pass：exe 是编译成品，**从字节看不出构建来源**；工程文件
     *   （project.godot / *.gd / *.tscn）在任务开始前就存在，不属于本次产物，
     *   所以既不在 `artifacts` 里，也不能拿来当"本次是 Godot 做的"的证据。
     *   有证据说 pass、无证据也不许当 fail ⇒ 第三个答案：unverified。
     *
     *   ★ 松紧没变：unverified 与 fail 一样不进 pass，must 项 unverified ⇒ verdict 仍是 PARTIAL。
     *   ★ 只在「清单里全是编译成品」时生效。只要有一份可读产物（.html/.pptx/.py…），
     *     仍走下面的 fail —— 那种情况下"没有特征文件"是硬事实，不是无法确认。
     */
    /**
     * ★ 2026-12-11【M33：把 fail 的触发条件收紧到"本来能显示技术栈却没显示"】
     *   M31 的豁免写成了「清单**全部**是编译成品」，于是 run8 多交一份
     *   `JUMP_HEIGHT_READINGS.txt` 就退回了 fail —— 用户要的就是 exe，还是被误判。
     *   根子在于拿"缺席"当"反证"：exe 与 txt 都不可能带 project.godot / *.gd，
     *   它们不出现既不证明"是 Godot"，也不证明"不是"。
     *   只有一种情况是真硬事实：产物里有一份**本来可以显示技术栈的实现文件**
     *   （网页/脚本/源码），却没有该栈的特征文件 —— 那正是"说好用 X，结果交了另一种实现"。
     */
    const IMPL_RE = /\.(html?|js|mjs|cjs|jsx|ts|tsx|vue|svelte|cs|lua|py|rb|go|rs|swift|kt|java|sh|ps1)$/i;
    const impl = list.filter((p) => IMPL_RE.test(p));
    const compiled = list.filter((p) => /\.(exe|app|msi|dmg)$/i.test(p));
    if (!impl.length) {
      return {
        unverified: true,
        why: '用户点名了 ' + spec.name + '，但本次产物里没有能显示技术栈的实现文件（'
          + (compiled.length ? compiled.slice(0, 2).join('、') : list.slice(0, 2).join('、'))
          + '）—— 从成品字节无法确认构建来源，' + spec.name + ' 工程特征文件'
          + '（' + spec.proof.map((re) => String(re)).join(' / ') + '）也不在本次产物里'
          + '（它们在任务前就存在，因此不计入本次交付）⇒ 是不是用该技术栈做的，本地无法核验',
      };
    }
    return {
      pass: false,
      why: '用户要的是 ' + spec.name + ' 工程，实际产物是 ' + list.slice(0, 4).join('、')
        + '——没有任何 ' + spec.name + ' 特征文件（另一种形态的成品不能顶替）',
    };
  }
  return { pass: true, why: '交付形态符合点名的 ' + spec.name + '：' + hit.slice(0, 4).join('、') };
}

const CHECKS = [
  {
    id: 'general_deliverable_present',
    severity: 'must',
    label: '交付物确实存在、可读、非空（"模型说写了"不算；0 字节不算；读不出不算）',
    /**
     * 三档：
     *   有产物且都能读 ⇒ 通过；有产物但缺失/0 字节/读不出 ⇒ **失败**；
     *   一份产物都没有：用户要的是文件 ⇒ **失败**（"该有却没有"）；
     *                    用户本来就没要文件 ⇒ **not-applicable**（问答任务不许因缺文件失败）。
     */
    run(c) {
      const files = deliverableFiles(c);
      if (!files.length) {
        if (c.expectsArtifact) {
          return {
            pass: false,
            why: '用户要的是文件，但本次没有任何可交付产物'
              + '（模型没交清单，工作区里也没有能归属到本任务的候选）',
          };
        }
        return { notApplicable: true, why: '本次任务没有文件交付物（问答/研究/操作类）⇒ 交付物存在性这一项不适用' };
      }
      const missing = files.filter((p) => !c.exists(p));
      const empty = files.filter((p) => c.exists(p) && !(c.sizeOf(p) > 0));
      const unreadable = files.filter((p) => c.exists(p) && c.sizeOf(p) > 0 && c.readArtifact(p) === null);
      if (missing.length || empty.length || unreadable.length) {
        const bits = [];
        if (missing.length) bits.push('文件不存在：' + missing.join('、'));
        if (empty.length) bits.push('0 字节：' + empty.join('、'));
        if (unreadable.length) bits.push('读不出内容：' + unreadable.join('、'));
        return { pass: false, why: bits.join('；') };
      }
      return { pass: true, why: files.length + ' 份交付物存在、可读、非空：' + files.join('、') };
    },
  },
  {
    id: 'general_artifact_attributed',
    severity: 'must',
    label: '每份交付物都能归属到**本次任务**（不是工作区里别人留下的旧文件）',
    /**
     * 判据来自 backend 的**同一份**归属事实（`discoverArtifactsForConcludeCore` 的返回）：
     *   `accepted[{path,source}]` 是通过归属检查的候选，`rejected[{path,source,why}]` 是被拒的。
     * ★ 只看**被当成交付物的**那些（`c.artifacts` = 归属结果里真正通过的）：
     *   "模型声称写了、但磁盘上没有"这类问题归**存在性**那一项判（`general_deliverable_present`），
     *   在这里再判一次会让同一件事在报告里出现两条一模一样的失败，也会让两项互相掩护
     *   （删掉其中一项，另一项照样亮红 ⇒ 断言失去区分力）。
     * 失败只有三种，都是"冒领"的具体形态：
     *   ① 这份文件在 rejected 里（已被归属判定拒绝）却还被当成交付物；
     *   ② accepted 里没有它的来源（来源不明）；
     *   ③ 来源不在允许集合内（不是本 run 的账 / 不是本任务 trace 的写入 / 不是本任务时间窗内的落地）。
     * 拿不到归属事实 ⇒ **unverified**（"无法确认归属"），**绝不**退回"有同扩展名文件就算"。
     */
    run(c) {
      const adopted = uniq(c.artifacts || []);
      if (!adopted.length) return { notApplicable: true, why: '本次没有任何已归属的产物 ⇒ 产物归属这一项不适用' };
      const att = c.attribution;
      if (!att || !Array.isArray(att.paths) || !Array.isArray(att.accepted)) {
        return c.unverified('没有拿到产物归属事实（backend 未提供 discovery 结果）⇒ 无法确认这些文件属于本次任务');
      }
      const accepted = att.accepted;
      const rejected = Array.isArray(att.rejected) ? att.rejected : [];
      const ALLOWED = ['run.artifacts', 'trace-write', 'workspace-scan'];
      const bad = [];
      const good = [];
      for (const p of adopted) {
        const hitRej = rejected.find((r) => r && String(r.path || '') === p);
        if (hitRej) {
          bad.push(p + '（已被归属判定拒绝：' + String(hitRej.why || '原因未记录') + '）');
          continue;
        }
        const hit = accepted.find((x) => x && String(x.path || '') === p);
        if (!hit) { bad.push(p + '（归属事实里没有它的来源）'); continue; }
        if (ALLOWED.indexOf(String(hit.source || '')) < 0) {
          bad.push(p + '（来源不可信：' + String(hit.source || '空') + '）');
          continue;
        }
        good.push(String(hit.source));
      }
      if (bad.length) return { pass: false, why: '有产物无法归属到本次任务却被当成了交付物：' + bad.join('；') };
      return { pass: true, why: adopted.length + ' 份产物都能归属到本次任务（来源 ' + uniq(good).join('/') + '）' };
    },
  },
  {
    id: 'general_format_matches',
    severity: 'must',
    coversFormat: true,
    label: '实际格式符合任务声明的格式要求（声明了就必须一致；没声明就不拿格式否决）',
    /**
     * 四档（`coversFormat: true` ⇒ 本项是"交付格式比对"的唯一负责人）：
     *   有产物 + 没声明格式        ⇒ 通过（不拿格式说事，"报告"可以是 docx 也可以是 pdf）
     *   有产物 + 声明了格式且一致  ⇒ 通过
     *   有产物 + 声明了格式但不一致⇒ **失败**（`\\.docx` 的要求不能以 `.pdf` 交差）
     *   没有实体产物 + 没声明格式  ⇒ not-applicable；声明了格式 ⇒ 失败（要的东西不存在）
     * ★ 扩展名比对用引擎的 `c.extOf`（`matchesExt` 的唯一实现），不在这里另写一套正则。
     * ★ 只认**存在**的文件：不存在的东西没有格式，它的问题已经由"存在性"那一项判过，
     *   不在这里重复判（两处重复判，报告里会出现两条一模一样的失败）。
     */
    run(c) {
      const want = String(c.declaredFormat || '').replace(/^\./, '').toLowerCase();
      const files = deliverableFiles(c).filter((p) => c.exists(p));
      if (!files.length) {
        if (!want) return { notApplicable: true, why: '本次没有文件交付物，且用户没有声明格式要求 ⇒ 格式比对不适用' };
        return { pass: false, why: '用户要的是 .' + want + '，但本次没有任何产物' };
      }
      if (!want) return { pass: true, why: '用户没有声明格式要求 ⇒ 不拿格式否决（现有 ' + files.length + ' 份产物）' };
      const hit = files.filter((p) => c.extOf(p) === '.' + want);
      if (!hit.length) {
        return { pass: false, why: '用户要的是 .' + want + '，实际产物是 ' + files.join('、') + '（格式与要求不一致）' };
      }
      return { pass: true, why: '交付格式符合要求（.' + want + '）：' + hit.join('、') };
    },
  },
  {
    id: 'general_runtime_validated',
    severity: 'must',
    label: '需要真实运行的应用已启动并操作验收（文件存在、HTTP 200、命令成功都不算）',
    run(c) {
      if (c.expectsRuntime !== true) {
        return { notApplicable: true, why: '本任务不是网页/桌面应用/exe/游戏等需要真实运行的交付 ⇒ 运行验收不适用' };
      }
      const rt = c.runtime && c.runtime.evaluation ? c.runtime.evaluation : c.runtime;
      if (!rt || !rt.status) {
        return { pass: false, why: '任务需要真实运行验收，但 backend 没有提供运行证据裁决（不能按通过处理）' };
      }
      if (rt.status === 'pass') {
        return { pass: true, why: String(rt.why || '当前交付物有匹配的真实运行通过记录') };
      }
      if (rt.status === 'unverified') {
        return c.unverified(String(rt.why || '运行验收已尝试，但环境没有跑成'));
      }
      return {
        pass: false,
        why: String(rt.why || '运行验收失败或没有任何匹配当前任务/产物的记录'),
        gaps: Array.isArray(rt.gaps) ? rt.gaps.slice(0, 10) : [],
      };
    },
  },
  {
    id: 'general_response_present',
    severity: 'must',
    label: '最终可见回复存在且不是纯占位（"好的/收到/稍等"不算内容）',
    /**
     * 判据（必须写清，否则"什么算空回复"就靠人猜）：
     *   · 空串 / 只有空白 ⇒ **失败**（用户什么都没得到）；
     *   · 去掉标点后长度 ≤ 6 且整串完全由确认词构成 ⇒ **失败**（纯占位）；
     *   · 其余一律通过 —— 本项只判"有没有给出内容"，不判"内容对不对"（那是另一个维度，
     *     而且本契约明确不冒充能判它，见文件头"无法自动核验"①）。
     */
    run(c) {
      const t = String(c.responseText || '').trim();
      if (!t) return { pass: false, why: '本轮没有给用户任何可见回复（空回复不等于完成）' };
      const bare = t.replace(/[\s。，,、！!？?…\.\-—~～:：;；]+/g, '');
      if (bare.length <= 6 && PLACEHOLDER_RE.test(bare)) {
        return { pass: false, why: '本轮回复只有占位语「' + t.slice(0, 20) + '」，没有实际内容' };
      }
      return { pass: true, why: '最终回复非空（' + t.length + ' 字）' };
    },
  },
  {
    id: 'general_goal_evidence',
    severity: 'must',
    label: '本轮需要执行的检查有真实证据（读数对得上验收项，不是一句"全部通过"）',
    /**
     * 判据来自 backend 累积的**同一份** `evidenceQuality.gradeVerifyEvidence` 读数
     * （`{ checks, evidence }`：检查类调用次数 / 其中 `isEvidence === true` 的次数）。
     * ★ 这一条**不许**自己再判一遍"这段文字算不算证据" —— 那会变成第二套判据。
     * 三档：
     *   checks === 0 + 有产物 ⇒ 通过（产物本身就是证据：已核存在/非空/归属/格式）
     *   checks === 0 + 无产物 ⇒ not-applicable（本轮没有任何检查类调用）
     *   evidence > 0          ⇒ 通过
     *   checks > 0 且 evidence === 0 ⇒ **unverified**（有检查动作、但没有一次给出可对上验收项的读数
     *     —— 这是"没验成"，不是"验砸了"；判 fail 会把"检查输出是纯表态"错记成"目标没达成"）
     */
    run(c) {
      const ef = c.evidence;
      if (!ef) return c.unverified('没有拿到本轮检查动作的读数（backend 未提供 evidence 事实）⇒ 无法判定检查是否真的执行过');
      const checks = Number(ef.checks) || 0;
      const evidence = Number(ef.evidence) || 0;
      if (!checks) {
        const files = deliverableFiles(c).filter((p) => c.exists(p));
        if (files.length) {
          return { pass: true, why: '本次以产物本身为证据（' + files.length + ' 份已核存在/非空/归属），无额外检查类读数' };
        }
        return { notApplicable: true, why: '本轮没有任何检查类调用，且没有产物 ⇒ "目标证据"这一项不适用' };
      }
      if (evidence > 0) {
        return { pass: true, why: checks + ' 次检查类调用中有 ' + evidence + ' 次给出了可对上验收项的读数' };
      }
      // ★★ 2026-12-08 修复「明明做完了却判 PARTIAL」的最后一环：
      //   原逻辑：checks>0 且 evidence===0 ⇒ 一律 unverified ⇒ must 项不过 ⇒ 终态 PARTIAL。
      //   实测 task_mxehzaw4：建 txt 写 ok，产物 pass/归属 pass/格式 pass/unresolved=0，
      //   只因模型多做了一次 file-read 而其读数没被认成"验收读数"，就从 COMPLETE 被打回 PARTIAL
      //   —— "检查了反而比不检查得分低"的逻辑倒挂（checks===0 且有产物是 pass 的）。
      //   修法：与 checks===0 同口径——有产物已核存在/非空/归属时，以产物本身为证据判 pass；
      //   只有"检查了、没读数、又没产物"(纯研究)才保持 unverified（backend.js:6874 护栏不变）。
      const files = deliverableFiles(c).filter((p) => c.exists(p));
      if (files.length) {
        return { pass: true, why: checks + ' 次检查类调用没有给出可对上验收项的读数，但 '
          + files.length + ' 份产物已核存在/非空/归属，以产物本身为证据判通过' };
      }
      return c.unverified(checks + ' 次检查类调用，但没有任何一次给出可对上验收项的读数'
        + '（只有表态，或读数没对准任何验收项），且没有产物可核验 ⇒ 检查是否真的验到东西无法确认');
    },
  },

  {
    id: 'general_goal_numeric_consistent',
    severity: 'must',
    label: '目标带的数值要求（"调高 20%"）有可算通的读数支撑（只改参数 / 只写"已+20%"不算）',
    /**
     * ★★★ 2026-12-11【M28】为什么必须加这一条（起因是一次可复现的假通过）：
     *
     * 需求原话：「把跳跃高度调高 20%」。三次独立运行的实测结果：
     *   run1 / run3：JUMP_V 14.4 → 17.28（速度 ×1.2），而 高度 ∝ v² ⇒ 实际 +44%；
     *                注释却写「跳高 ≈ 5.33，较基线 14.4 的 3.70 提高 20%」。
     *   run2：      JUMP_V 14.4 → 15.77（= 14.4×√1.2）⇒ 高度恰好 +20%，注释写「≈ 4.44，… 提高 20%」。
     * 结果：做错物理的两次拿到 COMPLETE，唯一做对的那次反而 PARTIAL。
     * 根因不是模型不懂物理，是**验收链里没有任何一条读数值** ——
     * 8 条判据只问"exe 在不在、能不能启动、回复非空"，于是"v×1.2"与"v×√1.2"同分。
     *
     * 【判据怎么做到"不懂物理也能抓错"】—— 不比较"参数该乘多少"，而是比较
     * **同一句话内部的算术自洽性**：
     *   注释自己给了 基线 3.70 与 现值 5.33，并声称提高 20%；
     *   5.33 / 3.70 - 1 = 44.05% ≠ 20% ⇒ 这句自相矛盾 ⇒ 交付方的读数不可信。
     * run2 的 4.44 / 3.70 - 1 = 20.0% ⇒ 自洽。
     * 这条判据不需要知道 高度 ∝ v²，也不需要知道 GRAVITY 是多少 —— 它只要求
     * **你说自己提高了 20%，就得让你自己给的两个数算出来也是 20%**。
     *
     * 【三档（fail-closed）】
     *   · 目标无百分比要求 ⇒ not-applicable（不拿它去卡写文档、做 PPT 的任务）；
     *   · 有声称且有基线/现值，且全部算得通（|实测-声称| ≤ 1 个百分点）
     *     ⇒ pass，并把读数写进 evidence；
     *   · 有声称但算不通 ⇒ **fail**（这是硬矛盾，不是"可能不准"）；
     *   · 目标有数值要求，但交付文本里**根本没有**「改前→改后」读数
     *     （只写"已+20%"、或注释里留的还是基线值）⇒ **unverified**。
     *     为什么不判 fail：可能真的做对了、只是没写读数；但**也绝不能判 pass** ——
     *     这正是本仓反复栽的"没有判别力的判据冒充验证"。
     */
    run(c) {
      const reqs = numericRequirements(c.goalText);
      if (!reqs.length) {
        return { notApplicable: true, why: '用户原话里没有"调高/降低 N%"这类数值要求 ⇒ 数值一致性这一项不适用' };
      }
      const req = reqs[0];
      const blobs = numericTextBlobs(c);
      const all = [];
      const scriptHits = [];   // 数字只出现在一次性脚本里的文件
      const bareOnly = [];     // 只有"已+20%"这类口头幅度、没有读数的交付/源码文件
      for (const b of blobs) {
        const claims = numericClaims(b.text, c.goalText);
        if (b.kind === 'script') {
          // ★ M32：过程脚本不取数。它是"怎么做的"，不是"交付了什么"。
          if (claims.length) scriptHits.push(b.src);
          continue;
        }
        for (const cl of claims) all.push(Object.assign({ from: b.src }, cl));
        if (!claims.length && (b.kind === 'artifact' || b.kind === 'source') && BARE_PCT_RE.test(b.text)) {
          bareOnly.push(b.src);
        }
      }
      if (!all.length) {
        return c.unverified(
          '目标要求「' + req.raw + '」，但交付物与可读的工程文本里**没有任何「改前读数 → 改后读数」**可核对'
            + '（只改了参数、或只写"已完成/已+20%"都不算读数）⇒ 是否达到要求的幅度无法确认（不判通过）'
            + (bareOnly.length ? '｜只有口头幅度、没有读数的文件：' + bareOnly.slice(0, 3).join('、') : '')
            + (scriptHits.length
              ? '｜数字只出现在一次性脚本里（' + scriptHits.slice(0, 3).join('、')
                + '）—— 脚本是动手手段、不是交付物，不能证明交付出去的数值'
              : '')
        );
      }
      const judged = all.map((cl) => {
        const actual = (cl.after / cl.before - 1) * 100;
        return Object.assign({}, cl, { actual, diff: Math.abs(actual - cl.claim) });
      });
      const worst = judged.slice().sort((a, b) => b.diff - a.diff)[0];
      const bad = judged.filter((j) => j.diff > 1);
      if (bad.length) {
        return {
          pass: false,
          why: '交付文本里的读数与自己声称的幅度**算不通**：'
            + '「' + worst.src + '」按它自己给的 ' + worst.before + ' → ' + worst.after
            + ' 算出来是 ' + (worst.actual >= 0 ? '+' : '') + worst.actual.toFixed(2) + '%，'
            + '而同一句声称 ' + (worst.claim >= 0 ? '+' : '') + worst.claim.toFixed(2) + '%，'
            + '差 ' + worst.diff.toFixed(2) + ' 个百分点（出处：' + worst.from + '）'
            + ' ⇒ 声称的幅度与实际读数矛盾，不能按达到要求放过',
          gaps: [{ id: 'numeric-claim-mismatch', detail: worst.src }],
        };
      }
      /**
       * ★★【M45 规则③】同一项指标的「改前」前后不一致 ⇒ **fail**。
       *
       * run20：同一轮写出了两份读数表，相隔 30 秒——
       *   根目录那份写「普通跳跃 改前 14.4000」，dist 那份写「普通跳跃 改前 17.2800」。
       * 两个值不可能同时是"改前"。这不是证据不足，是交付物**自相矛盾**：
       * 用户拿到的包里，连"原来是多少"都给不出唯一答案。
       *
       * ★ 只比「同一标签」的「改前」值，不比不同标签：
       *   run16 的表里 `普通弹跳 3.7029` 与 `弹簧猫抓板 7.5045` 是**两个不同的东西**，
       *   长得不一样天经地义。归一化标签相同才比较，避免把正常表判死。
       */
      const byItem = {};
      for (const j of judged) {
        if (!j.item) continue;
        (byItem[j.item] = byItem[j.item] || []).push(j);
      }
      // 表格行原文有几十个对齐空格，写进理由之前先压平（否则报告里一行撑出屏外）
      const cleanRow = (x) => String(x).replace(/[ \t\u3000]+/g, ' ').trim().slice(0, 80);
      for (const k in byItem) {
        const g2 = byItem[k].filter((j) => j.before > 0);
        if (g2.length < 2) continue;
        const mn = g2.slice().sort((a, b) => a.before - b.before)[0];
        const mx = g2.slice().sort((a, b) => b.before - a.before)[0];
        if (mx.before / mn.before - 1 > 0.01) {
          return {
            pass: false,
            why: '同一项指标的「改前」给不出唯一答案：「' + k + '」在一处是 ' + mn.before
              + '（「' + cleanRow(mn.src) + '」，出处：' + mn.from + '），在另一处是 ' + mx.before
              + '（「' + cleanRow(mx.src) + '」，出处：' + mx.from + '）'
              + ' —— 两处不可能同时是改前的值，按哪一份算出来的幅度都不可信',
            gaps: [{ id: 'baseline-self-contradiction', detail: k + ' ' + mn.before + ' vs ' + mx.before }],
          };
        }
      }
      /**
       * ★★【M45 规则②】同一张读数表自相矛盾 ⇒ **fail**（不是"不知道"）。
       *
       * run17：表里「弹簧猫抓板 跳高 +20.00%」达标、「普通跳 跳高 −16.67%」倒退。
       * 两行各自自洽 ⇒ "算不通"分支不会响；再往下取 `best`（差额最小的那一行）
       * ⇒ best = +20.00% ⇒ reqDiff = 0 ⇒ **PASS**。
       * 即：**光把表格读出来，会把这张表放行**。所以必须单独判一次"表内矛盾"。
       *
       * 为什么 fail 而不是 unverified：这不是"读数不够"，而是**交付方自己的表
       * 说它把其中一项改坏了**。用户要「跳高 +20%」，同一项指标出现 −16.67%，
       * 是自陈的反向结果，不是证据缺口。
       *
       * ★ 只在**同时存在达标行与反向行**时触发：全表反向走下面的 reqDiff 分支，
       *   全表达标正常 pass。这条只多抓矛盾表，不改变单行表结论。
       */
      const rows = judged.filter((j) => j.group);
      if (rows.length > 1) {
        const good = rows.filter((j) => j.diff <= 1 && (req.dir === 'up' ? j.actual > 0 : j.actual < 0));
        const rev = rows.filter((j) => (req.dir === 'up' ? j.actual < -1 : j.actual > 1));
        if (good.length && rev.length) {
          const w = rev.slice().sort((a, b) => (req.dir === 'up' ? a.actual - b.actual : b.actual - a.actual))[0];
          const g = good.slice().sort((a, b) => a.diff - b.diff)[0];
          const one = (n) => (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
          const clean = (x) => String(x).replace(/[ \t\u3000]+/g, ' ').trim().slice(0, 80);
          return {
            pass: false,
            why: '同一张读数表自相矛盾：表中「' + clean(g.src) + '」是 '
              + one(g.actual) + '（达到要求 ' + req.raw + '），'
              + '而同一指标的另一行「' + clean(w.src) + '」是 '
              + w.before + ' → ' + w.after + ' = ' + one(w.actual)
              + '，方向与要求相反 ⇒ 交付方自己的读数表就说明有一项被改坏了（出处：' + w.from + '）',
            gaps: [{ id: 'table-self-contradiction', detail: clean(w.src) }],
          };
        }
      }
      const best = judged.slice().sort((a, b) => a.diff - b.diff)[0];
      const reqDiff = Math.abs(Math.abs(best.actual) - req.pct);
      if (reqDiff > 1) {
        return {
          pass: false,
          why: '读数自洽，但幅度与用户要求不符：要求 ' + req.raw + '，实测 '
            + (best.actual >= 0 ? '+' : '') + best.actual.toFixed(2) + '%（' + best.before + ' → ' + best.after
            + '，出处：' + best.from + '）',
        };
      }
      return {
        pass: true,
        why: '数值对得上：要求 ' + req.raw + '，读数 ' + best.before + ' → ' + best.after
          + ' = ' + (best.actual >= 0 ? '+' : '') + best.actual.toFixed(2) + '%'
          + '（出处：' + best.from + '；共 ' + judged.length + ' 处读数，全部自洽）',
      };
    },
  },
  {
    id: 'general_stack_match',
    severity: 'must',
    label: '用户点名的技术栈与实际交付一致（点名 Godot 就不能只交网页）',
    /**
     * 只看两个客观事实：**需求原文点名了什么栈** + **产物里有什么文件**。
     * 不读模型自述（"我做了 Godot 版"不算证据），不因为产物像什么就反推要求。
     */
    run(c) {
      const files = [].concat(c.artifacts || [], c.claimedArtifacts || []).map(String);
      const r = stackMatch(String(c.goalText || ''), files);
      if (r.notApplicable === true) return r;
      // ★ 2026-12-11：`stackMatch` 现在会给出第三种答案（unverified = 拿不到证据）。
      //   不在这里透传，引擎会把它压成 `pass:false` ⇒ "无法确认"又被写成"确定失败"，
      //   与上面刚修的那件事正好抵消。
      if (r.unverified === true) return c.unverified(r.why);
      return { pass: r.pass === true, why: r.why };
    },
  },
  {
    id: 'general_no_unresolved_failure',
    severity: 'must',
    label: '没有未补救的工具失败（失败后又做成了同一目标 ⇒ 不算未补救）',
    /**
     * 判据来自 backend 的 `openFailures()`（与收尾门禁、报告同源）：
     *   `{ calls, unresolved, lastError }`。
     * ★ "补救"的判定不在这里：`taskEntry.doneLog` 的销账逻辑（同一技能后来做成了 ⇒ 关账）
     *   是既有实现，本项只读它的结论 —— 否则就有了两套"什么算补救"。
     * 三档：无调用 ⇒ not-applicable；有调用且无未闭环 ⇒ 通过；有未闭环 ⇒ **失败**（并给出最后一次失败的原文摘要）。
     */
    run(c) {
      const tf = c.toolFailures;
      if (!tf) return c.unverified('没有拿到本轮工具失败账（backend 未提供 toolFailures 事实）⇒ 无法判定');
      const calls = Number(tf.calls) || 0;
      const open = Number(tf.unresolved) || 0;
      if (!open) {
        if (!calls) return { notApplicable: true, why: '本轮没有任何工具调用 ⇒ 失败检查这一项不适用' };
        return { pass: true, why: '本轮 ' + calls + ' 次工具调用，没有未补救的失败' };
      }
      const last = String(tf.lastError || '').slice(0, 120);
      // ★ 2026-11-09：**工具侧失败 ≠ 交付物失败**。
      //   要钉住的缺陷（实测）：验证工具自己缺依赖（`Cannot find module 'ws'`）⇒ 截图/运行验证
      //   永远跑不起来 ⇒ 这一项永远"有未补救的失败" ⇒ 任何任务都不可能 COMPLETE，
      //   哪怕产物完全合格。工具坏了是环境问题，处置方向是「修工具 / 走 BLOCKED」，
      //   不是「任务失败」——后者会让用户在正确的地方反复返工。
      //   判据：backend 若给出 toolSide 读数（失败归属侧已定），且未闭环的全部来自工具侧 ⇒ 不判失败。
      const toolSide = Number(tf.toolSide) || 0;
      if (open > 0 && toolSide >= open) {
        return c.unverified('有 ' + open + ' 处未闭环失败，但全部来自工具/环境侧（不是交付物问题）'
          + (last ? '（最后一次：' + last + '）' : '') + ' ⇒ 走阻塞口径，不判交付失败');
      }
      return { pass: false, why: '还有 ' + open + ' 处工具失败没有补救' + (last ? '（最后一次：' + last + '）' : '') };
    },
  },
  {
    id: 'general_build_fresh',
    severity: 'must',
    label: '交付的可执行产物由当前源码构建（源码改了没重建 ⇒ 交的是旧包）',
    /**
     * ★ 2026-12-14【M44】run16 的假通过换来的这条。
     *   当轮 `general_runtime_validated=pass`「exe 有匹配的真实运行通过记录（1 条）」，
     *   而模型自己承认「改完的代码还没有重新导出成 exe」；
     *   硬读数 dist/CatJump3D.exe mtime 10:41:15 < main.gd mtime 10:42:12（旧 57 秒）。
     *   ⇒ 那条 pass 跑的是上一版 exe。运行验收只能证明"某个 exe 能跑"，
     *     证明不了"这个 exe 是你要的那次改动"。两个问题，两条判据。
     *
     * 本项只做一件事：产物 mtime 是否落后于其构建输入。不看模型怎么说。
     * 三档：
     *   · 找到工程与构建输入 ⇒ 旧 ⇒ **fail**（说清差多少秒、哪个文件比它新）；
     *   · 找到工程但产物不旧 ⇒ pass；
     *   · 找不到工程/构建输入、或产物读不到 ⇒ **unverified**（证据缺口，不是"通过"）。
     */
    run(c) {
      const arts = uniq([].concat(c.artifacts || [], c.claimedArtifacts || []).map(String));
      const exes = arts.filter((p) => /\.(exe|app|msi|apk|appimage)$/i.test(p));
      if (!exes.length) {
        return { notApplicable: true, why: '本任务没有可执行产物 ⇒ 构建新鲜度不适用' };
      }
      const stale = [];
      const fresh = [];
      const unknown = [];
      for (const p of exes) {
        const r1 = buildFreshnessOf(p);
        if (r1.skip) { unknown.push(r1.why); continue; }
        if (r1.maxMt > r1.exeMt + BUILD_TOL_MS) stale.push(r1);
        else fresh.push(r1);
      }
      if (stale.length) {
        const s = stale[0];
        const gap = Math.max(1, Math.round((s.maxMt - s.exeMt) / 1000));
        const more = stale.length > 1 ? '（另有 ' + (stale.length - 1) + ' 个产物同样落后）' : '';
        return {
          pass: false,
          why: '交付的是旧构建：' + NR_PATH.basename(s.exeAbs) + '（' + _clockOf(s.exeMt) + ' 构建）'
            + ' 比它的构建输入 ' + NR_PATH.basename(s.maxPath) + '（' + _clockOf(s.maxMt) + ' 修改）'
            + ' 旧 ' + gap + ' 秒 —— 源码改完没有重新构建/导出' + more,
          gaps: ['用当前源码重新构建并导出产物，再跑一次运行验收（旧产物的运行记录不能替新源码背书）'],
        };
      }
      if (fresh.length) {
        const s = fresh[0];
        return {
          pass: true,
          why: '可执行产物不早于最新构建输入（' + s.kind + ' 工程，最新输入 ' + NR_PATH.basename(s.maxPath) + '）',
        };
      }
      return c.unverified(unknown.join('；') || '无法核验构建新鲜度');
    },
  },
];

/**
 * 「这份结论能被怎样引用」——**内容保障级别**（`contentAssurance` 的唯一来源）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 【为什么要有它】`general_response_present` 只能证明「产生了一段非空回复」，
 *   证明不了**回答真实、准确或完整**。老板 2026-10-26 原话：
 *     「区分"已响应"和"内容已验证"。`general_response_present` 只能证明产生了非空响应…
 *       普通对话：可以报告响应已生成，但不得声称内容已经独立验证。」
 *   于是同一个 `COMPLETE` 必须能被追问："你凭什么这么说？"本函数就是那句回答。
 *
 * 【它**不是**判据】返回值不参与 verdict 聚合（改判它一个字都不会让任务从 COMPLETE 变红）：
 *   · 问答类任务没有文件也可以合法 COMPLETE —— 老板明确反对"为了完成率要求所有问答都生成文件"；
 *   · 它改变的只是**这份结论能被怎样引用**：说"回复已生成"可以，说"内容已验证"不行。
 *   所以它挂在 `evaluate()` 的返回对象上（`contentAssurance`），不进 `results[]`。
 *
 * 【三条硬约束（违反即无效）】
 *   ① `taskKind` **只由客观事实推导**（归属产物数 / 检查读数），不读模型自述、不问模型。
 *      否则"我查过了"这句话就能升一级 —— 那正是老板禁止的"把自述当证据"。
 *   ② 一切结论**从已产生的检查结果读**（`results[].outcome`），不在这里把判据重判一遍
 *      （重判 = 第二套判据，迟早与 `CHECKS` 漂移）。
 *   ③ `generated-only` 的 summary 必须带「内容未经独立核验」六个字面字：
 *      这是一句**限制声明**，少一个字，它就会读成"验过了"。
 *
 * @param {object} ctx      `evaluate()` 的 `ctxBase`（只读其中已核实的事实）
 * @param {object[]} results 已跑完的检查结果（`{id, outcome, pass, why}`）
 * @returns {{level:string, taskKind:string, why:string, summary:string}}
 */
function assuranceOf(ctx, results) {
  const c = ctx || {};
  const rs = Array.isArray(results) ? results : [];
  /** 一条检查的归一结论（`absent` = 这条根本没跑，**不等于**通过）。 */
  const outcomeOf = (id) => {
    const r = rs.find((x) => x && x.id === id) || null;
    if (!r) return 'absent';
    const o = String(r.outcome == null ? '' : r.outcome);
    if (o) return o;
    if (r.notApplicable === true) return 'not-applicable';
    if (r.unverified === true) return 'unverified';
    if (r.configError === true) return 'config-error';
    return r.pass === true ? 'pass' : 'fail';
  };

  const ef = (c.evidence && typeof c.evidence === 'object') ? c.evidence : null;
  const checks = ef ? (Number(ef.checks) || 0) : 0;
  const readings = ef ? (Number(ef.evidence) || 0) : 0;
  const adopted = uniq(Array.isArray(c.artifacts) ? c.artifacts : []);
  /**
   * ★ 本轮**工具调用总数**（与 `general_no_unresolved_failure` 读的是同一份事实）。
   *
   * 为什么要在这里读它：`evidence.checks === 0` 有两种完全不同的含义 ——
   *   ① 真的没调用过检查类工具；
   *   ② 调用了，但 backend 的口径没有把它计进来。
   * 我不掌握这两种情况的区分权（那是 backend 的记账口径），所以**不许**把 `checks===0`
   * 陈述成"没有检查动作"。有工具调用却零读数时，措辞必须如实写成"读数为 0"，
   * 并且把工具调用数摆出来让读者自己判断 —— 否则报告就在替 backend 的记账缺口圆谎。
   *
   * ★ 订正（2026-10-26 深夜，按 backend **真实代码**复核后改写，旧说法见下）：
   *   旧注释写的是「`evCallsTotal` 计在 `deliverables.length > 0` 守卫内，一个真跑了 3 次
   *   shell 检查、零产物的研究任务，喂到这里的就是 `{checks:0,evidence:0}`」——
   *   **这句话在 `backend.js` 修完残余耦合点 1 之后已经成为假话**，所以留在这里就是一条
   *   埋在产物里的错误文档。订正后的真实口径：
   *     `checks === 0` ⇔ 本任务运行内**一次 `shell-exec` / `ssh-exec` 都没有执行过**
   *     （与"有没有产物"无关）。
   *
   * ⚠️ 这一段**不拿 `backend.js` 的行号当锚点**，这是刻意的（2026-10-26 第二次订正）。
   *   事情经过：上一版把「`evidence` 的唯一消费点在 :7129（已失效，勿引用）」和 md5
   *   `fc0b92f7…`（已失效，勿引用）写进了注释。
   *   只过了一次 backend 提交（`b752807`，残余耦合点 1），我引的每个位置都漂了 ——
   *   下面把它们**并按"历史值 / 当时实测值"标出来，方便任何人自己复核这件事**：
   *
   *     旧行号 :4736（已失效，勿引用）→ 现 :4744    `evCallsTotal += 1`
   *     旧行号 :7129（已失效，勿引用）→ 现 :7141    唯一消费点
   *     旧行号 :6627（已失效，勿引用）→ 现 :6639    `taskEntry.toolCalls +=`
   *     md5 : `fc0b92f7…`（已失效，勿引用）→ `72b09967…`
   *
   *   「现 :7141」这一组是 **2026-10-26 在 md5 `72b09967…` 上实测的**，它自己也会随下一次
   *   backend 提交再漂 —— 所以上面带「已失效」的行是为了让人复核"漂移确实发生过"，
   *   **不是**给后来人当锚点用。要干活，请只用下面四条 grep；要验上面这段，拿旧值去对
   *   `git show fc0b92f7` 之前的 backend 即可。
   *   ⇒ **行号在注释里活不过一次提交**，写死行号当锚点 = 给自己留一条会过期的假话
   *   （这正是本段正在订正的那类病）。
   *   改用**可 grep 的符号**定位，任何人任何时候都能自己核一遍：
   *     · 归零：`let evCallsTotal = 0;`（每次任务运行从 0 起）
   *     · 累加：`trackDeliverable` 内、`if (isVerifyCall) { evCallsTotal += 1; ... }`
   *       ——**不在** `deliverables.length > 0` 那个守卫里（守卫只留进度轴：
   *       `turnSnap.vf` / `evSeen` / `sig` / `issueOpen`，那几条**没变**）
   *     · 唯一消费点：`evidence: { checks: evCallsTotal, evidence: evReadingsTotal },`
   *     · `toolCalls` 累加：`taskEntry.toolCalls += toolCalls.length;`（响应收口处，早于闸门）
   *   复核时只认这四条 grep 的结果，**不要**去数行号。
   *
   *   仍要保留上一段的写法，理由换了但没消失：`checks` 数的是"检查类且已执行"，
   *   `toolCalls` 数的是"全部且已发出"，前者是后者的子集（`evCallsTotal` 每次任务运行
   *   从 0 起、只在内层循环里 +1；`toolCalls` 在响应收口处按发出条数累加、跨续跑累计），
   *   所以 `toolCalls > 0 而 checks === 0` 依然只够支撑"不能断定没查过"。
   */
  const toolCalls = (c.toolFailures && Number(c.toolFailures.calls)) || 0;
  /**
   * ★ 措辞纪律（2026-10-26，team-lead 裁决）：`toolCalls` 数的是**模型发出的调用**，
   *   不是"执行了的调用"。出处是 backend 自己的注释（`taskEntry.toolCalls += toolCalls.length`
   *   那一行的上一行原文：「模型**发出**了多少次调用，与"成功几次"分开记」），
   *   而且它在模型响应收口处累加 —— **早于任何闸门与执行**。
   * 两个直接后果，措辞必须体现：
   *   ① 被 reuse-gate 拦下、参数体检不过、工具不存在的调用**也算在内** ⇒ 不能说"执行了 N 次"；
   *   ② 它含**全部**工具（file-read / file-list / web-fetch 都在内）⇒ N>0 只够支撑
   *      "不能断定没查过"，**不够**支撑"查过"，更不能支撑"查的是这次任务该查的东西"。
   * 这是同一条纪律的第三个落点：**"没有 X" 必须能说清是"事实没有"还是"我没看到"**。
   */
  const toolCallsPhrase = '本轮发出 ' + toolCalls + ' 次调用（其中未必都执行，也不限于检查类工具）';

  const presentPass = outcomeOf('general_deliverable_present') === 'pass';
  const attributedPass = outcomeOf('general_artifact_attributed') === 'pass';
  const formatPass = outcomeOf('general_format_matches') === 'pass';
  const goalEvidencePass = outcomeOf('general_goal_evidence') === 'pass';
  const runtimeOutcome = outcomeOf('general_runtime_validated');
  const runtimeRequired = c.expectsRuntime === true;

  // ── 一、taskKind：三条客观事实，按顺序命中 ─────────────────────────────────
  //  ① 有**已归属到本任务**的交付产物 ⇒ execution（"说做了"不算，`general_artifact_attributed`
  //     真判过 pass 才算；归属失败/无产物一律不升到 execution —— 见 M-c 的反控）。
  //  ② 没有归属产物，但本轮有**检查类调用** ⇒ research（哪怕只有一次，也是"去核过"的动作）。
  //  ③ 都不满足 ⇒ chat（纯对话）。
  let taskKind;
  let kindWhy;
  if (attributedPass && adopted.length > 0) {
    taskKind = 'execution';
    kindWhy = adopted.length + ' 份产物已归属到本任务';
  } else if (checks > 0) {
    taskKind = 'research';
    kindWhy = '0 份归属产物 + ' + checks + ' 次被计为检查类调用（其中 ' + readings + ' 次给出了可解析读数）';
  } else {
    taskKind = 'chat';
    /**
     * ★ 措辞纪律（2026-10-26）：`checks===0` 只说"读数为 0"，不说"没查过"。
     *   有调用时把**发出次数**与它的两条局限一起写出来 —— 这是"我拿到的读数"与
     *   "发生的事实"之间的分界线。
     * ★ 排版（2026-10-26）：外层不能再用圆括号 —— `toolCallsPhrase` 自己已经带一对括号，
     *   套起来就成了「（但本轮发出 4 次调用（其中未必都执行…） ⇒ …）」，断句会读错。
     *   外层改分号；不用破折号，因为它会和后面的 `⇒` 挤在一起更难读。
     */
    kindWhy = toolCalls > 0
      ? '0 份归属产物 + 检查读数为 0；' + toolCallsPhrase + ' ⇒ 不能据此断定"没查过"，'
        + '只能说没有可核的检查读数'
      : '0 份归属产物 + 0 次检查类调用';
  }

  // ── 二、level：读三项交付判据 / 一项证据判据的**结论** ────────────────────
  let level;
  let levelWhy;
  if (taskKind === 'execution' && presentPass && attributedPass && formatPass
    && (!runtimeRequired || runtimeOutcome === 'pass')) {
    level = 'goal-verified';
    levelWhy = runtimeRequired
      ? '交付物存在/归属/格式与真实运行验收均 pass'
      : '交付物存在/归属/格式三项均 pass（本任务不要求运行验收）';
  } else if (taskKind === 'research' && goalEvidencePass) {
    level = 'source-checked';
    // id 为历史命名；本档含义是"有可核读数、未做任何验收项比对"，不是"来源已核对"。
    levelWhy = 'general_goal_evidence=pass（' + checks + ' 次被计为检查类的调用中 ' + readings
      + ' 次给出了可解析读数；本轮没有任何验收项可与之比对）';
  } else {
    level = 'generated-only';
    if (taskKind === 'execution') {
      levelWhy = (presentPass && attributedPass && formatPass && runtimeRequired)
        ? '文件级检查通过，但运行未验证：general_runtime_validated=' + runtimeOutcome
        : '交付三项未全过：present=' + outcomeOf('general_deliverable_present')
          + '/attributed=' + outcomeOf('general_artifact_attributed')
          + '/format=' + outcomeOf('general_format_matches');
    } else if (taskKind === 'research') {
      levelWhy = 'general_goal_evidence=' + outcomeOf('general_goal_evidence')
        + '（有检查动作，但 ' + checks + ' 次被计为检查类的调用里没有一次给出可解析读数）';
    } else {
      levelWhy = toolCalls > 0
        ? toolCallsPhrase + '，但没有任何可核的产物或检查读数'
        : '本轮只有对话回复，没有可核的产物或检查读数';
    }
  }

  // ── 三、给报告用的定性句（每档都**只说自己能证明的那一点**）───────────────
  let summary;
  if (level === 'goal-verified') {
    summary = '交付目标已核验：' + adopted.length + ' 份产物的存在性、归属、格式三项均通过';
  } else if (level === 'source-checked') {
    /**
     * ★ 措辞纪律（2026-10-26，team-lead 裁决 (a)）：本档**只陈述可数事实 + 强制局限句**。
     *   为什么必须这样写：本档的 `general_goal_evidence=pass` 是由 `no-checks-lenient`
     *   评分给出的（见文件头「id 名不副实」），它从头到尾**没有跟任何验收项比对过**。
     *   原先写「已核对到可对上验收项的读数」是**字面不成立**的陈述 —— 承认这一点，
     *   比让一句话读起来更漂亮重要。
     * ★ 局限句不许省：只说"有读数"会被读成"结论已核"，那正是本档要防的误读。
     * ★ 为什么这里**没有**「两个数字对不上」那种分支（2026-10-26 深夜删除，别再加回来）：
     *   曾经写过一句「两处记账对不上：发出 N 次却记了 M 次检查类动作」，理由是"实测会不一致"。
     *   那条"实测"是**我自己夹具拼出来的假象**：`_p4probe.mjs` 的 `baseCtx` 写死
     *   `toolFailures:{calls:1}`，而 `research-ok` 场景又单独注入 `evidence:{checks:3}` ——
     *   两个场景的设定被拼进同一份 ctx，读出来就成了"发出 1 次记了 3 次"。
     *   真实路径上 `checks > toolCalls` **不可达**：`checks` 的唯一递增点在 `trackDeliverable`
     *   内（`backend.js` `evCallsTotal += 1`），三条调用链全部落在"每条已执行调用一次"的
     *   循环里、被闸门拦下的分支在 `continue` 之后够不到；`toolCalls` 在响应收口处按**发出**
     *   条数累加、且跨续跑累计。已执行 ⊆ 已发出，且 `evCallsTotal` 每次任务运行从 0 起
     *   ⇒ 分子 ⊆ 分母，只会更小，不会倒挂。
     *   所以留着那个分支等于"用夹具的假象支撑一段真实代码"，永远不触发却给读者留下
     *   "两个数经常对不上"的错误印象。两数口径不同（一个是检查类且已执行、一个是全部且已发出）
     *   这件事已经写在 `toolCallsPhrase` 的两条限定里，不需要再编一个不存在的矛盾。
     */
    summary = toolCallsPhrase + '；被计为检查类的有 ' + checks + ' 次（' + readings
      + ' 次给出了可解析读数）；'
      + '没有可与之对应的验收项，因此这只说明"查过且有读数"，不说明结论已被核对';
  } else if (taskKind === 'execution' && presentPass && attributedPass && formatPass && runtimeRequired) {
    summary = '文件级检查通过，运行未验证（general_runtime_validated=' + runtimeOutcome + '），不得称为目标已核验';
  } else {
    summary = '回复已生成，但内容未经独立核验（' + levelWhy + '）';
  }
  /**
   * ★ 诚实附加句：本次还有没通过 / 没核验的 must 项时，必须在同一句里说出来。
   *   否则"交付目标已核验"会被读成"这一轮全都验过了"—— 而那两件事不一样。
   */
  const badMust = rs.filter((x) => x && x.severity === 'must'
    && x.outcome !== 'pass' && x.outcome !== 'not-applicable');
  if (badMust.length) {
    summary += '；本轮另有 ' + badMust.length + ' 项未通过或未核验（'
      + badMust.map((x) => x.id + '=' + String(x.outcome || '?')).join('、') + '），见验收结论';
  }

  return {
    level,
    taskKind,
    why: '命中「' + taskKind + '」：' + kindWhy + ' ⇒ level=' + level + '（' + levelWhy + '）',
    summary,
  };
}

module.exports = {
  workflowId: 'general-v1',
  version: 2,
  taskType: 'general',
    // ★ 2026-11-09：技术栈契约的纯函数（导出只为单测/审计，产品代码不依赖）
    __stackMatch: stackMatch,
    __detectStack: detectStack,

  /**
   * ★ 生命周期：'none' —— 有"选择"这个动作，**没有**生命周期（阶段/终态/持久化）这一整套。
   *
   * 与 `pptx-v1` 的 `'full'` 成对照。'none' 的结构后果（`backend.js` 已按此实现）：
   *   选中它 ⇒ **不建控制器、不 open 状态、不碰工作流 trace 的持久化账**，
   *   `startWorkflowRun` 直接返回 `null` ⇒ 所有 `if (wfCtl) { … }` 调用点与
   *   "注册表引入之前非 PPT 任务"逐字等价。这是**结构性**保证，不是靠把十几个方法写成 no-op。
   * ★ 验收**不因此消失**：走 `workflowRunner.evaluateStandalone(entry, ctx)`（不建控制器、不落盘）。
   */
  lifecycle: 'none',

  /**
   * 永远命中：返回空规格（`{}`，非 null ⇒ 注册表视为"选中"）。
   *
   * ★ 注册顺序 = 匹配优先级，本项**必须**在 `./index.js` 的 REGISTRY 里排最后；
   *   一旦它排到专用工作流前面，`pptx-v1` 就永远选不中了（兜底会先吃掉所有请求）。
   * ★ 这里**不**做任何识别：通用任务的"是什么任务"由后面的验收项按证据判，
   *   不是在这一步猜（猜出来的 spec 会被当成"用户说过的话"写进账）。
   */
  match: () => ({}),

  /**
   * 产物类型（"算产物"的唯一来源，见 BUILD_EXTS 头注）。
   * ★ 与 `deliverable.extensions` **各管一件事，不许合并**。
   */
  buildExts: BUILD_EXTS,

  /** 交付格式（"哪些格式可以当交付格式"，只用于格式比对，不参与产物发现）。 */
  deliverable: {
    /** 通用任务没有"唯一交付格式"；具体格式由任务本身声明（见 declaredFormat）。 */
    format: '',
    extensions: DELIVERABLE_EXTS,
    /** 通用任务不预先否掉任何格式（pptx 那种"不许用 html 顶替"是**它自己**的判据）。 */
    rejectsAsDeliverable: [],
  },

  /** 本工作流的六项验收（见每条的头注；每项自己带 run 实现，引擎不认识任何具体 id）。 */
  requiredChecks: CHECKS,

  /**
   * 「用户在这句话里声明了什么交付格式」——**声明的能力，不是判据引擎的一部分**。
   *
   * 为什么挂在注册项上而不是注册表里：只有"某套工作流"知道自己的交付格式词表长什么样；
   * 注册表只负责选，不该知道 docx 与 pdf 的区别。backend 通过 `wfSel.entry.declaredFormat(text)`
   * 取用（因此**不需要**直接 require 本文件 —— 通用文件里不出现具体工作流的引用）。
   *
   * @param {string} text 用户原话
   * @returns {string} 归一化扩展名（不含点）；没声明 / 声明不唯一 ⇒ ''
   */
  declaredFormat: declaredFormatOf,

  /**
   * ★ 2026-10-26 新增：**内容保障级别**（"已响应"与"内容已验证"的分界线）。
   *
   * 为什么挂在注册项上（而不是写进 `requiredChecks`）：它不是一条验收标准，
   * 而是一句**对结论的限定**。写进 `requiredChecks` 会让它参与聚合 ⇒ 问答任务的
   * `COMPLETE` 被"内容未经核验"这一项否决 ⇒ 为了过门禁去逼模型生成文件，
   * 正是老板明确反对的那件事（"不要为了追求完成率而要求所有问答都生成文件"）。
   *
   * 声明了它的工作流，`workflowRunner.evaluate()` 会在返回对象上多一个
   * `contentAssurance` 字段；**没声明的工作流（如 pptx-v1）返回对象逐字节不变** ——
   * 这是"通用机制不是 PPT 改造"的结构性证明。
   *
   * @type {(ctx:object, results:object[]) => {level:string, taskKind:string, why:string, summary:string}}
   */
  assuranceOf,
};
