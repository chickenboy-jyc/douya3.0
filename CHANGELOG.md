# CHANGELOG

所有改动都以「缺陷是什么 → 怎么证明它真存在 → 怎么改 → 怎么证明改对了」四段式记录。
没有证据的条目不许进这个文件。

---

## 2026-12-10 · 第三轮：两个"点了头还不干活"的缺陷

背景：用户定调「主要工作是做豆芽，GitHub 只是账本」。本轮从真实 trace 反推，
**先把三个假问题排掉**（见文末"本轮排除的假问题"），只留下有铁证的两处。

### 1. 一条写作建议被串成了执行禁令（最严重）

**缺陷**
用户原话：「帮我在工作区建一个项目文件夹…顺便告诉我 node 版本。」——**全程没说过任何一个"不要"**。
但实际运行的终态是：

```
{"state":"BLOCKED","reason":"clarify-asked","facts":{"turns":0,"usedTokens":0}}
```

`turns: 0`——一轮都没跑。模型对用户说的是：
> 因当前环境禁止执行系统命令，无法获取 node 版本
> 硬要求：…；**禁止：执行命令行 / 跑 python 脚本 / shell 命令**

**根因（指令串层）**
`roleAgents.js:148-149` 有一条**给甲的写作风格指导**：

> 「执行命令要慎用…不要写成"执行系统命令/shell/python 脚本去检查"」
> （本意：步骤里要点名具体工具名，别写含混的"执行命令"）

甲把它理解成**用户约束**，写进了 `constraints`；`formatContractForUser:280` 把 constraints
拼成「硬要求：…」交给乙；而 prompt 又告诉乙「plan 是你唯一的行动依据，你被禁止自己想办法」。
⇒ 乙严格照办，一个命令都不敢跑 ⇒ 用户看到"环境禁止执行"。

**这是"给笨蛋用"的致命形态**：用户读到"环境禁止执行"只会认为软件坏了，而真相是
agent 把自己的一条写作建议当成了用户禁令。

**修复**（`src/main/roleAgents.js`）
- `constraints` 字段定义加硬约束：「只装用户原话里点名的…这不是你的写作规则栏」
- 新增规则：「"禁止："必须以用户亲口说过的"不要/别/不许"为唯一依据；不许把系统侧的
  "等待授权"写成"环境不允许/禁止执行"」
- 在源头那条「执行命令要慎用」后面直接标注「这是你写 plan 时的措辞要求，不是用户的禁令」

**验证（同一任务、修复前后对比）**

| | 修复前 | 修复后 |
|---|---|---|
| 工具调用 | **0** | **7** |
| 文件产出 | 无 | 3 个真实落盘（932B / 1565B / 400B） |
| shell-exec | 被拦 | 真的执行了 |
| 终态 | `BLOCKED` | **`COMPLETE`** |
| 磁盘核验 | — | `file-list` 3 项，字节数吻合；CSV 前 3 字节 `EF BB BF` |

### 2. 用户点了「确认计划」，闸门还锁着

**缺陷**
`backend.js:12660` 用户确认计划后只设了局部变量 `planAcked = true`，
**没有升级 `intentMode`** —— 而真正拦人的 `isSkillAllowed(name, intentMode)` 只读后者。

两套授权状态不一致：
- CONFIRM 档的门：已放行（`planAcked = true`）
- intent 闸门：仍锁着（`intentMode` 还是 QUESTION）

**证据（纯函数实测，非推断）**
```js
isSkillAllowed('shell-exec','QUESTION') → {allowed:false, reason:'needs-authorization'}
isSkillAllowed('file-write','QUESTION') → {allowed:false}
isSkillAllowed('shell-exec','EXECUTE')  → {allowed:true,  reason:'authorized'}
```
真实 trace `task_mxd380ye_lem819`：13 次 `{"gate":"未获执行授权","skill":"shell-exec"}`，
模型最后说「第 13 次被系统在"执行前"拦下——一个文件都没落盘」。

**修复**（`backend.js`）
在 `planAcked = true` 分支补齐授权升级，与另外三处「因用户答复升级」的登记点完全一致
（用户给素材 `:12400`、答完澄清 `:12564`、历史澄清 `:12445`）：
```js
intentMode = INTENT_MODE.EXECUTE;
deliveryAuthGranted = true;
lastExecGrantedAt.set(ownerKeyOf(payload), Date.now());
```
为什么这不是安全让步：「确认计划」是比「给素材/答澄清」更强的一次点头——用户看过步骤清单
并按下了确认键。升级后仍受 confirm 门、工具熔断、交付自检约束，代价面不变。

---

## 本轮排除的三个假问题（记下来，别再犯）

