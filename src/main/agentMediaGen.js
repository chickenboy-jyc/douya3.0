'use strict';
/**
 * agentMediaGen.js —— Agent 可调用的「生成能力」后端（图像 / 视频 / 海报）。
 *
 * 老板要求把「视频生成 / 图像生成 / 海报」合并进 agent、删掉独立页面；本模块是那三件
 * 能力的**唯一实现点**：HTTP 路由（agentMediaApi）与 MCP 技能（skills/*-generate）都只调它。
 *
 * 设计约束（改之前先读）：① **纯 Node**，不 require electron（userData/workspaceRoot 由调用方传）；
 * ② **不新增依赖**（海报只拼 SVG 字符串，不装 canvas/sharp）；③ 依赖可注入（opts.wanx /
 * accountScope / sleep / now / fs），探针要能在零费用前提下断言成功/失败/超时每条分支；
 * ④ **诚实失败**：未配置 Key、上游拒绝、下载失败、轮询超时都要原样说清；appendAsset 失败
 * 只降级成 warning（文件已落盘，不能因索引写不进就报"生成失败"）。
 */

const fsDefault = require('fs');
const pathDefault = require('path');

const CONFIG_FILE = 'wanx.json';
const KEY_FILE = 'wanx-key.txt';
const WANX_SEG = 'wanx';
const MEDIA_ROOT_SEG = '视频设计';
const ACCOUNTS_SUBDIR = 'accounts';

/** 视频轮询：3~5s 一次（取 4s），总上限 9 分钟（任务要求 8~10 分钟区间内）。 */
const DEFAULT_POLL_MS = 4000;
const DEFAULT_MAX_WAIT_MS = 9 * 60 * 1000;

const NEED_KEY_HINT = '还没有配置通义万象 API Key：请先在「设置 → 视频设计」里粘贴 key，再重试。';

/** 海报固定尺寸（竖版 3:4，打印/朋友圈都合适）。 */
const POSTER_W = 1080;
const POSTER_H = 1440;

/** 绿色系两档配色（全部绿/中性色，**没有蓝色、没有纯黑**；探针逐色断言）。 */
const POSTER_THEMES = {
  green: {
    bg: '#eef7f1', panel: '#ffffff', deep: '#14432e', mid: '#1f6b45',
    brand: '#2faf6b', soft: '#d9f0e2', line: '#b9e3ce', sub: '#3f6b55',
  },
  deep: {
    bg: '#123528', panel: '#17452f', deep: '#eaf7ef', mid: '#b9e3ce',
    brand: '#35c07a', soft: '#1c4d36', line: '#2a6647', sub: '#cfe9da',
  },
};

function msgOf(e) {
  return (e && e.message) || String(e) || '未知错误';
}

/** 统一的 kind 字段校验（poster 是独立类型）。 */
function assertPrompt(prompt, what) {
  const p = String(prompt == null ? '' : prompt).trim();
  if (!p) return { ok: false, error: '缺少 prompt（' + (what || '画面描述') + '不能为空）' };
  return { ok: true, prompt: p };
}

/** 把 `opts` 里的注入项和默认实现合成一份依赖表。 */
function resolveDeps(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  return {
    fs: o.fs || fsDefault,
    path: o.path || pathDefault,
    wanx: o.wanx || require('./wanxProvider'),
    accountScope: o.accountScope || require('./accountScope'),
    sleep: typeof o.sleep === 'function' ? o.sleep : (ms) => new Promise((r) => setTimeout(r, ms)),
    now: typeof o.now === 'function' ? o.now : () => Date.now(),
  };
}

/** 目录里有没有可用的 key 材料（wanx.json 的 apiKey / wanx-key.txt 非空）。 */
function hasKeyMaterial(fs, path, dir) {
  if (!dir) return false;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, CONFIG_FILE), 'utf8'));
    if (cfg && typeof cfg.apiKey === 'string' && cfg.apiKey.trim()) return true;
  } catch { /* 没有 / 坏了都当没有 */ }
  try {
    return String(fs.readFileSync(path.join(dir, KEY_FILE), 'utf8') || '').trim().length > 0;
  } catch { return false; }
}

