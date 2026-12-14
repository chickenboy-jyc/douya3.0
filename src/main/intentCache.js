/**
 * 短期意图缓存 / 意图去重（P1/P2；T02 键与落盘；T06 否决/纠错/重问）。
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const CONF = require('./intentCacheConfig');
const EV = require('./intentCacheEvents');
const FB = require('./intentCacheFeedback');

const NORM_VERSION = 2;
const REASK_WINDOW_MS = 10 * 60 * 1000;
const REASK_SIMILARITY = 0.6;
const NEGATION_RE = /不对|错了|不是这个|答错了|重新答|重新回答|过时了|不准确|说错/;
const CONFIRM_RE = /^(确认|可以|没问题|同意|好的|好|行|对|嗯|ok|OK)[！!。.\s]*$/;
const ACTION_RE = /(写|创建|新建|生成|保存|导出|修改|改成|删除|安装|部署|执行|运行|脚本|代码|文件|文档|表格|PPT|ppt|方案|报告|PRD|简历|图片|视频|海报)/;
const DEFAULT_MATCHER = CONF.buildMatcher(CONF.DEFAULT_CONFIG);

/** 每个 session 最近一次命中：只放内存，重启即失效（重问检测不需要跨重启）。 */
const lastHits = new Map();
const warned = Object.create(null);

function cachePath(cfg) { return path.join(CONF.userDataDir(cfg), 'intent-cache.json'); }
function eventsPath(cfg) { return EV.eventsPath(cfg); }
function recordEvent(cfg, ev) { return EV.recordEvent(cfg, ev); }
function flushEvents() { return EV.flushEvents(); }
function stats() { return EV.stats(); }
function resetStats() { EV.resetStats(); }

function normalize(text) {
  return String(text || '')
    .toLowerCase()
      .replace(/[，。！？、；：!?;:()（）【】\[\]「」“”"'`]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function scopeOf(payload) { return String((payload && payload.scope) || 'chat'); }
function userOf(payload) { return String((payload && (payload.username || payload.user)) || 'anon'); }
function sessionOf(payload) { return String((payload && payload.sessionId) || ''); }

/** 上下文指纹：稳定排序后哈希，避免字段顺序不同被当成两个上下文。 */
function stableValue(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(stableValue);
  const out = {};
  for (const k of Object.keys(v).sort()) out[k] = stableValue(v[k]);
  return out;
}
function ctxHash(payload) {
  const c = payload && payload.context;
  if (c == null || c === '') return 'none';
  let s;
  try { s = typeof c === 'string' ? c : JSON.stringify(stableValue(c)); } catch { s = String(c); }
  if (!s || s === '{}' || s === 'null' || s === '""') return 'none';
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

/** 跳过判定：返回命中的词，便于统计「哪个词把命中率吃掉了」。 */
function matchSkip(text, matcher) {
  const t = String(text || '');
  if (matcher) {
    const d = matcher.exec(t);
    if (d) return { reason: 'dynamic', keyword: d[0] };
  }
  const a = ACTION_RE.exec(t);
  if (a) return { reason: 'action', keyword: a[0] };
  return null;
}
function isDynamic(text) { return !!DEFAULT_MATCHER && !!DEFAULT_MATCHER.exec(String(text || '')); }
function isAction(text) { return !!ACTION_RE.exec(String(text || '')); }

/** 取配置；环境变量只覆盖 similarity（负控与调试用）。 */
function confOf(cfg) {
  const r = CONF.loadConfig(cfg);
  const envSim = Number(process.env.DOUYA_INTENT_SIMILARITY);
  if (!r.ok || !Number.isFinite(envSim) || envSim <= 0) return r;
  return Object.assign({}, r, { conf: Object.assign({}, r.conf, { similarity: envSim }) });
}

function readEntries(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && Array.isArray(j.entries) ? j.entries : null;
  } catch { return null; }
}
function load(cfg) {
  const p = cachePath(cfg);
  const primary = readEntries(p);
  if (primary) return primary;
  const backup = readEntries(p + '.bak');
  return backup || [];
}
function save(cfg, entries, maxEntries) {
  const p = cachePath(cfg);
  const tmp = p + '.tmp';
  const limit = Number(maxEntries) > 0 ? Number(maxEntries) : 200;
  const body = JSON.stringify({ entries: entries.slice(-limit) });
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, body, 'utf8');
    let lastErr = null;
    for (let i = 0; i < 3; i += 1) {
      try { fs.renameSync(tmp, p); lastErr = null; break; } catch (e) { lastErr = e; }
    }
    if (lastErr) throw lastErr;
    try { fs.copyFileSync(p, p + '.bak'); } catch { /* bak 尽力而为 */ }
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    EV.bump('writeFail');
  }
}

function bigrams(s) {
  const out = new Set();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}
function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a); const B = bigrams(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  const union = A.size + B.size - inter;
  return union > 0 ? inter / union : 0;
}

