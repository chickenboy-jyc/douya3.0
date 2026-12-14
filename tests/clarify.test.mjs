#!/usr/bin/env node
/**
 * 开工前确认（clarify）的守门人 —— 补的是「填了、传了、但方案一个字没变」这个洞。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要这个文件（起因：2026-12-14 真机 test）
 *
 *   用户原话：「弹出的选项如果你选择了A或B再选择自己填自定义的回复 此自定义回复并不会被
 *   应用上去，连锤子都没做」。
 *
 *   当时的判断很容易走偏 —— 去查"答案有没有传到后端"。查了，全都对：
 *     · 前端 W_() 把选项拼成「• 问题 / → 选项」，并把输入框内容无条件拼成「补充：xxx」；
 *     · /api/clarify 读 p.answer，字段名对得上；
 *     · trace 里 m12/clarify-card 与 m12/clarify-answered 都记着 len=89；
 *     · 首轮上下文里那条"重新开始"消息 len=271，答案就在里面。
 *   也就是说：**答案一路都没丢，但它什么也没改变**。
 *
 *   真凶在生成方案那一步：规则契约 `minimalContract(text, route, pick)` 只吃「用户原话」，
 *   答案在 backend 里被塞进 `constraints` 末尾当备注，随后又被"只依据上面 system 里的方案、
 *   之前的历史对话一律不算数"那句话直接压过去。用户看到的就是"我填了它没照做"。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 本文件守两条不变量：
 *
 *   ① 答案必须成为**方案本体**的一部分（plan 步骤 + acceptance 验收项），
 *      而不是一串可以被人忽略的 constraints 备注；
 *   ② 「该问什么」必须覆盖到"选错就重做"的那几项（技术方案 / 美术风格 / 剧情 / 规模），
 *      但**用户已经说过的绝不复读**，且技术那一项永远带推荐值（不把取舍题扔给用户）。
 *
 *   ①② 是同一个病根的两面：前者是答案不生效，后者是压根没问。都属"用户以为自己参与了，
 *   实际上没有"。
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tr = require(path.join(ROOT, 'src/main/taskRouter.js'));

let pass = 0;
const fails = [];
function ok(cond, label, detail) {
  if (cond) { pass += 1; return; }
  fails.push(detail ? `${label} —— ${detail}` : label);
}
function eq(actual, expected, label) {
  ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

/** 真机形态的选型结论（techPick 的输出） */
const PICK_GODOT = { ok: true, name: 'Godot 4', form: 'exe', confidence: 0.9, reason: '3D + 玩法 + 物理' };
const GAME_TEXT = '做一个3D的打地鼠游戏 地鼠要是地鼠娘';

// ═══ A. 答案原文 → 硬设定条目 ═════════════════════════════════════════════
{
  const ans = '• 画面视角想做成哪种？\n  → 第三人称跟着角色走\n• 先做到多大？\n  → (未选)\n补充：主角是恐龙娘，不是地鼠娘';
  const s = tr.answersToSettings(ans);
  eq(s.length, 2, 'A1 「→ (未选)」被丢掉，只留真答的两条');
  eq(s[0], '画面视角想做成哪种？=第三人称跟着角色走', 'A2 选项被翻译成「问题=答案」');
  eq(s[1], '补充：主角是恐龙娘，不是地鼠娘', 'A3 自定义补充被保留成独立条目');
}
{
  // 用户点名的那种操作：先选 A，再点「其他」自己写 —— 前端会输出「→ 其他」+「补充：…」
  const ans = '• 用什么做？\n  → 其他\n补充：我想用 Unity';
  const s = tr.answersToSettings(ans);
  ok(!s.some((x) => x.includes('其他')), 'A4 光秃秃的「→ 其他」不单独成条（它本身没有信息量）');
  ok(s.some((x) => x === '补充：我想用 Unity'), 'A5 自定义回复照样保留（这是用户抱怨丢掉的那一条）');
}
{
  const s = tr.answersToSettings('• 需不需要剧情？\n  → (未选)');
  eq(s.length, 0, 'A6 整张卡全未选 ⇒ 零设定（不能凭空造出"用户要求"）');
}
{
  const s = tr.answersToSettings('补充：我自己打的一句话');
  eq(s.length, 1, 'A7 只有补充没有选项也能提取');
}
{
  eq(tr.answersToSettings('').length, 0, 'A8 空答案返回空数组');
  eq(tr.answersToSettings(null).length, 0, 'A9 null 答案不抛错');
}
{
  // 去掉默认值后缀：「…（不说我就按：俯视）」不该进设定文本
  const s = tr.answersToSettings('• 画面视角想做成哪种？（不说我就按：俯视看整张图，键盘控制）\n  → 第一人称亲手操作');
  eq(s[0], '画面视角想做成哪种？=第一人称亲手操作', 'A10 问题里的「（不说我就按：…）」被剥掉，只留问题本身');
}

