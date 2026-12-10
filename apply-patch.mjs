#!/usr/bin/env node
/**
 * 豆芽双 Agent 补丁 · 一键应用
 * 用法：node apply-patch.mjs [--asar <app.asar 路径>]
 * 不传 --asar 时自动探测常见安装位置。
 * 流程：备份原包 → 解包 → 覆盖 4 个补丁文件 → 重新打包 → 回读校验 → 替换生效包。
 * 任何一步失败都会自动回滚到备份，绝不留下半截包。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const PATCH = path.join(ROOT, 'patches');
const TS = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);

function findAsar(explicit) {
  if (explicit) return explicit;
  const cands = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs/douya-claw/resources/app.asar'),
    path.join(process.env.PROGRAMFILES || '', 'douya-claw/resources/app.asar'),
    '/Applications/douya-claw.app/Contents/Resources/app.asar',
  ];
  for (const c of cands) if (c && fs.existsSync(c)) return c;
  return null;
}
const asar = findAsar(process.argv.includes('--asar') ? process.argv[process.argv.indexOf('--asar') + 1] : null);
if (!asar || !fs.existsSync(asar)) {
  console.error('找不到 app.asar。请用 --asar <完整路径> 指定。');
  process.exit(2);
}

// Windows 裸 spawnSync 会因 stdin 具名管道 EBUSY 假失败 —— 必须 ignore stdin。
function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.error || r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} 失败: ${r.error?.message || r.stderr?.slice(0, 300) || 'status=' + r.status}`);
  }
  return r.stdout;
}

function asarPack(srcDir, outFile) { run('npx', ['--no-install', 'asar', 'pack', srcDir, outFile]); }
function asarExtract(asarFile, outDir) { run('npx', ['--no-install', 'asar', 'extract', asarFile, outDir]); }

// 直接读 asar header 定位文件（extract-file 在本环境不可靠），用于校验
function readAsarFile(archive, rel) {
  const fd = fs.openSync(archive, 'r');
  try {
    const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0);
    const len = b.readUInt32LE(12);
    const h = Buffer.alloc(len); fs.readSync(fd, h, 0, len, 16);
    const j = JSON.parse(h.toString('utf8'));
    const base = 16 + len;
    let n = j; for (const p of rel.split('/')) n = n.files[p];
    const buf = Buffer.alloc(Number(n.size));
    fs.readSync(fd, buf, 0, buf.length, base + Number(n.offset));
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}
function countFiles(archive) {
  const fd = fs.openSync(archive, 'r');
  try {
    const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0);
    const h = Buffer.alloc(b.readUInt32LE(12)); fs.readSync(fd, h, 0, h.length, 16);
    const j = JSON.parse(h.toString('utf8'));
    let c = 0; (function walk(n) { for (const v of Object.values(n.files || {})) v.files ? walk(v) : c++; })(j);
    return c;
  } finally { fs.closeSync(fd); }
}

const MARKERS = {
  'src/main/backend.js': ['agentA/first-dispatch-reset', "p.startsWith('/api/trace/')", "'/api/trace/replay'"],
  'src/main/taskTrace.js': ['function replay(', 'function replayText('],
  'dist/renderer/index.html': ['douya-trace-entry'],
  'dist/renderer/trace-replay.html': ['/api/trace/replay'],
};
const MAP = {
  'backend.js': 'src/main/backend.js',
  'taskTrace.js': 'src/main/taskTrace.js',
  'index.html': 'dist/renderer/index.html',
  'trace-replay.html': 'dist/renderer/trace-replay.html',
};

const backup = `${asar}.bak-${TS}-patch`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'douya-patch-'));
const work = path.join(tmp, 'full');
const newAsar = path.join(tmp, 'app.asar.new');
let done = false;

try {
  console.log('[1/6] 备份原包 →', backup);
  fs.copyFileSync(asar, backup);
  const origCount = countFiles(asar);
  console.log('      原包文件数:', origCount);

  console.log('[2/6] 解包…');
  asarExtract(asar, work);

  console.log('[3/6] 覆盖补丁文件…');
  for (const [src, dst] of Object.entries(MAP)) {
    const d = path.join(work, dst);
    fs.mkdirSync(path.dirname(d), { recursive: true });
    let content = fs.readFileSync(path.join(PATCH, src), 'utf8');
    // 包内 backend.js 首行带 `;` 前缀、末尾无换行 —— 保持字节特征一致
    if (src === 'backend.js') {
      content = content.replace(/^\uFEFF/, '');
      if (!content.startsWith(';')) content = ';' + content;
      content = content.replace(/\r?\n$/, '');
    }
    fs.writeFileSync(d, content, 'utf8');
    console.log('      ✓', dst);
  }

  console.log('[4/6] 重新打包…');
  asarPack(work, newAsar);
  const newCount = countFiles(newAsar);
  // 原始包(13220)打补丁后应 +1（新增回放页）；已打过补丁的包(13221)再跑应持平。
  // 只接受 0 或 +1，其余都是打包器把别的东西弄丢了。
  if (newCount !== origCount && newCount !== origCount + 1) {
    throw new Error(`文件数异常: 原 ${origCount} → 新 ${newCount}（只允许持平或 +1）`);
  }
  console.log(`      文件数 ${origCount} → ${newCount}（${newCount === origCount ? '已打补丁，幂等' : '原始包，新增回放页'}）`);

  console.log('[5/6] 回读校验补丁标记…');
  for (const [rel, marks] of Object.entries(MARKERS)) {
    const t = readAsarFile(newAsar, rel);
    for (const m of marks) if (!t.includes(m)) throw new Error(`${rel} 缺少标记: ${m}`);
    console.log('      ✓', rel, `(${marks.length} 个标记)`);
  }

  console.log('[6/6] 替换生效包…');
  fs.copyFileSync(newAsar, asar);
  done = true;
  console.log('完成。备份:', backup);
  console.log('重启豆芽后右下角出现「链路回放」入口。');
} catch (e) {
  console.error('失败:', e.message);
  if (fs.existsSync(backup)) { fs.copyFileSync(backup, asar); console.error('已自动回滚到备份。'); }
  process.exitCode = 1;
} finally {
  if (!done && fs.existsSync(backup)) {
    try { fs.copyFileSync(backup, asar); } catch { /* 尽力而为 */ }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
