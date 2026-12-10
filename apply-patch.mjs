#!/usr/bin/env node
/**
 * 豆芽补丁 · 一键应用（以 MANIFEST.json 为唯一真源）
 *
 * 用法：node apply-patch.mjs [--asar <app.asar 路径>] [--skip-asarbak]
 *
 * 设计原则（针对"防漂移"）：
 *   · 补丁文件的 sha256 全部记在 MANIFEST.json，apply 和 verify 共用同一份，
 *     不存在"应用一套标准、核验另一套标准"的缝。
 *   · asar 内文件：备份 → 解包 → 原样覆盖（**不做任何字符变换**）→ 重打包
 *     → 逐个比 sha256，全对才替换生效包；任何一步不对自动回滚。
 *   · asar 外文件（resources/skills/**）：单独备份原件再覆盖，同样比 sha256。
 *   · 幂等：对已打过补丁的包重跑，结果不变、不会重复加东西。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PATCH = path.join(ROOT, 'patches');
const MAN = JSON.parse(fs.readFileSync(path.join(ROOT, 'MANIFEST.json'), 'utf8'));
const TS = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const argv = process.argv.slice(2);
const argVal = (n) => (argv.indexOf(n) >= 0 ? argv[argv.indexOf(n) + 1] : null);

function findAsar(explicit) {
  if (explicit) return explicit;
  const cands = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs/douya-claw/resources/app.asar'),
    path.join(process.env.PROGRAMFILES || '', 'douya-claw/resources/app.asar'),
    path.join(os.homedir(), 'AppData/Local/Programs/douya-claw/resources/app.asar'),
    '/Applications/douya-claw.app/Contents/Resources/app.asar',
  ];
  for (const c of cands) if (c && fs.existsSync(c)) return c;
  return null;
}

// Windows 裸 spawnSync 会因 stdin 具名管道 EBUSY 假失败 —— 必须 ignore stdin。
function run(cmd, args) {
  const r = spawnSync(cmd, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (r.error || r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} 失败: ${r.error?.message || r.stderr?.slice(0, 300) || 'status=' + r.status}`);
  }
  return r.stdout;
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** 读 asar 内单个文件：[4][pickleSize][strPickleSize][strLen][JSON] */
function asarIndex(archive) {
  const fd = fs.openSync(archive, 'r');
  try {
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    const pickleSize = head.readUInt32LE(4);
    const hb = Buffer.alloc(pickleSize);
    fs.readSync(fd, hb, 0, pickleSize, 8);
    const strLen = hb.readUInt32LE(4);
    return { json: JSON.parse(hb.toString('utf8', 8, 8 + strLen)), base: 8 + pickleSize };
  } finally {
    fs.closeSync(fd);
  }
}

function readAsarFile(archive, rel) {
  const { json, base } = asarIndex(archive);
  let n = json;
  for (const p of rel.split('/')) {
    if (!n.files || !n.files[p]) return null;
    n = n.files[p];
  }
  if (n.files) return null;
  const fd = fs.openSync(archive, 'r');
  try {
    const buf = Buffer.alloc(Number(n.size));
    fs.readSync(fd, buf, 0, buf.length, base + Number(n.offset));
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function countFiles(archive) {
  const { json } = asarIndex(archive);
  let c = 0;
  (function walk(n) { for (const v of Object.values(n.files || {})) (v.files ? walk(v) : c++); })(json);
  return c;
}

const asar = findAsar(argVal('--asar'));
if (!asar || !fs.existsSync(asar)) {
  console.error('找不到 app.asar。请用 --asar <完整路径> 指定。');
  process.exit(2);
}
const installDir = path.dirname(path.dirname(asar)); // <install>/resources/app.asar → <install>
const asarEntries = MAN.entries.filter((e) => e.target.kind === 'asar');
const fileEntries = MAN.entries.filter((e) => e.target.kind === 'file');

const stamp = TS;
const asarBackup = `${asar}.bak-${stamp}-patch`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'douya-patch-'));
const work = path.join(tmp, 'full');
const newAsar = path.join(tmp, 'app.asar.new');
const fileBackups = [];
let replaced = false;

