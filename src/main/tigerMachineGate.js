/**
 * 虎式三负重轮 —— 草稿沙箱 / 机器校验门 / 落盘提交（2026-11-19）。
 *
 * 铁律：
 *   1. 机器 fail 是最高优先级硬阻断，不进入 LLM-Check；
 *   2. 机器 unverified 不等于 pass，必须显性标记；
 *   3. 机器 pass 也不能跳过 LLM-Check（语义/逻辑漂移由 LLM 覆盖）；
 *   4. Flash-Do 只写草稿沙箱，两道校验都过才提交到目标路径；
 *   5. 提交前备份目标文件，失败回滚。
 *
 * 机器门只做「可编码」硬规约：目标路径存在性、目标未被越界改写、内容包含、禁项命中。
 * 抽不出可编码约束时返回 unverified，绝不冒充 pass。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('./tigerBaseline');

const FILE_EXT = /\.(?:txt|md|markdown|docx?|xlsx?|pptx?|pdf|js|ts|tsx|jsx|json|csv|html|css|py|ps1|bat|sh)$/i;

function hashFile(p) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return ''; }
}

function stringsOf(hard) {
  const out = [];
  if (!hard || typeof hard !== 'object') return out;
  for (const k of ['params', 'fields', 'interfaces', 'scope', 'forbidden']) {
    if (Array.isArray(hard[k])) for (const x of hard[k]) out.push(String(x));
  }
  return out;
}

function collectTargets(baseline) {
  const hard = (baseline && baseline.hard) || {};
  const strings = stringsOf(hard);
  const files = new Set();
  const dirs = new Set();
  for (const s of strings) {
    const found = s.match(/[A-Za-z]:\\[^\s，。；;、）)\]】"']+/g) || [];
    for (let p of found) {
      p = p.replace(/[。，；;、）)\]】]+$/, '');
      if (!p) continue;
      if (FILE_EXT.test(p)) files.add(p);
      else dirs.add(p);
    }
  }
  const names = new Set();
  for (const s of strings) {
    const m = s.match(/文件名\s*[：:]\s*([^；;，,]+)/);
    if (!m) continue;
    for (const n of m[1].split(/[；;，,、]/)) {
      const t = n.replace(/（.*$|\(.*$/g, '').replace(/[`\"'\u201c\u201d]/g, '').trim();
      if (t) names.add(t);
    }
  }
  if (dirs.size && names.size) {
    for (const d of dirs) for (const n of names) files.add(path.join(d, n));
  }
  const expectedContent = [];
  for (const s of strings) {
    const m = s.match(/(?:文件)?内容\s*[：:]\s*([^；;\n]+)/);
    if (m && m[1].trim()) {
      let c = m[1].trim().replace(/（.*$|\(.*$/g, '').replace(/[\u201c\u201d\"']/g, '').trim();
      if (c) expectedContent.push(c);
    }
  }
  const forbidden = Array.isArray(hard.forbidden) ? hard.forbidden.map((x) => String(x)).filter(Boolean) : [];
  return { files: [...files], expectedContent: [...new Set(expectedContent)], forbidden };
}

function prepareDraftPlan(cfg, baseline, versionId) {
  const t = collectTargets(baseline);
  const root = path.join(B.userDataDir(cfg), 'tiger-drafts', versionId);
  const draftDir = path.join(root, 'draft');
  const backupDir = path.join(root, 'backup');
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  fs.mkdirSync(draftDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const files = [];
  t.files.forEach((target, i) => {
    const base = path.basename(target);
    const draft = path.join(draftDir, String(i + 1).padStart(2, '0') + '-' + base);
    const existedBefore = fs.existsSync(target);
    const hashBefore = existedBefore ? hashFile(target) : '';
    const backup = path.join(backupDir, String(i + 1).padStart(2, '0') + '-' + base + '.bak');
    if (existedBefore) { try { fs.copyFileSync(target, backup); } catch { /* ignore */ } }
    files.push({ target, draft, base, backup, existedBefore, hashBefore });
  });
  return { draftDir, backupDir, files, expectedContent: t.expectedContent, forbidden: t.forbidden };
}

function restoreTargets(plan) {
  for (const f of plan.files || []) {
    try {
      if (f.existedBefore && fs.existsSync(f.backup)) fs.copyFileSync(f.backup, f.target);
      else if (!f.existedBefore && fs.existsSync(f.target)) fs.rmSync(f.target, { force: true });
    } catch { /* best-effort restore */ }
  }
}

