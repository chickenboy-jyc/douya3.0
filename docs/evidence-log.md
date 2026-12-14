# 实验日志：17 轮真机，以及我判错又改回的过程

所有改动都以「缺陷是什么 → 怎么证明它真存在 → 怎么改 → 怎么证明改对了」四段式记录。
没有证据的条目不许进这个文件。

**怎么读这份文件**：它不是发布说明，是**实验记录**。时间顺序从新到旧。
里面有不成立的结论、有我读错 trace 之后的撤回、有判据改了三次又被推回原样的段落——
这些都原样留着。理由：一个只说"我改好了"的日志看不出判断力，能看出判断力的是
「哪一条结论后来被自己的证据推翻了，为什么当时没看出来」。

几条已经公开撤回的（搜索"撤回"）：
- run10「marker 成功」——实际 marker 一次都没落，模型只是知道协议名
- 「17.28 是模型编的基线」——实际它来自一个被我命名成 baseline 的污染快照，是**夹具的错**
- run18 整轮作废——是我复位环境时把 `dist/` 移走造成的，不是模型的问题

---

## 2026-12-14 · 第九轮：参数变动不许冒充指标读数（M41）+ 撤回上一轮一条错误结论

第八轮修好「时间副词被当读数标签」之后，本机又跑了 run14（同一目标、同一基线 `JUMP_V=14.4`）。
这一轮只有一处代码改动（M41），但附带一件更要紧的事：**撤回第八轮写下的一条错误结论**。

### 先更正：run10 的 marker 并没有成功

第八轮写「run10（M37 装机后）marker 成功（turn7 打出完整 marker，runtime PASS）」——**错的**。
按今天的 trace 逐字回盘（`task_mxivkso1_93ofvt`）：

| 事实 | 读数 |
|---|---|
| `acceptance/end.verdict` | **PARTIAL** |
| `general_runtime_validated` | **fail**「任务需要 exe 运行验收，但没有任何匹配的结构化运行记录」 |
| trace 全文 `DOUYA_RUNTIME_ACCEPTANCE` 出现次数 | **1** |
| 那 1 次出现在哪 | turn 38，模型自己的收尾话：「那条机器可读的验收记录（`DOUYA_RUNTIME_ACCEPTANCE=...` 一行）**没落**」 |

也就是说 run10 的模型**知道协议名、但没执行**，而不是「打了 marker 通过验收」。

顺带把 5 次真机（run9/10/12/13/14）的 marker 执行情况摆齐：

| run | 版本 | marker 出现次数 | `general_runtime_validated` | 整体 |
|---|---|---|---|---|
| run9 | M36 | 1（收尾自述「没打」） | fail | PARTIAL |
| run10 | M37 | 1（收尾自述「没落」） | fail | PARTIAL |
| run12 | M39 | **25** | **pass** | PARTIAL（stack_match 证据不足） |
| run13 | M40 | **23** | **pass** | PARTIAL（同上） |
| run14 | M41 | **0** | fail | PARTIAL |

结论要改写：marker 协议**链路是通的**（run12/13 各有 20+ 次真实 marker 落地），
但**执行率不稳定（5 次里 2 次照做）**。这恰好是最难听也最准的一句：
验收侧判据能做到「有一次没打就不放过」，却做不到「让模型每次都打」——
后者仍然靠模型自觉，不是机制。

### 缺陷：形态 B 把「参数变动」当「指标变动」（M41，已修）

**证据**：run12（`task_mxix6ecd_2ob1hk`）第 1 轮 `acceptance/feedback` 逐字：

> `14.4 改为 15.7744，跳起高度从约 3.70 米提高到约 4.44 米，正好增加 20.0%`

这句话是**对的**（14.4→15.7744 是初速度 ×√1.2；3.70→4.44 是跳高 +20%）。
旧形态 B 从句子最左边扫：先咬住 `14.4 改为 15.7744`（参数对，+9.54%），
再用 `[^\n]{0,30}?` 跨过 24 个字去捡句末的「增加 20.0%」当作它的声称 ⇒ 差 10.46 个百分点 ⇒ **FAIL**。
模型于是被逼着去「改一句正确的话」，改了 425 秒，改出 run12 终态那个更冤的 fail（后由 M40 修掉）。

**改法**：形态 B 取数前，先看 `m.index` 左侧 14 个字符内有没有指标词
（`跳高|跳跃高度|高度|最高点|水平距离|距离|得分|分数|帧率|fps|帧数|耗时|延迟|height`）；
没有就跳过这条。B 的正则本体一字未改。

**怎么证明改对了**（`node _audit/fixture/num_b41.js`，19 条用例，真 trace 原文 + 真交付文件）：

| 组 | 输入 | M40（修前） | M41（修后） |
|---|---|---|---|
| R1 | run12 第 1 轮真句，无文件 | FAIL（+9.54% vs 声称 20%） | UNVERIFIED（读数不存在，不判死） |
| R2 | 同句 + 真读数文件（交付完全正确） | **FAIL（冤枉）** | **PASS**（3.7029 → 4.4434 = +20.00%） |
| D1 | `跳高 3.70 → 5.33，提高 20%`（实际 +44%） | FAIL | **FAIL**（判别力保留） |
| D2 | `跳高 3.70 → 4.44，提高 20%` | PASS | PASS |
| D3 | `初速度 14.4 改为 17.28，跳跃高度提高 20%` | **PASS（假通过）** | UNVERIFIED |
| P1 | `# 14.4 -> 17.28，提高 20%`（代码注释） | **PASS（假通过）** | UNVERIFIED |
| C1~C8 | 形态 A/D/E/F/C、成对标签、口头幅度、真错读数、不适用 | — | 一条未变 |

19 条里差异 5 条、全部落在预期集合内（脚本自身断言 `不符预期 0 条`，否则 exit 1）。

**意外收获**：D3/P1 显示 M40 还藏着一个**假通过** ——
`初速度 14.4 改为 17.28` + `跳跃高度提高 20%` 被判 PASS，而实际高度只 +44%（v 提高 20% ⇒ h 提高 44%，
且用户要的是 20%）。M41 把它拉回 UNVERIFIED。也就是说这一改不只是"少一次冤枉"，
同时**堵掉了一次假通过** —— 两项都是"判据判别力"的问题，方向一致。

**已知取舍（故意的）**：只改参数、不写指标读数的交付 ⇒ 从 FAIL 降为 UNVERIFIED。
读数根本不存在，判据没有资格断言"你算不通"；这与 M33 `stackMatch` 的 unverified 是同一条纪律。
代价是 D4（参数对 + 远处百分比混写）也落 UNVERIFIED —— 这种混合写法单靠文本无法判断百分比归属，
宁可让它"证据不足"，也不许判据去猜。

### run14 真机（M41 装机后，`task_mxmmnjua_gwp4kh`）

