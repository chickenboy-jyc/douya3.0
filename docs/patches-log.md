# 豆芽补丁包（GitHub 为唯一基准）

本仓库是本机豆芽（douya-claw 0.21.67）改动的**唯一真源**。
规矩只有一条：**先对 GitHub，再改本机**。本机与这里不一致，就是漂移，先对齐再动手。

## 为什么要有这个仓库

不是备份，是**防漂移锚点**。人（和 AI）改东西最大的风险不是改错，而是：
- 改完忘了改过什么
- 重装/自动更新后被覆盖，还以为已经生效
- 凭记忆"复述"改动，越说越走样

所以这里的每个补丁文件都记了 sha256（`MANIFEST.json`），
核验脚本**只比字节，不看描述**。

## 改了什么

### 第一轮（12-10 白天）· 双 Agent 纪律 + 可观测

| 文件 | 改动 | 标记 |
|---|---|---|
| `src/main/backend.js` | ① 首次派活也清空乙的历史对话（原来只在卡死时清）② 双 Agent 模式下禁用 `agent-delegate` 后门 ③ 加 `/api/trace/list`、`/api/trace/replay` 只读 API ④ 把 trace API 加进 license bypass | `agentA/first-dispatch-reset`、`!commMode && /游戏`、`/api/trace/replay` |
| `src/main/taskTrace.js` | 加 `replay()` / `replayText()` 纯函数：把 JSONL 散点按 seq 聚合成「一轮 = 思考/工具参数/返回/校验/token」的可读链 + 归因线索 | `function replay(` |
| `dist/renderer/index.html` | 右下角注入「链路回放」入口按钮（不动 React bundle） | `douya-trace-entry` |
| `dist/renderer/trace-replay.html` | 新增独立回放页（纯 HTML，复用豆芽主题） | `/api/trace/replay` |

### 第二轮（12-10 傍晚）· "给办公室笨蛋用"的四条红线

| 文件 | 改动 | 证据 |
|---|---|---|
| `src/main/backend.js` · `/api/llm/test` | ① 预算 `max_tokens: 8 → 800` ② 显式 `reasoning_effort: 'none'` ③ 网关不认该参数时（400）自动去掉重试 ④ 连通但正文为空 ⇒ 返回 `ok:false` + 人话（"不是你填错 Key"）⑤ 异常按错误码翻人话（ENOTFOUND / ECONNREFUSED / 超时 / 证书），每条带"你现在该做什么" | 同一请求连打 8 次：**6/8 次 content 空、reasoning=8、finish=length**；前端原样显示「✓ 模型连接成功（35ms）· 返回「」」 |
| `resources/skills/file-write/run.js` | ① `.csv/.tsv` 写入时加 UTF-8 BOM（overwrite 且内容无 BOM 时）② 越界判定 `startsWith` → `path.relative` | 真机产物 75 字节无 BOM，按 GBK 解码为 `浜嬮」,鏃堕暱(灏忔椂)`；旧越界逻辑对 `../wtest2/evil.txt` 判定 **true 放行**（对照实验） |

### 第三轮（12-11 夜）· 判据不许把做对的判死 + 交付包收敛 + 补齐漏管文件

| 文件 | 改动 | 证据 |
|---|---|---|
| `src/main/workflows/general-v1.js` | 数值判据（`general_goal_numeric_consistent`）形态 E：标签只认变更词，两条读数必须有序、相邻（≤5 行）、互不相等，否则丢弃；新增认「旧高度/新高度」写法 | run12 终态假 fail「实测 +0.00%（4.4434 → 4.4434）」，而交付的读数文件写着 3.7029 → 4.4434；run13 最终回复同一行被旧代码取成 `20 → 20`（离线 `fixture/num_d.js` 逐条复现） |
| `src/main/backend.js` · 桌面包复制 | 过程脚本从「按名字表排除」改成「按扩展名机制排除」（`.py/.sh/.bat/.cmd/.ps1`），交付 exe 在 `dist/` 时整棵跳过 `build/` 与 `dist/src`；垃圾名再补两条（`_out.txt`、`pck/rsrc/dbg/dump*.txt`） | run9 包 `count:15` 混进 `patch_jump.py`；run11 冒出 `pck2.txt` 类命令重定向垃圾；run12 `count:9` 与离线预测逐项相同 |
| `src/main/workflowRunner.js`（新入基准） | `ctxBase` 白名单补 `goalText`（漏了它 ⇒ `c.goalText` 恒 undefined ⇒ 判据失明） | 包内第 714 行注释 + 第 721 行实现 |
| `src/main/runtimeEvidence.js`（新入基准） | 验收账本 `invalidate` 从「删除」改「墓碑」，`evaluate` 排除墓碑并报 unverified | 包内 `invalidatedReason` 三处；run8 三态回放 A pass / B unverified / C 墓碑 unverified |