/** 在 `<userData>/wanx/` 下找任一「有 key 材料」的账号目录（无账号文件时的回退）。 */
function findKeyDir(fs, path, userData) {
  const base = path.join(String(userData || ''), WANX_SEG);
  let names = [];
  try { names = fs.readdirSync(base, { withFileTypes: true }); } catch { return null; }
  const hits = [];
  for (const d of names) {
    if (!d || typeof d.isDirectory !== 'function' || !d.isDirectory()) continue;
    const dir = path.join(base, d.name);
    if (!hasKeyMaterial(fs, path, dir)) continue;
    let mtime = 0;
    try { mtime = Number(fs.statSync(dir).mtimeMs) || 0; } catch { mtime = 0; }
    hits.push({ dir, mtime });
  }
  hits.sort((a, b) => b.mtime - a.mtime); // 最近写过的优先（换账号后旧目录不会抢镜）
  return hits.length ? hits[0] : null;
}

/** 定位当前账号的 wanx 配置目录 + 产物目录（`<userData>/wanx/<段>` / `<workspaceRoot>/视频设计/accounts/<段>`；
 *  读不到账号时回退到 `<userData>/wanx/*` 里任一有 key 的目录，产物目录沿用该目录名当账号段）。 */
function resolveContext(opts) {
  const d = resolveDeps(opts);
  const userData = String((opts && opts.userData) || '');
  const workspaceRoot = String((opts && opts.workspaceRoot) || '');
  let username = '';
  try {
    const account = d.accountScope.readAccount(userData);
    username = account && account.username ? String(account.username) : '';
  } catch { username = ''; }
  let segment = d.accountScope.accountSegment(username);
  let configDir = d.path.join(userData, WANX_SEG, segment);
  let keySource = 'account';
  if (!hasKeyMaterial(d.fs, d.path, configDir)) {
    const hit = findKeyDir(d.fs, d.path, userData);
    if (hit) {
      configDir = hit.dir;
      segment = d.path.basename(hit.dir) || segment;
      keySource = 'fallback';
    }
  }
  const mediaDir = d.path.join(workspaceRoot, MEDIA_ROOT_SEG, ACCOUNTS_SUBDIR, segment);
  return {
    userData, workspaceRoot, username, segment, configDir, mediaDir, keySource,
    hasKey: hasKeyMaterial(d.fs, d.path, configDir),
  };
}

/** 上游失败 → 统一的、能直说给人看的失败对象。 */
function failureOf(res, stage) {
  const r = res && typeof res === 'object' ? res : {};
  if (r.needKey === true) {
    return {
      ok: false, needKey: true, stage: 'need-key',
      error: NEED_KEY_HINT + (r.error ? '（引擎原文：' + r.error + '）' : ''),
      detail: r.error || '',
    };
  }
  const out = { ok: false, stage: stage || 'generate', error: r.error || '生成失败（上游没有给原因）' };
  for (const k of ['code', 'httpStatus', 'requestId', 'upstreamText', 'finishReason', 'message']) {
    if (r[k] !== undefined && r[k] !== null && r[k] !== '') out[k] = r[k];
  }
  return out;
}