// ═══ B. 答案必须进方案本体 ═══════════════════════════════════════════════
{
  const route = tr.classify(GAME_TEXT);
  const ans = '• 画面视角想做成哪种？\n  → 第三人称跟着角色走\n• 美术风格想要哪种？\n  → 像素风（复古，体量小）\n补充：主角是恐龙娘';
  const c = tr.minimalContract(GAME_TEXT, route, PICK_GODOT, ans);
  const planText = c.plan.join('\n');
  ok(/用户在开工前确认过的设定/.test(planText), 'B1 ★ 答案成为 plan 里的一条步骤（不再只是 constraints 备注）');
  ok(planText.includes('第三人称跟着角色走'), 'B2 视角答案逐字进了 plan');
  ok(planText.includes('像素风'), 'B3 美术风格逐字进了 plan');
  ok(planText.includes('主角是恐龙娘'), 'B4 自定义补充逐字进了 plan');
  ok(/不许替换成你自己的偏好/.test(planText), 'B5 设定步骤带硬约束措辞（语气一软执行员就自己重挑）');
  ok(c.acceptance.some((a) => /开工前确认的设定逐条兑现/.test(a)), 'B6 验收项也盯这条 —— 否则做完没人核对');
  ok(c.constraints.some((x) => /用户已确认/.test(x)), 'B7 constraints 里同时留一份（提示层）');
}
{
  // 设定步骤必须在"照用户原话做"之前 —— 顺序错了，模型会先照原话把方向定死
  const route = tr.classify(GAME_TEXT);
  const c = tr.minimalContract(GAME_TEXT, route, PICK_GODOT, '• 视角\n  → 第三人称');
  const iSet = c.plan.findIndex((p) => /用户在开工前确认过的设定/.test(p));
  const iDo = c.plan.findIndex((p) => /^照用户原话做/.test(p));
  ok(iSet >= 0 && iDo > iSet, 'B8 设定步骤排在「照用户原话做」之前（先约束再开工）');
}
{
  // 回归：不传 answers 时必须与旧行为逐字一致（4 步 / 空 constraints）
  const route = tr.classify(GAME_TEXT);
  const c = tr.minimalContract(GAME_TEXT, route, PICK_GODOT);
  eq(c.plan.length, 4, 'B9 不传答案时 plan 仍是 4 步（零行为变化）');
  eq(c.constraints.length, 0, 'B10 不传答案时 constraints 仍为空');
  eq(c.acceptance.length, 2, 'B11 不传答案时验收项仍为 2 条');
}

