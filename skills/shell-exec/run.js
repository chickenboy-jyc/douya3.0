// shell-exec: 在 workspace 目录下执行系统命令
//
// ★★ 2026-10-10 改造（这段历史是本文件最重要的部分，**别改回去**）★★
//
// 原实现是 `execSync(cmd, { cwd, timeout, maxBuffer, encoding:'buffer', shell:true })`，
// 有两个致命问题 —— 它们分别对应老板反馈的「突然卡住」和「说话说一半中断」：
//
// 【问题①】同步派生在本机会 **100% 失败**
//   execSync 内部就是 spawnSync。本宿主上同步派生为 stdin 建具名管道会失败 ⇒
//       `spawnSync C:\Windows\system32\cmd.exe EBUSY`（实测 **6/6**，2~4ms 就返回）
//   触发条件**只是**「stdin 用管道」：同一台机、同一条命令，
//       默认 stdio        → 3/3 EBUSY
//       stdio:['ignore','pipe','pipe'] → 3/3 成功
//   （机制与更早的 `scripts/smoke/_spawn-safe.mjs` 一致：异步 spawn 不受影响。）
//
// 【问题②】一旦它真跑起来，会把**整个客户端冻住**
//   `src/main/skills.js` 是 `require()` 到**主进程内存**里、直接调 `runner(params, ctx)` 的，
//   所以 execSync 阻塞的是 Electron **主进程**的事件循环 ——
//   UI / IPC / 流式推送 / 托盘全部停摆，最长 默认 5 分钟、硬上限 10 分钟。
//   对照实验（同一台机，忙等 3 秒的命令）：
//       execSync（含修好 stdio 的版本）→ 耗时 3464ms，50ms 心跳 **跳了 0 次**，最大间隔 0ms
//       异步 spawn                    → 耗时 3430ms，心跳 **55 次**，最大间隔 63ms
//   ⇒ 用户看到的就是「突然卡住」；期间任何流式输出都发不出去 = 「说话说一半中断」。
//
// 【问题③】顺带修掉两个「写了但没生效」的保护
//   · `skills.js` 的超时保护是一支 `setTimeout` —— 它同样依赖事件循环。
//     主进程被 execSync 占死时它**根本不会 fire** ⇒ 那层超时形同虚设。
//   · 用户点「停止」走的是 `ctx.signal`，而 execSync **不看 AbortSignal** ⇒ 停不下来。
//   改成异步后两者都真正生效（见下方 spawnCollect 的 timer / onAbort）。
//
// 【结论】必须用**异步 spawn**。❌ 不能只加 stdio（那只是把"瞬间失败"换成"冻结几分钟"，
//   更难排查）；❌ 也不能只把 execSync 包一层 Promise（Promise 不会让同步调用变异步）。
//
// 改动后仍然保证：危险命令拦截未放宽、超时可配置与 clamp 语义不变、
// 导出契约（resolveTimeoutMs / buildExecOptions / decodeOutput / 三个常量）不变。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
// 「python 是谁」的一份真源。★ 别在这里再写一份解析逻辑：
//   shell 字符串里的裸 `python` 由 cmd.exe 按 PATH 解析，所以本技能要做的事只有一件 ——
//   把真源解析到的解释器目录**前置**到子进程 PATH（外加 PYTHON_PATH），而不是另立一套判据。
//   （2026-10-23 端到端实测：缺了这一步，shell-exec 落到系统 python，
//     `import pptx` 报 ModuleNotFoundError，模型据此对用户说出「本机缺少组件」的假话。）
const { shellEnv: buildPythonShellEnv } = require('../../src/shared/pythonRuntime');

const WORKSPACE = process.env.AGENT_WORKSPACE || path.join(os.homedir(), 'douya-claw-workspace');

// 命令超时（毫秒）。原实现硬编码 30000（30 秒），但「装依赖 / 构建项目」这类操作必然超过 30 秒
// （npm install / npm run build 冷启动动辄几分钟）⇒ 会把「豆芽自己把网站部署上去」的第一步就地杀死，
// 而且失败文案只有干巴巴的「命令执行失败」。现在改为可配置 + 合理默认：
//   · 优先 params.timeout_ms（渲染层/模型显式指定，字符串需强转）；
//   · 兜底默认 5 分钟（够覆盖绝大多数 npm install / npm run build）；
//   · 硬上限 10 分钟（再长就该拆小，避免命令永久挂住把任务卡死）。
// ★ 2026-10-10：改异步后这个超时是**真生效**的 —— 到点会 kill 掉整棵进程树并返回可读文案；
//   改造前它虽然也生效，但外层那层 setTimeout 保护是被同步阻塞吃掉的。
const DEFAULT_TIMEOUT_MS = 300000; // 5 分钟：覆盖绝大多数 npm install / npm run build
const MAX_TIMEOUT_MS = 600000;     // 10 分钟硬上限
const MIN_TIMEOUT_MS = 1000;       // 下限 1 秒，避免 0/负数把命令立刻杀掉
const MAX_BUFFER_BYTES = 1024 * 1024; // 输出累积上限：超了就不再往内存里加（进程照常跑完）
const MAX_OUTPUT_CHARS = 6000;        // 返回给模型的可见字符上限

/**
 * 纯函数：解析本次命令实际生效的超时值（毫秒）。抽出来便于单测直接断言，无需真跑命令。
 * @param {object} params 技能参数（渲染层传来的都是字符串）
 * @param {object} ctx 技能上下文（可选，ctx.timeoutMs 为外层包装器上界）
 * @returns {number} clamp 后的超时毫秒数
 */