| 我一度以为 | 实际 | 怎么证伪的 |
|---|---|---|
| 模型会绕开 file-write 用 shell 写 CSV，导致无 BOM | 514 次 shell-exec 调用里**一次都没有**用于写 CSV | grep 全部 trace 的 command 字段 |
| lazy 披露把 file-write 漏了，模型拿不到写文件能力 | `CORE_SKILL_IDS` **本来就含 file-write**（核心档，永远可见） | 读 `lazyTools.js` 导出 + 实测真实任务确实成功写了文件 |
| 42 个任务 `verdictReason` 全为空 = 归因丢失 | `verdictReason` 设计上"空串 = 常规聚合，原因在 results 里" | 读 `workflowRunner.js:845` 的字段注释 |

**教训**：trace 是历史快照，不代表当前版本行为。上面三条里有两条源于拿 12-07/12-08 的
老 trace 当现在的 bug（其中"13 次拦截"那次，当时的 `classifyIntent` 确实还会把
"你去查一下"判成 QUESTION，现在返回 `EXECUTE`）。**凡用历史 trace 下结论，
先确认它的时间和版本，再用当前版本实测一次。**

---


## 2026-12-10 · 第二轮：给不懂技术的人用（红线修复）

背景：产品定位明确为「给办公室里的笨蛋用的」。使用者不会看日志、说不清卡点、报错只会截图。
这把这个 agent 的验收标准反而抬高了——**任何"成功但其实是空的"的反馈都是缺陷**。

### 1. 「测试 AI 连接」在撒谎

**缺陷**
设置页那个「测试 AI 连接」按钮，是不懂技术的人唯一能自己做的排障动作。
它给出的是：`✓ 模型连接成功（35ms）· 返回「」` —— "成功"和"空"同时出现。

**证据（真机）**
同一请求连打 8 次（本机网关，模型 `deepseek-v4-pro-wb`）：

```
#1 reply="" reasoning=8 finish=length
#2 reply="在线" reasoning=0 finish=stop
... 共 6/8 次 content 为空串
```

`max_tokens: 8` 时，8 个 token 全部被内部思考吃光（`reasoning_tokens === 8`），正文一个字不留。
代码只判 `up.ok` ⇒ 返回 `{ok:true, reply:""}` ⇒ 前端原样拼成"成功 · 返回「」"。

**修复**（`src/main/backend.js` · `/api/llm/test`）
- `max_tokens: 8 → 800`
- 显式 `reasoning_effort: 'none'`（排障探针不需要思考）
- 网关不认该参数回 400 时，用 `clone()` 读探测文本、去掉参数重试一次（避免把"参数不支持"报成"连不上"）

**验证**
- 新参数连打 8 次：8/8 有内容、reasoning=0、空回复率归零、平均 423ms
- 真实端点 6/6 返回 `reply:"在线"`
- 前端 bundle 里 `if(ok) 成功` 的判断无需改动（后端给 `ok:false` 即走错误分支）

### 2. 连通但没内容，被判成"成功"

**缺陷**
即使预算给足，网关也可能返回 200 + 空 content。旧逻辑仍报成功。

**修复**
空回复时返回 `ok:false` + `emptyReply:true`，文案：
> 网关能连上（XXms），但模型一个字都没返回（返回的 N 个 token 全被内部思考用掉了）。
> 这不是你填错了 Key —— 多半是模型或网关那边的问题，把这句话转给技术同事就行。

**验证**
用本地假网关（`127.0.0.1:18099`）造 `content:"" / reasoning_tokens:8` 场景，
打真实端点 → 返回上述人话，`ok:false`。不是靠读代码推断的。

### 3. 连不上时把 `fetch failed` 甩给用户

**缺陷**
原文：`无法连接模型网关：fetch failed`。不懂技术的人读这句等于没读——
不知道是自己填错、服务器挂了、还是下一步该干什么。

**修复**
按错误码翻人话，每条带"你现在该做什么"：

| 错误码 | 说明 | 建议 |
|---|---|---|
| `ENOTFOUND` / `EAI_AGAIN` | 这个地址找不到（网址解析不出来） | 多半是地址写错，逐字符核对 |
| `ECONNREFUSED` | 地址通但对方没开服务 | 核对端口，或找技术同事确认服务 |
| `ECONNRESET` / `ETIMEDOUT` | 连接中途被掐断或超时 | 重试一次；反复出现找技术同事 |
| `CERT` / `SSL` / `TLS` | 对方安全证书有问题 | 不是你填错，找技术同事 |
| `AbortError` | 等太久没回应（超时） | 重试；仍不行找技术同事 |

`code` 仍原样返回（技术同事要看），但不再是用户唯一能看到的信息。

**验证**
`ECONNREFUSED`（`127.0.0.1:1`）与 `ENOTFOUND`（不存在域名）各打一次，均返回中文指引；401 分支未被破坏。

### 4. CSV 无 BOM，Excel 双击乱码（最伤信任的一条）

**缺陷**
豆芽把表格做好、对用户说"双击打开核对"。用户双击，看到：
`浜嬮」,鏃堕暱(灏忔椂)` —— 满屏鬼画符。