/** 下载 + 记索引的公共收尾。 */
async function landFile(d, ctx, url, filename, fallbackExt, kind, prompt, extra) {
  let dl;
  try {
    dl = await d.wanx.downloadMedia({ url, dir: ctx.mediaDir, filename, fallbackExt });
  } catch (e) {
    return { ok: false, error: '生成成功但下载到本地失败：' + msgOf(e) };
  }
  if (!dl || dl.ok !== true || !dl.path) {
    return { ok: false, error: '生成成功但下载到本地失败：' + ((dl && dl.error) || '下载没有返回文件路径') };
  }
  const patch = Object.assign({ kind, localPath: dl.path, bytes: dl.bytes || 0, prompt }, extra || {});
  let idx;
  try { idx = await d.wanx.appendAsset(ctx.mediaDir, patch); } catch (e) { idx = { ok: false, error: msgOf(e) }; }
  const out = {
    ok: true, path: dl.path, bytes: dl.bytes || 0, kind, prompt,
    mediaDir: ctx.mediaDir,
    indexOk: !!(idx && idx.ok === true),
  };
  if (!out.indexOk) out.warning = '文件已保存，但作品索引没写进去（' + ((idx && idx.error) || '未知原因') + '）：作品库里可能看不到这条，文件本身没丢。';
  return out;
}

/** 生成图片（同步一次返回）：调 wanxProvider.generateImage → 下载到 mediaDir → 记索引。 */
async function generateImage(args, opts) {
  const a = args && typeof args === 'object' ? args : {};
  const check = assertPrompt(a.prompt);
  if (!check.ok) return check;
  const d = resolveDeps(opts);
  const ctx = resolveContext(opts);
  let res;
  try {
    res = await d.wanx.generateImage(ctx.configDir, {
      prompt: check.prompt,
      size: a.size,
      n: a.n,
      negativePrompt: a.negativePrompt,
    });
  } catch (e) { return { ok: false, error: '调用通义万象失败：' + msgOf(e) }; }
  if (!res || res.ok !== true) return failureOf(res, 'image');
  const url = String(res.imageUrl || '');
  if (!url) return { ok: false, error: '上游表示成功，但没有返回图片地址（imageUrl 为空）' };
  const landed = await landFile(
    d, ctx, url, 'agent-image-' + d.now(), '.png', 'image', check.prompt,
    { params: { size: String(a.size || ''), n: a.n === undefined ? '' : a.n } },
  );
  if (!landed.ok) return landed;
  const n = Number(a.n);
  if (Number.isInteger(n) && n > 1) landed.note = '本次只落地上游返回的第 1 张（服务商接口只回单张图片地址；n=' + n + ' 已传给上游）。';
  return landed;
}

/** 生成视频：submitVideo → 轮询（默认 4s / 次，上限 9 分钟；opts 可覆盖供探针）→ 下载 → 记索引。 */
async function generateVideo(args, opts) {
  const a = args && typeof args === 'object' ? args : {};
  const check = assertPrompt(a.prompt);
  if (!check.ok) return check;
  const d = resolveDeps(opts);
  const ctx = resolveContext(opts);
  let submit;
  try {
    submit = await d.wanx.submitVideo(ctx.configDir, {
      prompt: check.prompt,
      resolution: a.resolution,
      ratio: a.ratio,
      duration: a.duration,
      negativePrompt: a.negativePrompt,
    });
  } catch (e) { return { ok: false, error: '提交视频任务失败：' + msgOf(e) }; }
  if (!submit || submit.ok !== true) return failureOf(submit, 'video-submit');
  const taskId = String(submit.taskId || '');
  if (!taskId) return { ok: false, error: '上游没有返回 taskId，无法查询视频进度（响应结构可能变了）' };

  const pollMs = Math.max(1, Number((opts && opts.pollMs) || DEFAULT_POLL_MS) || DEFAULT_POLL_MS);
  const maxWaitMs = Math.max(1, Number((opts && opts.maxWaitMs) || DEFAULT_MAX_WAIT_MS) || DEFAULT_MAX_WAIT_MS);
  const startedAt = d.now();
  let last = null;
  for (;;) {
    let q;
    try { q = await d.wanx.queryTask(ctx.configDir, taskId); }
    catch (e) { return { ok: false, error: '查询视频任务失败：' + msgOf(e), taskId }; }
    if (!q || q.ok !== true) {
      return Object.assign(failureOf(q, 'video-query'), { taskId, status: (q && q.status) || '' });
    }
    last = q;
    const status = String(q.status || '');
    if (status === 'SUCCEEDED') break;
    if (q.failed === true || status === 'FAILED' || status === 'CANCELED') {
      return {
        ok: false, taskId, status,
        error: '视频生成失败（' + status + '）：' + (q.message || '上游没有给出失败原因'),
      };
    }
    if (d.now() - startedAt >= maxWaitMs) {
      return {
        ok: false, taskId, status: status || 'TIMEOUT', timeout: true,
        error: '视频生成超时：等待 ' + Math.round(maxWaitMs / 1000) + ' 秒仍未完成（taskId=' + taskId
          + '）。可以稍后用同一 taskId 再查，或缩短时长 / 降低分辨率重试。',
      };
    }
    await d.sleep(pollMs);
  }
  const url = String((last && last.videoUrl) || '');
  if (!url) return { ok: false, taskId, error: '上游表示视频已成功，但没有返回 videoUrl（响应结构可能变了）' };
  const landed = await landFile(
    d, ctx, url, 'agent-video-' + taskId, '.mp4', 'video', check.prompt, { taskId },
  );
  if (!landed.ok) return landed;
  landed.taskId = taskId;
  landed.status = 'SUCCEEDED';
  return landed;
}

