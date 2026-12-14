/**
 * 授权门接线 —— 开源构建的替代实现
 * ================================================================
 *
 * 这个文件在原产品里负责把「机器绑定授权」接到 Electron 启动链上：
 * 采集硬件指纹、用 safeStorage 加密本地 vault、向服务端校验、心跳续期、吊销传播。
 * **那部分不在本仓库**（license 的 6 个模块里只保留 3 个接口空实现）。
 *
 * 为什么留文件而不是删掉 require
 * ------------------------------------------------------------------
 * 删 require 等于改启动链。启动链上任何一处出错，用户看到的是「双击图标没反应」——
 * 排查成本极高（窗口都不出来，连报错都没地方看）。留一个行为明确的空实现，
 * 出问题只影响授权本身，不影响应用能不能起来。
 *
 * 行为等价性（这是关键，别当成"少做了一件事"）
 * ------------------------------------------------------------------
 * 原产品有两条路径：account 模式 和 machine 模式。account 模式下
 * `wireLicenseGate()` 本来就**返回 null**（原文件注释：「account 模式：刻意不创建 gate」），
 * 于是：
 *   /api/license/status  →  { wired: false, allowed: true, state: 'UNKNOWN' }
 *   渲染层判据 blocked = st.wired !== false && st.allowed === false  →  恒 false
 * 也就是说：**不接线 = 全放行 = 界面不显示激活卡**，这本来就是原产品的一种合法状态。
 * 本实现恒返回 null，等价于永远停在 account 模式。
 *
 * 不要把这里改成返回 `{ allowed: true }` 的假 gate
 * ------------------------------------------------------------------
 * 假 gate 会让 `wired` 变成 true，界面上出现一张「已授权」的激活状态 ——
 * 那是**谎报**（声称做了没做的事）。null 是唯一诚实的表达：没接线就是没接线。
 */

/**
 * 接线入口。签名与原实现一致，供 main.js 在窗口创建之后调用。
 * @param {object} [_opts] 原实现支持 { mode, baseUrl }；本实现忽略
 * @returns {null} 恒为 null（= 未接线 ⇒ 全放行）
 */
function wireLicenseGate(_opts = {}) {
  return null;
}

/**
 * 取当前 gate 实例。backend.js 用它决定「这个请求要不要拦」。
 * @returns {null} 恒为 null ⇒ 调用方走「未接线」分支
 */
function getLicenseGate() {
  return null;
}

module.exports = { wireLicenseGate, getLicenseGate };