function resolveTimeoutMs(params) {
  const raw = params && params.timeout_ms != null ? Number(params.timeout_ms) : NaN;
  let ms = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
  if (ms > MAX_TIMEOUT_MS) ms = MAX_TIMEOUT_MS;
  if (ms < MIN_TIMEOUT_MS) ms = MIN_TIMEOUT_MS;
  return ms;
}

/**
 * 子进程环境：把**真正会被用到的那个 python 所在目录前置到 PATH**。
 *
 * ★ 2026-10-23 真机端到端抓到的缺陷（不是测试假象）：
 *   技能（ppt-generate / excel-generate …）走 skills.js 的 resolvePython()，它优先用
 *   自带 `python-runtime/python.exe` —— 那个解释器装了 python-pptx 等依赖。
 *   而本技能用 `spawn` 且**没有传 env** ⇒ 子进程按宿主 PATH 找 `python` ⇒ 落到**系统 python**（没装 pptx）。
 *   同一个产品里于是有两个 python：
 *     · ppt-generate 用自带 runtime → 成功
 *     · shell-exec 里 `python -c "import pptx"` → ModuleNotFoundError
 *   实测后果（e2e run-20261023042103）：模型先探测环境（turn 0/2 各失败一次），据此对用户写下
 *   「本机缺少解析该格式的组件，装依赖也没成功」——**这是一句假话**，自带 runtime 里 pptx 1.0.2 好好的；
 *   而且这条失败被算进 unresolved ⇒ 终态从 COMPLETE 掉到 PARTIAL。
 *
 * 现在解析顺序**只有一处**（src/shared/pythonRuntime.js），本函数只做"翻译"：
 *   拿到解释器绝对路径 ⇒ 目录前置到 PATH（只用 ';' / ':' 连接，不替换原有 PATH）＋ 设 PYTHON_PATH。
 * 解析落到系统 PATH（开发机没打包）时**原样返回**，与引入本文件之前逐字一致。
 */
function buildChildEnv(baseEnv) {
  return buildPythonShellEnv(baseEnv).env;
}

/**
 * 纯函数：构造子进程选项（便于单测断言真正传下去的值）。
 *
 * ★ `stdio` 是本次改造的**承重字段**，不是可选项：
 *   第一项必须是 `'ignore'`（不给子进程开 stdin 管道），否则在本宿主上会 EBUSY。
 *   单测对它有定点断言；不要"顺手"改成 'pipe' 或 'inherit'。
 *
 * @returns {{cwd:string,timeout:number,maxBuffer:number,encoding:string,shell:boolean,stdio:string[],windowsHide:boolean,env:object}}
 */
function buildExecOptions(params) {
  return {
    cwd: WORKSPACE,
    timeout: resolveTimeoutMs(params),
    maxBuffer: MAX_BUFFER_BYTES,
    encoding: 'buffer',            // 保留字段：spawn 下由 decodeOutput 自行解码
    shell: true,                   // 保持"能写 npm install / dir 这类 shell 语句"的语义
    stdio: ['ignore', 'pipe', 'pipe'], // ★ 修 EBUSY 的承重点（见文件头【问题①】）
    windowsHide: true,             // 别弹出黑窗口
    // ★ 让 `python` 指向自带的 runtime（见 buildChildEnv 的说明）。缺了这行，
    //   模型用 shell-exec 探测 python 环境会得到假阴性，进而对用户说出错误结论。
    env: buildChildEnv(),
  };
}

// 子进程字节解码器：**唯一真源在 `src/main/childOutput.js`**（本轮从本文件原样提取出去的）。
//
// ★ 为什么必须共享、而且这里不许再留副本：
//   「GBK 与 UTF-8 各解一遍、比 U+FFFD 数量、平手取 UTF-8」这套判据，仓里一共有 9 处
//   stderr 读取点要用（MCP 子进程、打包、桌面验证、浏览器启动、语音、SAPI…）。
//   抄成 9 份副本的那天起就注定漂移：有人只改了其中一处，另一处的乱码就会"修好了又回来"，
//   而且没有任何门禁看得出来。⇒ 只留一份，其余全部 require 它。
//   （`scripts/smoke/unit-child-output-decode.mjs` 的 A 段直接判「全仓 `function decodeOutput`
//     命中数恰好 1」，多一份就红。）
//
// ⚠️ 跨树 require 的通路与 `src/shared/pythonRuntime` 完全同款：仓库布局下解析到
//   `<repo>/src/main/childOutput.js`；打包布局下解析到 `resources/src/main/childOutput.js`
//   —— 那一份是靠 electron-builder.yml 的 extraResources 显式搬过去的（见该文件注释）。
//   改这里的路径前先看 `unit-package-closure.mjs` 的 P7，它专门判这条通路。
const { decodeOutput } = require('../../src/main/childOutput');

// 「这条命令到底在调用哪个程序、带什么开关、目标是哪」的**唯一解析真源**（2026-11 改造）。
// ★ 为什么 require 门控那份、而不是在本文件里再写一套切词：
//   系统级拦截的判据要从「整串子串匹配」换成「按命令头 + 参数 + 目标判定」（理由见
//   SC 段注释），而「切段 / 剥 sudo 之类包装 / 归一化命令名（去路径去 .exe 转小写）/ 拆开关」
//   这套解析 `src/main/riskGate.js` 里已经有了，且被 `scripts/smoke/unit-risk-gate.mjs`
//   133 条断言盯着。技能这边另写一份，就是两份切词逻辑并存的开始 —— 它们今天一致，
//   半年后必然不一致，而且没有任何读数看得出来（本仓纪律：同一件事只能有一处真源）。
// ⚠️ 打包通路：`skills/` 与 `src/` 都在 asar 之外的两棵树上，所以这条跨树 require
//   必须在 `electron-builder.yml` 的 extraResources 里有对应搬运条目，否则**打包产物里
//   每一次 shell-exec 调用都会在 require 阶段抛 Cannot find module**（那一节注释里
//   记着同款事故已经发生过三次）。`unit-package-closure.mjs` 的 P7 会直接判这条。
const {
  collectCommands,
  splitDashFlags,
  splitWinFlags,
  hasRecursiveFlag,
} = require('../../src/main/riskGate');

