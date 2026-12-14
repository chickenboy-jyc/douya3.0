'use strict';
/**
 * skills/poster-generate/run.js —— 「竖版海报」技能入口。
 *
 * 纯排版、零依赖、零费用：POST /api/agent/media {action:'poster'} → agentMediaGen.generatePoster
 * → 生成 1080×1440 绿色系 SVG → 存到 <mediaDir>/posters/。只用 Node 内置模块。
 * points 兼容三种写法（数组 / JSON 数组字符串 / 换行分隔），这里先粗归一，
 * 真正的归一与转义在 agentMediaGen（单一实现点，探针直接测那边）。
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
    req.setTimeout(Math.max(1000, Number(timeoutMs) || 55000), () => {
      req.destroy(new Error('请求本机生成后端超过 ' + Math.round((Number(timeoutMs) || 55000) / 1000) + ' 秒未返回'));
    });
    req.write(data);
    req.end();
  });
}

/** points 归一：数组原样；JSON 数组字符串解析；其余按换行/分号切。 */
function normalizePointsInput(points) {
  if (Array.isArray(points)) return points;
  if (typeof points !== 'string' || !points.trim()) return [];
  let arr = null;
  try { arr = JSON.parse(points.trim()); } catch { arr = null; }
  if (Array.isArray(arr)) return arr;
  return points.split(/\r?\n|；|;/);
}

/**
 * @param {object} params title 必填；subtitle / points / company / phone / theme 可选
 * @returns {Promise<string>} 结果文本（成功首行含绝对路径）
 */
async function run(params) {
  const p = params && typeof params === 'object' ? params : {};
  const title = String(p.title == null ? '' : p.title).trim();
  if (!title) return '错误：请提供 title（海报主标题）。';
  let r;
  try {
    r = await postJson('/api/agent/media', {
      action: 'poster',
      title,
      subtitle: p.subtitle,
      points: normalizePointsInput(p.points),
      company: p.company,
      phone: p.phone,
      theme: p.theme,
    }, 55000);
  } catch (e) {
    return '错误：调本机生成后端失败：' + ((e && e.message) || e)
      + '（豆芽桌面版是否在运行？默认端口 10119；可用环境变量 DOUYA_BACKEND_URL 覆盖）';
  }
  const j = r.json || {};
  if (j.ok !== true) {
    const detail = j.error || j.detail || (r.raw ? String(r.raw).slice(0, 300) : '');
    return '错误：' + (detail || ('后端返回 HTTP ' + r.status));
  }
  const lines = ['海报已生成：' + j.path];
  if (j.bytes) lines.push('大小：' + j.bytes + ' 字节');
  if (j.note) lines.push(j.note);
  lines.push('（这是 1080×1440 的 SVG：浏览器可直接打开，也可「打印 → 另存为 PDF」或截图成图片）');
  return lines.join('\n');
}

module.exports = { run };
