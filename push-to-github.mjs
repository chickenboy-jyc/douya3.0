#!/usr/bin/env node
/**
 * 豆芽补丁 · 推送到 GitHub（本仓库 = 防漂移基准）
 *
 * 用法：
 *   GH_TOKEN=ghp_xxx node push-to-github.mjs
 *   GH_TOKEN=ghp_xxx node push-to-github.mjs --dry     # 只列出将推送的文件
 *
 * 设计要点：
 *   · token 只从环境变量读，不写文件、不进仓库。
 *   · 串行推送（并发 PUT 同一分支会 409）。
 *   · 推完**逐个 API 回读**并比 sha256 —— 不信 PUT 的 200，只信读回来的字节。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OWNER = 'chickenboy-jyc';
const REPO = 'douya3.0';
const BRANCH = 'main';
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const DRY = process.argv.includes('--dry');

if (!TOKEN && !DRY) {
  console.error('缺少 token。用法：GH_TOKEN=ghp_xxx node push-to-github.mjs');
  process.exit(2);
}

// 只推这些，绝不推 .bak / 临时目录
const FILES = [
  'README.md',
  'CHANGELOG.md',
  'MANIFEST.json',
  'VERIFICATION.md',
  'apply-patch.mjs',
  'verify-installed.mjs',
  'rollback.mjs',
  'push-to-github.mjs',
  'patches/backend.js',
  'patches/taskTrace.js',
  'patches/roleAgents.js',
  'patches/index.html',
  'patches/trace-replay.html',
  'patches/skills-file-write-run.js',
  'diffs/backend-llmtest.diff',
  'diffs/file-write-bom-security.diff',
  'diffs/roleAgents-constraints.diff',
  'diffs/backend.diff',
];

const exist = FILES.filter((f) => fs.existsSync(path.join(ROOT, f)));
const missing = FILES.filter((f) => !fs.existsSync(path.join(ROOT, f)));
if (missing.length) console.warn('跳过不存在的文件: ' + missing.join(', '));

if (DRY) {
  console.log('将推送 ' + exist.length + ' 个文件到 ' + OWNER + '/' + REPO + '@' + BRANCH + ':');
  for (const f of exist) {
    const b = fs.readFileSync(path.join(ROOT, f));
    console.log('  ' + f.padEnd(38) + String(b.length).padStart(9) + ' bytes  ' + crypto.createHash('sha256').update(b).digest('hex').slice(0, 12));
  }
  process.exit(0);
}

const API = 'https://api.github.com';
const H = {
  Authorization: 'Bearer ' + TOKEN,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'douya-patch-pusher',
};

const gh = async (method, url, body) => {
  const r = await fetch(API + url, {
    method,
    headers: { ...H, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  let json = null;
  try { json = JSON.parse(txt); } catch { /* 非 JSON */ }
  return { status: r.status, json, txt };
};

// 先验 token 与仓库
const me = await gh('GET', '/user');
if (me.status !== 200) {
  console.error('token 无效或无权限: HTTP ' + me.status + ' ' + me.txt.slice(0, 200));
  process.exit(2);
}
console.log('身份: ' + me.json.login);

const repo = await gh('GET', `/repos/${OWNER}/${REPO}`);
if (repo.status !== 200) {
  console.error(`仓库不可访问: HTTP ${repo.status} ${repo.txt.slice(0, 200)}`);
  process.exit(2);
}
console.log('仓库: ' + repo.json.full_name + ' | 默认分支: ' + repo.json.default_branch + ' | 私有: ' + repo.json.private);
const branch = repo.json.default_branch || BRANCH;

const results = [];
for (const rel of exist) {
  const buf = fs.readFileSync(path.join(ROOT, rel));
  const want = crypto.createHash('sha256').update(buf).digest('hex');

  // 取当前 sha（存在则更新）
  const cur = await gh('GET', `/repos/${OWNER}/${REPO}/contents/${encodeURI(rel).replace(/%2F/g, '/')}?ref=${branch}`);
  const oldSha = cur.status === 200 && cur.json && cur.json.sha ? cur.json.sha : null;

  const put = await gh('PUT', `/repos/${OWNER}/${REPO}/contents/${encodeURI(rel).replace(/%2F/g, '/')}`, {
    message: `docs+patch: ${rel}`,
    content: buf.toString('base64'),
    branch,
    ...(oldSha ? { sha: oldSha } : {}),
  });

  if (put.status !== 200 && put.status !== 201) {
    results.push({ rel, state: 'FAIL', detail: `HTTP ${put.status} ${(put.json && put.json.message) || ''}` });
    console.log('✗ ' + rel + ' → HTTP ' + put.status + ' ' + ((put.json && put.json.message) || ''));
    continue;
  }
  results.push({ rel, state: oldSha ? 'UPDATED' : 'CREATED', want });
  console.log((oldSha ? '↻ ' : '+ ') + rel);
}

// 回读核对：不看 PUT 结果，重新下载内容比哈希
// 注意：contents API 对 >1MB 的文件返回 content:""（encoding:"none"），
// 而 patches/backend.js 是 1.06MB —— 必须用 raw 读，否则回读恒失败（假红）。
console.log('\n=== 回读核对（从 raw 下载回本地比 sha256）===');
let bad = 0;
for (const r of results) {
  if (r.state === 'FAIL') { bad++; continue; }
  const rawURL = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${branch}/${r.rel}`;
  let remote = null;
  for (let attempt = 1; attempt <= 4 && !remote; attempt++) {
    try {
      const rr = await fetch(rawURL, { headers: { 'User-Agent': 'douya-patch-pusher' } });
      if (rr.status === 200) remote = Buffer.from(await rr.arrayBuffer());
      else if (rr.status === 404 && attempt < 4) await new Promise((s) => setTimeout(s, 1200 * attempt));
      else if (attempt === 4) { console.log('✗ ' + r.rel + ' 回读失败 HTTP ' + rr.status); r.state = 'READFAIL'; }
    } catch (e) {
      if (attempt === 4) { console.log('✗ ' + r.rel + ' 回读异常 ' + e.message); r.state = 'READFAIL'; }
      else await new Promise((s) => setTimeout(s, 1200 * attempt));
    }
  }
  if (!remote) { bad++; continue; }
  const gotSha = crypto.createHash('sha256').update(remote).digest('hex');
  const ok = gotSha === r.want;
  if (!ok) { bad++; r.state = 'MISMATCH'; }
  console.log((ok ? '✓ ' : '✗ ') + r.rel.padEnd(38) + ' ' + gotSha.slice(0, 16) + '  ' + remote.length + ' bytes');
}

console.log('');
console.log('结果: ' + (results.length - bad) + '/' + results.length + ' 成功');
process.exit(bad === 0 ? 0 : 1);
