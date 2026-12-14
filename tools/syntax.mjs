#!/usr/bin/env node
/**
 * 语法门禁
 * ================================================================
 *
 * 对 src/ 与 skills/ 下所有 .js 跑一次 `node --check`。
 *
 * 为什么用 `node --check` 而不是 new Function / vm.Script：
 *   后两者只验"能否解析"，不验顶层的 `return`、重复声明等在模块语义下才成立的东西；
 *   而 `node --check` 是 Node 自己的解析器，出错信息直接给行号 —— 一旦 CI 红了，
 *   照着行号就能定位，不需要再自己猜。
 *
 * 为什么必须逐个文件 spawn 而不是读进来字符串拼接：
 *   src/main/backend.js 单文件 1.1 MB、16464 行，拼字符串再解析会多占一份内存；
 *   逐文件跑还能在第一个坏文件处就停，给出精确路径。
 */
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOTS = ['src', 'skills', 'scripts', 'tools', 'tests', 'gates'];

function walk(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith('.js') || name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

const files = [];
for (const r of ROOTS) walk(r, files);

let bad = 0;
for (const f of files) {
  // stdio[0] 必须给 'ignore'：Windows 上同步派生若给 stdin 建管道会 EBUSY 假失败，
  // 症状是"命令没输出"被误读成"通过"。
  const r = spawnSync(process.execPath, ['--check', f], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) {
    console.error(`[spawn 失败] ${f}: ${r.error.code || r.error.message}`);
    bad++;
    continue;
  }
  if (r.status !== 0) {
    bad++;
    console.error(`[语法错误] ${relative('.', f)}`);
    console.error(String(r.stderr || '').split('\n').slice(0, 4).join('\n'));
  }
}

console.log(`语法检查 ${files.length} 个文件，失败 ${bad} 个`);
if (files.length === 0) {
  console.error('没有扫到任何文件 —— 目录结构可能变了，别把这当成通过。');
  process.exit(1);
}
if (bad) process.exit(1);
