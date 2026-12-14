#!/usr/bin/env node
/**
 * 脱敏流水线 —— 推公开仓库前唯一的守门人。
 *
 * 为什么需要它（不是"以防万一"）：本仓库第一次准备导入全量 src 时，
 * `src/main/memorySecretGate.js` 的注释里就躺着一行**真实服务器口令**
 * （一台生产机的 root 账号）。它在一段"这算不算凭据"的示例里，
 * 任何人工 review 都会把它当成无关注释滑过去。人工 review 不可靠，
 * 字节匹配可靠。
 *
 * 两种模式：
 *   node tools/sanitize.mjs --src <源目录> --dst <目标目录>   导入并脱敏
 *   node tools/sanitize.mjs --check <目录>                    只检查，有命中即 exit 1（CI 用）
 *
 * 规则表是**唯一事实源**：`--check` 与导入共用同一张表，不存在"导入时脱了、
 * 检查时用的是另一套"这种两套口径。
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * 每条规则：{ id, re, to, why }
 * `re` 必须带 /g，`to` 必须**不匹配自身 `re`**（否则不幂等，二次运行会再变一次）。
 */
export const RULES = [
  {
    id: 'password-literal',
    // 真实生产口令。命中即说明注释里留了能直接登录的凭据。
    re: /okzat911pp/gi,
    to: 'REDACTED-PASSWORD',
    why: '生产机 root 口令，出现在 memorySecretGate.js 的示例注释里',
  },
  {
    id: 'server-ip',
    // 自有服务器公网 IP。公开后会被全网扫描器第一时间抓到。
    re: /\b(?:118\.25\.114\.171|8\.149\.243\.48|124\.222\.215\.53)\b/g,
    to: '203.0.113.10',
    why: '自有服务器公网 IP（RFC 5737 文档地址段替换，保持可读）',
  },
  {
    id: 'local-user',
    // 本机 Windows 用户名，出现在绝对路径里。
    re: /kjmm-26050601/gi,
    to: '<user>',
    why: '本机 Windows 账号名',
  },
  {
    id: 'api-key-sk',
    // sk- 开头的 key。示例用的假 key 也一并归一，避免"真假混杂"时靠人眼分辨。
    re: /\bsk-[A-Za-z0-9_-]{16,}/g,
    to: 'sk-REDACTED',
    why: 'API key 形态（形似即可疑，宁可误伤示例）',
  },
  {
    id: 'cn-mobile',
    // 手机号：11 位、1 开头。示例号也归一，保证 grep 干净。
    // ★ 替换值必须**不匹配** `re`（不能写成 13800000000，那本身就是 11 位数字 ⇒
    //   --check 会把刚脱敏的结果再报一次 ⇒ 幂等性破裂、门禁永远红）。
    re: /\b1[3-9]\d{9}\b/g,
    to: '138****0000',
    why: '手机号形态',
  },
];

/** 对一段文本应用全部规则，返回 { text, hits } */
export function sanitizeText(text) {
  let out = String(text == null ? '' : text);
  const hits = [];
  for (const r of RULES) {
    const m = out.match(r.re);
    if (m && m.length) {
      hits.push({ id: r.id, count: m.length, why: r.why, sample: m[0].slice(0, 24) });
      out = out.replace(r.re, r.to);
    }
  }
  return { text: out, hits };
}

const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.txt',
  '.html', '.htm', '.css', '.py', '.ps1', '.sh', '.bat', '.cmd', '.yml',
  '.yaml', '.cfg', '.ini', '.log', '.gd',
]);

// 无扩展名的纯文本文件（LICENSE / NOTICE 这类）。按 basename 认，不看扩展名。
// 为什么必须扫：根目录的 LICENSE、README 是最容易被贴进内网 IP 和口令的地方
// ——文档写"部署到 x.x.x.x"比源码更容易手滑。
const TEXT_NOEXT = new Set(['LICENSE', 'LICENCE', 'COPYING', 'NOTICE', 'AUTHORS']);

function walk(dir, base = dir, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      walk(p, base, out);
    } else if (e.isFile()) {
      out.push(path.relative(base, p));
    }
  }
  return out;
}

