/**
 * webSearchProviders.js —— 主进程「真实联网检索」的 provider 实现（纯 Node，可单测）。
 *
 * ────────────────────────────────────────────────────────────────────────────
 * 为什么要这个模块（背景）
 * ────────────────────────────────────────────────────────────────────────────
 * 产品里的 searchWeb() 走的是内网 LLM 网关的 enable_search 参数，但该网关
 * **静默忽略**这个参数（详见 src/renderer/services/webSearchHealth.js 顶部注释）——
 * 也就是说，那条链路「从来没真的上过网」。结果是经营诊断 11 维 / 竞品分析 / GEO 曝光
 * 把模型凭训练记忆的推断标成「来源：联网检索」，是假标签。
 *
 * 本模块提供**真·检索**：直连第三方搜索 API（Tavily / 博查）拿真实网页结果，
 * 并在两者都不可用（如 keyless Tavily 被 429 限流、bocha 未配 key）时，
 * 用**免 key 的 HTML 搜索页抓取**（DuckDuckGo → Bing）兜底；结果交给上层
 * （webSearch.js 的 searchWebGrounded）注入 prompt，让模型「有据可查」地作答。
 *
 * ────────────────────────────────────────────────────────────────────────────
 * provider 链式降级（顺序固定）
 * ────────────────────────────────────────────────────────────────────────────
 *   1) 配了 tavilyApiKey         → tavily-key      （Authorization: Bearer <key>）
 *   2) 否则 / 或 tavily 无果      → tavily-keyless  （X-Tavily-Access-Mode: keyless，免 key）
 *   3) tavily 失败或确实无结果，
 *      且配了 bochaApiKey        → bocha           （国内可直连，需 key）
 *   4) tavily/bocha 都失败（或 bocha 未配）→ ddg-html（DuckDuckGo HTML，免 key）
 *   5) ddg-html 也失败                 → bing-html（Bing HTML，免 key）
 * 每次返回都记录**实际生效的 provider**，供来源文案使用。
 *
 * 【2026-11-13 · 老板实测一键建档失败：tavily HTTP 429】
 *   keyless Tavily 是共享免费池，会被限流（429）。原来链到 bocha 就断了，而 bocha 没配 key
 *   ⇒ 整条检索链失败 ⇒ 企业大脑一键建档、竞品分析、GEO 一起坏。
 *   修法两道：
 *     ① tavily（及 bocha）遇到 429 先**短退避重试一次**（默认 800ms），仍失败才降级；
 *     ② 新增**免 key 的 HTML 抓取兜底**（DuckDuckGo → Bing），纯 Node fetch + 正则解析 HTML，
 *        零第三方依赖；抓不到就如实报错，绝不伪造结果。
 *   ⚠️ 诚实边界：HTML 兜底只认「真的解析出标题 + 真实 http(s) URL」的条目；
 *      风控/验证码页**整页判失败**（不是"没搜到"），错误里说明原因。
 *
 * ────────────────────────────────────────────────────────────────────────────
 * 红线（本模块严格遵守）
 * ────────────────────────────────────────────────────────────────────────────
 *   · 不引入任何第三方 npm 依赖，只用 Node 内置 fetch / AbortController；
 *   · apiKey **只在主进程**使用，绝不写进返回值（返回值里不含任何 key 字段）；
 *   · 严格区分「失败」与「确实没搜到」：
 *       网络错 / HTTP 非 2xx / 解析失败  → ok:false + error；
 *       HTTP 200 但结果为空数组          → ok:true, results:[]（这是"真没查到"，不是失败）；
 *   · 超时用「AbortController 取消 + Promise.race 兜底」双保险，保证即使注入的
 *     fetch 不理会 signal 也不会挂起。
 *
 * 为什么单独成模块（而不是全写在 backend.js 里）：backend.js 顶部 require 了
 * skills/connectors/experts/stt 等重依赖（部分触及 electron），在纯 node 单测里没法直接
 * require。provider 逻辑抽到这里后，可用 createRequire 直接加载并注入假 fetch 做单测，
 * 与 backend.js 现有的 handleXxx 路由风格并存（路由仍在 backend.js 注册，不另起一套）。
 */

