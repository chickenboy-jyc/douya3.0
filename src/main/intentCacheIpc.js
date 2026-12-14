/**
 * T07：缓存否决的 IPC 入口（T08 加目录根一致性告警）。
 *
 * 单独成模块而不是塞进 main.js：main.js 是 §5.4 的存量巨型文件（只减不增），
 * 这里只留一个 `register(ipcMain)`，main.js 那边加一行调用。
 *
 * 目录根：缓存本体、事件、压制表都由 `intentCacheConfig.userDataDir()` 解析，
 * 而引擎侧同一条 fallback 链里**先看 `DOUYA_USER_DATA_DIR`**。生产环境两者都是
 * `%APPDATA%\douya-claw`；一旦有人设了那个环境变量，就会变成两个根 —— 否决写进 A、
 * 命中读 B，表现为「点了不要复用但还在复用」。这里不重构解析链，只在启动时把它**喊出来**。
 */
'use strict';

const { app } = require('electron');
const path = require('path');
const IC = require('./intentCache');
const CONF = require('./intentCacheConfig');

function checkRoots(userDataDir) {
  const envDir = String(process.env.DOUYA_USER_DATA_DIR || '');
  if (!envDir) return { ok: true, reason: '' };
  const a = path.resolve(envDir);
  const b = path.resolve(userDataDir);
  if (a === b) return { ok: true, reason: '' };
  return { ok: false, reason: 'DOUYA_USER_DATA_DIR=' + a + ' 与 app.getPath(userData)=' + b + ' 不是同一个根；缓存/否决会分叉' };
}

function register(ipcMain) {
  const userDataDir = app.getPath('userData');
  const roots = checkRoots(userDataDir);
  if (!roots.ok) {
    // 只告警不阻断：测试环境可能故意这么设；但生产上出现这行就必须查
    try { console.warn('[intent-cache] ' + roots.reason); } catch { /* ignore */ }
  }
  try { CONF.resetConfigCache(); } catch { /* ignore */ }

  ipcMain.handle('cache:suppress', (_e, payload) => {
    const p = payload || {};
    try {
      const pair = IC.suppressPair(
        { userDataDir },
        { username: p.username, scope: p.scope || 'chat' },
        p.cachedQuestion || '',
        p.currentQuestion || '',
        p.cachedNorm || ''
      );
      return { ok: true, pair };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
  ipcMain.handle('cache:roots', () => ({
    app: userDataDir,
    ...roots,
    // 环境变量会覆盖 config.json 的 agentEngine：设成 dsh 时 tiger 分支根本不走，缓存也不会跑。
    // 把来源带回渲染层，E2E 才能在「环境被污染」时立刻报，而不是等一条莫名其妙的断言失败。
    envEngine: String(process.env.DOUYA_AGENT_ENGINE || ''),
  }));
}

module.exports = { register, checkRoots };