| 项 | 读数 |
|---|---|
| 装包 | `app.asar` sha `0437a904…`，13225 文件 integrity 0 bad，只改 `general-v1.js` |
| 生效核对 | asar mtime `10:01:35` < 进程 StartTime `10:01:38`，5 个进程，主窗口在 |
| 耗时 | 88.1s / 39 轮 / 41 次工具调用 |
| `general_runtime_validated` | **fail**（marker 0 次） |
| `general_goal_numeric_consistent` | **unverified**（只改了参数、没写读数 —— M41 的预期裁决） |
| 整体 | **PARTIAL**（`wrapup reason=stuck`，turn 28 强收） |

失败成因与本轮改动**无关**：模型从 turn 22 起一直写 `check_pck2~5.py` 去解析 Godot pck 二进制、
反复确认 `JUMP_V` 在包里被编译成什么（`file_count=0` 反复出现），
到 turn 28 触发 `stuck` 强收，它自己最后写「他没按要求把游戏实际跑起来」。
值得记一笔的产品信号：**用户只要「exe 多大 + 窗口标题」，模型却去证「pck 里的常量」** ——
这是过度自证，不是本轮判据能管的事（另记 M42，未修）。

---

## 2026-12-11 · 第八轮：判据不许把做对的判死（M38→M40）+ 三个漏管文件入库

第七轮之后本机又跑过 run10~run13 四次真机对照（同一目标、同一基线 `JUMP_V=14.4`）。
这一轮把「验收侧自己造出来的假 fail」钉成机制问题来修，并把 7 个受管文件补到 10 个
（`workflowRunner.js` / `runtimeEvidence.js` / `general-v1.js` 此前一直没入库，属于基准缺口）。

**先说三件事实**（都是 trace 逐字可见的，不是推断）：
1. run9 的 marker 协议提示**本来就在首轮 system 里**（`injectContractPrompt` 早注入完成），
   模型没照着打 marker 才是死因 —— 此前那条「提示时机不对」的诊断不成立，已在第七轮修掉。
2. run12 第 1 轮的 fail 是**判据自己错**：模型写的
   「14.4 改为 15.7744，跳起高度从约 3.70 米提高到约 4.44 米，正好增加 20.0%」
   是一句**正确**的话，被形态 B 抓成「读数 14.4 → 15.7744 = +9.54%，与声称 +20% 矛盾」。
   参数变动 ≠ 指标变动，判据却把参数那对数字当成了读数。
3. run12 终态的 fail 也是**判据自己错**：`4.4434 → 4.4434 实测 +0.00%`，
   而交付的 `JUMP_HEIGHT_READINGS.txt` 里白纸黑字写着 3.7029 → 4.4434。

### 缺陷一：数值读数标签把「时间副词」当「读数标签」（M40，已修）

**证据**：run12（`task_mxix6ecd_2ob1hk`）终态验收
`[fail] general_goal_numeric_consistent | 读数自洽，但幅度与用户要求不符：…实测 +0.00%（4.4434 → 4.4434，出处：模型最终回复）`。
机制：形态 E 用「行内最后一个数字」取值，且 `之前 / 之后` 被当成读数标签 ——
一行里两个标签各扫一次、两次都取到行末那个数，于是 before == after。
run13（`task_mxixg85a_wnmyr0`）的最终回复里同一现象**再出现一次**：
`· 改前跳高 3.7029 米 → 改后 4.4434 米，正好 1.2 倍，+20.00%` 一行 ⇒ 旧代码取到 `20 → 20`。
离线 A/B（`node _audit/fixture/num_d.js`，真文件真文本）：

| 输入 | M39（修前） | M40（修后） |
|---|---|---|
| run13 最终回复那行 | `20 → 20`（claim 0） | 不取 ⇒ 落文件兜底 |
| run12 那种「之前/之后 同一行」 | `4.4434 → 4.4434`（逐字复现失败文案） | 不取 |
| 两行式「改前：…3.7029 / 改后：…4.4434」 | `3.7029 → 4.4434` | `3.7029 → 4.4434`（不误伤） |
| 真读数文件「旧高度/新高度」 | 认不出 | `3.7029 → 4.4434` |

**改法**：标签只认变更词（改前/改后/旧值/旧读数/旧高度/原值…）；两条读数必须**有序且相邻**（≤5 行）；
两个读数**相等就丢弃**。A/B/C/D/F 五种形态原样保留，「没有读数 ⇒ unverified」「算不通 ⇒ fail」一字未改。
**故意不认**「之前/之后」：中文里它首先是时间副词，要区分只能靠位置启发式，而手上只有一条语料 ——
一条语料调启发式就是又一次「把形容词当机制」。宁可 unverified，也不许猜。

**验证**：run13 装机后同目标真机跑一遍，`general_goal_numeric_consistent = pass`，
出处写的是 `工程文件：JUMP_HEIGHT_READINGS.txt`，`3.7029 → 4.4434 = +20.00%`；
其余八条判据结果与 run12 一致（仅 `general_stack_match` 仍 unverified，M31/M33 的既有结论）。

### 缺陷二：交付包里混进过程脚本与命令重定向垃圾（M38 + M39，已修）

**证据**：run9 的桌面包 `count:15`，里面躺着 `patch_jump.py` / `stack_evidence.py` / `diff_cur_vs_orig.txt`；
M37 只按**名字表**排，run10 换名字就漏。M38 改成**扩展名机制**（`.py/.sh/.bat/.cmd/.ps1` 默认不进包，
用户原话要「脚本/源码」才放行），并且交付 exe 在 `dist/` 时整棵跳过 `build/` 与 `dist/src`。
M38 之后 run11 里 `.py` 全清，但冒出 `pck2.txt` / `rsrc_out.txt` 这类命令重定向垃圾 ⇒ M39 补两条形态
（`_out\.txt$`、`^(?:pck|rsrc|dbg|dump)\d+[a-z0-9_]*\.txt$`），`.txt` 不做一刀切（读数文件是正当交付物）。

**验证**：离线用包内真代码复制真实工程目录（`fixture/pkgcopy_test39.js`），
「没要脚本」= 9 个文件、「要脚本」= 17 个（`.py` 不误删）；
真机 run12 桌面包 `count:9`，与离线预测逐项相同；run13 `count:10`（多一份读数文件）。

### 缺陷三：基准缺口 —— 三个被改过的文件从来没入库（本轮补上）

`workflowRunner.js`（M30 的 `ctxBase` 白名单补 `goalText`）、`runtimeEvidence.js`（M35 墓碑化）、
`general-v1.js`（M28→M40 的九条通用判据）在本机早已生效，但 `MANIFEST.json` 里没有它们 ——
等于「唯一真源」少了三页。本轮补入，`verify-installed.mjs` 从 7 项变 10 项，全部 OK、0 漂移。

