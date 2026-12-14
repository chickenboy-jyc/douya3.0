/**
 * 本地演示启动器
 * ================================================================
 *
 * `npm run start:demo` → 以「演示账号」模式启动，不连作者的服务端。
 *
 * 为什么不写 `DOUYA_LOCAL_DEMO=1 electron .`：
 *   Windows 的 cmd 不认 `A=1 cmd` 这种前缀语法，要写成 `set A=1 && cmd`，
 *   而 bash/zsh 才认前缀。同一行命令在两个平台上写法不同，最后必然有人复制错一版。
 *   用 node 起进程，env 由 JS 设置，三平台一个写法。
 *
 * 演示模式下后端的行为（见 src/main/backend.js 里 DOUYA_LOCAL_DEMO 那两段）：
 *   登录 /api/auth/login      demo / demo → 本地签发 token，不转发
 *   校验 /api/auth/profile    固定 token → 本地返回用户，不转发
 *
 * 模型调用不在这里处理：它是 BYOK —— 在应用「设置」里填自己的 API key。
 * 演示账号只解决「能不能进到界面」，不提供任何云端额度。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// require('electron') 在 node 进程里返回的是**可执行文件的绝对路径**，不是模块
const electronPath = require('electron');

const child = spawn(electronPath, ['.'], {
  stdio: 'inherit',
  env: { ...process.env, DOUYA_LOCAL_DEMO: '1' },
});

child.on('exit', (code, signal) => {
  if (signal) process.exit(1);
  process.exit(code === null ? 0 : code);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { child.kill(sig); } catch { /* 已退出 */ } });
}
