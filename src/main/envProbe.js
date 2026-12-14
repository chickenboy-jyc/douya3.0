'use strict';

/**
 * envProbe —— 本机环境侦察（M13）
 *
 * 为什么需要这个模块：
 *   实测事故 task_mxifut0f：用户要「用 Godot 做能双击打开的游戏」，乙写了 38 轮代码，
 *   反复说「本机没有可用的写文件/执行命令通道」，而 Godot 就装在
 *   `C:\Users\...\Downloads\godot47\Godot_v4.7-stable_win64.exe`。
 *   契约里明明写着「动手前先探环境」——但那只是**一句提示词，没有执行点**，
 *   模型可以整段忽略。同类结构性 bug 的共性：判定结果只写进文本，没有落到代码。
 *
 * 三个此前完全不存在的能力，全部在这里用真实读数实现：
 *   ① 探本机：PATH（where/which）+ 常见安装目录扫盘（Godot 这类绿色版从不进 PATH）
 *   ② 探网络：github / npm / pypi / Godot asset-library 可达性 —— 决定「能不能下载补齐」
 *   ③ 给补齐方案：缺什么 → 用什么命令装 → 装不上就换路，且换路必须声明降级了什么
 *
 * 设计约束：
 *   · 绝不阻塞：异步、单项超时、总超时兜底；任何异常都降级成「未探到」，不抛。
 *   · 绝不慢：一次任务只跑一次，结果进程内缓存 90 秒。
 *   · 只探跟当前任务有关的：用户做游戏才探 godot/unity，做表格只探 python/excel 库。
 */

const { exec } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const CACHE_MS = 90 * 1000;
const ITEM_TIMEOUT = 3500;
const TOTAL_TIMEOUT = 11000;

let _cache = null;      // { at, sig, data }
let _inflight = null;

// ─────────────────────────────── 基础工具 ───────────────────────────────

function run(cmd, timeout) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = exec(cmd, {
        timeout: timeout || ITEM_TIMEOUT,
        windowsHide: true,
        maxBuffer: 512 * 1024,
        encoding: 'utf8',
      }, (err, stdout, stderr) => {
        const out = String(stdout || '') + String(stderr || '');
        finish({ ok: !err, code: err && typeof err.code === 'number' ? err.code : (err ? -1 : 0), out: out.trim() });
      });
    } catch (e) {
      finish({ ok: false, code: -1, out: String(e && e.message || e) });
      return;
    }
    // 双保险：exec 的 timeout 对某些挂住的子进程不一定生效
    setTimeout(() => {
      if (!done) {
        try { child.kill(); } catch { /* ignore */ }
        finish({ ok: false, code: -2, out: 'TIMEOUT' });
      }
    }, (timeout || ITEM_TIMEOUT) + 400);
  });
}

function firstLine(s, max) {
  const t = String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || '';
  return t.slice(0, max || 90);
}

// ─────────────────────────────── 扫盘 ───────────────────────────────

/**
 * 绿色版/便携版程序从不写进 PATH（实测 Godot 就在 Downloads/godot47/）。
 * 只扫一层、命中名字才下钻一层 —— 全程不递归全盘，几十毫秒量级。
 */
function scanDirs() {
  const home = os.homedir();
  const la = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const list = [
    path.join(home, 'Downloads'),
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
    path.join(la, 'Programs'),
    path.join(la, 'Microsoft', 'WinGet', 'Packages'),
    path.join(home, 'scoop', 'apps'),
    path.join(home, 'AppData', 'Local', 'Programs'),
    pf,
    pf86,
  ];
  if (!IS_WIN) {
    list.length = 0;
    list.push(path.join(home, 'Applications'), '/Applications', path.join(home, 'Downloads'), '/opt', '/usr/local/bin');
  }
  return list.filter((d) => {
    try { return fs.statSync(d).isDirectory(); } catch { return false; }
  });
}

