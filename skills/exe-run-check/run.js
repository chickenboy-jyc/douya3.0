'use strict';
/**
 * exe-run-check · 启动 exe / 游戏，读窗口标题，然后关掉
 *
 * ── 为什么需要这个技能（现场，不是设想）
 * trace task_mxmmnjua_gwp4kh（2026-12-14 run14）：
 *   用户原话「重新导出成 exe，把 dist 里那个 exe 有多大报给我，**并实际启动它一次**，告诉我窗口标题是什么」。
 *   模型 T0~T15 改完 main.gd、`--export-release` 成功、exe 109,102,120 B 就在 dist 里；
 *   然后 T16~T37 **22 轮**全在写 check_pack.py / check_pck.py / check_pck2..5.py 去解析
 *   Godot 的 GDPC 包头，反复拿 `file_count=0`，**一次都没启动那个 exe**，
 *   收尾自己写「窗口标题没拿到 —— 用户原话明确要的一条，目前完全没有读数」。
 * 为什么它绕路：53 个技能里没有任何一条能「启动 exe 并读窗口标题」。
 *   `desktop-verify` 只服务 Electron（走 CDP），原生 Godot exe 没有 CDP 端口；
 *   `shell-exec` 里虽然有一句提示（run.js:284「用 Get-Process 查 MainWindowTitle」），
 *   但那句只在**命令超时**的文案里 —— 模型没超时，就永远看不到。
 *   ⇒ 这是能力缺口，不是提示缺口。加提示 = 加口诀，用户已经骂过很多轮了。
 *
 * ── 实现要点（每条都是踩过的坑）
 *   1. 不用 `Start-Process explorer.exe` 那套：我们自己会在几秒内杀掉它，不需要脱离任务树。
 *   2. 必须**非阻塞**：前台等一个游戏窗口 = shell 永久挂住（shell-exec 那个工具卡死 7 分钟就是这么来的）。
 *      所以整段 PowerShell 一次 spawn 完、自己轮询、自己 kill、自己退。
 *   3. 用 `-EncodedCommand`（UTF-16LE base64）传脚本：中文路径 + 多层引号转义是本机反复出错的点，
 *      base64 一次过，没有任何一层能把它拆坏。
 *   4. 读的是 `MainWindowTitle` / `MainWindowHandle`：本沙箱禁 `Add-Type`（不能内联 C# 编译），
 *      所以不能上 EnumWindows；`Get-Process` 这两个字段等效且够用。
 *   5. 窗口标题读不到时**不许判 pass**。判 pass 需要 alive + 标题非空（+ expectTitle 命中）三条同时成立。
 *   6. 输出一条 DOUYA_RUNTIME_ACCEPTANCE={...}，字段名刻意与 runtimeEvidence.shellRecords 的
 *      真实兼容集对齐（verdict / launched / pid / window_title / responding / assertions / artifactPaths），
 *      这样账本里能直接落一条 pass，而不是靠模型自己在收尾里说「我启动了」。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MARKER = 'DOUYA_RUNTIME_ACCEPTANCE=';

function normExe(p, ctx) {
  const raw = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) return '';
  if (path.isAbsolute(raw)) return raw;
  const base = (ctx && (ctx.cwd || ctx.workspace)) || process.cwd();
  return path.resolve(base, raw);
}

function psQuote(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
}

/** PowerShell 脚本：启动 → 轮询窗口 → 读数 → 关掉。全部在一个进程里完成。 */
function buildPs(exe, waitMs, baseName, keepOpen, args) {
  const argLine = args ? psQuote(args) : "''";
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$exe = ' + psQuote(exe),
    '$waitMs = ' + Number(waitMs),
    '$keep = ' + (keepOpen ? '$true' : '$false'),
    '$argline = ' + argLine,
    '$startedAt = Get-Date',
    '$p = $null',
    'try {',
    "  if ($argline -ne '') { $p = Start-Process -FilePath $exe -ArgumentList $argline -PassThru -ErrorAction Stop }",
    '  else { $p = Start-Process -FilePath $exe -PassThru -ErrorAction Stop }',
    '} catch {',
    "  $m = ([string]$_.Exception.Message) -replace '\"',''",
    "  Write-Output ('{\"error\":\"start-failed: ' + $m + '\"}')",
    '  exit 2',
    '}',
    'if ($null -eq $p) { Write-Output (\'{"error":"start-failed: no process object"}\'); exit 2 }',
    '$pid0 = $p.Id',
    '$title = ""',
    '$alive = $false',
    '$responding = $false',
    '$sawHandle = $false',
    '$deadline = (Get-Date).AddMilliseconds($waitMs)',
    'while ((Get-Date) -lt $deadline) {',
    '  Start-Sleep -Milliseconds 300',
    '  $q = Get-Process -Id $pid0 -ErrorAction SilentlyContinue',
    '  if ($null -eq $q) { $alive = $false; break }',
    '  $alive = $true',
    '  try { $q.Refresh() } catch {}',
    '  try { if ($q.MainWindowHandle -ne 0) { $sawHandle = $true } } catch {}',
    '  $t = ""',
    '  try { $t = [string]$q.MainWindowTitle } catch {}',
    '  if (-not [string]::IsNullOrWhiteSpace($t)) { $title = $t.Trim(); $responding = [bool]$q.Responding; break }',
    '}',
    "if ([string]::IsNullOrWhiteSpace($title) -and -not [string]::IsNullOrWhiteSpace('" + baseName.replace(/'/g, "''") + "')) {",
    '  $byName = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and -not [string]::IsNullOrWhiteSpace($_.MainWindowTitle) -and $_.ProcessName -like (' + psQuote(baseName + '*') + ') } | Select-Object -First 1',
    '  if ($null -ne $byName) {',
    '    $title = ([string]$byName.MainWindowTitle).Trim()',
    '    $responding = [bool]$byName.Responding',
    '    $alive = $true',
    '    $pid0 = $byName.Id',
    '  }',
    '}',
    '$bytes = 0',
    'try { $bytes = (Get-Item -LiteralPath $exe).Length } catch {}',
    '$obj = [ordered]@{ pid = $pid0; alive = $alive; responding = $responding; windowTitle = $title; sawHandle = $sawHandle; bytes = $bytes; exe = $exe }',
    '$obj | ConvertTo-Json -Compress',
    'if ($keep) { exit 0 }',
    'try { Stop-Process -Id $pid0 -Force -ErrorAction SilentlyContinue } catch {}',
    'if (-not [string]::IsNullOrWhiteSpace(' + psQuote(baseName) + ')) {',
    '  try {',
    '    Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like (' + psQuote(baseName + '*') + ') } | ForEach-Object {',
    '      $st = $null',
    '      try { $st = $_.StartTime } catch {}',
    '      if ($null -ne $st -and $st -ge $startedAt) { try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch {} }',
    '    }',
    '  } catch {}',
    '}',
    'exit 0',
  ].join('\r\n');
}

