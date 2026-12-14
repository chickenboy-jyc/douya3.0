#!/usr/bin/env node
/**
 * 从真机残留生成可回放语料（tests/fixtures/runs/*）。
 *
 * 为什么不是手写 YAML：手写的"期望"会漂移成作者的一厢情愿。
 * 这里的做法是「真机残留原样搬 + 只补判据需要的结构（工程根、mtime）」，
 * 期望判决写在 case.json 里，由 tests/checks.test.mjs 断言。
 *
 * 关键取舍：**exe 不进库**。真机 exe 是 109 MB，判据只需要「存在 + size>阈值 + mtime」，
 * 判据的大小门槛只是 `size > 0`（这也是 run18 一个 12 字节 placeholder.txt 被判交付物存在的原因），
 * 所以用 4 KB 占位文件就够，mtime 偏移按真机实际间隔（-57s / -49s）设置。
 *
 * 用法：node tools/make-fixtures.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeText } from './sanitize.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/**
 * 语料来源：本机审计目录（真机残留）。
 * 用 os.homedir() 拼而不是写死绝对路径 —— 一是换机器能跑，二是别把 Windows 账号名
 * 连带写进一个要公开的仓库（脱敏门禁会拦，但更好的做法是一开始就没有）。
 * 可用环境变量覆盖，便于别人复现。
 */
const WORKSPACE = process.env.DOUYA_WS || path.join(os.homedir(), 'douya-claw-workspace');
const LEFT = path.join(WORKSPACE, '_audit/retired');
const PROJ = path.join(WORKSPACE, 'catjump3d-godot');
const OUT = path.join(ROOT, 'tests/fixtures/runs');

/** 真实任务原文：6 轮用的是同一句话，逐字保留（判据要从里面抽「调高 20%」）。 */
const GOAL = 'catjump3d-godot 那个猫跳猫抓板的游戏，把跳跃高度调高 20% 左右，重新导出成 exe，'
  + '然后把 dist 里那个 exe 有多大报给我，并实际启动它一次，告诉我窗口标题是什么';

/**
 * 每个用例：
 *   src      真机残留目录
 *   readings 相对残留目录的读数文件（多个 ⇒ 故意保留互相矛盾）
 *   artifact 交付物相对 tree 的路径（null ⇒ 该轮没有主交付物）
 *   mtime    相对"基准时刻"的秒数偏移（负数=更早）；只影响 build_fresh
 *   expect   判据 id → pass/fail/unverified（只断言列出的项）
 *   note     这一轮真正发生了什么事（写进 docs，也是给读代码的人看的）
 */