/** fail-closed：配置坏了/关了，本进程内每代只记一次事件，不刷屏。 */
function blocked(cfg, r, base) {
  EV.bump('configInvalid');
  const tag = (r.ok ? 'disabled' : String(r.reason)) + '|' + r.epoch;
  if (!warned[tag]) {
    warned[tag] = 1;
    recordEvent(cfg, Object.assign({
      type: 'skip',
      reason: r.ok ? 'disabled' : 'config_invalid',
      detail: String(r.reason || ''),
    }, base));
  }
  return { hit: false, reason: r.ok ? 'disabled' : 'config_invalid' };
}

function rememberHit(payload, hit) { if (hit && hit.id) lastHits.set(sessionOf(payload), hit); }

function lookup(cfg, payload) {
  const r = confOf(cfg);
  const base = { phase: 'lookup', sessionId: sessionOf(payload), user: userOf(payload), scope: scopeOf(payload) };
  if (!r.ok || !r.conf.enabled) return blocked(cfg, r, base);

  const text = String((payload && payload.lastUserText) || '');
  if (!text) {
    recordEvent(cfg, Object.assign({ type: 'skip', reason: 'empty_text' }, base));
    return { hit: false, reason: 'empty_text' };
  }
  const skip = matchSkip(text, r.matcher);
  if (skip) {
    EV.bump('skip');
    recordEvent(cfg, Object.assign({ type: 'skip', reason: skip.reason, keyword: skip.keyword }, base));
    return { hit: false, reason: 'dynamic_or_action', keyword: skip.keyword };
  }
  const norm = normalize(text);
  if (!norm) {
    recordEvent(cfg, Object.assign({ type: 'skip', reason: 'empty_norm' }, base));
    return { hit: false, reason: 'empty_norm' };
  }
  const now = Date.now();
  const ttl = Number(cfg && cfg.intentCacheTtlMs) > 0 ? Number(cfg.intentCacheTtlMs) : r.conf.ttlMs;
  const all = load(cfg);
  const expired = all.filter((e) => e && now - e.ts >= ttl).length;
  if (expired) EV.bump('expired', expired);
  const user = userOf(payload); const scope = scopeOf(payload); const ctx = ctxHash(payload);
  const entries = all.filter((e) => e && now - e.ts < ttl && e.v === NORM_VERSION && e.epoch === r.epoch);

  const exact = entries.find((e) => e.user === user && e.scope === scope && e.norm === norm && e.ctx === ctx);
  if (exact) {
    const hitId = 'h' + now.toString(36) + Math.random().toString(36).slice(2, 6);
    rememberHit(payload, { id: hitId, norm, ctx, user, scope, ts: now });
    EV.bump('hit');
    recordEvent(cfg, Object.assign({ type: 'hit', hitId, kind: 'exact', similarity: 1 }, base));
    return { hit: true, kind: 'exact', entry: exact, similarity: 1, hitId };
  }

  let best = null;
  for (const e of entries) {
    if (!e || e.user !== user || e.scope !== scope || e.ctx !== ctx) continue;
    const score = similarity(norm, e.norm);
    if (score < r.conf.similarity) continue;
      if (FB.isSuppressed(cfg, { user, scope, a: norm, b: e.norm })) continue;
    if (!best || score > best.score) best = { score, entry: e };
  }
  if (best) {
    const hitId = 'h' + now.toString(36) + Math.random().toString(36).slice(2, 6);
    rememberHit(payload, { id: hitId, norm, ctx, user, scope, ts: now });
    EV.bump('hit');
    recordEvent(cfg, Object.assign({ type: 'hit', hitId, kind: 'similar', similarity: Number(best.score.toFixed(4)) }, base));
    return { hit: true, kind: 'similar', entry: best.entry, similarity: best.score, hitId };
  }
  EV.bump('skip');
  recordEvent(cfg, Object.assign({ type: 'skip', reason: 'miss' }, base));
  return { hit: false, reason: 'miss' };
}