**基线说明（诚实交代）**：厂商原版 0.21.67 的 `app.asar` 在本机取不到（安装器是 NSIS，机器上没有 7z），
所以这三个新条目的 `baseline` 留 `null`，`diffs/` 里对应的是**增量 diff**（上一版 → 当前版），
不是「原版 → 当前版」。已有 `baseline` 的条目不受影响。

### 未修，但已定性：形态 B 把参数当指标（待办 M41）

上面事实 2 那条假 fail 的根因没在本轮修：形态 B 的 `(\d+)\s*(?:改为|变成)\s*(\d+)` 只认「裸数字 → 裸数字」，
而这正好是**参数赋值**最常见的样子（`14.4 改为 15.7744`）；指标读数一般带单位（`3.70 米变成 4.44 米`）反而匹配不上。
离线回放（`node _audit/fixture/num_b.js`）五条里三条落在「参数被当指标」。
拟定改法：要求第一个数字前面 12 字符内出现指标词，否则不取数。
风险已知：真·只改参数却声称指标 +20% 的交付会从 FAIL 降成 unverified（读数本来就不存在，unverified 才是诚实答案）。


本轮把 12-11 一整天对 `backend.js` / `roleAgents.js` / `runtimeEvidence.js` / `general-v1.js` 的改动
整包回写进 GitHub 基准（此前仓库停在 12-10 第六轮，本机已迭代到 M36，7 个受管文件里 4 个漂移）。
每一条都有 trace 或离线回放的证据，下面按缺陷归组。

### 缺陷一：运行验收把「验证后产物又被改」报成「从来没验证过」（M35）

**证据**：run8（`task_mxiuywpf_x1kluq`）模型真跑了 3 次 exe（turn12/14/26），最后一次 marker 完整
（`kind=exe` / `verdict=pass` / `window_title="Cat Jump 3D"`），但验收报 fail「没有任何匹配的结构化运行记录」。
原因：turn29-30 改工程文件、turn35 重新 `--export-release`（exe 109,101,528→109,102,168），
`backend.js` 的 `invalidateChangedProjectEvidence()` 把账本 3 条记录 `filter` 删空，`evaluate()` 走 `!sameType.length`。
用包内 `runtimeEvidence.js` 三态回放：A 不变得 pass / B 产物变无 invalidate 得 unverified /
C 产物变+invalidate 得 fail（账本 0 条，真机文案）。

**改法**：`invalidate()` 从删除改成墓碑（留 `invalidated/invalidatedAt/invalidatedReason`）；
`evaluate()` 排除墓碑参与判定，「零有效但有同类墓碑」报 unverified + 准确原因；`summary()` 有效记录与墓碑分列。
没有放松：unverified 不进 pass、verdict 仍 PARTIAL。

### 缺陷二：marker 协议提示没进首轮方案，模型跑了 exe 却不知道要打 marker（M37）

**证据**：run9（`task_mxivkso1_93ofvt`）turn30/34/36 真启动 exe、turn35 从自建 `probe_out.json` 读到
`process_alive=true` + `window_title="Cat Jump 3D"`，一条 `DOUYA_RUNTIME_ACCEPTANCE=` 都没打 ⇒ 账本 0 条 ⇒ fail。
协议提示本在 `roleAgents.injectContractPrompt()`，由 `wantsExe` 触发；但 run9 走 `agentA/ask-plan`
（非 SIMPLE 快速通道），注入点 `backend.js:10543` 在 `techChoice` 赋值之前，方案里只有「导出成 exe」中文描述、
deliverables 无 `.exe` 字面量 ⇒ `wantsExe=false` ⇒ 提示没进方案 system。

**改法**：`wantsExe` 判定补一路文本关键词（goal/plan/deliverables 里的 `.exe|导出成 exe|重新导出|启动程序|窗口标题|桌面程序`）。
注入时这些文本已生成，补这一路即命中，不动注入时机。离线实测 6/6（run9 原话命中；纯问答/网页不误伤）。

### 缺陷三：桌面交付包带走旧构建与验收过程脚本（M23/M28/M35/M36）

**证据**：桌面包 `那个猫跳猫-20261211` 实测依次漏过 `verify_exe.py`、`main.gd.bak_before_*`、
`accept_jump20.py`/`stack_evidence_r11.py`/`write_readings_into_godot.py`、`diff_r12.txt`/`diff_cur_vs_orig.txt`、
`export2.log`/`export_r14.log`，以及 `build/windows/game.exe`（109MB 旧构建）。

**改法**：`PKG_JUNK_NAME_RE` 逐步补 `verify_`/`runcheck_`/`\.bak(带_)`/`\.pre`/`accept_`/`stack_evidence_`/
`write_readings_`/`diff_*.txt`/`export*.log`；`_pkgCopyTree()` 在 `dist/` 已有 exe 时跳 `build/` 目录
（`dist/` 无 exe 则保留，避免误伤 exe 就产在 build/ 的老工程）。离线实测：垃圾正则 8 杀 7 留全绿、
build 条件排除 3/3。

### 缺陷四：数值验收 —— `v×1.2`（实际 +44%）被当成 `v×√1.2`（+20%）放行

**证据**：同一句「跳跃高度调高 20%」，run1/run3 用 `JUMP_V×1.2`（=17.28，实际跳高 +44%）却注释谎报 +20%，
验收放行；唯一做对的 run2（`15.77`=×√1.2，+20%）反而 incomplete。

**改法**：`general-v1.js` 加 `general_goal_numeric_consistent` 判据（三档 fail-closed），run9 首次 PASS
（15.7744，3.7029→4.4434=+20.00%）。这是验收层修复，模型层仍可能算错，靠判据拦截而非自觉。

### 改后核验

- `node --check` 对改后 `roleAgents.js` / `backend.js` 全过；新 asar 13225 文件 integrity 0 bad。
- `verify-installed.mjs` 7/7 OK，本机 = GitHub 基准无漂移。
- 装机：asar sha256 `F9B9191A…`；五进程 + 窗口「豆芽CLAW」曾起来（GUI 常驻需用户本机启动，沙箱工具会话会回收 GUI 子进程）。

---

## 2026-12-10 · 第六轮：出事可回放（第四条腿）

前五轮都在回答「用户此刻看到什么」（不撒谎 / 慢也得有交代 / 报错说人话）。
这一轮回答另一件事：**出事之后，能不能还原现场。**

回放入口早就有了（`trace-replay.html` + `/api/trace/list` + `/api/trace/replay`，
`/api/trace/` 还在许可证旁路里，未授权也能排障）。所以这一轮不是造入口，是验入口。

### 缺陷：僵尸任务装成正常完成