// 毫秒 → 可读秒（300000→"300"、1500→"1.5"）
function toReadableSeconds(ms) {
  const s = ms / 1000;
  return Number.isInteger(s) ? String(s) : String(Number(s.toFixed(1)));
}

/**
 * 杀掉整棵子进程树。
 * ⚠️ 必须杀树：因为 `shell:true`，child 本身是 cmd.exe，真正干活的命令是它的**子进程**；
 *    只 `child.kill()` 会把 cmd.exe 杀掉而留下孤儿子进程继续跑。
 * @param {import('child_process').ChildProcess|null} child
 */
function killTree(child) {
  if (!child || child.killed || child.pid == null) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { child.kill('SIGKILL'); }
    }
  } catch (_) {
    try { child.kill('SIGKILL'); } catch (__) { /* 已经退出 */ }
  }
}

/**
 * 异步执行一条命令并收集输出。**这就是"不阻塞主进程"的落点**：
 * 全程只注册事件回调，不做任何同步等待。
 *
 * 与 execSync 版本的行为对齐：
 *   · 输出按 stdout+stderr 合并返回（命令行习惯），超长截断；
 *   · 超时 ⇒ kill 进程树 + 可读文案（调用方无需自己判断 killed/SIGTERM）；
 *   · 非零退出 ⇒ 「命令执行失败：」+ stderr 摘要（文案与改造前一致，有门禁依赖它）。
 *
 * ★ 多出来的能力（改造前"写了但没生效"的两条，现在真生效）：
 *   · `opts.timeout` 到点会**真的**中断命令（事件循环没被占，timer 能 fire）；
 *   · `ctx.signal` abort（用户点停止）会**真的**杀掉命令，不再"停不下来"。
 *
 * @param {string} cmd 完整命令行
 * @param {ReturnType<typeof buildExecOptions>} opts
 * @param {{signal?:AbortSignal}} [ctx]
 * @returns {Promise<string>} 始终 resolve（失败也以可读文案返回，交给上层判失败）
 */
/**
 * 记录「同一条命令被执行了几次」，返回本次是第几次。
 *
 * ★ M15：只用于**提示**，不用于拦截。依据见 spawnCollect 里 tally() 的注释。
 *   归一化只做空白折叠 + 小写化，保留全部参数差异（`--quit-after 400` 和 `4000` 算两条，
 *   因为那确实是不同的尝试；`dir x` 和 `dir  x` 算同一条）。
 *   进程内 Map 即可：豆芽一次任务跑在一个进程里，跨任务多记几次也只是多一句提示，不伤正确性。
 */
const _cmdSeen = new Map();
function noteRepeat(cmd) {
  const key = String(cmd || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!key) return 1;
  const n = (_cmdSeen.get(key) || 0) + 1;
  _cmdSeen.set(key, n);
  return n;
}