/** 在候选目录里找文件名匹配 re 的可执行文件（最多下钻一层子目录）。 */
function findInDirs(re, maxDepth) {
  const depthLimit = maxDepth == null ? 2 : maxDepth;
  const hits = [];
  const walk = (dir, depth) => {
    if (hits.length >= 6 || depth > depthLimit) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (hits.length >= 6) return;
      const full = path.join(dir, e.name);
      if (e.isFile()) {
        if (!re.test(e.name)) continue;
        if (IS_WIN && !/\.(exe|bat|cmd)$/i.test(e.name)) continue;
        hits.push(full);
      } else if (e.isDirectory()) {
        // 只在「目录名本身像目标」或层数还浅时下钻；避免把 Program Files 全走一遍
        if (re.test(e.name) || depth < depthLimit) walk(full, depth + 1);
      }
    }
  };
  // 深目录限制：Program Files 这种大目录只下钻一层
  for (const d of scanDirs()) {
    const shallow = /Program Files|WinGet|scoop/i.test(d);
    walk(d, shallow ? 1 : 1);
  }
  return hits;
}

// ─────────────────────────────── 工具清单 ───────────────────────────────

/** 基线：任何造物任务都可能有用的东西。 */
const BASE_TOOLS = [
  { id: 'node', bin: 'node', ver: ['--version'], label: 'Node.js' },
  { id: 'npm', bin: 'npm', ver: ['--version'], label: 'npm' },
  { id: 'python', bin: 'python', ver: ['--version'], label: 'Python', altBins: ['python3', 'py'] },
  { id: 'git', bin: 'git', ver: ['--version'], label: 'Git' },
];

/** 关键词触发的专项工具。re 命中用户原话才探，避免无谓开销。 */
const KEYED_TOOLS = [
  {
    re: /(godot|游戏|3d|跳跃|贪吃蛇|射击|跑酷|像素|闯关|game)/i,
    tools: [
      { id: 'godot', bin: 'godot', ver: ['--headless', '--version'], label: 'Godot',
        altBins: ['godot4', 'Godot_v4'], scan: /^godot.*\.exe$/i,
        install: 'winget install --id GodotEngine.GodotEngine --accept-source-agreements --accept-package-agreements',
        portable: 'https://github.com/godotengine/godot/releases/latest （下载 win64 便携版 zip，解压即用，不需要管理员）',
        assetLib: 'https://godotengine.org/asset-library/api/asset' },
    ],
  },
  {
    re: /(exe|安装包|桌面|桌宠|客户端|打包|双击)/i,
    tools: [
      { id: 'electron', bin: 'electron', ver: ['--version'], label: 'Electron',
        install: 'npm i -D electron electron-builder（项目内本地安装即可）' },
    ],
  },
  {
    re: /(视频|音频|剪辑|转码|ffmpeg|mp4|gif)/i,
    tools: [
      { id: 'ffmpeg', bin: 'ffmpeg', ver: ['-version'], label: 'FFmpeg',
        install: 'winget install --id Gyan.FFmpeg --accept-source-agreements --accept-package-agreements' },
    ],
  },
  {
    re: /(ppt|pptx|幻灯片|演示|excel|xlsx|表格|word|docx|文档|报告)/i,
    tools: [
      { id: 'python-pptx', bin: null, py: 'pptx', label: 'python-pptx',
        install: 'pip install python-pptx' },
      { id: 'openpyxl', bin: null, py: 'openpyxl', label: 'openpyxl',
        install: 'pip install openpyxl' },
      { id: 'python-docx', bin: null, py: 'docx', label: 'python-docx',
        install: 'pip install python-docx' },
    ],
  },
];

// ─────────────────────────────── 探测主体 ───────────────────────────────

