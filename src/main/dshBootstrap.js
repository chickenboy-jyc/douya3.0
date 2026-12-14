/**
 * T14：DSH 运行环境缺失时的引导安装。
 *
 * 背景：豆芽不附带 DSH，只在固定位置找 `DeepSeek Harness.exe`；找不到时虎式 Do 与
 * huashu-design 全都跑不起来。队友只装豆芽 = 只有个壳。
 *
 * 做法：把 DSH 安装器随包带（resources/dsh-installer/），启动时检测；缺失就弹**一次**明确确认框，
 * 点了才装。不做"未经同意静默装软件"。
 *
 * 三条纪律：
 *   1) 已装则完全无感（不弹框、不启动安装器）；
 *   2) 先试 `/S` 静默；静默装完还找不到就退回**可见安装界面**让用户点一下（最坏就是多一次点击）；
 *   3) 任何失败都返回 {ok:false, reason}，不抛异常 —— 让调用方决定是提示还是继续。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const INSTALLER_NAME = 'deepseek-harness-0.2.2-rc.3-win-x64.exe';
const INSTALL_WAIT_MS = 180 * 1000;

/** 与 dshClient.defaultExeCandidates 同一组位置（改一处要改两处，这里注明以免漂移）。 */
function candidates() {
  const out = [];
  const la = process.env.LOCALAPPDATA;
  const pf = process.env.PROGRAMFILES;
  const pfx86 = process.env['PROGRAMFILES(X86)'];
  const names = ['DeepSeek Harness', 'deepseek-harness', 'dsh'];
  for (const base of [la && path.join(la, 'Programs'), pf, pfx86]) {
    if (!base) continue;
    for (const n of names) out.push(path.join(base, n, 'DeepSeek Harness.exe'));
  }
  return out;
}

function findDshExe(opts) {
  const o = opts || {};
  if (typeof o.findExe === 'function') return o.findExe() || '';
  for (const c of candidates()) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return '';
}

function installerPathFor(opts) {
  const o = opts || {};
  if (o.installerPath) {
    // 显式给的路径也要验存在：否则会先弹框、再 spawn 一个 ENOENT
    try { return fs.statSync(String(o.installerPath)).isFile() ? String(o.installerPath) : ''; } catch { return ''; }
  }
  const roots = [];
  if (o.resourcesPath) roots.push(path.join(o.resourcesPath, 'dsh-installer'));
  roots.push(path.join(o.repoRoot || path.join(__dirname, '..', '..'), 'resources', 'dsh-installer'));
  for (const r of roots) {
    const p = path.join(r, INSTALLER_NAME);
    try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return '';
}

function runInstaller(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let child;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    try {
      child = spawn(exe, args, { stdio: 'ignore', detached: false });
    } catch (e) {
      finish({ exitCode: -1, error: (e && e.message) || String(e) });
      return;
    }
    child.on('error', (e) => finish({ exitCode: -1, error: (e && e.message) || String(e) }));
    child.on('exit', (code) => finish({ exitCode: code == null ? -1 : code }));
    const t = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish({ exitCode: -2, error: 'timeout' }); }, timeoutMs || INSTALL_WAIT_MS);
    if (t.unref) t.unref();
  });
}

async function defaultDialog() {
  const { dialog } = require('electron');
  const r = await dialog.showMessageBox({
    type: 'warning',
    title: '需要先安装运行环境',
    message: '豆芽的智能执行需要在你的电脑上安装 DeepSeek Harness 运行环境。',
    detail: '约 1 分钟，装在当前用户目录，不需要管理员权限。安装完成后豆芽会自动继续。',
    buttons: ['安装运行环境', '退出'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  return r && r.response === 0 ? 'install' : 'decline';
}

async function ensureDsh(opts) {
  const o = opts || {};
  try {
    let exe = findDshExe(o);
    if (exe) return { ok: true, found: true, exe };

    const installer = installerPathFor(o);
    if (!installer) return { ok: false, reason: 'installer_missing' };

    const ask = o.showDialog || defaultDialog;
    const choice = await ask();
    if (choice !== 'install') return { ok: false, reason: 'user_declined' };

    const run = o.runInstaller || ((p, a) => runInstaller(p, a, o.timeoutMs));
    const silent = await run(installer, ['/S']);
    exe = findDshExe(o);
    if (exe) return { ok: true, installed: true, silent: true, exe, exitCode: silent && silent.exitCode };

    // 静默失败/没落地：退回可见安装界面，让用户自己点
    if (o.fallbackVisible === false) return { ok: false, reason: 'install_failed', silent: silent && silent.error };
    const visible = await run(installer, []);
    exe = findDshExe(o);
    if (exe) return { ok: true, installed: true, silent: false, exe, exitCode: visible && visible.exitCode };
    return { ok: false, reason: 'install_failed', silent: silent && silent.error };
  } catch (e) {
    return { ok: false, reason: 'exception:' + ((e && e.message) || e) };
  }
}

module.exports = { ensureDsh, findDshExe, installerPathFor, candidates, INSTALLER_NAME };
