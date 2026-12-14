# 豆芽 CLAW

[![checks](https://github.com/chickenboy-jyc/douya3.0/actions/workflows/ci.yml/badge.svg)](https://github.com/chickenboy-jyc/douya3.0/actions/workflows/ci.yml)

桌面上能自己把活干完的 AI 员工：给一句话，它自己拆任务、调工具、改代码、导出程序，
然后**检查自己有没有真的做到**——做不到就说做不到。

![工作台](docs/images/workbench.png)

豆芽是一个 Windows 桌面 Agent（Electron + React + Node，主进程 100 个模块 / 73,283 行）。
它不是聊天框套壳：能读写文件、跑命令、生成 Excel / PPT / PDF、改 Godot 工程并导出 exe、
操作浏览器、连数据库、定时跑任务。做完之后，它要过一道**验收判据**才允许说"完成了"。

---

## 直接体验

### 从源码跑（零账号）

```bash
git clone https://github.com/chickenboy-jyc/douya3.0
cd douya3.0
npm install          # 260 个包，约 1 分钟；不需要编译原生模块
npm run start:demo   # 演示模式启动，不连任何服务端
```

打开后用 `demo / demo` 登录，三步引导走完（连模型 → 选身份 → 填名字），就进工作台。
模型 API 填自己的（DeepSeek 或任何 OpenAI 兼容端点）——应用不代管你的 key，也不消耗任何云端额度。

### Windows 安装包

直链（220 MB，自带 Python 运行时与全部技能，免装 Node）：

<https://panyiqi.com/download/douya-claw-0.21.47-setup.exe>

```
sha256 fce1335af00f5c3ad262b077c45f059e9527e5d4e50901ac57aaeb8734329fcd
```

打包版是 `0.21.47`，本仓库源码是 `0.21.67` —— 安装包是打包线，仓库是更新的开发线。
安装包走线上登录链路，需要一个豆芽账号；上面源码跑的方式内置演示登录，不需要账号。
如果你想最快看到界面，走源码那条，不用等下载。

<table>
<tr>
<td><img src="docs/images/login.jpg" alt="登录页"></td>
<td><img src="docs/images/onboarding-type.png" alt="身份引导"></td>
</tr>
<tr>
<td align="center">登录</td>
<td align="center">首启引导（3 屏，参考系统开箱流程）</td>
</tr>
</table>

---

## 它能做什么

| 能力 | 说明 |
|---|---|
| 多轮对话 + 工具调用 | 流式输出，工具调用可见可中断，支持思考档位 |
| 本地文件与命令 | 读写、搜索、重命名、跑脚本；权限分级 + 风险闸门 |
| 文档产出 | Excel / Word / PPT / PDF / 图表，54 个技能覆盖办公高频场景 |
| 改工程并导出程序 | 真实案例：改 Godot 平台跳跃游戏参数 → 导出 exe → 启动读窗口标题验收 |
| 浏览器与桌面操作 | 网页自动化、截图核对、桌面 UI 验证 |
| 定时任务 | 按排期自动跑，绿=对话 / 黄=开发 / 紫=定时 |
| 记忆与知识库 | 跨会话记忆、企业知识库、检索增强 |
| 链路回放 | 每次任务的模型调用、工具结果、判据结论全量落盘，可回放复盘 |

---

## 为什么它值得看：Agent 说"做完了"，凭什么信

这是这个项目里最花功夫的部分，也是它和大多数 Agent demo 的区别。

模型很容易说"我已经完成了"。豆芽的做法是：任务收尾时跑一组**验收判据**，
每条判据给三态结论 —— `pass` / `fail` / `unverified`（证据不足），并附为什么 + 出处。

十条判据（`src/main/workflows/general-v1.js`，1,584 行）：

| 判据 | 它在防什么 |
|---|---|
| `deliverable_present` | 声称交付了，文件到底在不在 |
| `goal_evidence` | 用户点名的每一项，是否各有读数 |
| `goal_numeric_consistent` | 声称"提高 20%"，读数表算出来真的是 20% 吗 |
| `build_fresh` | 交付的 exe，是不是改完源码**之后**才构建的 |
| `runtime_validated` | 有没有真的启动过，而不是"应该能跑" |
| `stack_match` | 技术栈说法与实际产物是否一致 |
| `no_unresolved_failure` | 中途失败过的步骤，是被解决了还是被绕过去了 |

三条设计原则，都是被真实失败逼出来的：

1. **拿不到证据就是 `unverified`，不是 `pass`。** 判据自己抛异常也记 `unverified`。宁可说"不知道"，绝不放行。
2. **同一张读数表里一升一降，判 `fail`。** 有一轮模型改了弹簧系数（+20% 达标），同时把普通跳跃改坏了
   （−16.67%），只报了达标那一行。判据读出整张表后才抓住。
3. **禁掉参数冒充指标。** "初速度 +20%" 不等于 "跳高 +20%"。判据要求百分号左侧 14 个字符内必须出现
   指标词（跳高/得分/帧率/耗时），否则不采信。

`tests/` 里有 6 个来自真机的用例（含正确轮次和失败轮次），双向断言：

```
PASS  run20-baseline-conflict   期望 fail → 实际 fail   （两份读数表基线打架）
PASS  run21-ok                  期望 pass → 实际 pass   （倍率写法 1.1999 = +19.99%）
```

```bash
npm test        # 6 个用例，6 条断言
```

语料来自 9 轮真机运行的残留：exe 用 4 KB 占位、mtime 按真实间隔重建，所以任何机器上结论一致。

---

## 架构

```mermaid
flowchart TB
  subgraph UI["渲染层（React，dist/ 预编译）"]
    W["工作台"] --- P["桌宠窗口"]
  end
  subgraph MAIN["主进程（src/main/）"]
    MW["main.js<br/>窗口 / app:// 协议 / 托盘"]
    BE["backend.js<br/>LLM 代理 + 路由<br/>16,501 行"]
    AG["agent 引擎<br/>任务循环"]
    SK["skills.js<br/>54 个技能"]
    WF["workflowRunner<br/>判据评估器"]
  end
  subgraph EVID["证据层"]
    RE["runtimeEvidence<br/>证据账本 + 墓碑化"]
    TT["taskTrace<br/>链路落盘 / 回放"]
    CK["general-v1.js<br/>十条判据"]
  end
  UI -->|HTTP 127.0.0.1:10119| BE
  BE --> AG
  AG --> SK
  AG -->|每一步结果| RE
  AG -->|调用记录| TT
  BE -->|任务收尾| WF
  WF --> CK
  CK -->|读证据| RE
  WF -->|判决 + 理由 + 出处| BE
  BE -->|验收账| UI
```

几个取舍写在代码注释里，也写在这里：

- **backend 跑在同一个 Electron 进程内的 10119 端口**，不是独立服务。少一个进程要管，
  也避免"后端没起来但界面看起来正常"这种最难查的半死状态。
- **账本会墓碑化**：源码改动后，改动之前的运行记录标记失效，不许当证据。
  否则"改完代码拿旧运行结果报验收通过"永远抓不到。
- **判据是纯函数 + 独立评估器**，能脱离 Electron 单跑——所以才有上面 6 个可回放的用例。

---

## 仓库结构

```
src/                    主进程源码（100 个 .js / 73,283 行）
  main/main.js            窗口、app:// 协议、托盘、桌宠
  main/backend.js         LLM 代理、HTTP 路由、连接器、技能加载
  main/workflows/         验收判据（general-v1.js 十条）
  main/runtimeEvidence.js 证据账本（失效 / 墓碑化）
  main/taskTrace.js       链路记录与回放
  main/license/           授权模块（接口空实现，见下）
dist/                   前端预编译产物（见下）
skills/                 54 个技能（23,429 行）：excel、docx、ppt、pdf、godot、deploy、ocr…
tests/                  判据回归 + 6 个真机用例（含 case.json 期望判决）
gates/                  额外门禁（SSE 错误契约：验证上游出错时界面到底显示什么）
tools/                  脱敏门禁、语法门禁、语料生成
docs/                   架构、已知缺陷、实验日志、验证报告、截图
scripts/start-demo.mjs  演示模式启动器
```

### 关于 `dist/`：为什么前端是预编译的

渲染层用 React + antd，但**本仓库不含它的源码**（没有 jsx/tsx），只带构建产物。
理由很实际：这个仓库要回答的是「Agent 怎么被验收」，不是「React 组件怎么写」。
带一份 2.8 MB 的 bundle 能让人 `npm start` 就看到完整界面，比给一堆组件更直接。

所以开发态默认加载 `dist/renderer`；如果有前端源码要热更新，显式设
`DOUYA_DEV_SERVER=http://localhost:5173` 即可，原有能力一点没丢。

### 关于 `license/`

原产品的授权模块负责机器绑定（硬件指纹 + 加密 vault + 服务端校验 + 吊销传播）。
本仓库只保留 3 个**接口空实现**（`wire.js` / `decide.js` / `fingerprint.js`），
行为等价于原产品的 account 模式：不接线、全放行、界面不显示激活卡。

不删 `require` 而用空实现，是因为删掉会让启动链断掉——那是最难排查的一类故障。
也不会伪装成"已授权"：`/api/license/status` 如实返回 `wired:false`。

---

## 工程质量

```bash
npm run verify    # 三道门禁串跑
```

| 门禁 | 内容 | 当前 |
|---|---|---|
| `gate:sanitize` | 口令 / 内网 IP / 手机号 / sk- key 形态扫描（273 个文件，含 README 与 LICENSE） | 0 命中 |
| `gate:syntax` | `node --check` 全量（156 个文件） | 0 失败 |
| `test` | 判据回归（6 个真机用例 / 6 条断言） | 6/6 |

CI 跑的就是这三道（`.github/workflows/ci.yml`），零依赖安装，不需要 Electron 运行时。

脱敏门禁不是摆设：写它的时候，仓库里真的差点带出一个生产机 root 口令，藏在一段
"这算不算凭据"的示例注释里——人工 review 会直接滑过去。

`docs/evidence-log.md` 记了 9 轮迭代的真机记录，包括我自己判错又改回的完整过程（公开撤回 3 条结论）。
`docs/verification.md` 是一份 token 消耗与边界实测报告（130 个真实任务、逐行核对包内源码）。
`docs/known-gaps.md` 列了 7 条已知缺陷，包括最难看的那条：交付物门槛只判 `size > 0`，
一个 12 字节的 `placeholder.txt` 曾被判成交付物。

**"6/6" 的含义得说清楚**：六条断言各自通过，不等于十条判据都被验证过。实际覆盖是三条：

| 判据 | 被断言的用例 |
|---|---|
| `general_build_fresh` | run16 |
| `general_goal_numeric_consistent` | run17 / 20 / 21 / 22 |
| `general_deliverable_present` | run19 |

其余 **7 条零覆盖**。这话不用信我，变异测试可以自己验：

```bash
# ① 把 general_stack_match 的判断整个反过来
#    src/main/workflows/general-v1.js:1185
#    return { pass: r.pass === true, ... }   →   return { pass: r.pass !== true, ... }
npm test        # 照样「断言 6 条，失败 0 条」「全部通过」

# ② 把 general_build_fresh 的旧构建分支改判通过
#    src/main/workflows/general-v1.js:1262 附近的 pass: false → pass: true
npm test        # run16 立刻 FAIL，失败 1 条
```

①说明那七条没接线，②说明测试本身是有接线的（不是压根没跑）。补齐要七份真机语料，
每份都得是真跑出来的错例子——编出来的语料等于自己出题自己答，所以缺口就摆在这儿。

另外，`npm test` 每个用例后面都会打一行 `整体 verdict=PARTIAL`。这是**测试路径的必然结果**，
不是判据给出的结论：测试只喂了 `goalText` 和产物路径，没有 `responseText`、没有 `toolFailures`
⇒ `general_response_present` 每条都 fail、几条 must 项恒 `unverified` ⇒ 聚合必然 PARTIAL。
要它变 COMPLETE，得把整套 backend 事实搬进测试，那就不再是"零依赖、几秒跑完"了。

---

## 边界（说清楚，免得以为是坏的）

| 边界 | 影响 | 说明 |
|---|---|---|
| 不含 `python-runtime`（478 MB） | 20+ 个 Python 技能（Excel、PDF、图片、OCR、Godot）需本机 Python | 装了 Python 与依赖即可用；安装包自带运行时 |
| 不含 `dsh-installer`（286 MB） | DSH 引擎（下一代 Agent 底座）不可用 | 主线功能不依赖它 |
| 云服务连作者服务端 | GEO 分发、用量上报、自动更新、机器绑定授权 | 默认静默失败或关闭，不影响本地功能 |
| 前端为预编译产物 | 改 UI 需要前端源码（不在本仓库） | 见上文 |
| 需自己的模型 API | 不填 key 可以逛界面，但不能对话 | BYOK，不消耗任何云端额度 |
| 仅 Windows 打包 | macOS / Linux 需自行适配窗口与托盘 | 路径处理已跨平台，窗口层未适配 |

---

## 许可

源码开放用于学习、评估与二次开发；桌面发行版、品牌与云端服务归作者所有。
完整条款见 [LICENSE](LICENSE)（源码可见，非 OSI 开源——差别只在「不许把衍生版当桌面软件发行」这一条）。
