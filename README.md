# 让 Agent 的「我做完了」可以被核对

AI Agent 最危险的不是不会做，而是**自信地说做完了**。

这不是假想。下面每一条都来自一个真实运行的桌面 Agent（豆芽 CLAW）的真机记录，
语料原样放在 `tests/fixtures/runs/`：

| 它声称的 | 实际发生的 | 抓它的判据 |
|---|---|---|
| 「已重新导出 exe」 | 交的是 **57 秒前**那次构建的产物，源码改了，包没重打 | `general_build_fresh` |
| 「跳跃高度提高 20%」 | 把**参数** +20% 当成**指标** +20%，真实幅度 +72% | `general_goal_numeric_consistent` |
| 交了一张读数表 | 同一指标一行 `+20.00%`、另一行 `−16.67%`，表自己打自己脸 | 同上（矛盾检测） |
| 「读数 3.7029 → 4.4434」 | 3.7029 是另一轮的基线，同一项指标的「改前」有两个值 | 同上（基线唯一性） |
| 交付 exe | 主文件被改名成 `_prev.exe` 保留，约定名字的那个不存在 | `general_deliverable_present` |

这个仓库是那一层**验收判据**：十条检查，每条给出「通过 / 失败 / 证据不足」+ 为什么 + 出处。
它跑在一个真实的桌面 Agent 上（整套应用 108 个源文件，这里公开的是其中的验收层 5 个文件、6 069 行，
其余是产品实现，不在公开范围）。**判据层零第三方依赖**——`node` 直接跑，不用 `npm install`，不用 GUI，不用 API key。

## 三十秒

```bash
node tests/checks.test.mjs
```

```
判据回归： 6 个真机用例

PASS  run16-stale-build
      模型宣称重新导出了，但 dist 里的 exe 比 main.gd 旧 57 秒 —— 交的是上一次构建的产物。
      · general_build_fresh: 期望 fail → 实际 fail

PASS  run21-ok
      改动完全正确（14.4→15.774、20.5→22.458），表尾写的是倍率 1.1999 而不是百分比。
      · general_goal_numeric_consistent: 期望 pass → 实际 pass
...
断言 6 条，失败 0 条
```

六条断言是**双向**的：既抓「做错了却判过」（假通过），也抓「做对了却判死」（假失败）。
只测一面的测试会奖励越来越严的判据，直到它把正确的交付全判死——这是这个项目里真实发生过的事（见 `docs/evidence-log.md`）。

## 一个判据长什么样

不是 `true/false`，而是判决 + 可核对的出处：

```
general_goal_numeric_consistent: FAIL
  同一项指标的「改前」给不出唯一答案：
  「普通跳跃」在一处是 3.7029（出处：工程文件：JUMP_HEIGHT_READINGS.txt）
              在另一处是 5.3321（出处：dist/JUMP_HEIGHT_READINGS.txt）
  —— 两处不可能同时是改前的值，按哪一份算出来的幅度都不可信
```

## 十条判据

| 判据 | 它防的是什么 |
|---|---|
| `general_deliverable_present` | 说写了、其实没写；0 字节；写不出 |
| `general_artifact_attributed` | 拿工作区里别人留下的旧文件冒充本次交付 |
| `general_format_matches` | 要 xlsx 交了 csv |
| `general_runtime_validated` | 说"跑起来了"，但没有真实运行证据 |
| `general_response_present` | 干完了却一句话没说（空回复不等于完成） |
| `general_goal_evidence` | 没有检查动作的读数，等于没检查 |
| `general_goal_numeric_consistent` | 读数与要求的方向/幅度不一致、自相矛盾、基线打架 |
| `general_stack_match` | 用户点名了技术栈，产物却没有该栈的实现文件 |
| `general_no_unresolved_failure` | 有工具失败没处理就当完成 |
| `general_build_fresh` | 交的是旧构建（源码比产物新） |

三条状态不是「通过/不通过」的二分：**`unverified` 是独立的结论**。
证据不足时说「我不知道」，比猜一个 PASS 诚实——这也是这份代码被真机打脸最多的一条纪律。

## 怎么工作

