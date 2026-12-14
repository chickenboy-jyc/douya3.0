/**
 * sessions.archive.jsonl —— 渲染层滚动窗口丢弃的旧消息归档（P0，2026-11-20）。
 * 只负责 append，不参与当前会话重建；用于「清理后还能查旧记录」。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FILE = 'sessions.archive.jsonl';
const LIMIT = 16 * 1024 * 1024;

function append(dir, payload) {
  try {
    const p = path.join(dir, FILE);
    let size = 0;
    try { size = fs.statSync(p).size; } catch { size = 0; }
    if (size > LIMIT) {
      try { fs.renameSync(p, p + '.1'); } catch { /* ignore */ }
    }
    const rec = {
      ts: new Date().toISOString(),
      sessionId: String((payload && payload.sessionId) || ''),
      reason: String((payload && payload.reason) || 'window-trim'),
      messages: Array.isArray(payload && payload.messages) ? payload.messages : [],
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(p, JSON.stringify(rec) + '\n', 'utf8');
    return { ok: true, file: p };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function read(dir, opts) {
  const o = opts || {};
  const sid = String(o.sessionId || '');
  const limit = Number(o.limit) > 0 ? Math.min(Number(o.limit), 500) : 200;
  const offset = Number(o.offset) > 0 ? Number(o.offset) : 0;
  try {
    const p = path.join(dir, FILE);
    const files = [p + '.1', p].filter((f) => { try { return fs.existsSync(f); } catch { return false; } });
    if (!files.length) return { ok: true, messages: [], file: p };
    const out = [];
    for (const f of files) {
      const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        let rec; try { rec = JSON.parse(line); } catch { continue; }
        if (sid && String(rec.sessionId || '') !== sid) continue;
        for (const m of (Array.isArray(rec.messages) ? rec.messages : [])) {
          out.push(Object.assign({}, m, { archivedAt: rec.ts, archiveReason: rec.reason || '' }));
        }
      }
    }
    const end = Math.max(0, out.length - offset);
    const start = Math.max(0, end - limit);
    return { ok: true, messages: out.slice(start, end), total: out.length, nextOffset: start > 0 ? offset + limit : null, file: p };
  } catch (e) {
    return { ok: false, messages: [], error: (e && e.message) || String(e) };
  }
}

module.exports = { FILE, append, read };