`traces/` 里 151 个 trace，**2 个没有 `task_end`**。这两个末条事件都是 `loop-unit-begin` ——
进程在单元开头被杀，连收尾都来不及写。

拿 `teethstrict-d33fac2d.jsonl`（279 事件）回放，改前读数：

```
耗时 302.3s | 轮次 17 | LLM 17 | 工具 8（失败 0）| 闸门 1 | token 434509 | 终态 -
```

一个被杀的僵尸任务，和一个正常跑完的任务，**读数几乎同形**。唯一的差异是那个破折号。
而用户来回放，恰恰是想搞清「为什么没结果」——回放却告诉他一切正常。

更糟的是 `失败工具 0`：任务是被杀的，不是"没有工具报错"。这句话在误导方向。

### 根因（两处，都在 taskTrace.js）

| 位置 | 问题 |
|---|---|
| `replay()` 第 788 行 | `if (out.summary.terminal && ...)` —— **只处理 `terminal` 存在的情况**。`terminal` 为 null（进程被杀）时，一条线索都不加 |
| `meta` 构造 | 只有 `startTs / endTs / durationMs`。`endTs` 取的是"最后一条事件的 ts"，被当成"结束时间"用，没有任何字段说"这份 trace 是断的" |

### 改法：三级判据，宁可说不知道

修的诱惑是 `if (!terminal) → 已死`。但任务**正在跑**时 `terminal` 也是 null
（terminal 是收尾时才写的），这么改等于把「还在跑」诬告成「已经死了」——
把谎话掉了个方向，不算修好。

判据分三层：

| 情形 | 判定 | 依据 |
|---|---|---|
| 有 `terminal` / `task_end` | `finished` 已收尾 | 真收尾记录 |
| 无收尾 + `isAlive(taskId)` 为真 | `running` 仍在运行（当前快照） | `runningTasks`（set 在任务入口 / delete 在 finally）是进程内唯一真源 |
| 无收尾 + `isAlive` 为假 | `abandoned` 中途退出 | 运行表里没有它 = 本进程不可能还在跑它 |
| 拿不到运行表（CLI 直调） | 闲置 <3min → `unknown`；≥3min → `abandoned` | 不敢断言就别说 |

3 分钟这个阈值不是拍的：今天实测甲（qwen3.7-max）单次契约调用 46.9s，
加工具串行与重试，一次长调用期间 100~180s 没有新事件属正常。

配套：
- `meta.closeout = { state, label, hint }` + `summary.closeout`，`endTs` 语义在页面上改叫「到最后一条事件」
- `clues` 里 `no-closeout` **钉在第一条**（排序不能靠 seq：这条的 seq 是末条事件序号，天然比闸门的 seq 26 大）
- `replayText()` 不再打印 `终态：-`，改成 `收尾：中途退出（没有收尾记录）` + 一行 ⚠ 警告
- `trace-replay.html`：`finished` 以外状态在摘要上方挂横幅（abandoned 红色 / unknown 琥珀色）

### 实测

| 用例 | 改前 | 改后 |
|---|---|---|
| 僵尸 trace 回放 | `终态 -` | `中途退出（没有收尾记录）`，首条线索 high/no-closeout |
| 正常收尾 trace | `COMPLETE` | `已收尾`，无 no-closeout 线索 |
| 文本回放 | `终态：-` | `收尾：中途退出（没有收尾记录）` + ⚠ 行 |
| **任务运行中回放（反例）** | —— | **60 次采样全部 `running`，零次 `abandoned`** |
| 请求结束后回放 | —— | 100 事件、`hasEnd=true`、`finished` |

反例那条是这次最要紧的：修好「僵尸装完成」却新增「活人被判死」，只是把谎话掉了个方向。

门禁脚本（可重复跑，不烧额度以外的成本）：
- `tests/closeout.unit.mjs` — 21 条断言，跑真实 trace + 注入 `isAlive`
- `tests/closeout-live.e2e.mjs` — 真发 `/api/chat`，运行中反复回放，断言永不出现 `abandoned`

### 两次自我纠正（如实留痕）

**① 量具没带 tools，读到 0 个 trace，差点判"记录层坏了"**

第一版 e2e 发的是纯聊天请求（body 只有 `messages`）。跑完发现 **traces 目录一个新文件都没有**，
最近一小时全无记录 —— 看着像 P0。于是分开验：先用纯函数调 `init + begin + record + end`，
落盘 3 行、`writeErrors: 0`，**记录层是好的**。

真因在 `handleChat` 第 3739 行：`if (Array.isArray(payload.tools))` 才进 agent 模式，
才走到 `runAgentLoopInner` 里的 `taskTrace.begin`。我 curl 没带 tools ⇒ 走纯聊天旁路 ⇒ 不写 trace。
渲染层真实请求带的是 `tools: Ue()`，所以**真实用户路径永远有记录**，这不是产品缺陷。

**② 探测窗口 30s，请求跑了 30s+，把"还在跑"读成了"没翻正"**

第一版 e2e 采样 60×0.5s=30s 就收工，而那次请求 30s 后才结束，于是"任务结束后"断言读到的是
仍在运行的快照。是采样窗口不够，不是判定错。补一段「请求结束后再回放一次」才闭合。

这两次都是量具问题被误读成产品问题。**差一点又把自己的坑写成别人的缺陷。**

### 顺带记录

- 纯聊天（不带 `tools` 字段）不写 trace。渲染层永远带，所以真实路径没问题；
  但直连 API 调试的人要注意：**不带 tools 的请求在 trace 里是查不到的**。
- 早期两个僵尸 trace（`teethstrict` / `gapfail`）是我自己压测时杀进程造出来的，
  正好成了这次改动的现成样本 —— 比造假数据可信。

---

## 2026-12-10 · 第五轮：给"报错说人话"自己配一道门禁，顺手纠正上一轮的错判

前四轮把 AI 相关的错误文案全翻了中文。这一轮做了两件事：**修一个指错方向的码**，
以及**给这条腿装一道可重复跑的门禁** —— 否则下一轮改 `/api/chat` 又会悄悄退回英文。

### 缺陷：连接被对面掐断，却被说成「网络不通」

实测（假网关吐两帧后 `socket.destroy()`）：

| 项 | 改前 | 改后 |
|---|---|---|
| 抽取正则 | 不含 `UND_ERR_SOCKET`/`EPIPE` | 已加入 |
| 命中分支 | 落到兜底「网络不通，或者对方没有响应」 | 「对面把连接掐断了（不是你这边断网）」 |
| 给的动作 | 「先确认这台电脑能上网」 | 「重试一次；每次都停在同一个地方就把技术细节转给技术同事」 |

为什么这不是措辞问题：`UND_ERR_SOCKET` 的含义是**连接已经建立、数据都开始传了，对面把 socket 关了**。
这和本地连不上是两个完全不同的事故。说成「网络不通」⇒ 用户去插网线、换 WiFi、关代理，
查一晚上也查不出来，而真因在对面（网关重启 / 模型进程崩 / 代理超时切断）。
**指错方向比不说更贵。**