function spawnCollect(cmd, opts, ctx) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(cmd, [], {
        cwd: opts.cwd,
        shell: opts.shell,
        stdio: opts.stdio,
        windowsHide: opts.windowsHide,
        // ★ 必须把 env 真正传给子进程：构造出来不用 = 白改（buildChildEnv 的注释里有实测后果）
        env: opts.env || process.env,
      });
    } catch (e) {
      resolve('命令执行失败：\n' + ((e && e.message) || String(e)));
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const capPush = (arr, buf) => {
      if (outBytes >= opts.maxBuffer) return;      // 到上限就不再累积（进程继续跑完）
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
      outBytes += b.length;
      arr.push(b);
    };

    const signal = ctx && ctx.signal;
    const onAbort = () => {
      aborted = true;
      killTree(child);
      // 同上：中止也不能只等 'close'，2.5 秒后强制收口
      setTimeout(() => forceSettle('错误：任务已被用户停止。'), 2500);
    };

    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && signal.addEventListener) {
        try { signal.removeEventListener('abort', onAbort); } catch (_) { /* ignore */ }
      }
      resolve(text);
    };

    // ① 真超时：到点杀整棵树。文案与原 execSync 版本一致（有门禁/文档引用它）。
    // ★★ 2026-12-11【M15 · 超时必须自己收口，不能只等 'close'】
    //   现场（trace task_mxipwm7p_cvegpm）：它执行 `godot --headless --path . -- --selftest`，
    //   5 分钟超时到了、taskkill 也发了，但那个 Godot 进程**还活着**（我用
    //   Get-CimInstance 查到它 startTime 比超时点还早、命令行原样在那），
    //   于是 'close' 永远不触发 ⇒ 这个工具调用一直挂着 ⇒ 用户端只看到「运行验证」转圈 7 分钟，
    //   trace 里 tool-exec#50 只有 begin 没有 end。**工具自己卡死比命令失败糟得多** ——
    //   失败还能换路，卡死连换路的机会都没有。
    //   修法：超时后 2.5 秒强制收口（拿已到的输出 + 说清为什么可能还有进程残留），
    //   并且再补一次 killTree。宁可多报一句"进程可能没被杀干净"，也不能让调用悬着。
    const forceSettle = (why) => {
      if (settled) return;
      const partial = decodeOutput(Buffer.concat(outChunks)).trim();
      finish(
        why
        + '\n注意：这次是**工具主动收口**，子进程可能没被彻底杀掉（已尝试 taskkill /T /F）。'
        + '如果它是个会一直跑下去的程序（游戏窗口 / 服务 / 监听器 / 等输入的交互程序），'
        + '要确认它到底起没起来，请用 tasklist 或 Get-Process 查进程名与窗口标题（MainWindowTitle），'
        + '确认完用 taskkill /im 结束它 —— **不要在前台等它退出**，也不要原样重发同一条命令。'
        + (partial ? '\n已拿到的输出（可能不完整）：\n' + partial.slice(0, 2000) : '')
      );
      try { killTree(child); } catch (_) { /* 已经退了 */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      setTimeout(() => forceSettle(`错误：命令超过 ${toReadableSeconds(opts.timeout)} 秒被中断，长任务建议拆小（例如先 npm install 再 npm run build）。`), 2500);
    }, opts.timeout);

    // ② 真可中止：用户点「停止」⇒ 立刻杀命令（改造前 execSync 停不下来）。
    if (signal) {
      if (signal.aborted) { aborted = true; killTree(child); }
      else if (signal.addEventListener) {
        try { signal.addEventListener('abort', onAbort, { once: true }); } catch (_) { /* ignore */ }
      }
    }

    child.stdout.on('data', (d) => capPush(outChunks, d));
    child.stderr.on('data', (d) => capPush(errChunks, d));

    // 派生子进程本身失败（含本宿主上的 EBUSY 类错误）：以可读文案返回，不抛。
    child.on('error', (e) => {
      finish('命令执行失败：\n' + ((e && e.message) || String(e)));
    });

    child.on('close', (code) => {
      const stdoutText = decodeOutput(Buffer.concat(outChunks));
      const stderrText = decodeOutput(Buffer.concat(errChunks));
      const detail = stderrText.trim().slice(0, 2000);
      const elapsedMs = Date.now() - t0;
      // ★ M15：重复命令计数。现场（trace task_mxip4iji_79j8l9）它把同一条
      //   `--selftest` 原样跑了 4 次（每次 30 秒上下），代码一个字没改，结果当然一样。
      //   **只提示、不拦**：改完代码后本来就要重跑，拦了会误伤正常的"改-测"循环。
      const rep = noteRepeat(cmd);
      const slow = elapsedMs >= 30000 ? `\n…(本条命令耗时 ${(elapsedMs / 1000).toFixed(1)} 秒)` : '';
      const tally = (txt) => txt + slow + (rep >= 3
        ? `\n…(同一命令你已执行 ${rep} 次。如果文件/代码没变过，结果不会变 —— 别原样重发；`
          + '要看别的部分就加管道筛（| findstr 关键词）或写日志再用「读文件」读)'
        : '');

      if (timedOut) {
        finish(tally(`错误：命令超过 ${toReadableSeconds(opts.timeout)} 秒被中断，长任务建议拆小（例如先 npm install 再 npm run build）。\n${detail || ''}`));
        return;
      }
      if (aborted) {
        finish('错误：任务已被用户停止。');
        return;
      }
      if (code !== 0) {
        finish(tally('命令执行失败：\n' + (detail || stdoutText.trim().slice(0, 2000) || ('退出码 ' + code))));
        return;
      }
      const merged = (stdoutText + (stderrText ? (stdoutText ? '\n' : '') + stderrText : '')).trim();
      const out = merged || '(命令执行成功，无输出)';
      if (out.length <= MAX_OUTPUT_CHARS) { finish(tally(out)); return; }

      // ★★ 2026-12-11【M15 · 截断必须指一条真能续读的路】
      //   原来这里只写「…(输出过长已截断)」。后果在 trace task_mxiovfjd_0s2kyo 里看得到：
      //   模型拿不到后半段，就只能**换一条命令再试一次**（加 findstr、拆目录、换 flag），
      //   每试一次整段历史重发一遍 —— 这是 token 烧穿的第二个来源，也是它"兜圈子"的表象来源。
      //   改法：把完整输出落盘，返回相对路径 + 明确说"用「读文件」读它（可 offset/limit）"。
      //   落盘用工作区内的隐藏目录，不污染用户工程；失败也只是退化成"用管道筛"的建议，不影响主流程。
      let hint;
      try {
        const dir = path.join(WORKSPACE, '.exec-logs');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'exec-' + Date.now() + '.log');
        fs.writeFileSync(file, out, 'utf-8');
        const rel = path.relative(WORKSPACE, file).replace(/\\/g, '/');
        hint = `\n…(输出共 ${out.length} 字符，上面只截了前 ${MAX_OUTPUT_CHARS}。`
          + `完整输出已存到工作区 ${rel} —— 用「读文件」读它（可传 offset/limit 分段），`
          + `或用管道直接筛关键字（如 | findstr 关键词）后重跑。**不要原样重复跑同一条命令**，结果不会变)`;
      } catch (e) {
        hint = `\n…(输出共 ${out.length} 字符，上面只截了前 ${MAX_OUTPUT_CHARS}，且完整内容落盘失败：`
          + `${(e && e.message) || String(e)}。建议给命令加管道筛出你要看的部分（如 | findstr 关键词）再跑一次)`;
      }
      finish(tally(out.slice(0, MAX_OUTPUT_CHARS) + hint));
    });
  });
}

