#!/usr/bin/env node
/**
 * 豆芽补丁 · 回滚（asar 与 skills 文件都认）
 *
 * 用法：
 *   node rollback.mjs                  # 列出所有可用备份（asar + skills）
 *   node rollback.mjs <备份文件路径>    # 回滚到该备份
 *
 * 自动判断备份类型：
 *   · app.asar.bak-*  → 覆盖同目录的 app.asar
 *   · 其它 *.bak-*    → 覆盖去掉 .bak-* 后的原文件
 * 回滚前会把"当前状态"另存一份，回滚本身也能再退回来。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function installDir() {
  const cands = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'douya-claw'),
    path.join(process.env.PROGRAMFILES || '', 'douya-claw'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'douya-claw'),
  ];
  for (const c of cands) if (c && fs.existsSync(path.join(c, 'resources'))) return c;
  return null;
}

const dir = installDir();
if (!dir) {
  console.error('找不到豆芽安装目录。');
  process.exit(2);
}

const bak = process.argv[2];
if (!bak) {
  const res = path.join(dir, 'resources');
  const asarBaks = fs.existsSync(res)
    ? fs.readdirSync(res).filter((f) => f.startsWith('app.asar.bak-')).map((f) => path.join(res, f))
    : [];
  const skillBaks = [];
  const skillsRoot = path.join(res, 'skills');
  if (fs.existsSync(skillsRoot)) {
    for (const s of fs.readdirSync(skillsRoot)) {
      const d = path.join(skillsRoot, s);
      if (!fs.statSync(d).isDirectory()) continue;
      for (const f of fs.readdirSync(d)) if (/\.bak-/.test(f)) skillBaks.push(path.join(d, f));
    }
  }
  console.error('用法: node rollback.mjs <备份文件路径>\n');
  console.error('asar 备份:');
  for (const f of asarBaks.sort().reverse().slice(0, 12)) console.error('  ' + f);
  if (!asarBaks.length) console.error('  （无）');
  console.error('\nskills 文件备份:');
  for (const f of skillBaks.sort().reverse().slice(0, 12)) console.error('  ' + f);
  if (!skillBaks.length) console.error('  （无）');
  process.exit(2);
}

if (!fs.existsSync(bak)) {
  console.error('备份不存在:', bak);
  process.exit(2);
}

const target = bak.replace(/\.bak-.*$/, '');
if (!fs.existsSync(target)) {
  console.error('找不到要回滚的目标文件:', target);
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const safety = `${target}.bak-${stamp}-before-rollback`;
fs.copyFileSync(target, safety);
fs.copyFileSync(bak, target);

console.log('已回滚:', target);
console.log('      ← ', bak);
console.log('回滚前的状态已另存:', path.basename(safety));
console.log('\n提醒：如果回滚的是 asar，重启豆芽后跑 node verify-installed.mjs，');
console.log('      它应当报 DRIFT（因为本机已不等于仓库基准）——这是预期，不是报错。');