async function probeOne(t) {
  const rec = { id: t.id, label: t.label || t.id, found: false, version: '', path: '', via: '' };
  const bins = [t.bin].concat(t.altBins || []).filter(Boolean);

  // ① PATH
  for (const b of bins) {
    const which = IS_WIN ? `where ${b}` : `command -v ${b}`;
    const r = await run(which, 2500);
    if (r.ok && r.out) {
      const p = firstLine(r.out, 260);
      if (p && !/无法找到|not found|Could not find/i.test(p)) {
        rec.found = true;
        rec.path = p;
        rec.via = 'PATH';
        break;
      }
    }
  }

  // ② 扫盘（PATH 里没有才扫 —— 绿色版/便携版全靠这一步）
  if (!rec.found && t.scan) {
    const hits = findInDirs(t.scan, 2);
    if (hits.length) {
      rec.found = true;
      // 优先选不带 _console 的 GUI 版（console 版会弹黑框）
      const pick = hits.find((h) => !/_console/i.test(h)) || hits[0];
      rec.path = pick;
      rec.via = 'scan';
    }
  }

  // ③ 版本
  if (rec.found && t.ver && rec.path) {
    const exe = /\.exe$/i.test(rec.path) && !/\s/.test(rec.path) ? rec.path : JSON.stringify(rec.path);
    const cmd = t.id === 'godot' || rec.via === 'scan'
      ? `${exe} ${t.ver.join(' ')}`
      : `${t.bin || rec.path} ${t.ver.join(' ')}`;
    const r = await run(cmd, 3000);
    const line = firstLine(r.out, 60);
    if (line && !/TIMEOUT/.test(line)) rec.version = line;
  }

  // ④ Python 模块（不是命令，是包）
  if (!rec.found && t.py) {
    const r = await run(`python -c "import ${t.py}; print(getattr(${t.py},'__version__','ok'))"`, 3500);
    if (r.ok && r.out && !/Traceback|ModuleNotFound/i.test(r.out)) {
      rec.found = true;
      rec.via = 'python-module';
      rec.version = firstLine(r.out, 40);
    }
  }

  return rec;
}

/** 网络可达性：只发极小的 HEAD/GET，绝不下载。 */
async function probeNet(needGitHub) {
  const targets = [
    { id: 'github-api', url: 'https://api.github.com/rate_limit', label: 'GitHub API' },
    { id: 'npm', url: 'https://registry.npmjs.org/-/ping', label: 'npm registry' },
  ];
  if (needGitHub) {
    targets.push({ id: 'godot-assets', url: 'https://godotengine.org/asset-library/api/asset?max_results=1', label: 'Godot 插件库' });
  }
  const out = {};
  await Promise.all(targets.map(async (t) => {
    const cmd = IS_WIN
      ? `curl -s -o NUL -w "%{http_code}" --max-time 5 "${t.url}"`
      : `curl -s -o /dev/null -w "%{http_code}" --max-time 5 "${t.url}"`;
    const r = await run(cmd, 6500);
    const code = (r.out || '').match(/\b(\d{3})\b/);
    out[t.id] = { label: t.label, ok: !!(code && Number(code[1]) > 0 && Number(code[1]) < 500), code: code ? Number(code[1]) : 0 };
  }));
  return out;
}

/**
 * 主入口：探一次本机环境。
 * @param {string} userText 用户原话（决定探哪些专项工具）
 * @param {{force?:boolean}} opts
 * @returns {Promise<object>} 结构化读数
 */
async function probe(userText, opts) {
  const o = opts || {};
  const text = String(userText || '');
  const keyed = KEYED_TOOLS.filter((k) => k.re.test(text)).flatMap((k) => k.tools);
  const sig = keyed.map((t) => t.id).join(',');
  const now = Date.now();
  if (!o.force && _cache && _cache.sig === sig && now - _cache.at < CACHE_MS) return _cache.data;
  if (_inflight && _inflight.sig === sig) return _inflight.p;

  const p = (async () => {
    const started = Date.now();
    const base = BASE_TOOLS;
    const all = base.concat(keyed);
    const items = [];
    await Promise.all(all.map(async (t) => { items.push(await probeOne(t)); }));

    const needGitHub = /(godot|游戏|3d|插件|plugin|asset)/i.test(text);
    const net = await probeNet(needGitHub);
    const byId = {};
    for (const it of items) byId[it.id] = it;

    const missing = items.filter((x) => !x.found).map((x) => x.id);
    const spec = {};
    for (const t of keyed) {
      spec[t.id] = { install: t.install || '', portable: t.portable || '', assetLib: t.assetLib || '' };
    }

    const data = {
      ok: true,
      at: new Date().toISOString(),
      elapsedMs: Date.now() - started,
      os: process.platform,
      cwd: process.cwd(),
      home: os.homedir(),
      items,
      byId,
      missing,
      specs: spec,
      net,
      keyedIds: keyed.map((t) => t.id),
    };
    _cache = { at: Date.now(), sig, data };
    return data;
  })();

  _inflight = { sig, p };
  try {
    const r = await Promise.race([
      p,
      new Promise((res) => setTimeout(() => res(null), TOTAL_TIMEOUT)),
    ]);
    if (r) return r;
    // 总超时：给一份「什么都没探到」的降级交代，不让调用方干等
    return { ok: false, at: new Date().toISOString(), timeout: true, items: [], byId: {}, missing: [], specs: {}, net: {} };
  } finally {
    _inflight = null;
  }
}

