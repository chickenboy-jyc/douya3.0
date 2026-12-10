#!/usr/bin/env node
/**
 * 豆芽补丁 · 生效环境核验（反漂移）
 *
 * 用途：把「本机真正在跑的豆芽」与「GitHub 上的补丁基准」逐文件比 sha256。
 * 不读描述、不看注释、不信日志 —— 只比字节。任何不一致都说明发生了漂移。
 *
 * 用法：
 *   node verify-installed.mjs                 # 自动探测安装目录
 *   node verify-installed.mjs --install <目录> # 指定安装根目录（含 resources/）
 *   node verify-installed.mjs --json          # 机器可读输出
 *
 * 退出码：0 = 全部一致；1 = 有漂移或缺失；2 = 环境问题（找不到包）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const AS_JSON = argv.includes('--json');

function argVal(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
}

/** 读 asar 内单个文件。asar header 是双层 pickle：[4][pickleSize][strPickleSize][strLen][JSON] */
function readAsarFile(asarPath, innerPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    const pickleSize = head.readUInt32LE(4);
    const hb = Buffer.alloc(pickleSize);
    fs.readSync(fd, hb, 0, pickleSize, 8);
    const strLen = hb.readUInt32LE(4);
    const json = JSON.parse(hb.toString('utf8', 8, 8 + strLen));
    const base = 8 + pickleSize;
    let node = json;
    for (const part of innerPath.split('/')) {
      if (!node.files || !node.files[part]) return null;
      node = node.files[part];
    }
    if (node.files) return null;
    const size = Number(node.size);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, base + Number(node.offset));
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function findInstall(explicit) {
  const cands = [
    explicit,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'douya-claw'),
    path.join(process.env.PROGRAMFILES || '', 'douya-claw'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'douya-claw'),
    '/Applications/douya-claw.app/Contents',
  ].filter(Boolean);
  for (const c of cands) {
    const asar = c.endsWith('.asar') ? c : path.join(c, 'resources', 'app.asar');
    if (fs.existsSync(asar)) return { dir: c.endsWith('.asar') ? path.dirname(c) : c, asar };
  }
  return null;
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const man = JSON.parse(fs.readFileSync(path.join(ROOT, 'MANIFEST.json'), 'utf8'));
const install = findInstall(argVal('--install'));

if (!install) {
  console.error('找不到豆芽安装目录。用 --install <目录> 指定（该目录下应有 resources/app.asar）。');
  process.exit(2);
}

// 版本闸：自动更新会整体替换 app.asar（updater.js 的 quitAndInstall），补丁必然丢失。
// 版本号变了 ⇒ 不管文件比对结果如何，都要先怀疑补丁被覆盖。
let versionInfo = null;
try {
  const pkgBuf = readAsarFile(install.asar, 'package.json');
  if (pkgBuf) {
    const v = JSON.parse(pkgBuf.toString('utf8')).version;
    versionInfo = { actual: v, expected: man.appVersion, same: v === man.appVersion };
  }
} catch { /* 读不到就不阻塞主流程 */ }

const rows = [];
let drift = 0;

for (const e of man.entries) {
  const want = e.sha256;
  let actual = null;
  let where = '';

  if (e.target.kind === 'asar') {
    where = `app.asar:${e.target.inner}`;
    const buf = readAsarFile(install.asar, e.target.inner);
    if (buf) actual = sha(buf);
  } else {
    const p = path.join(install.dir, e.target.path);
    where = p;
    if (fs.existsSync(p)) actual = sha(fs.readFileSync(p));
  }

  const state = actual === null ? 'MISSING' : actual === want ? 'OK' : 'DRIFT';
  if (state !== 'OK') drift++;
  rows.push({
    id: e.id,
    state,
    want: e.added && actual === null ? '(新增文件，应存在)' : want.slice(0, 16),
    actual: actual === null ? '(不存在)' : actual.slice(0, 16),
    where,
  });
}

if (AS_JSON) {
  console.log(JSON.stringify({ install: install.dir, version: versionInfo, drift, entries: rows }, null, 2));
} else {
  console.log('安装目录: ' + install.dir);
  console.log('生效包  : ' + install.asar + '  (' + fs.statSync(install.asar).size + ' bytes)');
  if (versionInfo) {
    console.log('版本    : ' + versionInfo.actual + (versionInfo.same
      ? '  (= 基准版本)'
      : '  ⚠ 基准是 ' + versionInfo.expected + ' —— 软件被升级过，补丁大概率已被覆盖'));
  }
  console.log('');
  const w = Math.max(...rows.map((r) => r.id.length), 4);
  console.log('文件'.padEnd(w) + '  状态     期望           实际           位置');
  console.log('-'.repeat(w + 62));
  for (const r of rows) {
    console.log(
      r.id.padEnd(w) + '  ' +
      r.state.padEnd(8) + ' ' +
      String(r.want).padEnd(15) + ' ' +
      String(r.actual).padEnd(15) + ' ' +
      r.where
    );
  }
  console.log('');
  if (drift === 0) {
    console.log('结论：' + rows.length + ' 个文件全部一致，本机 = GitHub 基准，无漂移。');
  } else {
    console.log('结论：' + drift + ' 个文件与 GitHub 基准不一致 ⇒ 发生漂移，先跑 apply-patch.mjs 对齐再改。');
    if (versionInfo && !versionInfo.same) {
      console.log('      版本已从 ' + versionInfo.expected + ' 变为 ' + versionInfo.actual
        + '：多半是点过「立即更新」，升级把 app.asar 换掉了。跑 apply-patch 即可恢复补丁。');
    }
  }
}

process.exit(drift === 0 ? 0 : 1);