/* ──────────────────────────────────────────────────────────────────────────
   海报（SVG，零依赖）
   ────────────────────────────────────────────────────────────────────────── */

const XML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

/** XML 文本转义。**不可省**：标题里一个 `<` 就会让整张 SVG 变成非法 XML（浏览器直接不显示）。 */
function escapeXml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => XML_ESC[c]);
}

/** points 归一：数组 / JSON 字符串 / 换行（或中文分号）分隔的字符串，都接受。 */
function normalizePoints(points) {
  let list = [];
  if (Array.isArray(points)) list = points;
  else if (typeof points === 'string' && points.trim()) {
    const raw = points.trim();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    list = Array.isArray(parsed) ? parsed : raw.split(/\r?\n|；|;/);
  }
  return list.map((x) => String(x == null ? '' : x).trim()).filter(Boolean).slice(0, 8);
}

/** 中文按字数折行（不做字宽测量：SVG 里用固定字号，宁可保守换行）。 */
function wrapText(text, maxChars) {
  const lines = [];
  for (const rawLine of String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let buf = '';
    for (const ch of line) {
      buf += ch;
      if (buf.length >= maxChars) { lines.push(buf); buf = ''; }
    }
    if (buf) lines.push(buf);
  }
  return lines;
}

/** 生成竖版 SVG 海报字符串（纯函数：探针直接读内容断言标题/要点/落款/配色）。 */
function buildPosterSvg(input) {
  const a = input && typeof input === 'object' ? input : {};
  const pal = POSTER_THEMES[String(a.theme || 'green')] || POSTER_THEMES.green;
  const title = String(a.title || '').trim() || '海报';
  const subtitle = String(a.subtitle || '').trim();
  const points = normalizePoints(a.points);
  const company = String(a.company || '').trim();
  const phone = String(a.phone || '').trim();

  const titleLines = wrapText(title, 11).slice(0, 3);
  const subLines = wrapText(subtitle, 22).slice(0, 3);
  const parts = [];
  parts.push('<?xml version="1.0" encoding="UTF-8"?>');
  parts.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + POSTER_W + '" height="' + POSTER_H
    + '" viewBox="0 0 ' + POSTER_W + ' ' + POSTER_H + '" role="img" aria-label="' + escapeXml(title) + '">');
  parts.push('<title>' + escapeXml(title) + '</title>');
  parts.push('<rect width="' + POSTER_W + '" height="' + POSTER_H + '" fill="' + pal.bg + '"/>');
  parts.push('<rect x="0" y="0" width="' + POSTER_W + '" height="16" fill="' + pal.brand + '"/>');
  parts.push('<circle cx="930" cy="210" r="170" fill="' + pal.soft + '"/>');
  parts.push('<circle cx="130" cy="1310" r="110" fill="' + pal.soft + '"/>');
  parts.push('<rect x="64" y="64" width="952" height="1312" rx="28" fill="' + pal.panel + '"/>');
  parts.push('<text x="120" y="150" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="26" letter-spacing="6" fill="' + pal.mid + '">DOUYA · AI POSTER</text>');

  let y = 300;
  for (const line of titleLines) {
    parts.push('<text x="120" y="' + y + '" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="86" font-weight="700" fill="' + pal.deep + '">' + escapeXml(line) + '</text>');
    y += 104;
  }
  if (subLines.length) {
    y += 16;
    for (const line of subLines) {
      parts.push('<text x="120" y="' + y + '" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="38" fill="' + pal.sub + '">' + escapeXml(line) + '</text>');
      y += 56;
    }
  }
  y += 24;
  parts.push('<rect x="120" y="' + y + '" width="140" height="8" rx="4" fill="' + pal.brand + '"/>');
  y += 78;
  for (const p of points) {
    parts.push('<circle cx="140" cy="' + (y - 12) + '" r="10" fill="' + pal.brand + '"/>');
    const pLines = wrapText(p, 18).slice(0, 2);
    for (const pl of pLines) {
      parts.push('<text x="178" y="' + y + '" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="34" fill="' + pal.deep + '">' + escapeXml(pl) + '</text>');
      y += 50;
    }
    y += 18;
  }

  parts.push('<line x1="120" y1="1234" x2="960" y2="1234" stroke="' + pal.line + '" stroke-width="2"/>');
  if (company) {
    parts.push('<text x="120" y="1306" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="40" font-weight="700" fill="' + pal.deep + '">' + escapeXml(company) + '</text>');
  }
  if (phone) {
    parts.push('<text x="120" y="1364" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="32" fill="' + pal.mid + '">电话：' + escapeXml(phone) + '</text>');
  }
  parts.push('<text x="960" y="1364" text-anchor="end" font-family="PingFang SC, Microsoft YaHei, sans-serif" font-size="22" fill="' + pal.sub + '">' + escapeXml('豆芽 CLAW · 生成') + '</text>');
  parts.push('</svg>');
  return parts.join('\n');
}