/**
 * @typedef {Object} WebSearchResult
 * @property {string} title         标题
 * @property {string} url           原文链接
 * @property {string} content       摘要/正文片段
 * @property {number|undefined} score   相关性分数（provider 提供时）
 * @property {string} publishedDate 发布时间（provider 提供时，可能为空串）
 * @property {string} siteName      站点名（provider 提供时；tavily 无此字段则从域名推断）
 */

/**
 * @typedef {Object} WebSearchOutcome
 * @property {boolean} ok
 * @property {string} provider      实际生效（或最后尝试）的 provider 名
 * @property {number} elapsedMs
 * @property {WebSearchResult[]} results
 * @property {string} error         失败原因（ok:true 时为 ''）
 */

/** 默认检索条数。 */
const DEFAULT_COUNT = 5;
/** 条数上限（防滥用 / 防把 prompt 撑爆）。 */
const MAX_COUNT = 20;
/** 查询词长度上限。 */
const MAX_QUERY_LEN = 500;
/** 默认超时（毫秒）。 */
const DEFAULT_TIMEOUT_MS = 12000;

/** Tavily 检索端点。 */
const TAVILY_URL = 'https://api.tavily.com/search';
/** 博查检索端点（国内）。 */
const BOCHA_URL = 'https://api.bochaai.com/v1/web-search';
/** DuckDuckGo HTML 端点（免 key；POST 表单等价于网页搜索）。 */
const DDG_URL = 'https://html.duckduckgo.com/html/';
/** Bing HTML 端点（免 key；GET 搜索页）。 */
const BING_URL = 'https://www.bing.com/search';
/** 429 短退避重试的默认等待（毫秒）。 */
const RETRY_429_DELAY_MS = 800;
/** 免 key 兜底单次请求超时上限（毫秒）：抓 HTML 是最后一级，不能把整体拖太久。 */
const FALLBACK_TIMEOUT_MS = 10000;
/** HTML 兜底请求的 UA（不带浏览器 UA 会被直接拒绝/返回验证页）。 */
const KEYLESS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** 风控 / 人机验证页特征：命中 ⇒ 整页判失败，不当成「没搜到」。 */
const BLOCKED_PAGE_RE =
  /anomaly-modal|challenge-form|challenge-platform|captcha|unusual traffic|verify you are human|人机验证|访问异常|请求过于频繁|automated queries/i;

/**
 * 清洗查询词：非字符串 → ''；去控制字符 → 压空白 → 截断到上限。
 * @param {unknown} raw
 * @returns {string} 合法查询词；不合法时为空串
 */
function sanitizeSearchQuery(raw) {
  if (typeof raw !== 'string') return '';
  // 去掉 C0/C1 控制字符与 DEL（含 \n \t \r 等），统一换成空格后再压空白
  let s = raw.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > MAX_QUERY_LEN) s = s.slice(0, MAX_QUERY_LEN);
  return s;
}

/**
 * 归一化条数：非法 / <=0 → 默认 5；否则夹在 [1, 20]。
 * @param {unknown} n
 * @returns {number}
 */
function normalizeCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_COUNT;
  return Math.min(MAX_COUNT, Math.max(1, Math.floor(v)));
}

/**
 * 归一化超时：非法 / <=0 → 默认 12000。
 * @param {unknown} ms
 * @returns {number}
 */
function normalizeTimeout(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.floor(v);
}

/**
 * 从 URL 推断站点名（去掉 www. 前缀）。tavily 不返回站点名时兜底。
 * @param {string} url
 * @returns {string}
 */
function siteFromUrl(url) {
  try {
    const h = new URL(String(url || '')).hostname.replace(/^www\./i, '');
    return h || '';
  } catch {
    return '';
  }
}

/**
 * 解码 HTML 实体（免 key 兜底抓的是 HTML，标题/摘要里一定有实体）。
 * 只处理安全子集：具名实体 + 十进制/十六进制数字实体；未知实体保持原样。
 * @param {string} s
 * @returns {string}
 */
function decodeHtmlEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(s == null ? '' : s)
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (m, name) => (Object.prototype.hasOwnProperty.call(named, name.toLowerCase()) ? named[name.toLowerCase()] : m));
}