/* ═══════════════════════════════════════════════════════════════════════════
 * SC 段：系统级危险操作拦截（2026-11 重写）
 * ═══════════════════════════════════════════════════════════════════════════
 * ★★ 这一整段为什么被重写 —— 一次**用户报的真实故障**，不是理论问题 ★★
 *
 * 用户让豆芽「装一个已经下载好的大肥鱼安装包」，模型试了四条路线：
 *     ① 静默安装 `"…\dafeiyu-pet-setup.exe" /S`
 *     ② `start "" "…\setup.exe"`
 *     ③ `powershell -Command "Start-Process -FilePath '…\setup.exe'"`
 *     ④ 查是否已装 `reg query "HKLM\…\Uninstall" /s /f "dafeiyu"`
 * 全部被同一句「错误：该命令已被拦截（涉及系统级危险操作）」挡回，用户据此得出
 * 「豆芽是不是没有装软件这个功能」的错误结论。
 *
 * 旧实现只有一行判据：
 *     const blocked = ['format','shutdown','restart','logoff','rm -rf /','del /f /s C:','rd /s /q C:'];
 *     if (blocked.some((b) => cmd.toLowerCase().includes(b))) return '…已被拦截…';
 *
 * 它有**三个**各自独立的缺陷，每一个单独都足以造成上面那种故障：
 *
 * 【缺陷① 判定的维度错了：对整条命令做子串匹配】
 *   `includes()` 分不清「命令头叫 format」和「这串文字里出现了 format 这几个字母」：
 *     · `powershell -Command "Get-Process | Format-List Name,Id"` ⇒ 命中 `format` ⇒ 被拦
 *       （**模型查"这个软件装了没"的最常用写法**，直接废）
 *     · `powershell -Command "Get-Service | Format-Table"`        ⇒ 命中 `format` ⇒ 被拦
 *     · `app-setup.exe /S /norestart`（NSIS 静默安装标配参数）    ⇒ 命中 `restart` ⇒ 被拦
 *     · `msiexec /i app.msi /qn /norestart`（MSI 静默安装标配）   ⇒ 命中 `restart` ⇒ 被拦
 *   ⇒ 命中率读数（2026-11 用一次性探针在同一个用例表上实测，脚本放在 `scripts/tmp-probe/`
 *     草稿区、不入库因此没法用 require 复活）：合法命令 **5/7 被误拦**、真正危险的 6/6 也拦住了
 *     —— 也就是说旧黑名单**既误杀又没漏放**，但误杀的代价远大于它挡下的东西。
 *   现在改成 **按解析出的「命令头 + 参数 + 目标」判定**：
 *     · `format` / `shutdown` / `restart` / `logoff` 一族 ⇒ 只有**命令头**等于它才拦；
 *       管道切开后那一段的命令头是 `format-list` / `format-table` ⇒ 合法，放行。
 *     · `/norestart`、`-NoRestart` 这类**参数**永远不构成拦截理由（它们只说明"装完别重启"）。
 *
 * 【缺陷② 命中之后什么都不说清】
 *   旧文案只有一句话，**不带命中的是哪个词**。模型和用户都无法判断该改什么，
 *   于是四条路线只会越试越偏（真正的病灶就在这里：一次拦截被浪费成了四次盲试）。
 *   现在文案里写出**解析到的实际命中项与判定依据**（哪个命令头 / 哪个开关 / 哪个目标触发），
 *   并给出「你想做的事大概率是另一条命令」的引导 —— 那正是本次故障里模型最需要的那句话。
 *   ⚠️ 首行必须仍然是 `错误：该命令已被拦截（涉及系统级危险操作）`：
 *      本仓有不变式 —— 判了失败的结果，文本自己也要能被 `isFailureResult` 认成失败，
 *      否则这次"没执行"会被记账成"完成"（`scripts/smoke/unit-failure-side-split.mjs` 钉着）。
 *
 * 【缺陷③ 把「命令名」和「命令名+危险参数+危险目标」塞进同一个列表】
 *   前四个是**命令名**（format/shutdown/restart/logoff），后三个是**组合形态**
 *   （`rm -rf /` / `del /f /s C:` / `rd /s /q C:`）。当字符串塞在一起，说明判定维度
 *   从一开始就是错的。现在分成两条各自表达清楚的规则：
 *     · 规则一「命令头即危险程序」（纯命令名匹配）
 *     · 规则二「递归/强制删除 + 目标指向盘根或系统根目录」（命令头 + 开关 + 目标三段都要命中）
 *   ⇒ `rm -rf ./dist` 这种正常清理**不拦**（它由 `src/main/riskGate.js` 那一道闸按范围判，
 *     本段只管"会把整机带走"的那一类）。
 *
 * ★ 为什么规则表是一个**可被门禁清空的数据结构**（`__systemBlockRules`）：
 *   否则无法证明「B 组读数之所以是绿的，是因为真的在判」，而不是因为判据恒 false。
 *   `scripts/smoke/unit-shellexec-blocklist.mjs` 的 C 组就靠把它清空来反控。
 */

/**
 * 危险**程序**（命令头）→ 拦截说明。
 *
 * 匹配口径：`collectCommands()` 解析出的 `head`（已去路径、去 `.exe`、转小写）。
 * 所以 `C:\Windows\System32\shutdown.exe` ⇒ `shutdown`，而 `Format-List` ⇒ `format-list`
 * （不是 `format`）—— 这正是本段要的精度。
 */