受管文件从 7 个变 10 个。三个新入基准的条目 `baseline` 为 `null`（本机取不到厂商原版 asar），
它们对应的 `diffs/` 是**增量 diff**（上一版 → 当前版），可 `git apply` 复核，但不是「原版 → 当前版」。

完整 diff 在 `diffs/`，可直接 `git apply --check` 审视，不用信我的文字。

### 第四轮（12-14）· 参数变动不许冒充指标读数

| 文件 | 改动 | 证据 |
|---|---|---|
| `src/main/workflows/general-v1.js` | 数值判据形态 B（`数字 连接符 数字 … 提高 N%`）取数前先看 `m.index` 左侧 14 字符内有没有指标词（`跳高/高度/最高点/距离/得分/帧率/耗时/height`…），没有就跳过；正则本体一字未改 | run12 第 1 轮真句「14.4 改为 15.7744，跳起高度从约 3.70 米提高到约 4.44 米，正好增加 20.0%」被取成 `14.4 → 15.7744 = +9.54%` 判 FAIL，而同一句里有正确读数 3.70 → 4.44；离线 `fixture/num_b41.js` 19 条用例，差异 5 条全在预期集合内 |

顺带堵掉一个**假通过**：`初速度 14.4 改为 17.28` + `跳跃高度提高 20%` 在 M40 下判 PASS，
实际高度 +44%（v 提高 20% ⇒ h 提高 44%）。M41 后落 UNVERIFIED。
取舍：只改参数、不写指标读数的交付从 FAIL 降为 UNVERIFIED —— 读数不存在时，判据没有资格说"你算不通"。

**同时撤回第八轮一条错误结论**：run10 的 marker 并没有成功。
`task_mxivkso1_93ofvt` 的 `acceptance/end.verdict` 是 PARTIAL、`general_runtime_validated` 是 fail，
全文 `DOUYA_RUNTIME_ACCEPTANCE` 出现 1 次且在 turn 38 的自述里（原话：「那一行**没落**」）。
5 次真机的 marker 落地次数：run9=1、run10=1（都是"没打"的自述）、run12=25、run13=23、run14=0。
⇒ 协议链路是通的（run12/13 各有 20+ 次真落地），但**执行率 5 次里 2 次**，仍靠模型自觉。
详见 `CHANGELOG.md` 第九轮。

## 怎么用

**前置**：Node.js + `npx --no-install asar` 可用；豆芽主程序**必须关闭**（否则 asar 被占用）。

```bash
# 1. 先核验：本机现在和 GitHub 一致吗？
node verify-installed.mjs

# 2. 不一致就对齐（自动备份 + 逐文件比哈希 + 失败回滚）
node apply-patch.mjs

# 3. 再核验一次，应 10/10 OK
node verify-installed.mjs

# 回滚
node rollback.mjs            # 列出可用备份
node rollback.mjs <备份文件>
```

### verify-installed.mjs 输出长这样

```
文件                状态     期望             实际             位置
backend            OK       8da5b0278fda3a5e 8da5b0278fda3a5e app.asar:src/main/backend.js
general-v1         OK       876681a4c5268a13 876681a4c5268a13 app.asar:src/main/workflows/general-v1.js
skill-file-write   OK       fe6caae16af53c87 fe6caae16af53c87 .../resources/skills/file-write/run.js
结论：10 个文件全部一致，本机 = GitHub 基准，无漂移。
```

