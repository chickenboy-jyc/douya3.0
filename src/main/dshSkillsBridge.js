/**
 * dshSkillsBridge.js —— 把豆芽 `skills/` 暴露成 MCP over stdio 工具（零依赖，换行分隔 JSON-RPC 2.0）。
 * 方法：initialize / notifications/initialized / ping / tools/list / tools/call。
 * 工具名：目录名 `-`→`_`；description=manifest.description；inputSchema 由 params/parameters 生成，
 * 两者都没有时用 {type:'object',additionalProperties:true}。
 *
 * ★ 执行约定（照 src/main/skills.js 的真实实现，不是猜的）：
 *   · JS 技能：run.js 导出 run(params, ctx)（skills.js 口径 `mod.run || mod.default`，这里再兼容 main）。
 *   · Python 技能：run.py 里 `def main(params)`，经与 skills.js:PY_BOOTSTRAP 逐字同源的脚本调用，
 *     参数以 argv 的 JSON 传入（sys.argv[1]=entry，sys.argv[2]=json.dumps(params)）。
 *   · 错误一律走 JSON-RPC error；stdout 只允许协议帧，日志写 stderr。
 * 不接入 connectors（商城 / GEO / 微信 token 注入）：桥不伪造 token，凭据由调用方传参。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..'); // src/main 上两级 = 仓库根
const SKILLS_DIR = process.env.DOUYA_SKILLS_DIR
  ? path.resolve(process.env.DOUYA_SKILLS_DIR)
  : path.join(REPO_ROOT, 'skills');
const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'douya-skills', version: '0.1.0' };
const DEFAULT_SKILL_TIMEOUT_MS = 60000;
const MAX_LINE_CHARS = 16 * 1024 * 1024; // 单帧上限，防没有换行的垃圾输出撑爆缓冲
const modCache = new Map(); // JS 技能模块缓存，与 skills.js 同口径

function log(...args) {
  try {
    process.stderr.write('[douya-skills] ' + args.map(String).join(' ') + '\n');
  } catch { /* stderr 坏了也不影响协议 */ }
}
// stdout 只能是协议帧：把 console.log/info 改道到 stderr。
console.log = (...a) => log(...a);
console.info = (...a) => log(...a);

// ── 技能扫描 / schema ─────────────────────────────────────────────────
/** 扫描 skills/*\/manifest.json；坏一个只跳过一个。 */
function scanSkills() {
  let names = [];
  try { names = fs.readdirSync(SKILLS_DIR).sort(); }
  catch (e) { log('无法读取技能目录', SKILLS_DIR, '-', e.message); return []; }
  const out = [];
  for (const dirName of names) {
    const dir = path.join(SKILLS_DIR, dirName);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.id = dirName;
      manifest.directory = dir;
      out.push(manifest);
    } catch (e) { log('跳过技能', dirName, '-', e.message); }
  }
  return out;
}

/** 工具名：`-` → `_`（部分客户端不接受连字符），去空白。 */
function toolNameOf(dirName) {
  return String(dirName).replace(/-/g, '_').trim();
}

/** manifest 的 UI 参数类型 → JSON Schema 基础类型（本仓只出现 text/textarea）。 */
function jsonSchemaType(type) {
  const t = String(type || '').toLowerCase();
  if (t === 'number' || t === 'int' || t === 'integer') return 'number';
  if (t === 'boolean' || t === 'bool') return 'boolean';
  if (t === 'array') return 'array';
  if (t === 'object') return 'object';
  return 'string';
}

/** params / parameters → inputSchema；都没有 → 宽松对象。 */
function buildInputSchema(manifest) {
  const params = Array.isArray(manifest.params)
    ? manifest.params
    : Array.isArray(manifest.parameters) ? manifest.parameters : null;
  if (!params) return { type: 'object', additionalProperties: true };
  const properties = {};
  const required = [];
  for (const p of params) {
    if (!p || typeof p !== 'object') continue;
    const name = p.name || p.key;
    if (!name) continue;
    const schema = { type: jsonSchemaType(p.type) };
    const desc = p.label || p.hint || p.description;
    if (desc) schema.description = String(desc);
    if (p.default !== undefined) schema.default = p.default;
    if (Array.isArray(p.enum) && p.enum.length) schema.enum = p.enum;
    properties[name] = schema;
    if (p.required === true && !required.includes(name)) required.push(name);
  }
  const schema = { type: 'object', properties };
  if (required.length) schema.required = required;
  return schema;
}