**证据（真机）**
- `schedule.csv` 恰好 75 字节 = 纯 UTF-8 长度 ⇒ **无 BOM**
- 用 Windows 系统默认编码（ANSI/GBK）解码同一文件：`浜嬮」,鏃堕暱(灏忔椂)`
- 这不是"看起来可能有问题"，是文件字节决定的必然结果

更严重的是：甲验收判它 PASS（"内容对、文件在"），还主动邀请用户打开。
**验收维度里没有"用户能不能打开"**，所以只能靠工具层兜。

**修复**（`resources/skills/file-write/run.js`）
`.csv/.tsv` 在 `overwrite` 且内容本身无 BOM 时，写入前加 `\uFEFF`。
边界刻意收窄：其它扩展名一字节不动；`append` 不加（分多次续写中间插 BOM 会污染数据）；已有 BOM 不重复加。

**验证**
- 端到端重跑同一任务：89 字节、`EF BB BF`、中文完整、桌面副本也带 BOM
- 单测：`a.csv` 前 3 字节 `ef bb bf` ✓ / `b.md` 未动 ✓ / `c.csv` 已有 BOM 不重复 ✓ / `d.tsv` 加 ✓

### 5. 写文件越界判定是假的（顺手挖出的更危险问题）

**缺陷**
`if (!full.startsWith(WORKSPACE))` —— 比字符，不是比路径。
两个洞：
1. **前缀绕过**：工作区 `C:\wtest` 时，目标 `C:\wtest2\evil.txt` 的 resolved 路径以 `C:\wtest` 开头 ⇒ 判"在工作区内"，实际写到外面。模型只要写 `../wtest2/x` 就能逃出沙箱。
2. **斜杠形态**：`AGENT_WORKSPACE` 若是正斜杠形态，`path.resolve` 产出反斜杠，字符串永不匹配 ⇒ **所有写入都被拒**，用户看到"不允许写到工作区外"，其实是路径没归一化。

**证据（对照实验，同一份路径喂给两套逻辑）**
```
工作区      : ...\.asar-work\wtest
攻击目标    : ...\.asar-work\wtest2\evil.txt
旧逻辑 startsWith = true   ⇒ 放行（漏洞成立，能写到工作区外）
新逻辑 relative   = "..\wtest2\evil.txt" ⇒ 拒绝（已堵）
```

**修复**
改用 `path.relative`：结果为 `..` 开头或仍是绝对路径（跨盘）才算越界。

**验证**
5 种路径单测：正常写入 ✓、`../evil` 拒 ✓、前缀绕过拒 ✓、绝对路径拒 ✓、子目录 ✓；
并逐一 `fs.existsSync` 确认越界文件**真的没被创建**（不只看返回值）。

---

## 2026-12-10 · 第一轮：双 Agent 纪律 + 可观测

| 改动 | 原因 |
|---|---|
| 首次派活也清空乙的历史对话 | 原来只在"卡死"时清，第一次派活会带着上一次的历史包袱执行，等于没清干净 |
| 双 Agent 模式下禁用 `agent-delegate` 后门 | 存在一条"同模型降级委派"的老路，会绕过甲乙分工 |
| 新增 `/api/trace/list`、`/api/trace/replay` | 出事要能一键回放，不让用户翻日志 |
| trace API 加入 license bypass | 只读诊断接口不应被授权拦 |
| `taskTrace.js` 加 `replay()` / `replayText()` | 把 JSONL 散点聚合成"一轮 = 思考/工具/返回/校验/token"的可读链 |
| 右下角注入「链路回放」入口 + 独立回放页 | 让非开发也能点开看 |
| 工具侧环境失败兜底判定（`toolSide`） | 视觉 401 / 凭据失效这类环境问题，要能计入"工具侧"而不是算成 AI 笨 |

**39 轮反复尝试的根因**（trace 复盘结论）：
续跑历史包袱 + 目标中途加码 + 同模型降级委派 + 环境失败未销账。
不是模型不行，是链路把"没解决的失败"当成了"已解决"。

---

## 核验方式（每个条目都适用）

```bash
node verify-installed.mjs   # 本机 = 本仓库？逐文件比 sha256
```

这个脚本做过反向验证：改 1 个字节立刻报 DRIFT。它不是恒绿的摆设。

---

## 2026-12-10 · 元记录：一次自我纠错

`MANIFEST.json` 最初把版本写成 `0.21.47`（我照着 Downloads 里那个安装包文件名写的）。
实际生效包内 `package.json` 是 **0.21.67**。

**教训**：版本号这种「一查就能确定」的事实，用旁边的文件名推断属于偷懒。
已改为从 `app.asar` 内 `package.json` 读，并作为 verify 的版本闸使用。

同时发现：`src/main/updater.js` 有 `quitAndInstall(true, true)`
⇒ 用户点「立即更新」会整体替换 app.asar，**所有补丁瞬间消失**。
这是头号漂移来源，已写进 README 并在 verify 里加了版本告警。