// ═══ C. 该问什么：覆盖"选错就重做"的项 ═══════════════════════════════════
{
  const route = tr.classify(GAME_TEXT);
  const qs = tr.clarifyQuestions(GAME_TEXT, route, PICK_GODOT);
  const whys = qs.map((q) => q.why);
  ok(whys.includes('技术方案'), 'C1 ★ 技术方案进卡片（老板点名："godot还是网页"）');
  ok(whys.includes('美术风格'), 'C2 ★ 美术风格进卡片（老板点名）');
  ok(whys.includes('剧情'), 'C3 ★ 剧情进卡片（老板点名）');
  ok(whys.includes('视角'), 'C4 视角仍在（3D 选错就重做）');
  ok(whys.includes('规模'), 'C5 规模仍在');
  eq(qs.length, 5, 'C6 五题齐全（不是原来那 2 题）');
}
{
  const route = tr.classify(GAME_TEXT);
  const qs = tr.clarifyQuestions(GAME_TEXT, route, PICK_GODOT);
  const tech = qs.find((q) => q.why === '技术方案');
  ok(!!tech && tech.options[0].includes('Godot 4'), 'C7 技术方案第一项是 techPick 的推荐值');
  ok(!!tech && tech.options[0].includes('推荐'), 'C8 推荐项带「推荐」字样（用户一眼知道不改也行）');
  ok(!!tech && tech.default === 'Godot 4', 'C9 默认值就是推荐值（跳过 = 按推荐做）');
  ok(!!tech && tech.options.some((o) => /网页/.test(o)), 'C10 备选里保留「网页版」（老板原话就是这个二选一）');
  ok(!!tech && tech.options.some((o) => /你定/.test(o)), 'C11 给"我不懂，你定"的出口（不逼用户做架构决策）');
}
{
  // 用户已经说过的绝不复读
  const said = '做一个3D打地鼠游戏，用 Godot 做 exe，像素风，不要剧情，三关，俯视角';
  const route = tr.classify(said);
  const qs = tr.clarifyQuestions(said, route, PICK_GODOT);
  const whys = qs.map((q) => q.why);
  ok(!whys.includes('技术方案'), 'C12 用户说了「Godot/exe」⇒ 不问技术方案');
  ok(!whys.includes('美术风格'), 'C13 用户说了「像素风」⇒ 不问美术风格');
  ok(!whys.includes('剧情'), 'C14 用户说了「不要剧情」⇒ 不问剧情');
  ok(!whys.includes('视角'), 'C15 用户说了「俯视角」⇒ 不问视角');
  ok(!whys.includes('规模'), 'C16 用户说了「三关」⇒ 不问规模');
  eq(qs.length, 0, 'C17 全说清了 ⇒ 一张卡都不弹（别把对话变成问卷）');
}
{
  // 非游戏类：老板原话「那我如果做别的方面的工作的开发一个程序之类的呢？」
  const t = '帮我开发一个批量把图片转成 webp 的程序';
  const route = tr.classify(t);
  const qs = tr.clarifyQuestions(t, route, { ok: true, name: 'Python 脚本', form: 'script', confidence: 0.8, reason: '批量处理' });
  const whys = qs.map((q) => q.why);
  ok(whys.includes('形态'), 'C18 程序类也问形态');
  ok(whys.includes('使用场景'), 'C19 程序类也问谁用（给客户 vs 自己用，要求完全不同）');
  ok(qs.length >= 2, 'C20 程序类至少两题（不是只问一句就开干）');
}
{
  const t = '帮我写一份季度经营分析报告';
  const route = tr.classify(t);
  const qs = tr.clarifyQuestions(t, route, null);
  const whys = qs.map((q) => q.why);
  ok(whys.includes('受众') || whys.includes('篇幅'), 'C21 报告类问受众或篇幅（不问就是一坨 3000 字散文）');
}
{
  const qs = tr.clarifyQuestions('你好', tr.classify('你好'), null);
  eq(qs.length, 0, 'C22 纯聊天零提问');
  eq(tr.clarifyQuestions('', null, null).length, 0, 'C23 空输入零提问');
}
{
  // 「不用问/直接做」必须短路 —— 用户明确授权时不许再弹卡
  const t = '做一个3D打地鼠游戏，不用问，直接做';
  const qs = tr.clarifyQuestions(t, tr.classify(t), PICK_GODOT);
  eq(qs.length, 0, 'C24 用户说「不用问，直接做」⇒ 零提问（授权必须生效）');
}
{
  // 长度上限：题太多就是问卷
  const route = tr.classify(GAME_TEXT);
  const qs = tr.clarifyQuestions(GAME_TEXT, route, PICK_GODOT);
  ok(qs.length <= 6, 'C25 单卡题数不超过 6（再多就是问卷）');
  ok(qs.every((q) => Array.isArray(q.options) && q.options.length > 0), 'C26 每题都有可点选项（不能退化成填空问答）');
}

