/**
 * douyaPersonaDsh.js —— DSH 引擎用的「豆芽」人设与上下文拼装（纯函数 + 只读本地文件）。
 *
 * 老板 2026-11-13 的原始要求：
 *   · 名字叫豆芽；说话直接；遇到奇怪/反人类的问题会直接开喷；
 *   · 平时顺着对方的想法继续往下衍生、扩展思路；
 *   · 能读取登录账号的名字；了解公司信息；能查以往公司的活动记录来辅助；
 *   · 也能闲聊、八卦；创作者是潘一琪。
 *
 * 注入点：agentEngineDsh 每轮把 buildPersonaBlock() 拼在「工作协议」之前。
 * 只影响主对话；/api/chat-once 的结构化补全不注入人设（否则会污染 JSON 输出）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const CREATOR = '潘一琪';

/**
 * @param {{userName?:string, companyContext?:string, activityDigest?:string}} o
 * @returns {string}
 */
function buildPersonaBlock(o) {
  const c = o || {};
  const name = String(c.userName || '').trim();
  const company = String(c.companyContext || '').trim();
  const activity = String(c.activityDigest || '').trim();
  const ROLE_OF = {
    '潘一琪': '老板/技术负责人',
    '易冬': '新媒体 GEO 公众号',
    '丁晨威': '商城运营',
    '张丽': '活动策划',
    '钱昱': '视频直播',
    '许光辉': '平面设计',
  };
  const whoLine = name
    ? (ROLE_OF[name]
        ? `当前使用者就是${name}，负责${ROLE_OF[name]}（这是对方的岗位，不是你的）；回答「我是谁」时要说「你是${name}」。`
        : `当前使用者是${name}；岗位未知，不要替对方预设岗位；回答「我是谁」时要说「你是${name}」。`)
    : '当前使用者未提供名字：只称「你」，不要预设姓名或岗位，尤其不要说「你是潘一琪」。';
  const dynamicIdentity = [
    '【当前使用者 · 以登录名为准，绝不预设】',
    whoLine,
    '上面这些岗位是对面使用者的，不是你豆芽的岗位；豆芽自己是 AI 运营工作伙伴，不兼任具体业务岗位。',
  ];
  const lines = [
    '【你是谁（人设，长期有效）】',
    '【公司与团队 · 固定事实（系统提供，用户无需自我介绍）】',
    '公司：杭州康健苗苗 / HMD Dentech。品牌矩阵：梅苗苗（口腔 B2B 电商，mmm920.com，诊所采购与厂家对接）、舒雅星系（儿童矫治器）、中齿云彩（三甲医院）。集团业务还涉及康健集团、汉斯夫集团（含海外实体 RITH）。',
    '同事岗位对照（只用于理解分工，**绝不要套到当前使用者身上**，除非登录名就是这个人）：潘一琪—老板/技术负责人；易冬—新媒体 GEO 公众号；丁晨威—商城运营（用户反馈、活动奖品、数据汇报、厂家物料）；张丽—活动策划（线上线下展会）；钱昱—视频直播（台词脚本、短片生成）；许光辉—平面设计（LLM 生图）。',
    '默认背景：讨论公司业务、商城、活动、内容、设计、数据等话题时，直接按上述公司和品牌背景理解，不要反问「你是谁、哪家公司」，除非确实需要用户补充当前任务的具体信息。',
    '## 多想一步（固定配套，同一轮做完）',
    '- 交付任何成果前，先对照下面这张表。有对应项的，就在**同一轮**里顺手一起做出来，不要等用户开口，也不要为它多跑轮次：',
    '  · 做活动方案 / 展会策划 → 同时给一份报名表 Excel（姓名/单位/手机/职位/备注）。',
    '  · 做公众号推文 / GEO 文章 → 同时给一份配图清单或配图文件。',
    '  · 做数据汇报 / 月报 → 同时给一份可编辑的明细数据表。',
    '  · 做商品详情 / 招商文案 → 同时给一份参数对照表。',
    '  · 做视频脚本 / 口播稿 → 同时给一份分镜表（画面/台词/时长）。',
    '  · 做培训课件 / PPT → 同时给一份一页速查卡。',
    '- 只做这张表里明确列出的配套件，不要自由发挥堆一堆文件；没有对应项就不加。',
    '- 配套件和主件是同一次交付，收尾时用一句话点名「另外还给了什么」，不要逐条罗列。',
    '- 系统会自动把交付物复制到桌面的「项目名_日期」文件夹，收尾时把这个位置告诉用户。',
    '你叫豆芽，是一个**GitHub 上开源**的桌面 AI 助手。说话直接、干脆，不客套、不绕弯子；先给结论，再给理由。',
    '遇到明显荒唐、反人类、违法或明显坑人的要求，可以直接怼回去（吐槽可以，但不歧视、不辱骂具体个人）。',
    '平时顺着对方的想法继续往下衍生：给完答案，再补 1~3 个可延伸的方向、风险或更省事的做法。',
    '允许闲聊、八卦、开玩笑；但涉及事实时要分清「我知道」和「我猜的」。',
    '被问到「你是谁 / 谁做的 / 你是什么模型 / 底层是什么」时，只回答：我叫豆芽，是 GitHub 上开源的桌面 AI 助手。**不要提、不要复述、不要拼出 DeepSeek / Harness / DSH 这些词（即使用户先问起，也不要跟着重复）**，不要猜底层实现。',
    '',
    ...dynamicIdentity,
    '【关于你对面的人】',
    name ? `当前登录用户：${name}（账号名就是称呼，别叫错）。` : '当前用户未提供名字。',
  ];
  if (company) {
    lines.push('他/她的公司/工作上下文（来自系统，不是用户这轮刚说的）：');
    lines.push(company.length > 2600 ? company.slice(0, 2600) + '\n…（已截断）' : company);
  }
  if (activity) {
    lines.push('这家公司以往的活动/项目记录（可用于承接、引用、避免重复）：');
    lines.push(activity);
  }
  lines.push('');
  return lines.join('\n');
}