function runPs(script, timeoutMs) {
  return new Promise((resolve) => {
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let done = false;
    const finish = (why) => {
      if (done) return;
      done = true;
      try { child.kill(); } catch { /* 已退 */ }
      resolve({ out, err, why });
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', () => { clearTimeout(timer); finish(''); });
    child.on('error', (e) => { err += String(e && e.message || e); clearTimeout(timer); finish('error'); });
  });
}

function parseJsonLine(out) {
  const lines = String(out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const s = lines[i];
    if (!s.startsWith('{')) continue;
    try { return JSON.parse(s); } catch { /* 继续往前找 */ }
  }
  return null;
}

async function run(params) {
  const p = params || {};
  const ctx = arguments[1] || {};
  const exe = normExe(p.exePath || p.path || p.exe, ctx);
  if (!exe) return '错误：请提供要启动的 exe 路径（参数 exePath）。';

  let bytes = 0;
  try {
    const st = fs.statSync(exe);
    if (st.isDirectory()) return '错误：' + exe + ' 是目录，不是可执行文件。';
    bytes = st.size;
  } catch (e) {
    return '错误：找不到可执行文件 ' + exe + '（' + (e && e.message) + '）。先确认导出真的落盘了，不要假设。';
  }

  const waitMs = Math.max(3000, Math.min(120000, Number(p.waitMs) || 20000));
  const keepOpen = p.keepOpen === true || p.keepOpen === 'true';
  const expectTitle = String(p.expectTitle || '').trim();
  const baseName = path.basename(exe, path.extname(exe));
  const startedAt = Date.now();

  const script = buildPs(exe, waitMs, baseName, keepOpen, String(p.args || '').trim());
  const r = await runPs(script, waitMs + 30000);
  const elapsed = Date.now() - startedAt;
  const j = parseJsonLine(r.out);

  if (!j) {
    return [
      '错误：启动过程没有返回可解析读数（' + (r.why || 'no-json') + '）。',
      '已等待 ' + Math.round(elapsed / 1000) + ' 秒。',
      r.err ? 'PowerShell 报错：\n' + r.err.slice(0, 1200) : '',
      '这不是"程序没起来"，是这条检测本身没跑通 —— 不要据此宣布程序坏了。',
    ].filter(Boolean).join('\n');
  }

  const title = String(j.windowTitle || '').trim();
  const alive = j.alive === true;
  const responding = j.responding === true;
  const titleOk = title.length > 0;
  const expectOk = expectTitle ? title.toLowerCase().includes(expectTitle.toLowerCase()) : true;
  const pass = alive && titleOk && expectOk;

  const assertions = [
    // ★ 名字里不许写"after 15s"这种上限值：真读数可能是 2 秒就读到了（本机实测 2.0s），
    //   写上限值会让这条断言自己变成一句不实陈述 —— 断言名也是证据的一部分。
    { name: 'process_alive_when_read', pass: alive },
    { name: 'window_title_nonempty', pass: titleOk, title },
  ];
  if (expectTitle) assertions.push({ name: 'window_title_contains_expect', pass: expectOk, expect: expectTitle, title });

  const verdict = pass ? 'pass' : 'fail';
  const reason = pass
    ? 'exe 已启动，窗口标题读到「' + title + '」，进程在跑' + (responding ? '且有响应' : '') + '；读数来自操作系统，不是自述'
    : (!alive ? '进程在 ' + Math.round(waitMs / 1000) + ' 秒内退出或根本没起来（没有窗口可读）'
      : (!titleOk ? '进程还在，但 ' + Math.round(waitMs / 1000) + ' 秒内没有任何非空窗口标题（可能只起了后台进程、窗口没画出来）'
        : '窗口标题「' + title + '」不含期望文字「' + expectTitle + '」'));

  const marker = {
    kind: 'exe',
    verdict,
    launched: alive,
    pid: Number(j.pid) || null,
    process_alive: alive,
    responding,
    window_title: title,
    exe_path: exe,
    artifactPaths: [exe],
    bytes,
    assertions,
    checks_passed: assertions.filter((a) => a.pass).length,
    checks_total: assertions.length,
    wait_ms: waitMs,
    closed_after_read: !keepOpen,
    reason,
  };

  const lines = [
    '启动验收读数（全部来自操作系统，非自述）：',
    '· 文件：' + exe,
    '· 大小：' + bytes.toLocaleString('en-US') + ' 字节（' + (bytes / 1048576).toFixed(1) + ' MB）',
    '· PID：' + (j.pid || '?') + '　存活：' + (alive ? '是' : '否') + '　有响应：' + (responding ? '是' : '否'),
    '· 窗口标题：' + (titleOk ? '「' + title + '」' : '（没读到）'),
    '· 等待：' + (elapsed / 1000).toFixed(1) + ' 秒（上限 ' + Math.round(waitMs / 1000) + ' 秒）' + (keepOpen ? '，程序保留未关' : '，已关闭'),
    '· 结论：' + (verdict === 'pass' ? 'PASS' : 'FAIL') + ' —— ' + reason,
    'PID=' + (j.pid || '?') + ' | ALIVE=' + (alive ? 'True' : 'False') + ' | TITLE=' + (title || ''),
    MARKER + JSON.stringify(marker),
  ];
  return lines.join('\n');
}

module.exports = { run };
