# 豆芽双 Agent 补丁包

针对本机豆芽（douya-claw）的四处改动，用于重装/自动更新后快速恢复。

## 改了什么

| 文件 | 改动 | 标记 |
|---|---|---|
| `src/main/backend.js` | ① 首次派活也清空乙的历史对话（原来只在卡死时清）② 双 Agent 模式下禁用 `agent-delegate` 后门 ③ 加 `/api/trace/list`、`/api/trace/replay` 只读 API ④ 把 trace API 加进 license bypass | `agentA/first-dispatch-reset`、`!commMode && /游戏`、`/api/trace/replay` |
| `src/main/taskTrace.js` | 加 `replay()` / `replayText()` 纯函数：把 JSONL 散点按 seq 聚合成「一轮 = 思考/工具参数/返回/校验/token」的可读链 + 归因线索 | `function replay(` |
| `dist/renderer/index.html` | 右下角注入「链路回放」入口按钮（不动 React bundle） | `douya-trace-entry` |
| `dist/renderer/trace-replay.html` | 新增独立回放页（纯 HTML，复用豆芽主题） | `/api/trace/replay` |

## 怎么用

**前置**：Node.js + `npx --no-install asar` 可用（本机路径 `C:/Users/kjmm-26050601/.workbuddy/binaries/node/versions/22.23.4-6/node`）。

```bash
# 应用补丁（自动探测 app.asar 位置）
node apply-patch.mjs

# 或指定路径
node apply-patch.mjs --asar "C:/Users/kjmm-26050601/AppData/Local/Programs/douya-claw/resources/app.asar"

# 回滚（列出可用备份）
node rollback.mjs
# 回滚到指定备份
node rollback.mjs "C:/.../app.asar.bak-20261210-1515-replay"
```

应用脚本做了六步：备份 → 解包 → 覆盖 4 个文件 → 重打包 → 回读校验标记 → 替换生效包。**任一步失败自动回滚**，不留半截包。

前置条件：豆芽主程序处于**关闭**状态（否则文件被占用，替换失败）。

## 验证

- `node --check` 语法检查通过
- 新包 13221 个文件（原包 13220，多 1 个 = 回放页）；逐文件比对相对原包恰好只有 4 处变化
- 用**包内代码**回放真实 trace：39 轮 / 10 条线索 / token 数吻合
- 用 Edge 无头浏览器 + 真 trace 数据验证回放页渲染：任务列表、决策链 39 轮、token 上屏、线索渲染全 PASS
- 生效包 sha256[:16] `77d19dd4ecb1843e`

## 边界（重要）

这套补丁**只解决可观测性和部分纪律**，不解决架构级问题。详见 `VERIFICATION.md`。三句话：

1. 甲（qwen3.7-max）失败是「增益不是门禁」，会静默回退老链路——补丁没改这条（改了会牺牲可用性）。
2. 验收是「甲拿自己写的契约比对交付」，闭环自证——补丁没改这条。
3. 甲的 token 调用**根本没记账**（`roleAgents.js:86-89` 丢弃 `j.usage`）——所以账面 71.7M 是被低估的。

回放页是**只读**的：它让事后能看清，不让事中少错。

## 本机模型配置（已核对，勿漂移）

- 甲：`qwen3.7-max`（千问），独立通道，`commModel` 来自 `backend.js:5574`
- 乙：配置写 `deepseek-v4-pro-wb`，网关实际指向 `deepseek-flash`（= DeepSeek V4.1-Flash 的 API 名）
- 证据：`config.json` + 130 个 trace 的 `llm_req.model`（1213 次全是 `deepseek-v4-pro-wb`）+ `agentA/*` 事件（118 次全是 `qwen3.7-max`）