/** tools/list；工具名冲突保留先出现的并记日志。 */
function listTools() {
  const tools = [];
  const seen = new Map();
  for (const manifest of scanSkills()) {
    const name = toolNameOf(manifest.id);
    if (!name) continue;
    if (seen.has(name)) { log('工具名冲突，跳过', manifest.id, '（与', seen.get(name), '重名）'); continue; }
    seen.set(name, manifest.id);
    const description = typeof manifest.description === 'string' && manifest.description
      ? manifest.description
      : String(manifest.name || manifest.id);
    tools.push({ name, description, inputSchema: buildInputSchema(manifest) });
  }
  return tools;
}

// ── JS 技能 ───────────────────────────────────────────────────────────
/** 按 skills.js 口径加载 runner：run || default，兼容 main。 */
function loadJsRunner(manifest) {
  const runPath = path.join(manifest.directory, 'run.js');
  if (!fs.existsSync(runPath)) throw new Error('技能「' + manifest.id + '」缺少 run.js');
  let mod = modCache.get(runPath);
  if (!mod) {
    mod = require(runPath);
    modCache.set(runPath, mod);
  }
  const runner = (mod && mod.run) || (mod && mod.default) || (mod && mod.main);
  if (typeof runner !== 'function') {
    throw new Error('技能「' + manifest.id + '」的 run.js 没有导出可调用的 run/default/main 函数');
  }
  return runner;
}

/**
 * 与 skills.js 的 ctx 同形。连接器字段来自父进程通过 DOUYA_SKILL_CTX 注入的 JSON
 * （商城/GEO/微信 token 由 engine 从 config + connector-tokens 组装；桥只消费、不伪造）。
 */
let _skillCtxEnv = null;
function connectorCtx() {
  if (_skillCtxEnv) return _skillCtxEnv;
  let parsed = {};
  try {
    parsed = JSON.parse(process.env.DOUYA_SKILL_CTX || '{}') || {};
  } catch { parsed = {}; }
  _skillCtxEnv = parsed && typeof parsed === 'object' ? parsed : {};
  return _skillCtxEnv;
}

function buildJsContext(manifest) {
  const c = connectorCtx();
  const id = String((manifest && manifest.id) || '');
  let shop = c.kq && typeof c.kq === 'object' ? c.kq : {};
  if (/^mmm-shop-/.test(id)) shop = c.mmm && typeof c.mmm === 'object' ? c.mmm : {};
  return {
    allowNetwork: true,
    shop,
    geo: c.geo && typeof c.geo === 'object' ? c.geo : {},
    wx: c.wx && typeof c.wx === 'object' ? c.wx : { appId: '', appSecret: '' },
    signal: null,
    timeoutMs: Number(manifest.timeoutMs) || DEFAULT_SKILL_TIMEOUT_MS,
  };
}

/** 超时只保证调用方拿到明确错误（技能内部无法被强行中止）。 */
function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const e = new Error('技能「' + label + '」执行超过 ' + (timeoutMs / 1000) + ' 秒未返回，已放弃等待。');
      e.kind = 'timeout';
      reject(e);
    }, timeoutMs);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

async function runJsSkill(manifest, params) {
  const timeoutMs = Number(manifest.timeoutMs) || DEFAULT_SKILL_TIMEOUT_MS;
  const runner = loadJsRunner(manifest);
  const result = await withTimeout(
    Promise.resolve().then(() => runner(params, buildJsContext(manifest))), timeoutMs, manifest.id
  );
  if (typeof result === 'string') return result;
  if (result == null) return '';
  try { return JSON.stringify(result, null, 2); } catch { return String(result); }
}

// ── Python 技能 ───────────────────────────────────────────────────────
// 与 skills.js:PY_BOOTSTRAP 逐字同源：加载入口、调 mod.main(params)、默认禁网。
const PY_BOOTSTRAP = `
import sys, json, importlib.util, os, builtins
entry = sys.argv[1]
params = json.loads(sys.argv[2])
allow_net = os.environ.get('AGENT_ALLOW_NET', '0') == '1'
if not allow_net:
    _real = builtins.__import__
    _blocked = ('socket', 'urllib', 'http', 'requests', 'httpx', 'ftplib', 'telnetlib', 'smtplib', 'websocket', 'aiohttp')
    def _guard(name, *a, **k):
        if name.split('.')[0] in _blocked:
            raise ImportError('network disabled for this skill: ' + name)
        return _real(name, *a, **k)
    builtins.__import__ = _guard
spec = importlib.util.spec_from_file_location('skillmod', entry)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
result = mod.main(params)
print(result if isinstance(result, str) else json.dumps(result, ensure_ascii=False))
`;

