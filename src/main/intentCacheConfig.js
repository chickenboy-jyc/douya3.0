/**
 * 意图缓存的**唯一配置面**（T05，2026-11-21）。
 *
 * 为什么单独一个模块：配置的「变化原因」和缓存本体不同 —— 词表/阈值会随业务改，
 * 命中逻辑不该跟着改。放一个文件里，改配置的人不用读 lookup 的实现。
 *
 * 四条硬规则（都是评审结论，不是偏好）：
 *   1) **fail-closed**：文件损坏 / 字段非法 / 正则危险 ⇒ 整个缓存关掉，回退原始链路；
 *      绝不「带着半份配置继续跑」。
 *   2) **正则安全**：禁嵌套量词、限长 200、必须能编译；命中 ReDoS 会把主进程卡死。
 *   3) **只有语义字段进哈希**：词表 / 正则 / 相似度 / 答案上限 / 归一化版本。
 *      改 ttl、改 maxEntries、开关缓存**不**该让旧条目失效。
 *   4) **不重启生效**：按 mtime+size 缓存解析结果，改文件下一轮就生效。
 *
 * 语义哈希（epoch）混进缓存键：词表一变，旧条目自然不可达，不需要手工清缓存。
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_SKIP_WORDS = [
  '库存', '库存量', '有没有货', '现货', '价格', '报价', '多少钱', '订单', '物流', '快递',
  '实时', '今天', '今日', '当前', '最新', '现在', '余额', '优惠', '活动价', '到货', '发货',
];

const DEFAULT_CONFIG = {
  enabled: true,
  ttlMs: 60 * 60 * 1000,
  maxEntries: 200,
  similarity: 0.9,
  maxAnswerChars: 8000,
  skipWords: DEFAULT_SKIP_WORDS.slice(),
  skipPatterns: [],
};

function userDataDir(cfg) {
  return (cfg && cfg.userDataDir) || process.env.DOUYA_USER_DATA_DIR
    || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'douya-claw');
}
function configPath(cfg) { return path.join(userDataDir(cfg), 'intent-cache.config.json'); }

/** 语义指纹：只覆盖「会让旧答案失效」的字段。 */
function semanticHash(conf) {
  const body = JSON.stringify({
    normVersion: 2,
    similarity: conf.similarity,
    maxAnswerChars: conf.maxAnswerChars,
    skipWords: conf.skipWords.slice().sort(),
    skipPatterns: conf.skipPatterns.slice().sort(),
  });
  return crypto.createHash('sha1').update(body).digest('hex').slice(0, 12);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 正则安全检查。拒绝的是**能造成灾难性回溯**的形态，不是所有复杂写法：
 *   · 长度 > 200（长正则本身就是可疑信号）
 *   · 嵌套量词 `(x+)+` / `(x*)*` / `(x+)*` —— ReDoS 的经典形态
 *   · 连续多个 `.*`
 *   · 编译不过
 * 拿不准的写法一律判非法：配置写错是低频事件，放行一个坏正则是高频事故。
 */
function checkPattern(p) {
  const s = String(p == null ? '' : p);
  if (!s) return '空正则';
  if (s.length > 200) return '正则过长（>200）';
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(s)) return '嵌套量词（ReDoS 风险）';
  if (/(\.\*){2,}/.test(s)) return '连续 .*';
  try { new RegExp(s); } catch (e) { return '无法编译：' + ((e && e.message) || e); }
  return '';
}

function isNum(v, lo, hi) {
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
}

/**
 * 校验并规范化。返回值永远是 `{ok, conf, reason}`：
 *   ok=false 时 conf 是「关闭态」的默认配置，调用方据此 fail-closed。
 */
function validate(raw) {
  const bad = (reason) => ({
    ok: false,
    reason,
    conf: Object.assign({}, DEFAULT_CONFIG, { enabled: false }),
    epoch: semanticHash(DEFAULT_CONFIG),
  });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('配置不是对象');
  const c = Object.assign({}, DEFAULT_CONFIG, raw);

  if (typeof c.enabled !== 'boolean') return bad('enabled 必须是布尔');
  if (!isNum(c.ttlMs, 60 * 1000, 24 * 60 * 60 * 1000)) return bad('ttlMs 超出 1 分钟~24 小时');
  if (!Number.isInteger(c.maxEntries) || c.maxEntries < 1 || c.maxEntries > 1000) return bad('maxEntries 必须是 1~1000 的整数');
  if (!isNum(c.similarity, 0.5, 1)) return bad('similarity 必须在 0.5~1');
  if (!Number.isInteger(c.maxAnswerChars) || c.maxAnswerChars < 100 || c.maxAnswerChars > 50000) {
    return bad('maxAnswerChars 必须是 100~50000 的整数');
  }
  if (!Array.isArray(c.skipWords) || c.skipWords.length > 200) return bad('skipWords 必须是数组且 ≤200 项');
  for (const w of c.skipWords) {
    if (typeof w !== 'string' || !w || w.length > 20) return bad('skipWords 里有非字符串或超长词');
  }
  if (!Array.isArray(c.skipPatterns) || c.skipPatterns.length > 50) return bad('skipPatterns 必须是数组且 ≤50 项');
  for (const p of c.skipPatterns) {
    const why = checkPattern(p);
    if (why) return bad('skipPatterns 非法：' + why);
  }

  const conf = {
    enabled: c.enabled,
    ttlMs: c.ttlMs,
    maxEntries: c.maxEntries,
    similarity: c.similarity,
    maxAnswerChars: c.maxAnswerChars,
    skipWords: c.skipWords.slice(),
    skipPatterns: c.skipPatterns.slice(),
  };
  const matcher = buildMatcher(conf);
  return { ok: true, reason: '', conf, epoch: semanticHash(conf), matcher };
}

/** 组合跳过匹配器：配置词（转义成字面量）+ 配置正则。 */
function buildMatcher(conf) {
  const parts = [];
  if (conf.skipWords.length) parts.push(conf.skipWords.map(escapeRe).join('|'));
  for (const p of conf.skipPatterns) parts.push('(?:' + p + ')');
  if (!parts.length) return null;
  try { return new RegExp(parts.join('|'), 'i'); } catch { return null; }
}

/** 主进程内按 mtime+size 缓存；`resetConfigCache()` 只给测试用。 */
let cached = { key: '', value: null };

function loadConfig(cfg) {
  const p = configPath(cfg);
  let st = null;
  try { st = fs.statSync(p); } catch { st = null; }
  const key = st ? (p + '|' + st.mtimeMs + '|' + st.size) : (p + '|none');
  if (cached.key === key && cached.value) return cached.value;

  let result;
  if (!st) {
    const conf = Object.assign({}, DEFAULT_CONFIG);
    result = { ok: true, reason: 'no-file', conf, epoch: semanticHash(conf), matcher: buildMatcher(conf) };
  } else {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {
      result = validate(null);
      result.reason = 'JSON 解析失败：' + ((e && e.message) || e);
    }
    if (!result) result = validate(raw);
  }
  cached = { key, value: result };
  return result;
}

function resetConfigCache() { cached = { key: '', value: null }; }

module.exports = {
  DEFAULT_CONFIG, DEFAULT_SKIP_WORDS, configPath, loadConfig, validate, semanticHash,
  checkPattern, resetConfigCache, buildMatcher, userDataDir,
};