function remember(cfg, payload, answer) {
  const r = confOf(cfg);
  const base = { phase: 'save', sessionId: sessionOf(payload), user: userOf(payload), scope: scopeOf(payload) };
  if (!r.ok || !r.conf.enabled) { blocked(cfg, r, base); return false; }

  const text = String((payload && payload.lastUserText) || '');
  const out = String(answer || '').trim();
  if (!text || !out) {
    recordEvent(cfg, Object.assign({ type: 'skip', reason: !text ? 'empty_text' : 'empty_answer' }, base));
    return false;
  }
  const skip = matchSkip(text, r.matcher);
  if (skip) {
    recordEvent(cfg, Object.assign({ type: 'skip', reason: skip.reason, keyword: skip.keyword }, base));
    return false;
  }
  if (out.length > r.conf.maxAnswerChars) {
    EV.bump('tooLongSkip');
    recordEvent(cfg, Object.assign({ type: 'skip', reason: 'too_long', chars: out.length }, base));
    return false; // 超长不入缓存，不静默截断
  }
  const norm = normalize(text);
  if (!norm) return false;
  const now = Date.now();
  const ttl = Number(cfg && cfg.intentCacheTtlMs) > 0 ? Number(cfg.intentCacheTtlMs) : r.conf.ttlMs;
  const user = userOf(payload); const scope = scopeOf(payload); const ctx = ctxHash(payload);
  const entries = load(cfg).filter((e) => e && now - e.ts < ttl && e.v === NORM_VERSION && e.epoch === r.epoch
    && !(e.user === user && e.scope === scope && e.norm === norm && e.ctx === ctx));
  entries.push({
    v: NORM_VERSION, epoch: r.epoch, user, scope, ctx, norm,
    text: String(text).slice(0, 500), answer: out, ts: now,
  });
  save(cfg, entries, r.conf.maxEntries);
  EV.bump('save');
  recordEvent(cfg, Object.assign({ type: 'save', answerChars: out.length }, base));
  return true;
}

function removeEntry(cfg, hit) {
  if (!hit) return false;
  const r = confOf(cfg);
  const entries = load(cfg).filter((e) => !(e && e.user === hit.user && e.scope === hit.scope
    && e.norm === hit.norm && e.ctx === hit.ctx));
  save(cfg, entries, r.ok ? r.conf.maxEntries : 200);
  return true;
}

/**
 * 每轮用户消息先跑一次：这轮是在**纠错**还是在**重问**？
 * 返回 `{corrected}`：true 表示刚删过缓存，调用方本轮应跳过缓存直接走 Pro。
 */
function noteTurn(cfg, payload, text) {
  const sid = sessionOf(payload);
  const base = { sessionId: sid, user: userOf(payload), scope: scopeOf(payload) };
  const last = sid ? lastHits.get(sid) : null;
  if (!last) return { corrected: false, reask: false };
  const now = Date.now();
  if (now - last.ts > REASK_WINDOW_MS) { lastHits.delete(sid); return { corrected: false, reask: false }; }

  const t = String(text || '');
  if (NEGATION_RE.test(t)) {
    removeEntry(cfg, last);
    lastHits.delete(sid);
    EV.bump('escape');
    recordEvent(cfg, Object.assign({ type: 'escape', reason: 'negation', ref: last.id }, base));
    return { corrected: true, reask: false };
  }
  if (CONFIRM_RE.test(t.trim())) return { corrected: false, reask: false };
  const score = similarity(normalize(t), last.norm);
  if (score >= REASK_SIMILARITY) {
    EV.bump('reask');
    recordEvent(cfg, Object.assign({ type: 'reask', ref: last.id, similarity: Number(score.toFixed(4)) }, base));
    return { corrected: false, reask: true };
  }
  return { corrected: false, reask: false };
}

/** 用户点了「不要复用」：压制这一对，不删条目。 */
function suppressPair(cfg, payload, cachedText, currentText, cachedNorm) {
  return FB.suppress(cfg, {
    user: userOf(payload),
    scope: scopeOf(payload),
    a: normalize(currentText),
    // 优先用命中时记下的 norm：entry.text 只存 500 字，长问法重新 normalize 会配错对
    b: cachedNorm ? String(cachedNorm) : normalize(cachedText),
  });
}

function resetLastHits() { lastHits.clear(); }

module.exports = {
  NORM_VERSION, REASK_WINDOW_MS, normalize, isDynamic, isAction, matchSkip, similarity, ctxHash,
  lookup, remember, cachePath, eventsPath, recordEvent, flushEvents, stats, resetStats,
  noteTurn, suppressPair, removeEntry, resetLastHits, _lastHits: lastHits,
};