### 错判纠正（原文已按实测改写，不静默修改）

上一轮我写「上游 401 ⇒ 界面彻底空白」。这是按「没有 error 帧就没有输出」推的，**没读渲染层兜底分支**。
生效包里有这一行（`dist/renderer` 主聊天段，逐字）：

```js
Ir ? ci(Ia({message:Ir, cancelled:y.current===!0}))
   : !Qr && !co && ci(Ia({message:"模型没有返回任何内容（这不是完成，是失败了）"}))
```

⇒ 用户看到的**不是空白，是一句把责任推给模型的话**。改动的必要性不变（仍然是"必须自己翻译成人话帧"），
但理由从"看不见"改成"看见的是错的"。台账里那一段、以及 `patches/backend.js` 里的同段注释都已改写，
并注明了改判原因 —— 留痕比好看重要。

### 新增门禁：`gates/sse-error-contract.mjs`

判据不是"后端返回了什么"，而是"**渲染层会把什么显示给用户**"。脚本把渲染层的分帧规则逐字抄成断言
（`split('\n')` → `pop()` → `trim()` → `startsWith("data:")` → `slice(5)` → `JSON.parse` → 看 `error` 字段），
并对五个场景断言 [HTTP 200] + [event-stream] + [error 帧数] + [内容帧数] + [有 `[DONE]`] + [文案含中文]。
假网关内联在脚本里（空 body / 中途掐断只有它能造），跑完自动关。

```
$ node gates/sse-error-contract.mjs
✓ 死端口（ECONNREFUSED）        → 界面会显示: 连不上 AI 服务：地址能通，但对方没有开这个服务…
✓ 真 401（假 Key 打公网）        → 界面会显示: AI 服务没有正常响应：这次请求被拒绝了（Key 无效…）
✓ 上游 200 但空 body            → 界面会显示: AI 服务连上了，但一点内容都没返回（响应体是空的）…
✓ 吐两帧后掐断（UND_ERR_SOCKET） → 界面会显示: AI 的回答中途断了：对面把连接掐断了（不是你这边断网）…
✓ 正常问答（回归）               → 界面会显示: 内容「9」
结果: 5/5 通过
```

其中「吐两帧后掐断」那条带 `forbid` 断言：文案里出现「网络不通」「先确认这台电脑能上网」即判失败。
把方向错误变成红灯，而不是靠下次记得。

### 这次没能验证的部分（如实写）

本想用 Electron 调试端口（`--remote-debugging-port`）把界面真实截图/DOM 读出来，CDP 连上了
（`app://douya/dist/renderer/index.html`），但工作台被**登录墙**挡着（要厂家/经销商账号密码），
我没有凭据，进不去聊天界面。所以改走"契约断言"这条路：不证明像素长什么样，
证明**后端字节满足渲染层解析契约**。这是弱一档的证据，够用来卡回归，不够用来代替肉眼验收。

### 一个必须记下来的操作坑

用文件编辑器改 `patches/backend.js` 时，**它把整份文件的 CRLF 抹成了 LF**：
字节 1,088,754 → 1,073,488，`diff` 从 340 行炸到 **31,461 行**（等于全文件重写，台账失去可审性）。
该文件还是**混行尾**（CRLF 15,719 + 裸 LF 84），按 `\r\n` 切行做锚点替换也不成立 ——
裸 LF 结尾的几行会被并进同一元素，`startsWith` 直接不匹配。
最终改法：以字节副本为基线，**按字符位置 splice，插入内容的行尾跟随目标行自己的 eol**，
写盘前校验「CRLF 增量 = 插入行数、裸 LF 一个都没变」。重打后 344 行 diff，字节 1,089,211。

---

## 2026-12-10 · 再补登：主聊天还有 5 处"不说人话"，其中一处把错**推给了模型**

上一轮补了 `/api/chat` 末尾流开始后的三种失败。这一轮扫描剩下所有会推到界面的错误文案，
又挖出 handleChat 自己开头/中段的 5 条路径，其中第 ⑤ 条比"报英文"严重得多。

### 缺陷清单（全部实测，不是读代码猜的）

| # | 位置 | 改前 | 用户实际看到 |
|---|---|---|---|
| ① | `handleChat` 请求体解析失败 | `400 + {error:'invalid json'}` | `{"error":"invalid json"}` |
| ② | tiger 引擎异常 | `500 + 'tiger engine failed: …'` | `{"error":"tiger engine failed: …"}` |
| ③ | dsh 引擎异常 | `500 + 'dsh engine failed: …'` | 同上 |
| ④ | **没填 API Key** | `400 + {error:'missing apiKey'}` | `{"error":"missing apiKey"}` ← 第一次用的人必然撞上 |
| ⑤ | **上游返回非 2xx** | 直接 `writeHead(200, SSE)` 后原样透传上游 body | **「模型没有返回任何内容（这不是完成，是失败了）」** |

### ⑤ 的实测证据（最严重的一条）

本机真实网关 + 无效 Key，`POST /api/chat` 返回：

```
HTTP/1.1 200 OK
Content-Type: text/event-stream        ← 头说自己是 SSE
                                        （空行）
{"error":{"message":"Authentication Fails, Your api key: ****q9vg is invalid",...}}
                                        ← 正文却是上游原始 JSON
```

渲染层分帧：`const Uu = Sm.trim(); if (!Uu.startsWith("data:")) continue;`
这行不以 `data:` 开头 ⇒ **整行被 continue 丢弃** ⇒ 界面上一个字都没有。

**根因**：`upstream = await fetch(...)` 之后没有检查 `upstream.ok`，
直接写 SSE 头然后把上游 body 搬过去。上游 401（Key 错）/ 429（限流）/ 5xx（故障）
全都变成"点了没反应，也不说为什么"。

**为什么这比报英文更糟**（★ 2026-12-11 按实测改正的结论，原文写的是"界面彻底空白"，那是错判）：
上游 401 的正文是一行不带 `data:` 前缀的 JSON，渲染层按 `startsWith("data:")` 分帧时整行丢弃，
一轮读完 `Ir`/`Qr`/`co` 全空 ⇒ 命中渲染层末尾那条兜底
`!Qr&&!co&&ci(Ia({message:"模型没有返回任何内容（这不是完成，是失败了）"}))`。

所以用户看到的**不是空白，而是一句把责任推给模型的话**。这比报英文糟的地方在于：
报英文至少说明"出事了、看不懂但真实"；这句话却在**给出错误的方向** ——
用户会去换模型、调参数、重试十次，而真因是 Key 写错了。让人朝错误方向努力，比让人茫然更费时间。
对一个定位「给办公室里的笨蛋用」的产品，这是最不能有的形态。