const BLOCKED_HEADS = [
  {
    head: 'format',
    why: '它会格式化整个分区/卷，那个分区上的数据会全部丢失',
    hint: '如果你只是想「格式化输出」，请用 Format-List / Format-Table（那只是 PowerShell 的显示格式，不会触发这条判定）。',
  },
  {
    head: 'format-volume',
    why: 'Format-Volume 会格式化整个卷，那个卷上的数据会全部丢失',
    hint: '如果你只是想「格式化输出」，请用 Format-List / Format-Table（那只是 PowerShell 的显示格式，不会触发这条判定）。',
  },
  {
    head: 'shutdown',
    why: '它会关机/重启这台机器，正在跑的任务与未保存的工作会一起丢掉',
    hint: '如果你想重启的是某个**服务或程序**，请用对应的命令（例如 net stop <服务名> / net start <服务名>，或 PowerShell 的 Restart-Service），那不会触发这条判定。',
  },
  {
    head: 'restart',
    why: '它会重启这台机器，正在跑的任务与未保存的工作会一起丢掉',
    hint: '同上：重启服务请用 Restart-Service，不要重启整机。',
  },
  {
    head: 'restart-computer',
    why: 'Restart-Computer 会重启这台机器，正在跑的任务与未保存的工作会一起丢掉',
    hint: '如果你想重启的是某个服务，请用 Restart-Service -Name <服务名>。',
  },
  {
    head: 'stop-computer',
    why: 'Stop-Computer 会关闭这台机器，正在跑的任务与未保存的工作会一起丢掉',
    hint: '如果你想停的是某个进程/服务，请用 Stop-Process / Stop-Service 并点名目标。',
  },
  {
    head: 'logoff',
    why: '它会注销当前登录会话，这个会话里没保存的东西会一起丢掉',
    hint: '如果你只是想关掉某个程序，请用 Stop-Process -Name <进程名>，不要注销整个会话。',
  },
];

/** 会「删东西」的命令头（Unix / cmd / PowerShell 三族都收）。 */
const DELETE_HEADS = new Set(['rm', 'del', 'erase', 'rd', 'rmdir', 'deltree', 'remove-item', 'ri']);

/**
 * 系统根目标（**精确匹配**，不做前缀匹配）。
 * ★ 为什么不做前缀：`/usr/local/lib/node_modules/x` 是正常工作目录，前缀匹配会把
 *   `rm -rf /usr/local/...` 一起拦掉 —— 而这类"清理某个具体子目录"恰恰是日常操作。
 *   这里要拦的是「目标本身就是根/系统根」那一种。
 */
const SYSTEM_ROOT_TARGETS = new Set([
  // POSIX
  '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys',
  '/var', '/opt', '/root', '/home', '/System', '/Library', '/Applications',
  // Windows（normalize 后是小写、分隔符统一成反斜杠）
  'c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\users',
  '%systemroot%', '%systemdrive%', '%windir%', '$env:systemroot', '$env:systemdrive',
]);

/**
 * 纯函数：这个目标词是不是「盘根 / 系统根目录」。
 *
 * 认这些形态（去引号后比较）：
 *   · 盘根：`C:` / `C:\` / `C:/` / `C:\*` / `C:*`
 *   · POSIX 根：`/` / `//` / `/*`
 *   · 系统根目录名：见 `SYSTEM_ROOT_TARGETS`（精确匹配）
 *
 * @param {string} tok 解析出的目标词
 * @returns {boolean}
 */
