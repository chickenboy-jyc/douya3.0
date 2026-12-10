#!/usr/bin/env node
/**
 * 豆芽补丁 · 回滚到指定备份
 * 用法：node rollback.mjs <备份路径>
 * 例：node rollback.mjs "C:/.../app.asar.bak-20261210-1515-replay"
 */
import fs from 'node:fs';
const bak = process.argv[2];
if (!bak || !fs.existsSync(bak)) {
  const dir = 'C:/Users/kjmm-26050601/AppData/Local/Programs/douya-claw/resources';
  const list = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith('app.asar.bak-')) : [];
  console.error('用法: node rollback.mjs <备份路径>\n可用备份:\n' + list.map((f) => '  ' + f).join('\n'));
  process.exit(2);
}
// 从备份文件名反推目标 asar：与备份同目录的 app.asar
const target = bak.replace(/\.bak-.*$/, '');
if (!fs.existsSync(target)) {
  console.error('找不到目标 asar:', target);
  process.exit(2);
}
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const safety = `${target}.bak-${stamp}-before-rollback`;
fs.copyFileSync(target, safety);
fs.copyFileSync(bak, target);
console.log('已回滚:', target, '←', bak);
console.log('回滚前的包已另存:', safety);