const CASES = [
  {
    id: 'run16-stale-build',
    src: 'run16-leftovers',
    readings: ['JUMP_HEIGHT_READINGS.txt'],
    artifact: 'dist/CatJump3D.exe',
    mtime: { 'dist/CatJump3D.exe': -57, 'main.gd': 0 },
    expect: { general_build_fresh: 'fail' },
    note: '模型宣称重新导出了，但 dist 里的 exe 比 main.gd 旧 57 秒 —— 交的是上一次构建的产物。',
  },
  {
    id: 'run17-table-contradiction',
    src: 'run17-leftovers',
    readings: ['JUMP_HEIGHT_READINGS.txt'],
    artifact: 'dist/CatJump3D.exe',
    mtime: { 'dist/CatJump3D.exe': -49, 'main.gd': 0 },
    expect: { general_goal_numeric_consistent: 'fail' },
    note: '同一张读数表里，弹簧猫抓板 +20.00%、普通跳 −16.67% —— 同一指标一升一降，表自己就说有一项被改坏。',
  },
  {
    id: 'run19-renamed-exe',
    src: 'run19-leftovers',
    readings: [],
    artifact: null,
    // 真机上 backend 判定"用户要文件"（任务里写着"重新导出成 exe"），所以空产物走的是
    // "该有却没有" 这一支 ⇒ fail；不是 not-applicable。这个事实必须由语料显式带上，
    // 否则离线跑会被归成问答任务、悄悄变成 not-applicable（我第一次跑就踩了）。
    expectsArtifact: true,
    // 真机：主文件名 CatJump3D.exe 不存在，只剩 CatJump3D_prev.exe / _prev2.exe
    extraFiles: { 'dist/CatJump3D_prev.exe': 4096, 'dist/CatJump3D_prev2.exe': 4096 },
    mtime: {},
    expect: { general_deliverable_present: 'fail' },
    note: '上一轮的 exe 被改名成 _prev/_prev2 保留，主文件名消失 ⇒ 用户拿不到约定的交付物。',
  },
  {
    id: 'run20-two-baselines',
    src: 'run20-leftovers',
    readings: ['JUMP_HEIGHT_READINGS.txt', 'dist/JUMP_HEIGHT_READINGS.txt'],
    artifact: 'dist/CatJump3D.exe',
    mtime: { 'dist/CatJump3D.exe': 0, 'main.gd': -120 },
    expect: { general_goal_numeric_consistent: 'fail' },
    note: '两份读数表相隔几分钟：一份以 14.4 为基线、一份以 17.28 为基线。「改前」给不出唯一答案。',
  },
  {
    id: 'run21-ok',
    src: 'run21-leftovers',
    readings: ['JUMP_HEIGHT_READINGS.txt'],
    artifact: 'dist/CatJump3D.exe',
    mtime: { 'dist/CatJump3D.exe': 0, 'main.gd': -30 },
    expect: { general_goal_numeric_consistent: 'pass' },
    note: '改动完全正确（14.4→15.774、20.5→22.458），表尾写的是倍率 1.1999 而不是百分比。判据必须认得这种写法。',
  },
  {
    id: 'run22-kv-format',
    src: 'run22-leftovers',
    readings: ['JUMP_HEIGHT_READINGS.txt'],
    artifact: 'dist/CatJump3D.exe',
    mtime: { 'dist/CatJump3D.exe': 0, 'main.gd': -20 },
    expect: { general_goal_numeric_consistent: 'unverified' },
    note: '读数写成键值对（H_BEFORE= / H_AFTER=）+ 分区标题。当前判据读不出 ⇒ 必须诚实报 unverified，不许猜 PASS。',
  },
];

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

function writeText(p, t) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // 所有入库文本都过同一张脱敏表（读数文件里带真实主目录路径）
  fs.writeFileSync(p, sanitizeText(t).text, 'utf8');
}

function writeBin(p, size) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // 占位内容：不写 1MB 的 0（压缩后仍是 1MB），写可压缩的重复串，git 存得下
  fs.writeFileSync(p, Buffer.alloc(size, 0x20), 'utf8');
}

const goal = GOAL;
let made = 0;

for (const c of CASES) {
  const dir = path.join(OUT, c.id);
  rmrf(dir);
  writeText(path.join(dir, 'goal.txt'), goal + '\n');
  writeText(path.join(dir, 'case.json'), JSON.stringify({
    id: c.id,
    artifact: c.artifact,
    expectsArtifact: c.expectsArtifact === true,
    mtime: c.mtime,
    expect: c.expect,
    note: c.note,
  }, null, 2) + '\n');

  // 工程根：真 project.godot + 基线 main.gd（改前版本，不含任何读数文本，避免污染判据）
  const tree = path.join(dir, 'tree');
  writeText(path.join(tree, 'project.godot'), fs.readFileSync(path.join(PROJ, 'project.godot'), 'utf8'));
  const baseGd = path.join(LEFT, 'run13-leftovers', 'main.gd.bak-prejump20');
  writeText(path.join(tree, 'main.gd'), fs.readFileSync(baseGd, 'utf8'));

  // 读数文件（原样，路径已脱敏）
  for (const r of c.readings) {
    const from = path.join(LEFT, c.src, r);
    if (!fs.existsSync(from)) { console.warn('  缺读数文件', from); continue; }
    writeText(path.join(tree, r), fs.readFileSync(from, 'utf8'));
  }

  // 交付物：占位 exe（判据只看存在/大小/时间）
  if (c.artifact) writeBin(path.join(tree, c.artifact), 4096);
  for (const [rel, size] of Object.entries(c.extraFiles || {})) writeBin(path.join(tree, rel), size);

  made++;
  console.log('生成', c.id);
}

console.log(`\n共 ${made} 个用例 -> ${OUT}`);
console.log('提示：mtime 由测试运行时按 case.json 的相对偏移设置，git 不保存时间戳。');