/** 生成海报（SVG，1080×1440）→ `<mediaDir>/posters/poster-<ts>.svg`。 */
async function generatePoster(args, opts) {
  const a = args && typeof args === 'object' ? args : {};
  const title = String(a.title == null ? '' : a.title).trim();
  if (!title) return { ok: false, error: '缺少 title（海报标题不能为空）' };
  const d = resolveDeps(opts);
  const ctx = resolveContext(opts);
  const svg = buildPosterSvg(Object.assign({}, a, { title }));
  const dir = d.path.join(ctx.mediaDir, 'posters');
  const file = d.path.join(dir, 'poster-' + d.now() + '.svg');
  try {
    d.fs.mkdirSync(dir, { recursive: true });
    d.fs.writeFileSync(file, svg, 'utf8');
  } catch (e) {
    return { ok: false, error: '海报保存失败：' + msgOf(e) + '（目标目录：' + dir + '）' };
  }
  return {
    ok: true, path: file, kind: 'poster', bytes: Buffer.byteLength(svg, 'utf8'),
    mediaDir: ctx.mediaDir,
    note: '当前输出 SVG（1080×1440）：可以直接用浏览器打开查看，也可用浏览器「打印 → 另存为 PDF」或截图得到图片；文件在 ' + file,
  };
}

module.exports = {
  POSTER_W,
  POSTER_H,
  POSTER_THEMES,
  NEED_KEY_HINT,
  DEFAULT_POLL_MS,
  DEFAULT_MAX_WAIT_MS,
  resolveContext,
  resolveDeps,
  escapeXml,
  normalizePoints,
  wrapText,
  buildPosterSvg,
  generateImage,
  generateVideo,
  generatePoster,
};