// ─────────────────────────────── 转成给模型看的文本 ───────────────────────────────

/**
 * 这段文本是**注入点**：它必须让模型看到"有什么/在哪/缺了怎么补/去哪找现成的"，
 * 否则模型会退回"本机没有可用通道"这种放弃性结论。
 */
/**
 * 工作区里已经存在的工程（M23）。
 *
 * ★ 为什么要给模型看这个：老板问「桌面上那个文件包，二次对话后他会不会在里面改，还是另起灶炉
 *   再生一个文件夹」。实测工作区里同一类东西已经堆了三份（snake / snake3d / snake3d-godot、
 *   cat-jump-3d / catjump3d-godot）—— 每次任务都从零新建一个目录，永远接不上上一次。
 *   机制层面缺的不是"能不能看见"，而是**开工前没人告诉它盘上有什么**。
 *
 * 判据：一级子目录 + 目录里有工程标志文件。只列最近 15 个（按目录 mtime 倒序），
 * 不给模型一份几十行的清单——那会变成噪音，反而淹掉真正相关的那几个。
 * ⚠️ 读不到就返回空数组，绝不抛：环境侦察是增益，坏了不能拖死任务。
 */
const WS_MARK_LABEL = {
  'project.godot': 'Godot 工程',
  'package.json': 'Node/Electron 工程',
  'index.html': '网页',
  'pyproject.toml': 'Python 工程',
  'requirements.txt': 'Python 工程',
  'cargo.toml': 'Rust 工程',
  'go.mod': 'Go 工程',
  'pom.xml': 'Java 工程',
  'build.gradle': 'Java/Android 工程',
};
function workspaceProjects() {
  const now = Date.now();
  if (_wsCache && now - _wsCache.at < CACHE_MS) return _wsCache.list;
  let list = [];
  try {
    const ws = process.env.AGENT_WORKSPACE || path.join(os.homedir(), 'douya-claw-workspace');
    // 备份/副本目录不进清单：它是同一工程的历史快照，列出来只会让模型把旧版本当成"现成的"
    const SKIP_WS = /(?:^|[._-])(?:bak|backup|copy|old|prev)(?:[._-]?\d|$)/i;
    const ents = fs.readdirSync(ws, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_') && !SKIP_WS.test(e.name));
    for (const e of ents) {
      const abs = path.join(ws, e.name);
      let mark = '';
      try {
        const names = fs.readdirSync(abs).map((x) => String(x).toLowerCase());
        for (const m of Object.keys(WS_MARK_LABEL)) {
          if (names.indexOf(m) >= 0) { mark = m; break; }
        }
      } catch (_) { continue; }
      if (!mark) continue;
      let mt = 0;
      try { mt = fs.statSync(abs).mtimeMs; } catch (_) {}
      list.push({ name: e.name, kind: WS_MARK_LABEL[mark], mt });
    }
    list.sort((a, b) => b.mt - a.mt);
    list = list.slice(0, 15).map((x) => ({
      name: x.name,
      kind: x.kind,
      ago: x.mt ? Math.max(1, Math.round((now - x.mt) / 60000)) : 0,
    }));
  } catch (_) { list = []; }
  _wsCache = { at: now, list };
  return list;
}
let _wsCache = { at: 0, list: [] };

function brief(data) {
  if (!data || !data.ok) return '';
  const lines = [];
  const have = data.items.filter((x) => x.found);
  const lack = data.items.filter((x) => !x.found);

  lines.push('【本机环境读数 —— 这是刚刚真实执行过的探测结果，不是推测，请直接当作事实用】');
  if (have.length) {
    for (const h of have) {
      const ver = h.version ? ' ' + h.version.replace(/\s+/g, ' ') : '';
      const where = h.path ? '  ' + h.path : '';
      const tag = h.via === 'scan' ? '（不在 PATH，调它要用全路径）' : '';
      lines.push(`· 有 ${h.label}${ver}${where}${tag}`);
    }
  }
  if (lack.length) {
    for (const l of lack) {
      const s = data.specs[l.id] || {};
      let how = '';
      if (s.install) how = '装：' + s.install;
      if (s.portable) how += (how ? '；或' : '') + '便携版：' + s.portable;
      lines.push(`· 缺 ${l.label}${how ? '  →  ' + how : ''}`);
    }
  }

  const netOk = Object.keys(data.net || {}).filter((k) => data.net[k] && data.net[k].ok);
  const netBad = Object.keys(data.net || {}).filter((k) => data.net[k] && !data.net[k].ok);
  if (netOk.length || netBad.length) {
    const fmt = (k) => (data.net[k].label || k);
    lines.push('· 网络：' + (netOk.length ? '可达 ' + netOk.map(fmt).join('/') : '全部不可达')
      + (netBad.length ? '；不可达 ' + netBad.map(fmt).join('/') : ''));
  }

  if (lack.length) {
    lines.push('');
    lines.push('【缺的东西怎么补 —— 缺就补，别绕路，也别因此降级交付】');
    lines.push('1. 先试包管理器（上面每条都给了确切命令），装完立刻跑一次 --version 把读数记下来。');
    lines.push('2. 包管理器不可用就下便携版（curl -L -o 到临时目录 → 解压 → 直接调全路径），便携版不需要管理员。');
    lines.push('3. 两条都不通，才允许换实现路线；换路必须在给用户的交付说明里写清「降级了什么、为什么」，');
    lines.push('   绝不许把降级产物（例如网页）说成用户要的东西（例如双击运行的 exe）。');
  }

  if (data.keyedIds && data.keyedIds.length) {
    lines.push('');
    lines.push('【找现成资源 —— 先搜再写，别从零硬造】');
    lines.push('· 第一步先用 web-fetch 的 query 搜（这是最省事的路径，2~3 组关键词）：');
    lines.push('  「<要做什么> godot 开源 项目」「<要做什么> github template」「<技术名> 插件 推荐」');
    if (data.net && data.net['github-api'] && data.net['github-api'].ok) {
      lines.push('· 想要结构化结果（星数排序、直接拿仓库地址）就用 GitHub API：');
      lines.push('  curl -s "https://api.github.com/search/repositories?q=<关键词>&sort=stars&per_page=5" -H "Accept: application/vnd.github+json"');
    }
    const sp = data.specs || {};
    if (sp.godot && sp.godot.assetLib) {
      lines.push('· Godot 官方插件库（可直接执行，过滤关键词）：');
      lines.push('  curl -s "https://godotengine.org/asset-library/api/asset?filter=<关键词>&max_results=5"');
    }
    lines.push('· npm 查包：npm view <包名> version  /  npm search <关键词>');
    lines.push('· pip 查包：pip index versions <包名>');
    lines.push('· 找到现成的就**拿来用**（clone / 下载 / 装包），别为了"自己写"再重造一遍；用它之后仍要按用户原话核一遍形态对不对。');
  }

  const projs = workspaceProjects();
  if (projs.length) {
    lines.push('');
    lines.push('【工作区里已有的工程 —— 用户说"改/调/再做一个 / 在那基础上"时先在这里找，找到就进去改】');
    for (const pj of projs) {
      const ago = pj.ago >= 1440 ? Math.round(pj.ago / 1440) + ' 天前'
        : pj.ago >= 60 ? Math.round(pj.ago / 60) + ' 小时前' : pj.ago + ' 分钟前';
      lines.push('· ' + pj.name + '（' + pj.kind + '，' + ago + '动过）');
    }
    lines.push('· 铁律：同一个东西**不许在工作区里开第二个目录**。用户说"再改一下那个 XX"⇒ 上面找同主题的，');
    lines.push('  进去改；只有清单里确实没有，才新建。新建目录名必须能一眼看出是同一个东西（别叫 project1/v2）。');
  }
  return lines.join('\n');
}

module.exports = { probe, brief, PROBE_VERSION: '13.0' };