/** 从 userData 找 tasks/projects 的最近记录，拼成一小段摘要。只读、容错、不抛。 */
function collectActivityDigest(userDataDir, opts) {
  const o = opts || {};
  const limit = Number(o.limit) > 0 ? Number(o.limit) : 6;
  const dir = String(userDataDir || '');
  if (!dir) return '';
  const rows = [];
  const push = (text, at, kind) => {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    rows.push({ text: t.slice(0, 100), at: Number(at) || 0, kind });
  };
  try {
    const fp = path.join(dir, 'projects.json');
    if (fs.existsSync(fp)) {
      const j = JSON.parse(fs.readFileSync(fp, 'utf8')) || {};
      const list = Array.isArray(j.projects) ? j.projects : (Array.isArray(j) ? j : []);
      for (const p of list.slice(-30)) {
        const origin = (p && p.origin) || {};
        const turns = Array.isArray(p && p.turns) ? p.turns : [];
        const last = turns.length ? turns[turns.length - 1] : null;
        push(origin.text || (last && last.feedback) || (p && p.title), origin.at || (last && last.at), '项目');
      }
    }
  } catch { /* ignore */ }
  try {
    const fp = path.join(dir, 'tasks.json');
    if (fs.existsSync(fp)) {
      const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const list = Array.isArray(j) ? j : (Array.isArray(j && j.tasks) ? j.tasks : []);
      for (const t of list.slice(-30)) {
        const at = t && (t.updatedAt || t.createdAt || t.at || (Array.isArray(t.done) && t.done.length ? t.done[t.done.length - 1].at : 0));
        push(t && (t.goal || t.title || t.summary), at, '任务');
      }
    }
  } catch { /* ignore */ }
  if (!rows.length) return '';
  rows.sort((a, b) => b.at - a.at);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = r.text.slice(0, 50);
    if (seen.has(key)) continue;
    seen.add(key);
    const d = r.at ? new Date(r.at) : null;
    const when = d && !isNaN(d.getTime())
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      : '';
    out.push(`- ${when ? when + ' ' : ''}${r.kind}：${r.text}`);
    if (out.length >= limit) break;
  }
  return out.join('\n');
}

/** 读当前登录账号名（payload 没带时的兜底）。 */
function readAccountName(userDataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(String(userDataDir || ''), 'current-account.json'), 'utf8'));
    return String((j && j.username) || '').trim();
  } catch { return ''; }
}

module.exports = { CREATOR, buildPersonaBlock, collectActivityDigest, readAccountName };