// ═══ D. 防回归：接线点不许被换掉 ═══════════════════════════════════════
{
  const fs = require('node:fs');
  const backendSrc = fs.readFileSync(path.join(ROOT, 'src/main/backend.js'), 'utf8');
  ok(/answers:\s*_ansTxt/.test(backendSrc),
    'D1 ★ backend 重建契约时必须传 answers（不传 = 答案又变成备注，这次事故原样复发）');
  const roleSrc = fs.readFileSync(path.join(ROOT, 'src/main/roleAgents.js'), 'utf8');
  ok(/minimalContract\(_ut, _route, _pick, answers\)/.test(roleSrc),
    'D2 roleAgents 必须把 answers 透传给 minimalContract（中间漏一环就白改）');
  ok(/async function buildContract\(\{[^}]*answers/.test(roleSrc),
    'D3 buildContract 的签名要收 answers（否则透传的是 undefined）');
}

// ═══ E. 二轮改稿：必须确认改动范围（老板原话："二次对话连确认询问都没有了"）═══
{
  const t = '把地鼠娘改成恐龙';
  const qs = tr.clarifyQuestions(t, tr.classify(t), null);
  eq(qs.length, 1, 'E1 改稿只问一题');
  eq(qs[0].why, '改动范围', 'E2 这一题问的是改动范围');
  ok(qs[0].default === '只改我点名的那一处，别的地方都别动',
    'E3 默认值 = 只动点名的那一处（"顺手把别的也改了"是改稿最常见的翻车）');
  ok(qs[0].options.some((o) => /名字\/素材\/文案\/文件名/.test(o)),
    'E4 备选里点名「文件名」—— 真机上 exe 名与元数据一处都没跟着改');
}
{
  // 改稿必须优先于造物：这话里有「游戏」，但它不是要重做一个游戏
  const t = '把游戏里的主角改成恐龙';
  const qs = tr.clarifyQuestions(t, tr.classify(t), PICK_GODOT);
  eq(qs.length, 1, 'E5 「游戏里的主角改成恐龙」只问一题（不被当成新造物）');
  eq(qs[0].why, '改动范围', 'E6 问的是改动范围，不是技术方案/美术风格');
}
{
  // 纯文本改动不问 —— 它没有"其它地方"
  const qs = tr.clarifyQuestions('帮我把这段话改成正式一点的邮件', tr.classify('帮我把这段话改成正式一点的邮件'), null);
  eq(qs.length, 0, 'E7 纯文本润色零提问（别打扰）');
}
{
  // 端到端：第二轮（clarifyRound=1，已问过）仍必须保留「改动范围」
  const ra = require(path.join(ROOT, 'src/main/roleAgents.js'));
  const r = await ra.buildContract({ userText: '把地鼠娘改成恐龙', askedBefore: true, clarifyRound: 1, maxClarifyRounds: 2 });
  ok(r && r.ok, 'E8 第二轮契约能生成');
  const whys = ((r && r.contract && r.contract.questions) || []).map((q) => q.why);
  ok(whys.includes('改动范围'), 'E9 ★ clarifyRound=1 时「改动范围」没被清空（旧实现把它一起清掉了）');
  eq(whys.filter((w) => w !== '改动范围').length, 0, 'E10 需求类问题仍被清空（问过就别复读）');
  ok(ra.shouldAsk(r.contract) === true, 'E11 这一问会真的阻塞开工（shouldAsk 为 true，卡片才弹得出来）');
}
{
  // 反向：需求轮不能被改稿判据误伤
  const ra = require(path.join(ROOT, 'src/main/roleAgents.js'));
  const r = await ra.buildContract({ userText: GAME_TEXT, techPick: PICK_GODOT });
  const whys = ((r && r.contract && r.contract.questions) || []).map((q) => q.why);
  ok(!whys.includes('改动范围'), 'E12 新造物请求不会被问"改动范围"');
  ok(whys.includes('技术方案'), 'E13 新造物请求仍问技术方案');
}

// ── 汇总 ─────────────────────────────────────────────────────────────────
if (fails.length) {
  console.error(`clarify: 断言 ${pass + fails.length} 条，失败 ${fails.length} 条`);
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`clarify: 断言 ${pass} 条，失败 0 条`);
