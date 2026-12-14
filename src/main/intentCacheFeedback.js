/**
 * 相似命中的人工否决库（T06）。
 *
 * 用户点了「不要复用」之后，**不删缓存条目**，只把这一对 (当前问法, 缓存问法) 记进压制表：
 * 删条目会让近似变体从另一条继续命中，等于没否决。
 *
 * 纪律：
 *   · 键 = (user, scope, pairHash)，pairHash 对两个归一化问法排序后哈希 —— 谁先谁后不影响；
 *   · 30 天 TTL、单文件最多 500 条；写用 tmp+rename，读按 mtime+size 缓存；
 *   · 文件坏掉时按「没有压制」处理（fail-open）：这是用户偏好，不是安全边界，
 *     坏了最多多复用一次，不应该因此关掉整个缓存。
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const CONF = require('./intentCacheConfig');

const SUPPRESS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SUPPRESS_CAP = 500;
const FILE = 'intent-cache-suppress.json';

let cache = { key: '', items: null };

function filePath(cfg) { return path.join(CONF.userDataDir(cfg), FILE); }

function pairHash(a, b) {
  const s = [String(a || ''), String(b || '')].sort().join('\u0000');
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

function readItems(cfg) {
  const p = filePath(cfg);
  let st = null;
  try { st = fs.statSync(p); } catch { st = null; }
  const key = st ? (p + '|' + st.mtimeMs + '|' + st.size) : (p + '|none');
  if (cache.key === key && cache.items) return cache.items;
  let items = [];
  if (st) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      items = j && Array.isArray(j.items) ? j.items : [];
    } catch { items = []; }
  }
  cache = { key, items };
  return items;
}

function writeItems(cfg, items) {
  const p = filePath(cfg);
  const tmp = p + '.tmp';
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ items }), 'utf8');
    let err = null;
    for (let i = 0; i < 3; i += 1) {
      try { fs.renameSync(tmp, p); err = null; break; } catch (e) { err = e; }
    }
    if (err) throw err;
    cache = { key: '', items: null };
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function active(items, now) {
  return items.filter((x) => x && typeof x.ts === 'number' && now - x.ts < SUPPRESS_TTL_MS && now >= x.ts);
}

/** 记录一次否决。返回 pairHash，便于事件里带上。 */
function suppress(cfg, opts) {
  const o = opts || {};
  const now = Number(o.now) > 0 ? Number(o.now) : Date.now();
  const pair = pairHash(o.a, o.b);
  const user = String(o.user || 'anon');
  const scope = String(o.scope || 'chat');
  const items = active(readItems(cfg), now)
    .filter((x) => !(x.user === user && x.scope === scope && x.pair === pair));
  items.push({ user, scope, pair, ts: now });
  items.sort((x, y) => x.ts - y.ts);
  writeItems(cfg, items.slice(-SUPPRESS_CAP));
  return pair;
}

function isSuppressed(cfg, opts) {
  const o = opts || {};
  const now = Number(o.now) > 0 ? Number(o.now) : Date.now();
  const pair = pairHash(o.a, o.b);
  const user = String(o.user || 'anon');
  const scope = String(o.scope || 'chat');
  return active(readItems(cfg), now).some((x) => x.user === user && x.scope === scope && x.pair === pair);
}

function resetCache() { cache = { key: '', items: null }; }

module.exports = {
  SUPPRESS_TTL_MS, SUPPRESS_CAP, filePath, pairHash, suppress, isSuppressed, resetCache,
};
