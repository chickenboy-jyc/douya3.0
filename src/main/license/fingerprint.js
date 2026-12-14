/**
 * 机器指纹 —— 开源构建的替代实现
 * ================================================================
 *
 * 原实现采集主板 / 磁盘 / 网卡的硬件标识，派生一个短码，用于「换机闸」与报障。
 * 那套采集逻辑**不在本仓库**（它只有在机器绑定授权存在时才有意义）。
 *
 * 这里刻意返回一个**自报无效**的结果，而不是造一个看起来很真的假码：
 *   strength: 0           ⇒ 强度为零（任何按强度做判断的地方都会走"弱"分支）
 *   missing: ['opensource-build'] ⇒ 明确写明缺失原因，而不是空数组（空 = "都拿到了"）
 *   shortCode → '--------' ⇒ 与原实现 catch 分支的占位一致，报障界面不会显示一个假码
 *
 * 为什么不能返回一个随机的"像真的"短码：报障流程里用户会把这个码念给客服，
 * 万一有人拿它去核对授权，就会去查一个根本不存在的指纹 —— 错值比空值更难查。
 */

/**
 * @returns {{strong: boolean, strength: number, missing: string[], raw: string}}
 */
function computeFingerprint() {
  return {
    strong: false,
    strength: 0,
    missing: ['opensource-build'],
    raw: '',
  };
}

/**
 * 短码。原实现是 8 位可念码；本实现返回占位，与 catch 分支保持一致。
 * @returns {string}
 */
function shortCode(_fp) {
  return '--------';
}

module.exports = { computeFingerprint, shortCode };