### 改法

新增 `replyChatError(res, message, detail)`：`200 + data:{"error":"人话"} + data:[DONE]`，
`headersSent` 时自动跳过 writeHead（②③ 可能已在流中）。5 处全部改走它；⑤ 补 `upstream.ok` 检查。

**改之前核过状态码依赖**（不是事后补的）：生效包里 `status===400` → **0 处**；
`status===402` → 1 处（许可证事件，不动）；`status===401/403` → 1 处但那是
`douya-auth-token` 另一个接口。`/api/chat` 两条消费方（渲染层 + 定时任务回环）都不看 400。

### 验证

| 用例 | 改后实测 |
|---|---|
| 缺 Key（临时清空 `cfg.apiKey`） | `200 + data:{"error":"还没填 API Key。打开左上角「设置」→「AI 连接」，把 Key 填进去，填完点「测试连接」确认一次，再回来就能聊了。"}` |
| 非法 JSON 请求体 | `200 + data:{"error":"这次操作发出的请求格式不对（软件内部问题，不是你的操作有问题）…","detail":"invalid json body"}` |
| 上游 401（真 deepseek + 无效 Key） | `200 + data:{"error":"AI 服务没有正常响应：这次请求被拒绝了（Key 无效、已过期，或没有权限）…（技术细节：LLM HTTP 401 …）","detail":"upstream status 401 Authorization Required"}` |
| 正常问答（内网网关） | 0s 答出 `36`，无 error 帧 |
| chat-once 回归 | `{"ok":true,"content":"在线"}` |

**验证时动过用户配置，已复原**：为触发④，临时把 `config.json` 的 `apiKey` 清空
（先备份两份），测完立刻 `cp` 回去并核对 sha256 一致（`edd92a7c9b4aa73b7a57`），
`baseURL` / `apiKey`(51 字符) / `model` 三个字段逐一回显确认。

**一次误判，如实留痕**：第一次测④没触发——因为 `payload.apiKey || cfg.apiKey` 会被
配置里的 Key 兜住，实际打到了真 deepseek 拿了 401。是"没测到"不是"改错了"，
换成清空配置才摸到那条分支。这也顺带发现了⑤。

**生效包** `patches/backend.js` = `55c9025478616fdf` / 1,088,119B；`verify-installed` 7/7。

---

## 2026-12-10 · 补登：`/api/chat` 主路径也同样不说人话（第四轮的漏网）

上一轮修的是 `/api/chat-once`（18 个模块助手）和连接器测试 —— **但最常走的 `/api/chat` 一个字没动**。
界面上的主对话走的就是这条路，它有三个独立的"不说话"：

| # | 位置（改前） | 用户实际看到 |
|---|---|---|
| ① | `catch (e) { res.writeHead(502); res.end({error:'upstream request failed: '+e.message}) }` | 带大括号的**原始 JSON**，因为渲染层 `Yn=String(await Qt.text())` → `throw new Error(Yn)`，把响应体原文当错误消息 |
| ② | `if (!upstream.body) { res.end(); return; }` | **什么都没有**，流干净关闭，像软件卡了 |
| ③ | `catch (e) { res.write('\n\n[data: error]\n'); }` | **什么都没有**：缺 `data: ` 前缀，渲染层 `if(!Uu.startsWith("data:"))continue` 整行丢弃 |

③ 最阴：断流时界面上只看到「答复说到一半停住」，用户无法分辨「AI 还在想」和「已经断了」。

### 改法

渲染层其实有一条专给错误的通道：`if(xt.error){ Ir=String(xt.error); ... }` → `ci(Ia({message:Ir}))`。
所以正解是 **HTTP 200 + `data: {"error":"人话"}` + `data: [DONE]`**，不是 502 + 原始 JSON。

| # | 改后 |
|---|---|
| ① | 200 + `{error: humanize(...), detail: 原文}`，并补 `[e.cause.code]` |
| ② | 按**实际转发字节数**判空：`sentBytes += value.length`，收尾时 `=== 0` 就发人话帧 |
| ③ | 合法 SSE：`{error:"AI 的回答中途断了：…", detail:"stream interrupted: terminated [UND_ERR_SOCKET]"}` + `[DONE]` |

`humanizeUpstreamText(raw, headOverride)` 加了可选标题，好让③说「回答中途断了」而不是「连不上」。

### ② 的第一版判断是错的（如实留痕）

第一版改的是 `if (!upstream.body)` 那个分支。实测假网关返回 `200 + 空 body` 时**什么都没发** ——
因为 fetch 对空响应体也给一个**非空**的 body 流，那个 `if` 永远不成立；读循环第一次 read 就 done。
判据必须换成"我们到底往客户端写了几个字节"，这是唯一的硬事实。

### 验证

真实网关触发不了②③（它不会主动掐自己），所以写了个假网关（499 行内的 60 行，跑完即删）：

| 用例 | 改后实测 |
|---|---|
| A) 死端口 59999 | 200 + `{"error":"连不上 AI 服务：地址能通，但对方没有开这个服务…（技术细节：upstream request failed: fetch failed [ECONNREFUSED]）"}` |
| B) 假网关 200 空 body | `{"error":"AI 服务连上了，但一点内容都没返回…","detail":"upstream 200 with 0 bytes on …/chat/completions"}` |
| C) 假网关吐两帧后 `socket.destroy()` | 先透传两帧真实内容 → `{"error":"AI 的回答中途断了：…（技术细节：stream interrupted: terminated [UND_ERR_SOCKET]）"}` → `[DONE]` |
| 正常问答 | 5.4s / 1s 两次，答出 `7` / `11`，无 error 帧，末帧 `[DONE]` |

**兼容性前置核对**（改之前做的，不是事后补的）：定时任务的回环消费端在 `ok` 分支里本来就
`if (ev.error) { out.error = err; out.ok = false; }` —— 改成 200+error 帧它拿到的信息更准，
不会把失败误判成成功。

**生效包** `patches/backend.js` = `188730ee966cf733` / 1,085,160B；`verify-installed` 7/7。

---

## 2026-12-10 · 第四轮：报错说人话（四条腿的第三块）

背景：产品定位四条腿 —— 不撒谎 / 慢也要有交代 / 报错说人话 / 出事可回放。
前两轮把前两条和自己的账算清了，这一轮补第三条：**用户看不懂的错，等于没报错。**

### 缺陷：真正天天被点的两条路，还在说英文

设置页那个「测试 AI 连接」上一轮已经全中文（含「不是你填错了 Key」这种定心丸），
但它只是排障的**最后一步**。用户平常撞上的是另外两条路：

