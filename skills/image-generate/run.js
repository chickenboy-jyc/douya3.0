'use strict';
/**
 * skills/image-generate/run.js —— 「生成图片」技能入口。
 *
 * 调用链：本文件 → POST http://127.0.0.1:10119/api/agent/media {action:'image'}
 *        → src/main/backend.js 分发 → agentMediaApi → agentMediaGen.generateImage
 *        → 通义万象生成 → 下载到本机 → 写作品索引。
 *
 * 为什么走 HTTP 而不是直接 require 主进程模块：JS 技能会被 dshSkillsBridge 在**独立进程**
 * 里执行（MCP over stdio），拿不到 Electron 主进程的模块实例；本机回环 HTTP 是既有约定
 * （其它技能/postman 也这么调）。只用 Node 内置模块，不新增依赖。
 *
 * 返回：一段**给人看的文本**（bridge 会包成工具结果）。成功时第一行带产物绝对路径；
 * 任何失败都以「错误：」开头 —— 与仓里技能约定一致，上游一眼能看出这是失败而不是结果。
 */

const http = require('http');

const DEFAULT_BASE = 'http://127.0.0.1:10119';
const PATH = '/api/agent/media';

function baseURL() {
  return String(process.env.DOUYA_BACKEND_URL || DEFAULT_BASE).replace(/\/+$/, '');
}

/** POST JSON；不抛网络细节给调用方，统一折成 {status,json,raw} 或 reject(Error)。 */
function postJson(pathname, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload || {}), 'utf8');
    let req;
    try {
      req = http.request(baseURL() + pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch { json = null; }
          resolve({ status: res.statusCode, json, raw });
        });
      });
    } catch (e) { reject(e); return; }
    req.on('error', reject);
    req.setTimeout(Math.max(1000, Number(timeoutMs) || 170000), () => {
      req.destroy(new Error('请求本机生成后端超过 ' + Math.round((Number(timeoutMs) || 170000) / 1000) + ' 秒未返回'));
    });
    req.write(data);
    req.end();
  });
}

/**
 * @param {object} params 技能参数（prompt 必填；size / n 可选）
 * @returns {Promise<string>} 结果文本
 */
async function run(params) {
  const p = params && typeof params === 'object' ? params : {};
  const prompt = String(p.prompt == null ? '' : p.prompt).trim();
  if (!prompt) return '错误：请提供 prompt（要生成什么画面）。';
  let r;
  try {
    r = await postJson(PATH, { action: 'image', prompt, size: p.size, n: p.n }, 170000);
  } catch (e) {
    return '错误：调本机生成后端失败：' + ((e && e.message) || e)
      + '（豆芽桌面版是否在运行？默认端口 10119；可用环境变量 DOUYA_BACKEND_URL 覆盖）';
  }
  const j = r.json || {};
  if (j.ok !== true) {
    const detail = j.error || j.detail || (r.raw ? String(r.raw).slice(0, 300) : '');
    return '错误：' + (detail || ('后端返回 HTTP ' + r.status));
  }
  const lines = ['图片已生成：' + j.path];
  if (j.bytes) lines.push('大小：' + j.bytes + ' 字节');
  if (j.warning) lines.push('提示：' + j.warning);
  if (j.note) lines.push(j.note);
  lines.push('（文件已保存到本机，可直接用文件打开类技能打开或交给后续技能使用）');
  return lines.join('\n');
}

module.exports = { run };
