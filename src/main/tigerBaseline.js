/**
 * 虎式三负重轮 —— 冻结基准 / 版本状态（2026-11-19）。
 * 每会话一个 JSON 文件；Pro 拟稿未确认时是 pending，用户确认后才变成 baseline。
 * 冻结后 Flash-Do / Flash-Check 只读，不允许反向修改基准。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

function userDataDir(cfg) {
  return (cfg && cfg.userDataDir) || process.env.DOUYA_USER_DATA_DIR
    || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'douya-claw');
}

function sessionKey(payload) {
  const raw = String((payload && (payload.sessionId || payload.threadId)) || 'default');
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'default';
}

function statePath(cfg, payload) {
  return path.join(userDataDir(cfg), 'tiger-state', sessionKey(payload) + '.json');
}

function emptyState() {
  return { pending: null, baseline: null, version: 0, updatedAt: new Date().toISOString() };
}

function loadState(cfg, payload) {
  try {
    const raw = fs.readFileSync(statePath(cfg, payload), 'utf8');
    const s = JSON.parse(raw);
    return Object.assign(emptyState(), s);
  } catch {
    return emptyState();
  }
}

function saveState(cfg, payload, state) {
  try {
    const p = statePath(cfg, payload);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    state.updatedAt = new Date().toISOString();
    fs.writeFileSync(p, JSON.stringify(state, null, 2), 'utf8');
  } catch { /* state is best-effort, never block the turn */ }
}

function nextVersion(state, payload) {
  const n = Number(state && state.version) || 0;
  const key = sessionKey(payload).replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase();
  return 'TIGER-' + key + '-v' + (n + 1) + '-' + Date.now().toString(36).toUpperCase();
}

function freezePending(state, payload, versionId) {
  const p = state && state.pending;
  if (!p) throw new Error('没有待确认的需求摘要，不能冻结基准');
  state.version = (Number(state.version) || 0) + 1;
  state.baseline = {
    versionId: versionId || nextVersion(state, payload),
    summary: String(p.summary || ''),
    hard: p.hard || {},
    soft: Array.isArray(p.soft) ? p.soft : [],
    request: String(p.request || ''),
    frozenAt: new Date().toISOString(),
  };
  state.pending = null;
  return state.baseline;
}

function clearState(cfg, payload) {
  try { fs.rmSync(statePath(cfg, payload), { force: true }); } catch { /* ignore */ }
}

module.exports = { userDataDir, sessionKey, statePath, loadState, saveState, nextVersion, freezePending, clearState };
