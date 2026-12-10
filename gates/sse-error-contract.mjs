#!/usr/bin/env node
/**
 * SSE 错误契约门禁 —— 判据不是「后端返回了什么」，而是「渲染层会把什么显示给用户」。
 *
 * 为什么需要这道门禁（真跑出来的教训，2026-12-10）：
 *   上一轮我把「上游 401」的后果写成「界面全空白」，并因此断定必须改。改本身是对的，
 *   但依据是错的 —— 渲染层末尾还有一条兜底：
 *     `!Qr && !co && ci(Ia({message:"模型没有返回任何内容（这不是完成，是失败了）"}))`
 *   也就是说用户看到的不是空白，而是一句**把责任推给模型**的话。
 *   于是「改对了吗」这件事，不能靠读后端返回，必须按渲染层的解析规则去推断。
 *
 * 规则来源（生效包 dist/renderer 主聊天段，逐字抄来）：
 *   k += decoder.decode(chunk,{stream:true}); H = k.split('\n'); k = H.pop();
 *   for (X of H) { ve = X.trim(); if (!ve.startsWith("data:")) continue;
 *                  Et = ve.slice(5).trim(); if (Et === "[DONE]") ...
 *                  V = JSON.parse(Et); ... if (V.error) { Ir = String(V.error) } }
 *   Ir 非空 ⇒ 界面渲染成错误气泡；Ir 为空且无内容 ⇒ 界面显示那条兜底话。
 *
 * 用法：node gates/sse-error-contract.mjs
 *   前置：豆芽后端在 10119 上跑着（/api/health 通）。
 *   脚本会自己在 59998 起一个假网关（空 body / 中途掐断只能靠它造），跑完关闭。
 */
import http from 'node:http';

const BACKEND = 'http://127.0.0.1:10119';
const FAKE_PORT = 59998;

// ── 假网关：真网关不会主动返回空 body、也不会主动掐自己 ─────────────────
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let model = '';
    try { model = JSON.parse(body).model || ''; } catch { /* ignore */ }
    if (model === 'empty') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end();
      return;
    }
    if (model === 'cut') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const f = (t) => `data: {"choices":[{"delta":{"content":"${t}"}}]}\n\n`;
      res.write(f('这是一段'));
      setTimeout(() => {
        res.write(f('没说完的话'));
        setTimeout(() => { try { res.socket.destroy(); } catch { /* ignore */ } }, 300);
      }, 300);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, note: 'fake gateway: unknown model' }));
  });
});

/** 完全照渲染层那套分帧规则解析，返回「界面最终会看到什么」。 */
function parseLikeRenderer(text) {
  const out = { contents: [], errors: [], done: false, parsed: 0, skipped: 0 };
  const lines = String(text || '').split('\n');
  lines.pop(); // 渲染层同样丢弃最后一段不完整数据（k = H.pop()）
  for (const raw of lines) {
    const t = raw.trim();
    if (!t.startsWith('data:')) { if (t) out.skipped++; continue; }
    const p = t.slice(5).trim();
    if (p === '[DONE]') { out.done = true; continue; }
    let obj;
    try { obj = JSON.parse(p); } catch { out.skipped++; continue; }
    out.parsed++;
    if (typeof obj.error === 'string' && obj.error) out.errors.push(obj.error);
    const c = obj.choices && obj.choices[0] && obj.choices[0].delta && obj.choices[0].delta.content;
    if (c) out.contents.push(c);
  }
  return out;
}

