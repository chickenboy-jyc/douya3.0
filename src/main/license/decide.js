/**
 * 授权闸判定 —— 开源构建的替代实现
 * ================================================================
 *
 * 原实现是一个**纯函数**：给定 gate 的当前状态（LOCKED / EXPIRED / REVOKED / OK …），
 * 回答「这个请求该不该拦」。它被单独抽成模块的理由，原文件头注写得很清楚 ——
 * 判据原本埋在 HTTP 路由闭包里，闭包起不了单测，于是「什么情况下该拦」永远没人监督。
 *
 * 本仓库不包含授权状态机，所以这里恒返回 null（= 不拦）。
 *
 * 为什么仍要保留这个文件：backend.js 在模块顶层就 `require('./license/decide')`，
 * 删掉它会让整个 backend 加载失败 —— 那是"应用起不来"，不是"少了个功能"。
 *
 * @returns {null} 恒为 null（= 放行）
 */
function decideBlocked(_gate) {
  return null;
}

module.exports = { decideBlocked };