/**
 * Python 解释器候选，顺序对齐 src/shared/pythonRuntime.js，另加 `resources/python-runtime/`：
 * PYTHON_PATH → PYTHON_RUNTIME_DIR → process.resourcesPath → <repo>/resources/python-runtime →
 * <repo>/python-runtime（开发态实际命中）→ 裸 python/python3（交给 spawn 判可用性）。
 */
function pythonCandidates() {
  const exe = process.platform === 'win32' ? 'python.exe' : 'python3';
  const found = [];
  const add = (p, source) => { if (p && !found.some((c) => c.exe === p)) found.push({ exe: p, source }); };
  const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
  if (process.env.PYTHON_PATH && exists(process.env.PYTHON_PATH)) add(process.env.PYTHON_PATH, 'PYTHON_PATH');
  if (process.env.PYTHON_RUNTIME_DIR) {
    const p = path.join(process.env.PYTHON_RUNTIME_DIR, exe);
    if (exists(p)) add(p, 'PYTHON_RUNTIME_DIR');
  }
  if (process.resourcesPath) {
    const p = path.join(process.resourcesPath, 'python-runtime', exe);
    if (exists(p)) add(p, 'resourcesPath');
  }
  const repoResources = path.join(REPO_ROOT, 'resources', 'python-runtime', exe);
  if (exists(repoResources)) add(repoResources, 'repo-resources');
  const repoRuntime = path.join(REPO_ROOT, 'python-runtime', exe);
  if (exists(repoRuntime)) add(repoRuntime, 'repo-runtime');
  add(process.platform === 'win32' ? 'python' : 'python3', 'PATH');
  return found;
}

/** 逐个尝试候选解释器：只有「起不来」才换下一个；起来了但退出码非 0 ⇒ 技能自己的错，原样报。 */
function runPythonSkill(manifest, params) {
  return new Promise((resolve, reject) => {
    const entry = path.join(manifest.directory, manifest.entry || 'run.py');
    if (!fs.existsSync(entry)) {
      reject(new Error('技能「' + manifest.id + '」缺少 ' + (manifest.entry || 'run.py')));
      return;
    }
    const candidates = pythonCandidates();
    const timeoutMs = Number(manifest.timeoutMs) || DEFAULT_SKILL_TIMEOUT_MS;
    const env = {
      ...process.env,
      AGENT_ALLOW_NET: manifest.allowNetwork === true ? '1' : '0',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    };
    const args = ['-c', PY_BOOTSTRAP, entry, JSON.stringify(params || {})]; // 与 skills.js 同口径

    let idx = 0;
    const attemptNext = () => {
      if (idx >= candidates.length) {
        reject(new Error('python 不可用：所有候选解释器都启动失败（' +
          candidates.map((c) => c.exe + '[' + c.source + ']').join(' → ') +
          '）。请安装 Python，或设置 PYTHON_PATH / PYTHON_RUNTIME_DIR 指向可用的解释器。'));
        return;
      }
      const cand = candidates[idx];
      idx += 1;
      let child;
      try {
        // 不指定 cwd：与 skills.js 的 execFile 一致（继承父进程 cwd），相对路径参数含义不变。
        child = spawn(cand.exe, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch { attemptNext(); return; }

      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* 已退出 */ }
        reject(new Error('技能「' + manifest.id + '」执行超过 ' + (timeoutMs / 1000) + ' 秒未返回，已中断。'));
      }, timeoutMs);
      const settle = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d) => { stdout += d; });
        child.stdout.on('error', () => {});
      }
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d) => { stderr += d; });
        child.stderr.on('error', () => {});
      }
      child.on('error', (e) => {
        if (settled) return; // 起不来才换候选；已起来后的错误按执行失败报
        settled = true;
        clearTimeout(timer);
        log('python 候选启动失败', cand.exe, '[' + cand.source + ']', '-', e.message);
        attemptNext();
      });
      child.on('close', (code, signal) => {
        if (settled) return;
        if (code === 0) return settle(resolve, stdout.trim());
        const detail = stderr.trim() || ('python 退出码 ' + code + (signal ? '（signal=' + signal + '）' : ''));
        settle(reject, new Error('技能「' + manifest.id + '」执行失败：' + detail));
      });
    };
    attemptNext();
  });
}

// ── tools/call 派发 ───────────────────────────────────────────────────
/** 按工具名找 manifest（每次现扫，新增技能无需重启桥）。 */
function findSkillByToolName(toolName) {
  for (const manifest of scanSkills()) if (toolNameOf(manifest.id) === toolName) return manifest;
  return null;
}