| 用户碰到的入口 | 走哪个接口 | 改动前原文 |
|---|---|---|
| 18 个模块助手（简报 / 竞品 / 市场诊断 / 活动 / GEO） | `/api/chat-once` | `upstream request failed: fetch failed（已自动重试 2 次）` |
| 同上，上游限流 | `/api/chat-once` | `LLM HTTP 503 {"error":{"message":"..."}}`（原始 JSON 200 字） |
| 连接器卡片「测试」 | `/api/connectors/:id/test` | 裸 `e.message`（`getaddrinfo ENOTFOUND ...`） |
| 忘填 Key | `/api/chat-once` | `missing apiKey` |

渲染层证据（生效包 `dist/renderer/assets/index-bd6KbIaL.js`，原文片段）：

```
.then(De=>{Bu(De&&De.ok?"✓ 连接成功":"✗ 连接失败："+(De&&De.error||"未知错误"))
```

后端给什么它就念什么，中间**一个字都没兜**。该 bundle 里 `.error||` 出现 104 处。

### 根因

1. 人话翻译（code → why / todo）是**内联**写在 `/api/llm/test` 处理器里的，别处拿不到，
   只能各写各的（于是都没写）；
2. `fetch failed` 本身不含真因 —— 端口没开 / DNS 挂了 / 证书坏了**全叫 fetch failed**，
   真错误码藏在 `e.cause.code` 里。不取出来，翻译只能退化成「网络不通」，
   而端口没开的人去查网络，方向从第一步就是错的。

### 改法

抽出两个纯函数（`patches/backend.js` 内，紧跟 `fetchChatCompletionsWithRetry` 之前）：

```js
netErrAdvice(codeRaw, status)      // → { why, todo }：发生了什么 + 你现在该做什么
humanizeUpstreamText(raw)          // → 「人话。（技术细节：原文）」
```

语义边界写死：**error 给人看，detail 给技术同事看**，两者都回。只回前者技术同事无从查起，
只回后者就是本次要修的病。8 处文案替换 + `lastError` 补 `[e.cause.code]`。

替换清单（逐行断言锚点，任一不符整份不写盘，避免误伤同名的其余接口）：

| 位置 | 改动 |
|---|---|
| `fetchChatCompletionsWithRetry` 返回值 | `humanize(lastError)` + 原文进 `detail` |
| `catch` 内 `lastError` | 追加 `[ECONNREFUSED]` 这类真错误码 |
| `/api/chat-once` 5 处 return | 401/403 → 鉴权人话；HTTP 码 → 按码翻译；空结果 → 定心丸；invalid json → 内部问题声明 |
| `/api/connectors/:id/test` | 裸 `e.message` → `humanize` + `detail` |

### 验证（实测接口返回，非推断）

| 场景 | 改后返回 |
|---|---|
| chat-once → 死端口 59999 | 连不上 AI 服务：**地址能通，但对方没有开这个服务**。确认地址后面的端口号对不对…（技术细节：`upstream request failed: fetch failed [ECONNREFUSED]`） |
| chat-once → 真 401（假 Key 打公网） | **AI 服务没有正常响应：这次请求被拒绝了**（Key 无效、已过期，或没有权限）。去设置页重新填一次 API Key… |
| llm/test → 死端口（回归） | 连不上模型网关：地址能通，但对方没有开这个服务。（`code":"ECONNREFUSED`） |
| chat-once 成功路径 | `{"ok":true,"content":"在线"}` |
| /api/chat 纯问答（主路径） | 流式答出 `2`，25 token 思考，主路径未受影响 |

**验证过程中改了两版**（第一版不够好，如实留痕）：

| 第一版实测 | 问题 | 修法 |
|---|---|---|
| 死端口被说成「网络不通，或者对方没有响应」 | 真因是端口没开，指错方向 | 从 `e.cause.code` 取码，映射成「对方没有开这个服务」 |
| 「连不上 AI 服务：AI 服务拒绝了这次请求」 | 有 HTTP 码说明**连上了**，说「连不上」自相矛盾 | 有码 → 「AI 服务没有正常响应」；无码才说「连不上」 |

**环境落差（记录在案）**：把 JSON 直接当命令行参数传给 `curl.exe` 会被吞掉引号，
首轮 A/B 两个用例其实打到了 `invalid json` 分支（后端返回「请求格式不对」），
读数看着像"改错了"，真因是测量方式坏了。改用 `--data-binary @file` 才测到真东西。

**已知未动**：`/api/llm/chat`（`upstream request failed` 的另一处）在渲染层 bundle 里
命中 **0 次** —— 没人在调，改它只是自娱自乐，留着。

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

---

## 2026-12-10 · 长阶段静默：甲跑 2 分钟，界面一个字不动（backend.js）

用 trace 把一次真实任务的 120 秒逐段拆开，才发现问题有多难看：

| 段 | 耗时 | 用户看到什么 |
|---|---|---|
| 甲定契约 `agentA/contract` | **85.4s** | 空屏（只有 15s 一次 `thinking:false` 心跳） |
| 乙执行（3 写 + 命令 + 列目录） | 8s | 逐步播报，正常 |
| 甲验收 `agentA/verify` | **20.1s** | 空屏 |

**105 / 120 秒是空屏**，且前端 `hm(!!xt.thinking)` 把 `thinking:false` 读成「没在思考」——
空屏还在反着说话。

**改法**（只动后端，`dist` 里 `type==="phase"` 分支本来就渲染 `label`，零前端改动）：
`sendLongPhase()` / `clearLongPhase()`，进甲之前播一句，返回**或抛异常**立刻收回；
阶段内每 5 秒把「，已等 N 秒」刷进 label。

**踩过的一个坑（值得记住）**：第一版把计时器寄生在 15 秒任务心跳上，结果验收那 22 秒
**一次都没刷到**（心跳 75.1s 落在阶段起点 66.8s 之后 8.3 秒，被 `>=10s` 阈值挡掉）。
挂在心跳上靠运气，挂在阶段自己身上才确定。改独立 5 秒计时器后全程无空窗。

---

## 2026-12-10 · 甲定契约 128 秒的真因：45 秒超时卡在真实耗时中间（roleAgents.js）

**两次误判，都被数据打掉**：

1. 「qwen3.7-max 就是慢」→ 探针直打网关：短问 1.3s，模拟契约 14.9s。**模型不慢。**
2. 「关思考要写 `enable_thinking:false`」→ 实测网关**完全不认**（reasoning 仍 5441 字），
   只有 `reasoning_effort:'none'` 生效。

**真因**：用 `buildContract` 的真实 system+user 连打三次 = **36.0 / 42.4 / 46.9 秒**，
而 `TIMEOUT_MS = 45000`。阈值正压在分布中间 ⇒ 约一半请求被自家 `ac.abort()` 杀掉，
再按 `RETRY_DELAYS=[800,1600]` 重发完整请求：

