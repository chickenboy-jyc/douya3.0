'use strict';
/**
 * skills/video-generate/run.js —— 「文生视频」技能入口。
 *
 * 调用链：POST /api/agent/media {action:'video'} → agentMediaApi → agentMediaGen.generateVideo
 *        → submitVideo（异步任务）→ 轮询约 9 分钟 → 下载 → 写作品索引。
 * 只用 Node 内置模块。HTTP 超时设 590s（< 技能 manifest 的 600s，也 > 后端的 9 分钟轮询上限）。
 * ★ 失败（含轮询超时）一律以「错误：」开头；超时文案里带 taskId，便于用户稍后追问进度。
 */

const http = require('http');

const DEFAULT_BASE = 'http://127.0.0.1:10119';

function baseURL() {
  return String(process.env.DOUYA_BACKEND_URL || DEFAULT_BASE).replace(/\/+$/, '');
}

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
    req.setTimeout(Math.max(1000, Number(timeoutMs) || 590000), () => {
      req.destroy(new Error('请求本机生成后端超过 ' + Math.round((Number(timeoutMs) || 590000) / 1000) + ' 秒未返回'));
    });
    req.write(data);
    req.end();
  });
}

/**
 * @param {object} params prompt 必填；resolution / ratio / duration 可选
 * @returns {Promise<string>} 结果文本（成功首行含绝对路径）
 */
async function run(params) {
  const p = params && typeof params === 'object' ? params : {};
  const prompt = String(p.prompt == null ? '' : p.prompt).trim();
  if (!prompt) return '错误：请提供 prompt（要生成什么视频）。';
  let r;
  try {
    r = await postJson('/api/agent/media', {
      action: 'video',
      prompt,
      resolution: p.resolution,
      ratio: p.ratio,
      duration: p.duration,
    }, 590000);
  } catch (e) {
    return '错误：调本机生成后端失败：' + ((e && e.message) || e)
      + '（豆芽桌面版是否在运行？默认端口 10119；可用环境变量 DOUYA_BACKEND_URL 覆盖）';
  }
  const j = r.json || {};
  if (j.ok !== true) {
    const detail = j.error || j.detail || (r.raw ? String(r.raw).slice(0, 300) : '');
    return '错误：' + (detail || ('后端返回 HTTP ' + r.status))
      + (j.taskId ? '\n（taskId=' + j.taskId + '，可稍后重试或询问进度）' : '');
  }
  const lines = ['视频已生成：' + j.path];
  if (j.taskId) lines.push('taskId：' + j.taskId);
  if (j.bytes) lines.push('大小：' + j.bytes + ' 字节');
  if (j.warning) lines.push('提示：' + j.warning);
  lines.push('（文件已保存到本机，可直接用文件打开类技能打开或交给后续技能使用）');
  return lines.join('\n');
}

module.exports = { run };