退出码 `0` = 一致，`1` = 漂移，`2` = 找不到安装目录。
**这个脚本做过反向验证**：往文件末尾加 1 个空格 → 立刻报 `DRIFT`、退出码 1；恢复 → 全绿。不是恒绿摆设。

## 防漂移工作流（每次改豆芽都走这个）

1. `node verify-installed.mjs` —— 必须全绿才动手。红了说明上次改完没同步，先查清。
2. 改本机源码（`.asar-work/full/src/main/*`）。
3. 同步进 `patches/`，重算 `MANIFEST.json`，跑 `node apply-patch.mjs`。
4. `node verify-installed.mjs` 全绿。
5. 更新 `CHANGELOG.md`，push 到 GitHub。
6. 下一轮回到第 1 步。

## 漂移的头号来源：软件自己的更新

`src/main/updater.js` 里是 `autoUpdater.autoDownload = false` + `quitAndInstall(true, true)`。
意思很明确：**不会偷偷下载，但只要你点了「立即更新」，整个 app.asar 会被替换掉，这里所有补丁全丢。**

`verify-installed.mjs` 因此加了版本闸：

```
版本    : 0.21.67  (= 基准版本)          ← 正常
版本    : 0.21.70  ⚠ 基准是 0.21.67 —— 软件被升级过，补丁大概率已被覆盖
```

**升级之后标准动作**：`node verify-installed.mjs` → 红了就 `node apply-patch.mjs` → 再 verify。
补丁文件与新版源码的冲突如果撞上了，`apply-patch` 会在哈希不符那步直接停手回滚，不会打出半截包 —— 这时要人工看 diff 重新对齐，把 `MANIFEST.appVersion` 改成新版本号。

`resources/skills/**` 在 asar 外面，升级不一定覆盖它，但**不能假设**——所以 verify 把技能文件也算进比对范围。

## 验证

- 所有 `.js` 过 `node --check`；`taskTrace.js` / `backend.js` 打回包里后**逐字节等于源文件**（`cmp` 验证）
- 补丁清单 13221 个文件（原包 13220 + 回放页），`asar list` 逐行 diff 无其它差异
- 回放能力用**包内代码**跑真实 trace：39 轮 / 10 条线索 / token 数吻合
- 回放页用 Edge 无头 + CDP 验证渲染：任务列表、39 轮决策链、token 上屏全 PASS
- `/api/llm/test` 四条路径实测：正常（6/6 有内容）· 空回复（假网关造场景，人话正确）· 401（分支未破）· 网络错误（`ECONNREFUSED` / `ENOTFOUND` 均出中文指引）
- csv BOM 端到端：重跑同一任务 → 89 字节、`EF BB BF`、中文完整、桌面副本也带 BOM
- `file-write` 越界单测 5 种路径：正常写入 ✓、`../` 拒 ✓、前缀绕过拒 ✓、绝对路径拒 ✓、子目录 ✓，且磁盘确认越界文件**未创建**

## 边界（别装看不见）

1. **模型绕开 `file-write` 自己写 CSV 时仍无 BOM** —— 修的是工具层，不是模型行为。
2. **验收层没有"用户能不能打开"这个维度** —— 甲只核"文件在、内容对"，所以这类问题只能靠工具层兜，不能指望验收发现。
3. 甲（qwen3.7-max）失败是「增益不是门禁」，会静默回退老链路——补丁没改这条（改了会牺牲可用性）。
4. 验收是「甲拿自己写的契约比对交付」，闭环自证——补丁没改这条。
5. 甲的 token 调用**根本没记账**（`roleAgents.js:86-89` 丢弃 `j.usage`）——账面 71.7M 是被低估的。

回放页是**只读**的：它让事后能看清，不让事中少错。

## 本机模型配置（已核对，勿漂移）

- 甲：`qwen3.7-max`（千问），独立通道，`commModel` 来自 `backend.js:5574`
- 乙：配置写 `deepseek-v4-pro-wb`，网关实际指向 `deepseek-flash`（= DeepSeek V4.1-Flash 的 API 名）
- 证据：`config.json` + 130 个 trace 的 `llm_req.model`（1213 次全是 `deepseek-v4-pro-wb`）+ `agentA/*` 事件（118 次全是 `qwen3.7-max`）