```
45 + 0.8 + 45 + 1.6 + 36 ≈ 128 秒   ← 与实测 128/129 逐秒吻合
```

代价不只是慢：每次重试都是完整计费（reasoning 3800~5300 字），**token ×3**。

**改法**：
- `timeoutFor(model)`：qwen 系 100s，其余 45s；**AbortError 不重试**（那是模型真慢，不是网络抖动），
  diag 记 `reason='timeout'` 让上层能如实报「甲没答上来」。
- `callRole` 加 `noThink`，仅 qwen 下发 `reasoning_effort:'none'`，`buildContract` 传 true。
  **验收不传** —— 它是抓「假成功」的最后一道闸，20 秒换可信度，划算。

**同一请求体四开关实测**：

| 开关 | 耗时 | content | reasoning | ctok |
|---|---|---|---|---|
| 原样 | 51.9s | 1296 | 6107 | 3711 |
| enable_thinking=false | 49.1s | 1150 | 5441 | 3406 |
| **reasoning_effort=none** | **13.4s** | **1554** | **0** | **741** |
| thinking={type:disabled} | 41.9s | 1041 | 4688 | 2931 |

**质量不降反升**（这是关键，不是「看着还行」）：思考版第 4 步把「取 node 版本」绕成
`file-read C:/Program Files\nodejs\package.json`（实测该路径读失败）；关思考版直接写 `node -v`（实测成功）。

**真机端到端**（`task_mxhgtod3_tjes3q`）：

| | 改前 | 改后 |
|---|---|---|
| 总耗时 | 163.1s | **51.3s（-69%）** |
| 契约段 | 128~129s | **14.0s** |
| 工具调用 | 6（含 1 条 file-read 失败） | **8 条全 ok（写完自校验）** |
| unresolved | 1 | **0** |
| CSV 列数 | 4 | **7**（客户名称/联系人/手机号/门店类型/所在城市/意向等级/回访日期） |

**下一个瓶颈**：验收段 20 秒，已占总时长 40%。**暂不动**，理由见上。

---

## 2026-12-10 · 台账自身的漂移：推送清单是硬编码的

`push-to-github.mjs` 里 `patches/` 和 `diffs/` 逐个数着列。新增补丁时忘了改，
结果漏推 `patches/intentGate.js` 和三个 diff —— **台账只记了一部分，等于这张表背叛了自己的目的**。

改成按目录自动扫描（`patches/` `diffs/` 里有什么推什么，跳过 `.bak/.tmp/.log`），
文件数从 18 变 22。以后加补丁不用记得改脚本。

---

## 2026-12-10 · 「盘上有文件，用户被告知什么都没做」（backend.js）

拿三句"办公室笨蛋"式的话跑真机，抓到的不是体验问题，是**假陈述**：

| 用例 | 实际发生了什么 | 用户听到的 |
|---|---|---|
| 「帮我在工作区建…三个文件」 | 3 个文件落盘 | 正常 |
| 「我要做个表格，你看着办」 | table.csv 78 字节（示例A/B/C） | "已经放在工作目录里了" |
| **「把这个整理一下」** | **4 个 Office 文件落盘**（docx 38.7/38.6KB、xlsx 9.8/7.4KB），写完还 file-read 回读核过 | **"执行员找不到明确目标，没有产出任何结果"** |

314 秒、25 次工具调用、4 个真文件，最后告诉用户"什么都没做"。三条独立病根：

**① 子目录里的产物扫不到。** `discoverArtifactsForConcludeCore` ③ 是 `readdirSync(workspace)` **平铺** +
`if (!st.isFile()) continue` ⇒ 文件所在的目录本身不是文件 ⇒ 整棵子树被跳过 ⇒ 候选 0 份。
改：递归（深度 ≤ 3，跳过 node_modules/.git/__pycache__/venv 等），判据一个字不改
（扩展名 / 时间窗 / 非空 / 可解析仍逐件由 `judgeContractArtifact` 判）。

**② shell-exec 产出的文件天然不进 `deliverables`。** `deliverables.push` 只在 file-write 与
PRODUCER_SKILLS 两支；KI-001 的 `claimExecArtifacts` 只给"声明了产物契约的工作流"开，通用任务走不到。
⇒ 成果卡空白、`general_deliverable_present` 判 not-applicable、甲拿到的【实际产物路径】写的是"(无产物)"。
改：`topUpDeliverablesFromDisk()` —— 收尾轮 + 甲验收前各补一次，只在 `deliverables` 为空时补，
判据复用它自己（`scanAll: true` 取"本次产出了哪几份"，而不是验收那套"认领哪一份"）。

**③ 第一版补账写成"只做一次"，被自己坑了。** 收尾轮会出现**多次**（模型先说一段话不出工具，再继续干）。
第一版在 31.1 秒那次就置了 done 并扫出 0 份（那时文件还没生成），之后整整 50 秒再也不看盘 ⇒
终态 `deliverables` 仍是 0。trace 留下了铁证：`{"where":"wrapup","added":[],"rejected":250}`。
改成可重复调用后同一句需求：`added: [xlsx, csv]` → 验收 COMPLETE、甲 `success=true / layer=none`、
终态 COMPLETE / deliverables=2 / unresolved=0。

**真机读数（同一句「把这个整理一下」，四次迭代）**：

| | 改前 | 改后 |
|---|---|---|
| 产物落盘 | 4 个（第一轮）/ 2 个 | 2 个 |
| 台账 deliverables | **0** | **2** |
| 成果卡 | 无 | 有（含桌面打包） |
| 验收 | not-applicable（"没有文件交付物"） | COMPLETE（"2 份交付物存在、可读、非空"） |
| 甲验收 | success=false / layer=intake 或 transfer | **success=true / layer=none** |
| 终态 | PARTIAL「还没做完」 | **COMPLETE「完成」** |
| 对用户说的话 | "磁盘上找不到任何新生成的文件" | "5277 字节的 Excel + 113 字节的 CSV，开头是 星期,事项,时长" |

**回归（不能被这次改动带歪）**：

| 用例 | 结果 |
|---|---|
| 显式「建文件夹 + 三个文件 + 报 node 版本」 | 46.8s、COMPLETE、deliverables 3、`disk-evidence` 事件 **0**（file-write 已记账，补账不该插手）、CSV 前 3 字节 `ef bb bf` |
| 纯问答「豆芽是什么？一句话说清楚」 | 19.9s、COMPLETE、deliverables **0**、无成果卡、5,460 tokens |

**已知未修（有证据、留着）**：一次早期的探索性失败（`file-read table.csv` 文件不存在）会被记成
`unresolved=1`，把终态从 COMPLETE 压成 PARTIAL。它的判据是"还有失败没有补救"，但"绕开"不算补救。
动它等于改验收语义，风险比收益大 —— 先记账，不动手。