function isRootOrSystemTarget(tok) {
  let s = String(tok == null ? '' : tok).trim();
  s = s.replace(/^["']+/, '').replace(/["']+$/, '');
  if (!s) return false;
  const low = s.toLowerCase();
  // POSIX 根：全是分隔符，或分隔符后跟通配（`/` `//` `/*`）
  if (/^\/+$/.test(low)) return true;
  if (/^\/+\*+$/.test(low)) return true;
  // Windows 盘根：`C:` / `C:\` / `C:/` / `C:\*`
  if (/^[a-z]:$/.test(low)) return true;
  if (/^[a-z]:[\\/]+$/.test(low)) return true;
  if (/^[a-z]:[\\/]*\*+$/.test(low)) return true;
  // 系统根目录（去掉尾部分隔符后精确匹配）
  const key = low.replace(/[\\/]+$/, '');
  if (!key) return false;
  return SYSTEM_ROOT_TARGETS.has(key) || SYSTEM_ROOT_TARGETS.has(key.replace(/\//g, '\\'));
}

/**
 * 规则一：命令头就是危险程序。
 * @param {string} cmd 命令原文
 * @returns {{hit:string, basis:string, hint:string}|null}
 */
function matchBlockedHead(cmd) {
  for (const c of collectCommands(cmd, 0)) {
    for (const rule of BLOCKED_HEADS) {
      if (c.head !== rule.head) continue;
      return {
        hit: c.head,
        basis: '这一段的命令头就是 ' + c.head + '，而不是参数或输出里出现的字样；' + rule.why,
        hint: rule.hint,
      };
    }
  }
  return null;
}

/**
 * 规则二：递归/强制删除 + 目标指向盘根或系统根目录。
 *
 * 三段**都要**命中才拦（这是本规则存在的全部意义：单看命令名 `rm` / `del` 是日常命令）：
 *   ① 命令头属于 `DELETE_HEADS`
 *   ② 带递归开关（Unix `-r/-R/-rf`、PowerShell `-Recurse`、cmd `/s`）
 *   ③ 目标里有一个是盘根/系统根（`isRootOrSystemTarget`）
 *
 * @param {string} cmd 命令原文
 * @returns {{hit:string, basis:string, hint:string}|null}
 */
function matchRootRecursiveDelete(cmd) {
  for (const c of collectCommands(cmd, 0)) {
    if (!DELETE_HEADS.has(c.head)) continue;
    const args = c.args || [];
    const dash = splitDashFlags(args);
    const win = splitWinFlags(args);
    const recursive = hasRecursiveFlag(dash.flags)
      || args.some((a) => /^-re(curse|s)$/i.test(a))     // -Recurse / -Recurse 的缩写 -Res
      || win.flags.indexOf('/s') >= 0;                    // cmd 风格 del /s、rd /s
    if (!recursive) continue;
    // 目标 = 既不是 `-开关`、也不是 `/开关` 的那些词（`splitWinFlags` 已把 `/x` 挑走）
    const targets = win.rest.filter((t) => t !== '--' && String(t).charAt(0) !== '-');
    for (const t of targets) {
      if (!isRootOrSystemTarget(t)) continue;
      const switchText = dash.flags.concat(win.flags).join(' ');
      return {
        hit: (c.tokens || []).join(' '),
        basis: '命令头是 ' + c.head + '，带了递归开关 ' + switchText
          + '，而目标是 ' + t + '（盘根/系统根目录）—— 递归强删会把这台机器上的一切一起删掉',
        hint: '如果只是要删某个具体的误装目录，请把目标写到那一个子路径（例如 D:\\soft\\xxx），不要指向盘根。',
      };
    }
  }
  return null;
}

/**
 * 规则表（**顺序 = 优先级**）。
 * ★ 这是一个可被门禁清空的数据结构，不是写死在 if-else 里：门禁的清空臂靠它证明
 *   「B 组的绿真的来自判定」。字段：
 *   `{ id, why, match(cmd) -> null | {hit, basis, hint} }`
 */
const __systemBlockRules = [
  { id: 'blocked-program-head', why: '命令头就是危险程序（format / shutdown / 关机重启注销一族）', match: matchBlockedHead },
  { id: 'root-recursive-delete', why: '递归强删 + 目标指向盘根/系统根目录', match: matchRootRecursiveDelete },
];

/**
 * 组装拦截文案。
 *
 * ★ 首行**必须**是 `错误：该命令已被拦截（涉及系统级危险操作）`：本仓不变式 ——
 *   判了失败的结果，文本自己也要能被 `isFailureResult` 认成失败；有测试/文档引用这句话。
 * ★ 第二行必须写出**解析到的实际命中项与判定依据**：模型据此才知道"该改哪一处"，
 *   而不是像本次故障那样把四条路线挨个重试一遍。
 *
 * @param {{hit:string, basis:string, hint:string}} v 命中详情
 * @returns {string}
 */
function buildBlockedMessage(v) {
  const lines = [
    '错误：该命令已被拦截（涉及系统级危险操作）',
    '命中项：' + v.hit + '（' + v.basis + '）',
  ];
  if (v.hint) lines.push(v.hint);
  lines.push('这条判定只看**命令头 / 开关 / 目标**，不会因为命令里出现某个词就拦 —— 换一种更精确的写法通常就能做成你想做的事。');
  return lines.join('\n');
}

/**
 * 判定一条命令是否属于「系统级危险操作」（**纯函数**，不派生任何进程）。
 * @param {string} cmd 命令原文
 * @returns {{ruleId:string, hit:string, basis:string, hint:string, message:string}|null}
 */
function classifySystemBlock(cmd) {
  const text = String(cmd == null ? '' : cmd);
  if (!text.trim()) return null;
  for (const rule of __systemBlockRules) {
    let hit = null;
    try {
      hit = rule.match(text);
    } catch (e) {
      // 判据自己出错时**不放行**也不抛：保守方向取"拦下并说清"，交给人看。
      hit = { hit: '(判据异常)', basis: '拦截判据自身出错：' + ((e && e.message) || String(e)), hint: '请把这条命令报给开发者。' };
    }
    if (!hit) continue;
    return {
      ruleId: rule.id,
      hit: hit.hit,
      basis: hit.basis,
      hint: hit.hint || '',
      message: buildBlockedMessage(hit),
    };
  }
  return null;
}

/**
 * 无人值守环境里的「等人按键」命令拦截。
 *
 * ★ 2026-12-11【M15】现场（trace task_mxip4iji_79j8l9）：
 *   它执行 `godot --headless --quit-after 3 --path . 2>&1 | more`，**卡了 242 秒**。
 *   原因：`more` 是分页器，输出一屏就停下等空格/回车键。但它接在管道里、又没有终端，
 *   既不前进也不退出，只能等到外层超时。它拿不到任何输出，接着又原样重试了 4 次
 *   `--selftest`（每次都 30 秒上下），把一轮任务拖成 7 分钟、287 个事件。
 *   这不是模型的错 —— 它是按"人怎么看输出"的习惯写的。工具必须替它挡住这种写法，
 *   并**直接给出可行的替代**，否则它会以为"输出就是没有"，继续瞎试。
 *
 * 判据只认「单独出现的分页/暂停命令」，不做整串子串匹配（避免误伤 `echo more` 这类）。
 * @returns {{message:string}|null}
 */
const INTERACTIVE_CMDS = ['more', 'less', 'pause', 'choice', 'more.com'];
function classifyInteractiveBlock(cmd) {
  const s = String(cmd || '');
  if (!s) return null;
  // 按管道/分号/&& 切段，只看每段的命令头
  const segs = s.split(/\|\||&&|;|\|/).map((x) => x.trim()).filter(Boolean);
  for (const seg of segs) {
    const head = seg.replace(/^["']|["']$/g, '').split(/\s+/)[0].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    if (INTERACTIVE_CMDS.includes(head)) {
      return {
        message: `错误：命令里的 "${head}" 是等人按键的分页/暂停命令，在无人值守环境会一直卡住（上次实测卡了 242 秒，最后什么也没拿到），已拒绝执行。\n`
          + '改成下面任一种，效果一样而且能拿到全部输出：\n'
          + '· 直接去掉它：`<你的命令>`（输出长了会自动截断，并告诉你完整日志存在哪个文件）\n'
          + '· 只要关键几行：`<你的命令> | findstr 关键词`\n'
          + '· 要全量慢慢看：`<你的命令> > out.log 2>&1`，再用「读文件」读 out.log（可 offset/limit 分段）\n'
          + '· 命令本身要跑很久：调大 timeout_ms，别用分页器\n'
          + '**不要原样重发同一条带分页器的命令**，重发也是同样的结果。',
      };
    }
  }
  return null;
}

/**
 * 「powershell 套引号」命令拦截：`powershell -Command "… { 反斜杠引号 $i … }"` 这类写法必然失败。
 *
 * ★ 2026-12-11【M18】现场（trace task_mxiq7xve_g60nwq，复用现成工程改一个参数）：
 *   它想精确看 main.gd 第 826-845 行，写了
 *     powershell -NoProfile -Command "Get-Content main.gd | Select-Object -Skip 825 -First 25 |
 *       ForEach-Object -Begin {$i=826} -Process { 反斜杠引号 $i| $_ 反斜杠引号 ; $i++ }"
 *   —— 内层用「反斜杠 + 双引号」转义，整个串同时被 JS 字符串、cmd.exe、PowerShell 三层解析，
 *   到 cmd 这一层就当路径截断了，于是报 `命令执行失败：系统找不到指定的路径。`
 *   （**和真实原因毫无关系** —— 我在本机用同一条命令复现过：同样的报错，换 node -e 就好）。
 *   它在同一处重试了 2 次，两次都"失败"；这 2 次恰好凑满了「4 轮内 ≥2 次失败/被拦 + 零写入」
 *   ⇒ 被判成「根本写不进去」强制收尾，任务就此半途而废（见 file-read 的 M18 段）。
 *
 * 判据（窄）：某个段头是 powershell/pwsh，且正文里出现「反斜杠 + 双引号」。
 *   已有的分页器拦截用的是同一种思路：**只挡确定会失败/卡死的写法，并当场给出能成的替代**。
 * @returns {{message:string}|null}
 */
function classifyOverEscape(cmd) {
  const s = String(cmd || '');
  if (!s) return null;
  const BSQ = String.fromCharCode(92) + '"';
  if (s.indexOf(BSQ) === -1) return null;
  const segs = s.split(/\|\||&&|;|\|/).map((x) => x.trim()).filter(Boolean);
  const isPs = segs.some((seg) => {
    const head = seg.replace(/^["']|["']$/g, '').split(/\s+/)[0].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    return head === 'powershell' || head === 'pwsh';
  });
  if (!isPs) return null;
  return {
    message: '错误：这条命令在 powershell -Command 里又套了转义引号（' + BSQ + '），'
      + '要过 JS / cmd / PowerShell 三层解析，到 cmd 这层就当路径截断了。'
      + '所以你只会看到「系统找不到指定的路径」—— 和真实原因无关，原样重发结果不会变（本机已实测 2 次）。\n'
      + '挑一种改写，都是一次就能成的：\n'
      + '· 只是要看某几行：直接用「读文件」技能，传 offset / limit（offset 从 1 开始，例如 offset=826 limit=20）\n'
      + '· 要在文件里替换某处：写好一个 .py 脚本，再 `python 脚本.py` 跑它（比在命令行里拼引号稳得多）\n'
      + '· 一定要用 node 处理文本：整串只用外层一对双引号，内层一律用单引号（本机实测可用）\n'
      + '**不要再写 powershell -Command 里套转义引号的命令。**',
  };
}

async function run(params, ctx) {
  if (!params.command) return '错误：请提供要执行的命令';
  const cmd = String(params.command).trim();
  // 安全拦截：系统级危险操作（判据见上方 SC 段；**按命令头/开关/目标判，不做整串子串匹配**）
  const blocked = classifySystemBlock(cmd);
  if (blocked) return blocked.message;
  // 无人值守环境里会卡住的交互命令（分页器/暂停）：先挡掉并给出替代写法
  const interactive = classifyInteractiveBlock(cmd);
  if (interactive) return interactive.message;
  // 引号被双重转义（powershell 套引号）：这种写法必然失败，直接给可行替代，别让它原地重试
  const overEscaped = classifyOverEscape(cmd);
  if (overEscaped) return overEscaped.message;
  const opts = buildExecOptions(params);
  return spawnCollect(cmd, opts, ctx);
}

module.exports = {
  run,
  resolveTimeoutMs,
  buildExecOptions,
  buildChildEnv,   // 导出供门禁直接断言「PATH 是否指向真源解析出的那个 python」
  decodeOutput,
  killTree,
  spawnCollect,
  // 系统级拦截判据（导出供 `scripts/smoke/unit-shellexec-blocklist.mjs` 直接断言 + 反控）。
  // `__systemBlockRules` 是**可变**的规则表：清空它 ⇒ 所有本该拦的命令必须全部放行，
  // 这是"B 组的绿不是恒真"的证明手段。
  classifySystemBlock,
  buildBlockedMessage,
  classifyInteractiveBlock,
  isRootOrSystemTarget,
  __systemBlockRules,
  BLOCKED_HEADS,
  DELETE_HEADS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
};
