'use strict';
/**
 * agentMediaApi.js —— `POST /api/agent/media` 的处理器（Agent 生成能力的 HTTP 入口）。
 *
 * 为什么单独一个模块、而不写进 backend.js：
 *   backend.js 是 13000+ 行的存量巨型文件（AGENTS §5.4：只减不增/单次净增 ≤20 行）。
 *   这里只做「读 body → 按 action 分流 → 结构化 JSON 返回」，业务全在 agentMediaGen。
 *   backend.js 那边只加一个 ≤20 行的分发块（见它路由表里的 `/api/agent/media`）。
 *
 * 协议（MCP 技能的 run.js 按这个调；改字段要同步改 skills/*-generate/run.js）：
 *   请求：POST JSON `{ action: 'image'|'video'|'poster', ...参数 }`
 *        - image : prompt 必填；size?（"宽*高"）、n?（1~6）、negativePrompt?
 *        - video : prompt 必填；resolution?、ratio?、duration?（2~30 或 -1）、negativePrompt?
 *        - poster: title 必填；subtitle?、points?（数组/JSON/换行串）、company?、phone?、theme?
 *   响应：`{ ok:true, action, path, kind, ... }` 或 `{ ok:false, action?, error, ... }`
 *        状态码：200 成功 / 400 参数或业务失败 / 402 未配置 key（needKey）/
 *                405 非 POST / 500 未预期异常。**错误文案原样给调用方，不吞。**
 */

const gen = require('./agentMediaGen');

const ACTIONS = ['image', 'video', 'poster'];

function msgOf(e) {
  return (e && e.message) || String(e) || '未知错误';
}

/** 统一 JSON 响应（res 也可能来自探针的假实现，所以全部 try/catch）。 */
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  try {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch (e) { /* 连接已断：没有可做的事 */ }
}

/** 默认读取 body（backend.js 会传自己的 readBody，探针传假的）。 */
function readBodyDefault(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

/** body 必须是 JSON 对象（`[]` / `"x"` / 坏 JSON 都算参数错误）。 */
function parseObject(raw) {
  let v;
  try { v = JSON.parse(raw || '{}'); }
  catch { return { ok: false, error: '请求体不是合法 JSON' }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: '请求体必须是 JSON 对象（如 {"action":"image","prompt":"..."}）' };
  return { ok: true, body: v };
}

/**
 * 处理一次请求。
 *
 * @param {object} req Node IncomingMessage（探针可传 `{method:'POST'}` 的假对象）
 * @param {object} res Node ServerResponse（探针可传 writeHead/end 的假对象）
 * @param {{dataDir?:string, readBody?:Function, workspaceRoot?:string, wanx?:object,
 *   accountScope?:object, fs?:object, now?:Function, sleep?:Function,
 *   pollMs?:number, maxWaitMs?:number}} [options]
 *   `dataDir` 生产 = `app.getPath('userData')`；`workspaceRoot` 生产 = AGENT_WORKSPACE。
 * @returns {Promise<object>} 供单测/探针直接读的响应体（真实调用时可忽略）
 */
async function handle(req, res, options) {
  const o = options && typeof options === 'object' ? options : {};
  const method = String((req && req.method) || '').toUpperCase();
  if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST（当前 ' + method + '）' });

  const readBody = typeof o.readBody === 'function' ? o.readBody : readBodyDefault;
  let raw;
  try { raw = await readBody(req); }
  catch (e) { return sendJson(res, 400, { ok: false, error: '读取请求体失败：' + msgOf(e) }); }

  const parsed = parseObject(raw);
  if (!parsed.ok) return sendJson(res, 400, { ok: false, error: parsed.error });
  const body = parsed.body;
  const action = String(body.action == null ? '' : body.action).trim().toLowerCase();

  // 生成参数统一转给 agentMediaGen；注入项只在探针里出现，生产不传。
  const genOpts = {
    userData: o.dataDir,
    workspaceRoot: o.workspaceRoot,
    wanx: o.wanx,
    accountScope: o.accountScope,
    fs: o.fs,
    now: o.now,
    sleep: o.sleep,
    pollMs: o.pollMs,
    maxWaitMs: o.maxWaitMs,
  };
  let result;
  try {
    if (action === 'image') {
      result = await gen.generateImage({
        prompt: body.prompt, size: body.size, n: body.n, negativePrompt: body.negativePrompt,
      }, genOpts);
    } else if (action === 'video') {
      result = await gen.generateVideo({
        prompt: body.prompt, resolution: body.resolution, ratio: body.ratio,
        duration: body.duration, negativePrompt: body.negativePrompt,
      }, genOpts);
    } else if (action === 'poster') {
      result = await gen.generatePoster({
        title: body.title, subtitle: body.subtitle, points: body.points,
        company: body.company, phone: body.phone, theme: body.theme,
      }, genOpts);
    } else {
      // ★ 未知 action 必须 400 且列出支持项：静默成功会让调用方在拼错时"以为生成好了"。
      return sendJson(res, 400, {
        ok: false,
        error: '未知 action：' + (action || '(空)') + '；只支持 ' + ACTIONS.join(' / '),
        actions: ACTIONS.slice(),
      });
    }
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: '生成失败（未预期异常）：' + msgOf(e) });
  }

  const out = Object.assign({ action }, result && typeof result === 'object' ? result : { ok: false, error: '生成失败（内部没有返回结果）' });
  const code = out.ok === true ? 200 : (out.needKey === true ? 402 : 400);
  return sendJson(res, code, out);
}

module.exports = { ACTIONS, handle, sendJson, parseObject };