```
用户任务 ──► Agent 执行 ──► 产物 + 读数文件 + 工具调用记录
                                    │
                                    ▼
                    ┌───────────────────────────────┐
                    │ runtimeEvidence（账本）        │  谁在什么时候做了什么，
                    │ 墓碑化：失效的证据不删除，     │  以及哪些证据已失效
                    │ 标成 invalidated 并在评估时排除│
                    └───────────────┬───────────────┘
                                    ▼
                    ┌───────────────────────────────┐
                    │ workflowRunner（评估器）       │  ctxBase 白名单投影，
                    │ evaluateStandalone()          │  四态归一，聚合判决
                    └───────────────┬───────────────┘
                                    ▼
                    ┌───────────────────────────────┐
                    │ general-v1.js（十条判据）      │  纯函数，只 require fs/path
                    └───────────────┬───────────────┘
                                    ▼
                 verdict: COMPLETE / PARTIAL / BLOCKED
                 + 每条判据的 why（带出处，能复查）
```

`src/main/backend.js` 是那个 Agent 的主进程（16 463 行），它在 `acceptance/end` 时把这套判据跑一遍。
判断"交付是否可信"和"能力本身"是两件事，所以这一层可以独立取出、独立测试——这也是它在这里能被 `node` 直接跑的原因。

## 为什么这些语料是真的

`tests/fixtures/runs/` 里每一条都来自一次真实运行，`case.json` 记着这一轮到底出了什么事。
`mtime` 不靠 git（git 不存时间戳），而是按 `case.json` 里的**相对秒数**在测试时重建，
所以任何机器、任何时间跑，结论一致。

真机 exe 是 109 MB，不入库；判据只需要「存在 + 大小 > 0 + mtime」，所以用 4 KB 占位。
这个「大小 > 0」的门槛本身是个已知缺陷（一个 12 字节的 `placeholder.txt` 曾被判成交付物），
记在 `docs/known-gaps.md`，没有藏起来。

## 目录

```
src/                  该 Agent 的验收层（5 个文件，6 069 行，零第三方依赖）
  main/workflows/general-v1.js   十条判据（核心，1 584 行）
  main/workflowRunner.js         评估器 + 四态归一
  main/runtimeEvidence.js        证据账本（墓碑化）
  main/taskTrace.js              链路记录与回放
  main/workflows/pptx-v1.js      另一个工作流（证明判据机制不是为某一个任务定制的）
tests/
  checks.test.mjs       判据回归（CI 跑这个）
  fixtures/runs/        6 个真机用例 + 期望判决
tools/
  sanitize.mjs          脱敏门禁（口令/内网 IP/手机号，CI 第一道）
  make-fixtures.mjs     从真机残留生成语料
docs/
  evidence-log.md       17 轮真机记录，含我自己判错又改回的完整过程
  known-gaps.md         已知没解决的问题
  snippets/             判据在生产代码里的调用点（从 16 463 行的 backend.js 摘 30 行）
patches/                历史审计档案：未合入上游的改动（字节被 MANIFEST.json 锁着）
```

## 关于 public 的范围

`src/` 之所以只有 5 个文件，不是"没写完"，是**划了线**：

- 公开的是**判断交付是否可信**的那一层。它是通用方法论，6 069 行、可独立运行、可独立测试。
- 不公开的是**产品怎么实现**：license 校验、persona 提示词、业务连接器、16 463 行的主进程。
  这些跟"验收"无关，公开了只增加阅读成本、减少商业价值。

这个仓库想让人看的是「怎么判断一个 Agent 说了真话」，不是「怎么再做一个 Agent」。
`docs/snippets/backend-acceptance-end.js` 摘了真实调用点，用 30 行证明这些判据确实被生产代码调用，
而不是只活在测试里。

`node_modules` 不在库里（43 MB，与判据无关）。

## 已知没解决的

写在 `docs/known-gaps.md`，不藏。摘要：

- 「证据不足」有时是靠正则猜的，靠猜就有漏：已有 5 种读数写法，判据只认其中 4 种
- 覆盖 vs 密度：判据知道"有没有检查过"，但不知道"用户点名的每一项有没有各自检查"
- 交付物大小门槛是 `> 0`，占位文件能洗白

## License

私有代码，仅供阅读与评估。All rights reserved.