const MSG = [{ role: 'user', content: '1+1' }];
const CASES = [
  {
    name: '死端口（ECONNREFUSED）',
    payload: { baseURL: 'http://127.0.0.1:59999/v1', apiKey: 'sk-test', model: 'x', messages: MSG },
    expect: { errFrames: 1, minContent: 0, needChinese: true },
  },
  {
    name: '真 401（假 Key 打公网）',
    payload: { baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk-deliberately-invalid-000', model: 'deepseek-chat', messages: MSG },
    expect: { errFrames: 1, minContent: 0, needChinese: true },
  },
  {
    name: '上游 200 但空 body',
    payload: { baseURL: `http://127.0.0.1:${FAKE_PORT}/v1`, apiKey: 'sk-test', model: 'empty', messages: MSG },
    expect: { errFrames: 1, minContent: 0, needChinese: true },
  },
  {
    name: '吐两帧后掐断（UND_ERR_SOCKET）',
    payload: { baseURL: `http://127.0.0.1:${FAKE_PORT}/v1`, apiKey: 'sk-test', model: 'cut', messages: MSG },
    expect: { errFrames: 1, minContent: 2, needChinese: true },
    // 已建立连接后被掐：不许说成「网络不通」，那会让人去查网线
    forbid: /网络不通|先确认这台电脑能上网/,
  },
  {
    name: '正常问答（回归）',
    payload: { messages: [{ role: 'user', content: '4+5 等于？只回数字' }] },
    expect: { errFrames: 0, minContent: 1, needChinese: false },
  },
];

async function main() {
  // 前置：后端必须在跑
  let health;
  try {
    health = await (await fetch(BACKEND + '/api/health')).json();
  } catch (e) {
    console.error('✗ 后端没起来（' + BACKEND + '/api/health 连不上）：' + e.message);
    process.exit(2);
  }
  if (!health.ok) { console.error('✗ 后端 health 不是 ok：' + JSON.stringify(health)); process.exit(2); }
  console.log('后端 health ok，技能 ' + health.skills + ' 个');

  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

  let fail = 0;
  for (const c of CASES) {
    let r;
    try {
      const res = await fetch(BACKEND + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(c.payload),
      });
      r = { status: res.status, ctype: res.headers.get('content-type') || '', text: await res.text() };
    } catch (e) {
      console.log(`✗ ${c.name} —— 请求本身抛错: ${e.message}`);
      fail++;
      continue;
    }
    const p = parseLikeRenderer(r.text);
    const problems = [];
    // 渲染层只看 .ok：非 200 就走 !ok 分支，把响应体原文当错误消息抛出，不渲染成错误气泡
    if (r.status !== 200) problems.push(`HTTP ${r.status}（渲染层要求 200 才进流式分支）`);
    if (!/event-stream/.test(r.ctype)) problems.push(`content-type=${r.ctype}（应为 text/event-stream）`);
    if (p.errors.length !== c.expect.errFrames) problems.push(`error 帧 ${p.errors.length} 个，期望 ${c.expect.errFrames}`);
    if (p.contents.length < c.expect.minContent) problems.push(`内容帧 ${p.contents.length} 个，期望 ≥${c.expect.minContent}`);
    if (!p.done) problems.push('缺 [DONE]（渲染层靠它收尾）');
    if (c.expect.needChinese && p.errors.some((e) => !/[\u4e00-\u9fa5]/.test(e))) problems.push('error 文案没有中文，等于没说人话');
    if (c.forbid) {
      const hit = p.errors.find((e) => c.forbid.test(e));
      if (hit) problems.push(`命中了禁止措辞 ${c.forbid}：方向指错了 —— ${hit.slice(0, 60)}`);
    }
    if (problems.length) {
      fail++;
      console.log(`✗ ${c.name}`);
      for (const x of problems) console.log(`    - ${x}`);
      console.log(`    原文前 200: ${r.text.slice(0, 200).replace(/\n/g, '\\n')}`);
    } else {
      const shown = p.errors[0]
        ? p.errors[0].slice(0, 80) + '…'
        : `内容「${p.contents.join('')}」`;
      console.log(`✓ ${c.name}  → 界面会显示: ${shown}`);
    }
  }

  fake.close();
  console.log(`\n结果: ${CASES.length - fail}/${CASES.length} 通过`);
  process.exit(fail ? 1 : 0);
}

main();