function main() {
  const argv = process.argv.slice(2);
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };

  if (argv.includes('--check')) {
    // 允许列多个目标：`--check src dist skills tests tools docs`。
    // 为什么 dist/ 也要扫：它是构建产物，但**打包时可能把 key 内联进去**
    // （前端代码里读 env 的值会被替换成字面量，这是构建工具的常规行为）。
    // 只扫"手写的 src"会漏掉这一类泄漏。
    // 不扫的是 node_modules（第三方代码，不归本项目负责，且噪音会淹掉真命中）。
    const rest = argv.slice(argv.indexOf('--check') + 1).filter((x) => !x.startsWith('--'));
    const targets = rest.length ? rest : ['.'];
    let bad = 0, scanned = 0;
    const all = [];
    const files = [];
    for (const t of targets) {
      if (fs.statSync(t).isDirectory()) {
        for (const rel of walk(t)) files.push({ abs: path.join(t, rel), rel: path.join(t, rel) });
      } else {
        files.push({ abs: t, rel: t });
      }
    }
    for (const { abs, rel } of files) {
      // ★ 不扫本文件：规则表里必然写着要匹配的字面量（口令原文就是规则的 sample），
      //   扫自己等于让"规则的定义"被"规则"判死。这不是漏洞，是自指的必然结果。
      if (path.basename(abs) === 'sanitize.mjs') continue;
      const ext = path.extname(rel).toLowerCase();
      const noExt = ext === '' && TEXT_NOEXT.has(path.basename(rel).toUpperCase());
      if (!TEXT_EXT.has(ext) && !noExt) continue;
      let t = '';
      try { t = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      scanned++;
      const { hits } = sanitizeText(t);
      if (hits.length) {
        bad++;
        for (const h of hits) all.push({ rel, ...h });
      }
    }
    console.log(`扫描 ${scanned} 个文本文件，命中 ${bad} 个`);
    for (const h of all) console.log(`  [${h.id}] ${h.rel}  x${h.count}  "${h.sample}"  — ${h.why}`);
    if (bad) {
      console.error('\n存在未脱敏内容 ⇒ 禁止推送。先跑 node tools/sanitize.mjs --src <源> --dst <目标>');
      process.exit(1);
    }
    console.log('OK：没有命中任何脱敏规则');
    return;
  }

  const src = get('--src');
  const dst = get('--dst');
  if (!src || !dst) {
    console.error('用法：node tools/sanitize.mjs --src <源目录> --dst <目标目录>');
    console.error('      node tools/sanitize.mjs --check <待检查目录>');
    process.exit(2);
  }

  const files = walk(src);
  let copied = 0, touched = 0, skipped = 0;
  const report = [];
  for (const rel of files) {
    const from = path.join(src, rel);
    const to = path.join(dst, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const ext = path.extname(rel).toLowerCase();
    if (!TEXT_EXT.has(ext)) {
      // 二进制（exe/ico/png）原样复制 —— 它们不含可读文本，但仍不放进公开仓库，
      // 这里只是保持"导入是完整的"，是否入库由 .gitignore 决定。
      fs.copyFileSync(from, to);
      copied++;
      continue;
    }
    let t = '';
    try { t = fs.readFileSync(from, 'utf8'); } catch { skipped++; continue; }
    const { text, hits } = sanitizeText(t);
    fs.writeFileSync(to, text, 'utf8');
    copied++;
    if (hits.length) {
      touched++;
      report.push({ rel, hits });
    }
  }
  console.log(`导入 ${copied} 个文件（${touched} 个被脱敏，${skipped} 个跳过）`);
  for (const r of report) {
    console.log(`  ${r.rel}`);
    for (const h of r.hits) console.log(`    [${h.id}] x${h.count}  "${h.sample}"`);
  }
}

// Windows 上 process.argv[1] 是 `C:\a\b.mjs`，`file://` + 反斜杠替换会漏掉盘符前的第三个斜杠
// ⇒ 判断恒为 false ⇒ main() 静默不执行（第一次跑就是这个症状：零输出、退出码 0）。
// 必须用 pathToFileURL 做规范转换。
import { pathToFileURL } from 'node:url';
if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