try {
  console.log('补丁基准: MANIFEST.json (' + MAN.entries.length + ' 个文件)');
  console.log('生效包  : ' + asar);
  console.log('');

  // ---------- asar 内文件 ----------
  if (asarEntries.length) {
    console.log('[1/5] 备份原包 → ' + path.basename(asarBackup));
    fs.copyFileSync(asar, asarBackup);
    const origCount = countFiles(asar);

    console.log('[2/5] 解包 + 原样覆盖 ' + asarEntries.length + ' 个文件…');
    run('npx', ['--no-install', 'asar', 'extract', asar, work]);
    for (const e of asarEntries) {
      const src = fs.readFileSync(path.join(ROOT, e.patch));
      if (sha(src) !== e.sha256) {
        throw new Error(`${e.patch} 的内容哈希与 MANIFEST 不符 —— 先跑 verify-installed.mjs 检查仓库状态，别带着坏基准打补丁`);
      }
      const dst = path.join(work, e.target.inner);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, src); // 原样写入，不做 BOM/首行/尾换行变换
      console.log('      ✓ ' + e.target.inner);
    }

    console.log('[3/5] 重新打包…');
    run('npx', ['--no-install', 'asar', 'pack', work, newAsar]);
    const newCount = countFiles(newAsar);
    if (newCount !== origCount && newCount !== origCount + 1) {
      throw new Error(`文件数异常: 原 ${origCount} → 新 ${newCount}（只允许持平或 +1）`);
    }
    console.log(`      文件数 ${origCount} → ${newCount}（${newCount === origCount ? '幂等' : '新增回放页'}）`);

    console.log('[4/5] 新包逐文件比 sha256…');
    for (const e of asarEntries) {
      const buf = readAsarFile(newAsar, e.target.inner);
      const got = buf ? sha(buf) : null;
      if (got !== e.sha256) {
        throw new Error(`${e.target.inner} 打包后哈希不符: 期望 ${e.sha256.slice(0, 16)} 实际 ${got ? got.slice(0, 16) : '缺失'}`);
      }
      console.log('      ✓ ' + e.target.inner + '  ' + got.slice(0, 16));
    }

    console.log('[5/5] 替换生效包…');
    fs.copyFileSync(newAsar, asar);
    replaced = true;
    console.log('      完成。备份: ' + path.basename(asarBackup));
  }

  // ---------- asar 外文件（skills） ----------
  for (const e of fileEntries) {
    const dst = path.join(installDir, e.target.path);
    const src = fs.readFileSync(path.join(ROOT, e.patch));
    if (sha(src) !== e.sha256) throw new Error(`${e.patch} 哈希与 MANIFEST 不符，拒绝应用`);
    const bak = `${dst}.bak-${stamp}-patch`;
    if (fs.existsSync(dst)) {
      fs.copyFileSync(dst, bak);
      fileBackups.push({ dst, bak });
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, src);
    const got = sha(fs.readFileSync(dst));
    if (got !== e.sha256) throw new Error(`${e.target.path} 写入后哈希不符: ${got.slice(0, 16)}`);
    console.log('      ✓ ' + e.target.path + '  ' + got.slice(0, 16) + (fs.existsSync(bak) ? '（原件备份 ' + path.basename(bak) + '）' : ''));
  }

  console.log('');
  console.log('全部完成。建议紧接着跑：node verify-installed.mjs');
} catch (e) {
  console.error('');
  console.error('失败: ' + e.message);
  if (replaced && fs.existsSync(asarBackup)) {
    fs.copyFileSync(asarBackup, asar);
    console.error('已回滚 asar 到备份。');
  }
  for (const { dst, bak } of fileBackups) {
    try { fs.copyFileSync(bak, dst); } catch { /* 尽力而为 */ }
  }
  if (fileBackups.length) console.error('已回滚 skills 文件 ' + fileBackups.length + ' 个。');
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