/** 执行一次技能调用；失败抛异常，由上层转 JSON-RPC error。 */
async function callTool(toolName, args) {
  const manifest = findSkillByToolName(toolName);
  if (!manifest) {
    const e = new Error('未知工具：' + toolName + '（没有匹配的任何技能）');
    e.code = 'tool-not-found';
    throw e;
  }
  const params = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  let text;
  if (manifest.runtime === 'python') text = await runPythonSkill(manifest, params);
  else if (manifest.runtime === 'command') {
    // 与 skills.js 同口径：command 类型默认禁用（本仓目前 0 个）。
    throw new Error('技能「' + manifest.id + '」是 command 类型，桥出于安全默认禁用（与 skills.js 一致）。');
  } else text = await runJsSkill(manifest, params);
  return { content: [{ type: 'text', text }], isError: false };
}

// ── JSON-RPC over stdio ───────────────────────────────────────────────
function writeFrame(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); }
  catch (e) { log('写协议帧失败', e.message); }
}
function sendResult(id, result) {
  if (id === undefined || id === null) return; // 通知不回帧
  writeFrame({ jsonrpc: '2.0', id, result });
}
function sendError(id, code, message, data) {
  // 通知（没有 id 字段）不回帧；id:null 是 JSON-RPC 允许的"无法识别请求"错误响应。
  if (id === undefined) { log('通知处理失败（无 id，不回帧）：', message); return; }
  const error = { code, message };
  if (data !== undefined) error.data = data;
  writeFrame({ jsonrpc: '2.0', id, error });
}

async function handleMessage(line) {
  let msg;
  try { msg = JSON.parse(line); }
  catch (e) { log('无法解析的协议帧，已忽略：', line.slice(0, 200)); sendError(null, -32700, 'Parse error: ' + e.message); return; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { sendError(null, -32600, 'Invalid Request: 帧必须是 JSON 对象'); return; }
  const id = msg.id;
  const method = msg.method;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  // 没有 method 的帧是客户端发来的 response/notification 回执，服务端无需处理。
  if (typeof method !== 'string' || !method) {
    if (id !== undefined) sendError(id, -32600, 'Invalid Request: 缺少 method');
    return;
  }
  switch (method) {
    case 'initialize':
      sendResult(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
      return;
    case 'notifications/initialized': // 通知按 MCP 规范不回帧；带 id 的兼容写法回空结果
      if (id !== undefined) sendResult(id, {});
      return;
    case 'ping':
      sendResult(id, {});
      return;
    case 'tools/list':
      sendResult(id, { tools: listTools() });
      return;
    case 'tools/call': {
      const name = params.name;
      if (typeof name !== 'string' || !name) { sendError(id, -32602, 'Invalid params: tools/call 需要字符串 name'); return; }
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments : {};
      try { sendResult(id, await callTool(name, args)); }
      catch (e) {
        const message = String((e && e.message) || e);
        log('tools/call 失败', name, '-', message);
        sendError(id, e && e.code === 'tool-not-found' ? -32602 : -32603, message);
      }
      return;
    }
    default:
      sendError(id, -32601, 'Method not found: ' + method);
  }
}

// ── stdin 逐行读帧 ────────────────────────────────────────────────────
let stdoutBuf = '';
let queue = Promise.resolve();

function onLine(rawLine) {
  const line = rawLine.replace(/^\uFEFF/, '').trim();
  if (!line) return;
  // 串行化：同一时刻只有一条 tools/call 在执行，响应顺序可预期。
  queue = queue.then(() => handleMessage(line)).catch((e) => log('处理协议帧时未捕获异常：', (e && e.stack) || e));
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdoutBuf += chunk;
  let idx;
  while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
    const line = stdoutBuf.slice(0, idx);
    stdoutBuf = stdoutBuf.slice(idx + 1);
    onLine(line);
  }
  if (stdoutBuf.length > MAX_LINE_CHARS) { log('stdout 单行超过上限，丢弃当前缓冲'); stdoutBuf = ''; }
});
process.stdin.on('end', () => { queue.then(() => process.exit(0), () => process.exit(0)); }); // 排队的请求处理完再退
process.stdin.on('error', (e) => log('stdin 错误', e.message));
process.stdout.on('error', () => {}); // 客户端提前退出时避免 EPIPE 崩进程
// 兜底：漏网异常只记 stderr，不让桥崩掉（客户端会看到超时而不是"服务器消失"）。
process.on('uncaughtException', (e) => log('uncaughtException:', (e && e.stack) || e));
process.on('unhandledRejection', (e) => log('unhandledRejection:', (e && e.stack) || e));

log('douya-skills 桥已启动，技能目录:', SKILLS_DIR);
