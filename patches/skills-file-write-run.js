// file-write: 在工作区内创建/覆盖文件
const fs = require('fs');
const path = require('path');
const os = require('os');

const WORKSPACE = process.env.AGENT_WORKSPACE || path.join(os.homedir(), 'douya-claw-workspace');

/**
 * ★ 2026-12-11【M3 · 补 D2 覆盖洞】覆盖已有文件前先备份（图纸 AGENT-BOUNDARY.html L3）。
 * 为什么要做：现状 overwrite 直接 fs.writeFileSync 盖掉旧文件，静默、无备份、事后不可恢复 ——
 *   图纸 D2 指出 intentGate.js 的 overwrite-existing 旁路"承诺了不许不可逆损失，代码没做"。
 *   判据层（boundary.js L3）只能判"该先备份"，真正落盘备份的动作只有这一层能做（唯一写文件的技能）。
 *
 * 边界（刻意收窄）：
 *   · 只在 overwrite（非 append）且目标文件**真实存在**时备份；
 *   · 命名 `原名.bak-YYYYMMDD-HHMMSS`，每次覆盖都留一份（用户拍板：可追溯优先，接受堆文件）；
 *   · 备份失败 ⇒ 中止写入并返回错误（fail-closed）—— 宁可这次不写，也不能无备份地覆盖；
 *   · 备份是 copy，不动原文件，不改后续写入内容。
 *
 * 导出成独立函数是为了单测能直接造临时文件断言，不必跑完整技能链路。
 */
function backupIfOverwriting(full, append, now) {
  if (append) return null;
  let exists = false;
  try { exists = fs.statSync(full).isFile(); }
  catch (e) { if (e && e.code === 'ENOENT') return null; throw e; }
  if (!exists) return null;
  const d = now instanceof Date ? now : new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate())
    + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  const backupPath = full + '.bak-' + stamp;
  fs.copyFileSync(full, backupPath);
  if (fs.statSync(backupPath).size !== fs.statSync(full).size) {
    throw new Error('备份校验失败：' + backupPath);
  }
  return backupPath;
}
module.exports.backupIfOverwriting = backupIfOverwriting;

module.exports.run = async function (params) {
  if (!params.path) return '错误：请提供目标文件路径';
  if (params.content == null) return '错误：请提供要写入的内容';
  // ★ 2026-12-10【越界判定不能用 startsWith 比字符】原写法 `full.startsWith(WORKSPACE)` 有两个真洞：
  //   ① 前缀绕过：工作区 C:\a 时，目标 C:\abc\x 的 resolved 路径以 'C:\a' 开头 ⇒ 判为"在工作区内"，
  //      实际写到了工作区外（模型只要把文件名写成 ../abc/x 就能逃出沙箱）；
  //   ② 斜杠形态：AGENT_WORKSPACE 若是正斜杠形态（C:/x），path.resolve 产出反斜杠的 C:\x\...，
  //      字符串永不匹配 ⇒ 所有写入都被拒，用户看到"不允许写到工作区外"，但其实是路径没归一化。
  //   改用 path.relative：结果为 '..' 开头或仍是绝对路径（跨盘）才算越界，两个洞一起堵。
  const WS = path.resolve(WORKSPACE);
  const full = path.resolve(WS, params.path);
  const rel = path.relative(WS, full);
  if (rel && (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))) {
    return '错误：不允许写到工作区外的路径';
  }
  // 确保父目录存在
  fs.mkdirSync(path.dirname(full), { recursive: true });
  // mode=append：追加写入。
  // ★ 为什么需要它：上游输出有 token 上限，一份大文件（例如整页 HTML）可能长到"生成到一半被截断"
  // ⇒ 参数变成半截 JSON、这一次调用根本发不出去。此时唯一真实可走的替代路径就是**分多次写**：
  // 第 1 次覆盖，之后每次 append 一段。没有这个出口，"换方案"就只是一句空话。
  const mode = String(params.mode || 'overwrite').toLowerCase();
  const append = mode === 'append';
  // ★ 2026-12-10【CSV 要让 Excel 双击就能看】产品定位："这个 agent 是给办公室里的笨蛋用的"。
  //   真机实测（本机 Windows 中文环境）：豆芽写出 schedule.csv 后对用户说"双击打开核对"，
  //   而 Windows 的 Excel 双击**无 BOM 的 UTF-8 CSV** 时会按系统 ANSI(GBK) 解码 ——
  //   同一份文件，UTF-8 原文是「事项,时长(小时)」，双击后变成「浜嬮」,鏃堕暱(灏忔椂)」。
  //   用户看到的是：豆芽说做好了、还主动让你打开看，打开全是鬼画符。这比报错更伤信任。
  //   微软对 CSV 的官方推荐就是「带 BOM 的 UTF-8」，Excel 见到 BOM 会正确识别编码。
  //   边界（刻意收窄，不改别的格式）：
  //     · 只认 .csv / .tsv —— 其它扩展名一个字节都不动；
  //     · 只在 overwrite —— append 是分多次续写，中间插 BOM 会污染数据；
  //     · 内容本身已有 BOM 就不重复加。
  const isCsv = /\.(csv|tsv)$/i.test(full);
  let outText = String(params.content);
  const alreadyBOM = outText.charCodeAt(0) === 0xFEFF;
  const addBOM = isCsv && !append && !alreadyBOM;
  if (addBOM) outText = '\uFEFF' + outText;

  // ★ M3：先备份，再写。备份失败会抛错 ⇒ 直接向外抛出，本次写入不会发生（fail-closed）。
  let backupPath = null;
  try {
    backupPath = backupIfOverwriting(full, append);
  } catch (e) {
    return '错误：覆盖前备份失败，本次未写入（原文件保持不动）。原因：' + (e && e.message ? e.message : String(e));
  }

  if (append) fs.appendFileSync(full, outText, 'utf-8');
  else fs.writeFileSync(full, outText, 'utf-8');
  const size = Buffer.byteLength(outText, 'utf-8');
  return `已${append ? '追加写入' : '写入'} ${params.path}（本次 ${size} 字节`
    + (addBOM ? '，已加编码标记，Excel 双击不会乱码' : '')
    + (backupPath ? '；覆盖前已备份原文件为 ' + path.basename(backupPath) : '') + '）';
};