function verifyDrafts(plan) {
  const checks = [];
  if (!plan.files.length) {
    return { status: 'unverified', checks: [{ name: '可编码硬规约', result: 'unverified', detail: '基准里没有可定位的文件路径' }] };
  }
  for (const f of plan.files) {
    const exists = fs.existsSync(f.draft);
    checks.push({ name: '草稿产物存在：' + f.base, result: exists ? 'pass' : 'fail', detail: f.draft });
    const nowHash = fs.existsSync(f.target) ? hashFile(f.target) : '';
    const unchanged = nowHash === f.hashBefore;
    checks.push({ name: '目标未被 Do 越界改写：' + f.base, result: unchanged ? 'pass' : 'fail', detail: unchanged ? 'hash 一致' : '目标 hash 变了' });
    if (!exists) continue;
    let text = '';
    try { text = fs.readFileSync(f.draft, 'utf8'); } catch { /* binary */ }
    for (const want of plan.expectedContent) {
      const w = String(want).replace(/^["'“”]|["'“”]$/g, '').trim();
      if (!w) continue;
      checks.push({ name: '内容包含：' + w.slice(0, 60), result: text.includes(w) ? 'pass' : 'fail', detail: text.includes(w) ? 'ok' : '草稿里没有该内容' });
    }
    for (const bad of plan.forbidden) {
      const b = String(bad).replace(/^(不要|禁止|不得|别)\s*/, '').trim();
      if (b.length < 2) continue;
      const hit = text.includes(b);
      checks.push({ name: '禁项检查：' + b.slice(0, 60), result: hit ? 'fail' : 'pass', detail: hit ? '命中禁项' : '未命中' });
    }
  }
  const status = checks.some((c) => c.result === 'fail') ? 'fail'
    : checks.some((c) => c.result === 'unverified') || !checks.length ? 'unverified' : 'pass';
  return { status, checks };
}

function draftText(plan, max) {
  const out = [];
  for (const f of plan.files || []) {
    try {
      const t = fs.readFileSync(f.draft, 'utf8');
      out.push('【' + f.base + '】\n' + t.slice(0, num(max, 12000)));
    } catch { out.push('【' + f.base + '】\n（无法读取/二进制）'); }
  }
  return out.join('\n\n');
}

function commitDrafts(plan) {
  if (!plan.files.length) return { status: 'skipped', committed: [] };
  const done = [];
  try {
    for (const f of plan.files) {
      if (!fs.existsSync(f.draft)) throw new Error('草稿缺失：' + f.base);
      fs.mkdirSync(path.dirname(f.target), { recursive: true });
      fs.copyFileSync(f.draft, f.target);
      done.push(f.target);
    }
    return { status: 'ok', committed: done };
  } catch (e) {
    // 已提交的回滚
    for (const f of plan.files) {
      try {
        if (f.existedBefore && fs.existsSync(f.backup)) fs.copyFileSync(f.backup, f.target);
        else if (!f.existedBefore && fs.existsSync(f.target)) fs.rmSync(f.target, { force: true });
      } catch { /* ignore */ }
    }
    return { status: 'fail', error: (e && e.message) || String(e), committed: [] };
  }
}

function num(v, d) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; }

/** P0 数据清理：草稿/备份与虎式日志按 TTL 删除，避免长期聊天把磁盘堆满。 */
function cleanupTigerData(cfg, opts) {
  const o = opts || {};
  const draftDays = Number(o.draftDays) > 0 ? Number(o.draftDays) : 2;
  const logDays = Number(o.logDays) > 0 ? Number(o.logDays) : 14;
  const now = Date.now();
  const root = B.userDataDir(cfg);
  const rmOld = (dir, days) => {
    try {
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        let st; try { st = fs.statSync(p); } catch { continue; }
        if (now - st.mtimeMs < days * 86400000) continue;
        try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    } catch { /* dir missing */ }
  };
  rmOld(path.join(root, 'tiger-drafts'), draftDays);
  rmOld(path.join(root, 'tiger-logs'), logDays);
}

module.exports = { collectTargets, prepareDraftPlan, verifyDrafts, restoreTargets, commitDrafts, draftText, cleanupTigerData };
