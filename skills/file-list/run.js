// file-list: 列出目录中的文件（支持绝对路径直接浏览磁盘任意位置，相对路径则相对于工作区）
const fs = require('fs');
const path = require('path');
const os = require('os');

const WORKSPACE = process.env.AGENT_WORKSPACE || path.join(os.homedir(), 'douya-claw-workspace');

module.exports.run = async function (params) {
  const sub = (params.path || '').trim();
  const dir = sub ? (path.isAbsolute(sub) ? sub : path.resolve(WORKSPACE, sub)) : WORKSPACE;
  if (!fs.existsSync(dir)) return `目录不存在：${sub || '(工作区根目录)'}`;
  if (!fs.statSync(dir).isDirectory()) {
    // ★ M15：这只是"把文件当目录传了"的兜底。只给一小段来判断"是不是这个文件"，
    //   并直接把下一步的调用方式写出来 —— 真正的读文件走「读文件」工具（全文/行号/可按行续读）。
    //   原来这里默默返回前 3000 字符，模型会以为整份就这么长，接着在别处找后半段。
    const content = fs.readFileSync(dir, 'utf-8').slice(0, 1000);
    return `${sub} 是一个文件（不是目录），下面只是开头 1000 字符，用于确认是不是你要的那个。`
      + `要读内容请用「读文件」传这个路径：${dir}\n\`\`\`\n${content}\n\`\`\``;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.length === 0) return `目录为空：${sub || '(工作区根目录)'}`;
  const lines = entries.map((e) => {
    const prefix = e.isDirectory() ? '📁' : '📄';
    const full = path.join(dir, e.name);
    let size = '';
    try {
      const s = fs.statSync(full);
      if (s.isFile()) size = `  (${s.size} B)`;
    } catch {}
    return `${prefix} ${e.name}${size}`;
  });
  return `${sub || '工作区'} (${entries.length} 项):\n${lines.join('\n')}`;
};