/**
 * 去 HTML 标签 + 解实体 + 压空白（标题/摘要清洗）。
 * @param {string} html
 * @returns {string}
 */
function stripHtml(html) {
  return decodeHtmlEntities(
    String(html == null ? '' : html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从一段 HTML 属性串里取 href（单双引号都认）。
 * @param {string} attrs
 * @returns {string}
 */
function hrefOf(attrs) {
  const m = String(attrs || '').match(/\bhref\s*=\s*("([^"]*)"|'([^']*)')/i);
  return m ? String(m[2] != null ? m[2] : m[3] || '').trim() : '';
}

/**
 * DuckDuckGo 的结果链接是跳转链接（`//duckduckgo.com/l/?uddg=<encoded>&rut=...`），
 * 这里解回真实 URL；解不出来就丢弃（绝不把跳转链接当来源）。
 * @param {string} href
 * @param {string} [base]
 * @returns {string}
 */
function unwrapDdgUrl(href, base) {
  let u = decodeHtmlEntities(String(href || '').trim());
  if (!u) return '';
  if (u.startsWith('//')) u = 'https:' + u;
  try {
    const parsed = new URL(u, base || 'https://duckduckgo.com');
    if (/(^|\.)duckduckgo\.com$/i.test(parsed.hostname) && /^\/l\/?/i.test(parsed.pathname)) {
      const target = parsed.searchParams.get('uddg') || '';
      return /^https?:\/\//i.test(target) ? target : '';
    }
    if (!/^https?:\/\//i.test(u)) return '';
    return u;
  } catch {
    return '';
  }
}

/**
 * Bing 的结果链接可能是 `/ck/a?...&u=a1<base64url>` 跳转链接；解回真实 URL，解不出就丢弃。
 * @param {string} href
 * @returns {string}
 */
function unwrapBingUrl(href) {
  let u = decodeHtmlEntities(String(href || '').trim());
  if (!u) return '';
  if (u.startsWith('//')) u = 'https:' + u;
  try {
    const parsed = new URL(u, 'https://www.bing.com');
    if (/(^|\.)bing\.com$/i.test(parsed.hostname) && /^\/ck\/a/i.test(parsed.pathname)) {
      const enc = parsed.searchParams.get('u') || '';
      if (!enc) return '';
      const b64 = enc.startsWith('a1') ? enc.slice(2) : enc;
      const decoded = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      return /^https?:\/\//i.test(decoded) ? decoded : '';
    }
    return /^https?:\/\//i.test(u) ? u : '';
  } catch {
    return '';
  }
}

/**
 * 组装一条标准 WebSearchResult；缺链接 / 缺标题正文的一律丢弃（不伪造条目）。
 * @param {string} titleHtml
 * @param {string} url
 * @param {string} contentHtml
 * @returns {WebSearchResult|null}
 */
function makeHtmlResult(titleHtml, url, contentHtml) {
  const title = stripHtml(titleHtml);
  const content = stripHtml(contentHtml);
  const u = String(url || '').trim();
  if (!u || !/^https?:\/\//i.test(u)) return null;
  if (!title && !content) return null;
  return {
    title,
    url: u,
    content,
    score: undefined,
    publishedDate: '',
    siteName: siteFromUrl(u),
  };
}

/** 结果去重（按 URL）+ 截断到条数上限。 */
function dedupeResults(list, count) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || !r.url || seen.has(r.url)) continue;
    seen.add(r.url);
    out.push(r);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * 解析 DuckDuckGo HTML 结果页（纯函数，便于单测注入脏 HTML）。
 * 识别 `result__body` 结果块；每块取 `result__a` 的标题+链接、`result__snippet` 的摘要。
 * 解析不出任何条目 → 返回 []（由调用方判定「真没搜到」还是「风控页」）。
 * @param {string} html
 * @param {number} [count=5]
 * @returns {WebSearchResult[]}
 */
function parseDuckDuckGoHtml(html, count = DEFAULT_COUNT) {
  const raw = String(html == null ? '' : html);
  const out = [];
  const blocks = raw.split(/<div[^>]*class="[^"]*result__body[^"]*"[^>]*>/i).slice(1);
  const pickAnchor = (block) =>
    block.match(/<a\b((?=[^>]*\bresult__a\b)[^>]*)>([\s\S]*?)<\/a>/i) ||
    block.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
  for (const block of blocks) {
    const a = pickAnchor(block);
    if (!a) continue;
    const url = unwrapDdgUrl(hrefOf(a[1]));
    const snip = block.match(/<a\b((?=[^>]*\bresult__snippet\b)[^>]*)>([\s\S]*?)<\/a>/i)
      || block.match(/<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
      || block.match(/<span[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const snippetHtml = snip ? (snip.length > 2 ? snip[2] : snip[1]) : '';
    const item = makeHtmlResult(a[2], url, snippetHtml);
    if (item) out.push(item);
  }
  // 兜底：有些页面没有 result__body 包裹，直接扫 result__a 锚点（摘要留空，仍算真实条目）
  if (out.length === 0) {
    const re = /<a\b((?=[^>]*\bresult__a\b)[^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const item = makeHtmlResult(m[2], unwrapDdgUrl(hrefOf(m[1])), '');
      if (item) out.push(item);
    }
  }
  return dedupeResults(out, normalizeCount(count));
}

/**
 * 解析 Bing HTML 结果页（纯函数）。识别 `b_algo` 结果块：
 * `<li class="b_algo"><h2><a href=...>title</a></h2>...<p>snippet</p></li>`。
 * @param {string} html
 * @param {number} [count=5]
 * @returns {WebSearchResult[]}
 */
function parseBingHtml(html, count = DEFAULT_COUNT) {
  const raw = String(html == null ? '' : html);
  const out = [];
  const blocks = raw.split(/<li[^>]*class="[^"]*b_algo[^"]*"[^>]*>/i).slice(1);
  for (const block of blocks) {
    const a = block.match(/<h2[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/i) || block.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const url = unwrapBingUrl(hrefOf(a[1]));
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const item = makeHtmlResult(a[2], url, p ? p[1] : '');
    if (item) out.push(item);
  }
  return dedupeResults(out, normalizeCount(count));
}

/**
 * 读取 HTML 响应体（统一错误文案；注入的假 fetch 也要有 text()）。
 * @param {object} res
 * @param {string} provider
 * @returns {Promise<string>}
 */
async function readHtmlBody(res, provider) {
  if (!res || typeof res.text !== 'function') throw new Error(provider + ' 返回体不可读（缺少 text()）');
  try {
    return String(await res.text());
  } catch {
    throw new Error(provider + ' 返回解析失败（读取 HTML 出错）');
  }
}

/**
 * 命中风控 / 验证页 ⇒ 抛错（这是「失败」，不是「没搜到」）。
 * @param {string} html
 * @param {string} provider
 * @param {number} [status]
 */
function assertNotBlockedPage(html, provider, status) {
  if (BLOCKED_PAGE_RE.test(String(html || ''))) {
    throw new Error(provider + ' 返回风控/验证页（HTTP ' + (status || 200) + '，可能被限流）');
  }
}

/**
 * 带超时的 fetch：AbortController 负责真正中断网络，Promise.race 负责兜底
 * （即使注入的 fetch 实现不理会 signal，也不会把调用方挂死）。
 * @param {Function} fetchImpl
 * @param {string} url
 * @param {object} opts
 * @param {number} timeoutMs
 * @returns {Promise<Response>}
 */function fetchWithTimeout(fetchImpl, url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const req = Promise.resolve().then(() => fetchImpl(url, { ...opts, signal: ctrl.signal }));
  // 超时先返回时，真正的 fetch 之后可能仍以 AbortError 拒绝 → 提前吞掉，避免 unhandledRejection
  req.catch(() => {});
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      try { ctrl.abort(); } catch { /* 注入实现可能无 abort */ }
      reject(new Error('检索超时（' + timeoutMs + 'ms）'));
    }, timeoutMs);
  });
  return Promise.race([req, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 造一个带 HTTP status 的错误（供上层判断 429 是否需要退避重试）。
 * @param {string} provider
 * @param {object} res 响应对象（可能为空）
 * @returns {Error & {status:number}}
 */
function httpError(provider, res) {
  const status = res && typeof res.status === 'number' ? res.status : 0;
  const err = new Error(provider + ' HTTP ' + (res ? res.status : '无响应'));
  err.status = status;
  return err;
}

/**
 * Tavily 检索。
 * @param {object} p
 * @param {string} p.query
 * @param {number} p.count
 * @param {string} [p.freshness] 天数（正整数）时映射为 Tavily 的 days
 * @param {string} p.apiKey 有 key → key 模式；空 → keyless 模式
 * @param {Function} p.fetchImpl
 * @param {number} p.timeoutMs
 * @returns {Promise<WebSearchResult[]>} 成功返回结果数组（可为空）；失败抛异常
 */
async function searchTavily({ query, count, freshness, apiKey, fetchImpl, timeoutMs }) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  else headers['X-Tavily-Access-Mode'] = 'keyless';
  const body = { query, max_results: count };
  const days = Number(freshness);
  if (Number.isFinite(days) && days > 0) body.days = Math.floor(days);
  const res = await fetchWithTimeout(fetchImpl, TAVILY_URL, { method: 'POST', headers, body: JSON.stringify(body) }, timeoutMs);
  if (!res || !res.ok) {
    throw httpError('tavily', res);
  }
  let j;
  try {
    j = await res.json();
  } catch {
    throw new Error('tavily 返回解析失败');
  }
  const list = j && Array.isArray(j.results) ? j.results : [];
  return list.map((r) => ({
    title: String((r && r.title) || '').trim(),
    url: String((r && r.url) || '').trim(),
    content: String((r && r.content) || '').trim(),
    score: typeof (r && r.score) === 'number' ? r.score : undefined,
    publishedDate: String((r && r.published_date) || '').trim(),
    siteName: siteFromUrl(r && r.url),
  })).filter((r) => r.url || r.title || r.content);
}

/**
 * 博查 AI 检索（国内，需 key）。
 * @param {object} p
 * @param {string} p.query
 * @param {number} p.count
 * @param {string} [p.freshness] 透传给博查（noLimit/oneDay/oneWeek/oneMonth/oneYear）
 * @param {string} p.apiKey
 * @param {Function} p.fetchImpl
 * @param {number} p.timeoutMs
 * @returns {Promise<WebSearchResult[]>} 成功返回结果数组（可为空）；失败抛异常
 */
async function searchBocha({ query, count, freshness, apiKey, fetchImpl, timeoutMs }) {
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey };
  const body = {
    query,
    count,
    summary: true,
    freshness: typeof freshness === 'string' && freshness.trim() ? freshness.trim() : 'noLimit',
  };
  const res = await fetchWithTimeout(fetchImpl, BOCHA_URL, { method: 'POST', headers, body: JSON.stringify(body) }, timeoutMs);
  if (!res || !res.ok) {
    throw httpError('bocha', res);
  }
  let j;
  try {
    j = await res.json();
  } catch {
    throw new Error('bocha 返回解析失败');
  }
  const pages = j && j.data && j.data.webPages && Array.isArray(j.data.webPages.value) ? j.data.webPages.value : [];
  return pages.map((r) => ({
    title: String((r && r.name) || '').trim(),
    url: String((r && r.url) || '').trim(),
    content: String((r && (r.summary || r.snippet)) || '').trim(),
    score: typeof (r && r.score) === 'number' ? r.score : undefined,
    publishedDate: String((r && r.datePublished) || '').trim(),
    siteName: String((r && r.siteName) || '').trim() || siteFromUrl(r && r.url),
  })).filter((r) => r.url || r.title || r.content);
}

/**
 * DuckDuckGo HTML 检索（免 key 兜底）。
 *
 * 2026-11-17 修：原来用 POST 表单抓 html.duckduckgo.com，实测中文 query 会拿到
 * 空结果/风控页，降级到 Bing HTML —— 而 Bing 现在对中文 query 会返回与 query
 * 无关的通用结果（实测「豆芽 AI 桌面助手」返回 OpenAI/Windows 帮助页），
 * 用户看到的就是「搜索很弱」。
 * 直接 GET `?q=...&kl=cn-zh` 实测稳定返回相关结果，所以先 GET；
 * GET 失败或解析 0 条时再退回旧的 POST 形态。
 *
 * @param {object} p
 * @param {string} p.query
 * @param {number} p.count
 * @param {Function} p.fetchImpl
 * @param {number} p.timeoutMs
 * @returns {Promise<WebSearchResult[]>} 成功返回结果数组（可为空）；失败抛异常
 */
async function searchDuckDuckGoHtml({ query, count, fetchImpl, timeoutMs }) {
  const url = DDG_URL + '?q=' + encodeURIComponent(query) + '&kl=cn-zh';
  const res = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: 'GET',
      headers: {
        'User-Agent': KEYLESS_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: 'https://duckduckgo.com/',
      },
    },
    Math.min(normalizeTimeout(timeoutMs), FALLBACK_TIMEOUT_MS),
  );
  if (!res || !res.ok) throw httpError('ddg', res);
  const html = await readHtmlBody(res, 'ddg');
  assertNotBlockedPage(html, 'ddg', res.status);
  const parsed = parseDuckDuckGoHtml(html, count);
  if (parsed.length > 0) return parsed;

  // GET 拿到了页面但解析 0 条：再试旧 POST 形态（部分网络下 POST 才给结果页）。
  const body = 'q=' + encodeURIComponent(query) + '&kl=cn-zh';
  const res2 = await fetchWithTimeout(
    fetchImpl,
    DDG_URL,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': KEYLESS_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: 'https://duckduckgo.com/',
      },
      body,
    },
    Math.min(normalizeTimeout(timeoutMs), FALLBACK_TIMEOUT_MS),
  );
  if (!res2 || !res2.ok) return parsed;
  const html2 = await readHtmlBody(res2, 'ddg');
  assertNotBlockedPage(html2, 'ddg', res2.status);
  return parseDuckDuckGoHtml(html2, count);
}

/**
 * Bing HTML 检索（免 key 兜底，DDG 之后的最后一级）。
 * @param {object} p
 * @param {string} p.query
 * @param {number} p.count
 * @param {Function} p.fetchImpl
 * @param {number} p.timeoutMs
 * @returns {Promise<WebSearchResult[]>} 成功返回结果数组（可为空）；失败抛异常
 */
async function searchBingHtml({ query, count, fetchImpl, timeoutMs }) {
  const url =
    BING_URL + '?q=' + encodeURIComponent(query) + '&setlang=zh-Hans&form=QBLH&count=' + normalizeCount(count);
  const res = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: 'GET',
      headers: {
        'User-Agent': KEYLESS_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    },
    Math.min(normalizeTimeout(timeoutMs), FALLBACK_TIMEOUT_MS),
  );
  if (!res || !res.ok) throw httpError('bing', res);
  const html = await readHtmlBody(res, 'bing');
  assertNotBlockedPage(html, 'bing', res.status);
  return parseBingHtml(html, count);
}

/** 等待 ms（429 短退避用；可注入 retryDelayMs 便于单测不真等）。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

/** 是否是 HTTP 429（兼容注入实现只带 message 的情况）。 */
function isRateLimited(err) {
  return Number(err && err.status) === 429 || /HTTP 429\b/.test(String((err && err.message) || ''));
}

/**
 * 跑一个 provider；遇到 429 先短退避**重试一次**，仍失败才把错误抛给上层降级。
 * @param {() => Promise<Array>} fn 单次尝试
 * @param {number} retryDelayMs 退避等待
 * @returns {Promise<{results:Array, retried:boolean}>}
 */
async function attemptWith429Retry(fn, retryDelayMs) {
  try {
    return { results: await fn(), retried: false };
  } catch (e) {
    if (!isRateLimited(e)) throw e;
    await sleep(retryDelayMs);
    try {
      return { results: await fn(), retried: true };
    } catch (e2) {
      const err = new Error(((e2 && e2.message) || String(e2)) + '（429 已退避重试 1 次仍失败）');
      err.status = Number(e2 && e2.status) || 429;
      err.retried = true;
      throw err;
    }
  }
}

/**
 * 查询词的相关性词元：
 *   · 英文/数字按空白与标点切词（长度≥2，去常见虚词）；
 *   · 中文按连续汉字段切 bigram（「豆芽 AI 桌面助手」→ 豆芽 / 桌面 / 面助 / 助手）。
 * 用于过滤免 key HTML 兜底的「整页跑偏」结果 —— 这类页面能解析出条目，但和 query
 * 毫无关系（实测 Bing 中文 query 会返回 OpenAI/Windows 帮助页）。命不中词元就丢，
 * 宁可无结果也不把垃圾当资料交给模型。
 */
function queryRelevanceTerms(query) {
  const s = String(query || '').toLowerCase();
  const terms = new Set();
  for (const w of s.split(/[^\p{L}\p{N}]+/u)) {
    if (w.length >= 2 && !/^(ai|app|the|and|for|with|how|what|is|of|to)$/.test(w)) terms.add(w);
  }
  const cjk = s.match(/[\u3400-\u9fff]{2,}/g) || [];
  for (const seg of cjk) {
    for (let i = 0; i < seg.length - 1; i += 1) terms.add(seg.slice(i, i + 2));
  }
  return Array.from(terms);
}

/** 过滤 HTML 兜底结果：标题/摘要/URL 至少命中一个 query 词元；没有可判定词元时不过滤。 */
function filterRelevantResults(query, results) {
  const list = Array.isArray(results) ? results : [];
  const terms = queryRelevanceTerms(query);
  if (!terms.length) return list;
  return list.filter((r) => {
    const hay = (String((r && r.title) || '') + ' ' + String((r && r.content) || '') + ' ' + String((r && r.url) || '')).toLowerCase();
    return terms.some((t) => hay.includes(t));
  });
}

/**
 * 跑一次真实联网检索（provider 链式降级）。
 *
 * 语义边界（调用方务必区分，与历史契约一致）：
 *   · ok:true  + results 非空 → 真检到了资料；
 *   · ok:true  + results 为空 → **真没搜到**（provider 可用但无结果），不是失败；
 *   · ok:false             → 全部 provider 都失败，error 里逐个列出原因（不伪造结果）。
 *
 * 降级顺序：tavily →（429 重试 1 次）→ bocha（配了 key）→ ddg-html → bing-html。
 * @param {object} p
 * @param {string} p.query            查询词（会做清洗校验）
 * @param {number} [p.count]          条数，默认 5，上限 20
 * @param {string|number} [p.freshness] 时效（tavily 用天数；bocha 用枚举字符串）
 * @param {number} [p.timeoutMs]      单次请求超时，默认 12000
 * @param {string} [p.tavilyApiKey]   配了走 tavily-key，否则 tavily-keyless
 * @param {string} [p.bochaApiKey]    配了才作为降级 provider
 * @param {number} [p.retryDelayMs]   429 退避等待（默认 800ms；单测注入 0）
 * @param {Function} [p.fetchImpl]    可注入的 fetch（默认全局 fetch；单测注入假实现）
 * @returns {Promise<WebSearchOutcome>}
 */
async function runWebSearch({
  query,
  count,
  freshness,
  timeoutMs,
  tavilyApiKey = '',
  bochaApiKey = '',
  retryDelayMs = RETRY_429_DELAY_MS,
  fetchImpl,
} = {}) {
  const t0 = Date.now();
  const q = sanitizeSearchQuery(query);
  const n = normalizeCount(count);
  const ms = normalizeTimeout(timeoutMs);
  const retryMs = Number.isFinite(Number(retryDelayMs)) && Number(retryDelayMs) >= 0 ? Number(retryDelayMs) : RETRY_429_DELAY_MS;
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;

  if (!q) {
    return { ok: false, provider: 'none', elapsedMs: 0, results: [], error: '检索关键词无效（必须是非空字符串）' };
  }

  const tavilyProvider = tavilyApiKey ? 'tavily-key' : 'tavily-keyless';
  const errors = [];
  let lastProvider = tavilyProvider;

  // ---- 1) tavily（key 或 keyless；429 短退避重试一次）----
  let tavilyResults = null;
  try {
    const r = await attemptWith429Retry(
      () => searchTavily({
        query: q,
        count: n,
        freshness,
        apiKey: tavilyApiKey || '',
        fetchImpl: doFetch,
        timeoutMs: ms,
      }),
      retryMs,
    );
    tavilyResults = r.results;
  } catch (e) {
    // 失败原因原样进 error（含 429 重试说明），继续降级 —— 但**绝不伪造结果**。
    errors.push(tavilyProvider + '：' + ((e && e.message) || String(e)));
  }

  if (Array.isArray(tavilyResults)) {
    if (tavilyResults.length > 0) {
      return { ok: true, provider: tavilyProvider, elapsedMs: Date.now() - t0, results: tavilyResults, error: '' };
    }
    // HTTP 200 但确实无结果：不是失败。再试 bocha / 免 key 兜底，不要在这里直接返回空 ——
    // 中文 query 下 tavily 无结果很常见，直接返回会让「搜索」看起来完全不能用。
    errors.push(tavilyProvider + '：检索无结果');
  }

  // ---- 2) bocha 降级（仅当配了 key；429 同样重试一次）----
  if (bochaApiKey) {
    lastProvider = 'bocha';
    try {
      const r = await attemptWith429Retry(
        () => searchBocha({
          query: q,
          count: n,
          freshness,
          apiKey: bochaApiKey,
          fetchImpl: doFetch,
          timeoutMs: ms,
        }),
        retryMs,
      );
      return { ok: true, provider: 'bocha', elapsedMs: Date.now() - t0, results: r.results, error: '' };
    } catch (e) {
      errors.push('bocha：' + ((e && e.message) || String(e)));
    }
  }

  // ---- 3) 免 key 兜底：DuckDuckGo HTML → Bing HTML ----
  // 只有 tavily/bocha 失败（或 bocha 未配且 tavily 失败）才会走到这里。
  let lastOkProvider = '';
  const fallbacks = [
    { name: 'ddg-html', fn: searchDuckDuckGoHtml },
    { name: 'bing-html', fn: searchBingHtml },
  ];
  for (const fb of fallbacks) {
    lastProvider = fb.name;
    try {
      const raw = await fb.fn({ query: q, count: n, fetchImpl: doFetch, timeoutMs: ms });
      const results = filterRelevantResults(q, raw);
      if (results.length > 0) {
        return { ok: true, provider: fb.name, elapsedMs: Date.now() - t0, results, error: '' };
      }
      // 抓到了页面但（过滤后）0 条：算"真没搜到"，但继续试下一级（Bing 可能结果更多）。
      lastOkProvider = fb.name;
    } catch (e) {
      errors.push(fb.name + '：' + ((e && e.message) || String(e)));
    }
  }
  if (lastOkProvider) {
    return { ok: true, provider: lastOkProvider, elapsedMs: Date.now() - t0, results: [], error: '' };
  }

  // ---- 4) 全部失败：把每个 provider 的原因原样交给调用方 ----
  return {
    ok: false,
    provider: lastProvider,
    elapsedMs: Date.now() - t0,
    results: [],
    error: errors.length ? errors.join('；') : '所有检索 provider 均不可用',
  };
}

/**
 * 生成「检索 provider 就绪情况」日志文案（**绝不含 key 本身**，只说已配置/未配置）。
 * @param {{tavilyApiKey?:string, bochaApiKey?:string}} cfg
 * @returns {string}
 */
function describeProviders(cfg = {}) {
  const tavily = cfg.tavilyApiKey ? '已配置(key)' : 'keyless(免key)';
  const bocha = cfg.bochaApiKey ? '已配置(key)' : '未配置';
  return '联网检索 provider: tavily=' + tavily + '，bocha=' + bocha + '，免key兜底=DuckDuckGo→Bing（HTML 抓取）';
}

module.exports = {
  queryRelevanceTerms,
  filterRelevantResults,
  sanitizeSearchQuery,
  normalizeCount,
  normalizeTimeout,
  searchTavily,
  searchBocha,
  searchDuckDuckGoHtml,
  searchBingHtml,
  parseDuckDuckGoHtml,
  parseBingHtml,
  unwrapDdgUrl,
  unwrapBingUrl,
  decodeHtmlEntities,
  stripHtml,
  runWebSearch,
  describeProviders,
  // 常量导出（供单测断言上限等）
  DEFAULT_COUNT,
  MAX_COUNT,
  MAX_QUERY_LEN,
  DEFAULT_TIMEOUT_MS,
  TAVILY_URL,
  BOCHA_URL,
  DDG_URL,
  BING_URL,
  RETRY_429_DELAY_MS,
  FALLBACK_TIMEOUT_MS,
};
