/**
 * T13：把随包内置的 huashu-design 挂到 DSH 的 acp profile 上。
 *
 * 为什么不给队友一个「安装按钮」：按钮背后还是同一套逻辑（改 profile + 依赖），
 * 而 DSH 插件本质只是「一个含 SKILL.md 的目录 + 一行 cordis patch」。
 * 所以我们把目录随包带（resources/huashu-design），启动时幂等追加那行 patch ——
 * 零操作、零 pnpm、零联网。
 *
 * 五条纪律：
 *   1) **幂等**：已经含 `huashu-design-skill` 就跳过，重复启动不重复追加；
 *   2) **先备份**：第一次写入前把 cordis.patch.yml 复制成 `.bak-huashu`，只留一份；
 *   3) **失败不影响启动**：任何异常都返回 `{ok:false}`，调用方只记日志；
 *   4) **profile 不存在就跳过**：acp profile 由 DSH 首次运行时创建，删了它可能让 DSH 起不来；
 *   5) **路径用 JSON 字符串**：Windows 反斜杠在 YAML 里用双引号 + 转义最稳。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MARK = '# >>> huashu-design auto-mount (managed by douya) >>>';
const END = '# <<< huashu-design auto-mount <<<';

function profilePatchPath(homeDir) {
  const home = homeDir || process.env.USERPROFILE || os.homedir();
  return path.join(home, '.dsh', 'profiles', 'acp', 'cordis.patch.yml');
}

/** 优先用打包后的 resourcesPath；开发环境回落到仓库 resources/。 */
function skillDirFor(opts) {
  const o = opts || {};
  const cands = [];
  if (o.resourcesPath) cands.push(path.join(o.resourcesPath, 'huashu-design'));
  cands.push(path.join(o.repoRoot || path.join(__dirname, '..', '..'), 'resources', 'huashu-design'));
  for (const c of cands) {
    try { if (fs.statSync(path.join(c, 'SKILL.md')).isFile()) return c; } catch { /* next */ }
  }
  return '';
}

function blockFor(skillDir) {
  return [
    MARK,
    '- insert:',
    '    - id: huashu-design-skill',
    "      name: '@deepseek-ai/dsh-skill-filesystem'",
    '      config:',
    '        providerName: huashu-design',
    '        bundledSkillDir: ' + JSON.stringify(String(skillDir)),
    END,
  ].join('\n');
}

function ensureMounted(opts) {
  const o = opts || {};
  const patchPath = o.profilePatch || profilePatchPath(o.homeDir);
  const skillDir = o.skillDir != null ? String(o.skillDir) : skillDirFor(o);
  if (!skillDir) return { ok: false, reason: 'skill_dir_missing' };
  // 显式传进来的目录也要验：没有 SKILL.md 的目录挂上去等于挂了个空 provider
  try {
    if (!fs.statSync(path.join(skillDir, 'SKILL.md')).isFile()) return { ok: false, reason: 'skill_dir_missing' };
  } catch { return { ok: false, reason: 'skill_dir_missing' }; }
  if (!fs.existsSync(patchPath)) return { ok: false, reason: 'profile_missing' };
  let text;
  try { text = fs.readFileSync(patchPath, 'utf8'); } catch (e) { return { ok: false, reason: 'read_failed:' + ((e && e.message) || e) }; }

  if (text.includes('huashu-design-skill')) {
    // 幂等；但如果 skillDir 变了（换安装目录），把旧的块替换掉
    if (text.includes(JSON.stringify(String(skillDir)))) return { ok: true, skipped: true };
    const re = new RegExp(MARK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]*?' + END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!re.test(text)) return { ok: true, skipped: true };
    try {
      const next = text.replace(re, blockFor(skillDir));
      fs.writeFileSync(patchPath, next, 'utf8');
      return { ok: true, updated: true };
    } catch (e) { return { ok: false, reason: 'write_failed:' + ((e && e.message) || e) }; }
  }

  try {
    const bak = patchPath + '.bak-huashu';
    if (!fs.existsSync(bak)) fs.copyFileSync(patchPath, bak);
  } catch { /* 备份失败不阻断主流程，但下面写失败会返回 false */ }

  try {
    const body = text.endsWith('\n') || text === '' ? text : text + '\n';
    fs.writeFileSync(patchPath, body + (body ? '\n' : '') + blockFor(skillDir) + '\n', 'utf8');
    return { ok: true, written: true };
  } catch (e) {
    return { ok: false, reason: 'write_failed:' + ((e && e.message) || e) };
  }
}

module.exports = { ensureMounted, skillDirFor, blockFor, profilePatchPath, MARK, END };
