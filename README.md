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

判据不是"写完就算"。每条判据都要有**正反两侧**的断言——只测「该错的时候会错」，
判据会越改越严，最后把正确的交付全判死；只测「该对的时候会对」，判据就只是在给报告凑行数。

现在 10 条判据配 25 份语料、25 条断言：

```
PASS  run20-baseline-conflict   期望 fail → 实际 fail   （两份读数表基线打架）
PASS  run21-ok                  期望 pass → 实际 pass   （倍率写法 1.1999 = +19.99%）
PASS  syn27-format-mismatch     期望 fail → 实际 fail   （点名 xlsx，交的是 csv）
PASS  syn39-build-fresh-ok      期望 pass → 实际 pass   （exe 比源码新 30 秒）
PASS  syn41-all-green           期望 COMPLETE → 实际 COMPLETE   （聚合结论）
```

```bash
npm test              # 27 个用例，27 条断言
npm run gate:coverage # 逐条核对：缺哪条判据就指名道姓地红
npm run gate:mutation # 把每条判据改坏，测试必须红
```

**为什么要三道，而不是一道。** 这三道回答的是三个不同的问题，缺一道就留一种假绿：

| 门禁 | 回答的问题 | 单独用会漏什么 |
|---|---|---|
| `npm test` | 跑到的那些对了吗 | 断言总数够就绿。实测：删掉两条判据的语料，断言 20 仍 ≥ 下限 20，照样绿 |
| `gate:coverage` | 每条判据都被断言了吗 | 有断言 ≠ 断言在守着结论。10 条判据曾经"每条都有断言"而实际只有 3 条 |
| `gate:mutation` | 把判据改坏，有人发现吗 | 这才是唯一能证明"接线了"的那一道 |

第二道漏的那种情况不是我猜的：「总数够但局部空」跟我自己在 `docs/known-gaps.md` 第 2 条里
批评的「判据统计密度、不统计覆盖」是**同一个错误**，我的测试门槛先犯了一遍。
第三道的来历见下面那一节。

**语料分两层，不许混着说。** 6 份来自 9 轮真机运行的残留（exe 用 4 KB 占位、
mtime 按真实间隔重建，所以任何机器上结论一致）；另外 21 份是合成的，在 `case.json` 里
标了 `"synthetic": true`，覆盖报表把它们和真机语料分开计数。**合成语料验的是代码路径和接线，
验不了真实分布**——不会因为凑齐了 10/10 就说"真机验证过"。

（这 21 份是补出来的：补之前只有 6 个用例，其中 4 个压在同一条判据上，
10 条判据里 7 条一条断言都没有。根因不是没人写，是当时的测试脚手架只往判据里传 5 个字段，
另外 5 个事实根本进不去——详见 `tests/checks.test.mjs` 里那段注释。）

**这套语料的证明力边界，得说清（它比上面那些数字重要）。**

判据是「事实 → 结论」的一个函数，事实从哪来是另一件事。真实链路有两段：

```
用户原话 ──[backend 算事实]──> attribution / runtime / evidence / toolFailures / declaredFormat ──[判据]──> 结论
             ↑ 几千行：扫盘、归属发现、运行记录、失败账、证据计数                    ↑ 这 10 条，语料测的是这里
```

**27 份语料里有 15 份把中间那层事实直接手写给了判据**（`case.json` 里的 `ctx` 字段），
等于跳过了 backend 那一层。它们能证明「判据×事实→结论」这条边接线了、改坏会红；
**证明不了「真实世界→事实」这条边**。

这不是抽象的担心，有具体反例。自查时我拿真人口语跑了一遍：

| 用户原话 | `declaredFormatOf` 抽出 | 交 docx 的判决 |
|---|---|---|
| 「整理成 xlsx 给我」 | `xlsx` | **fail**（格式不符） |
| 「整理成一张 Excel 表格给我」 | `''`（刻意不认类别词） | **pass**（不拿格式否决） |

第二行是**设计取舍**（猜格式=把用户没说过的话写进标准，宁可漏判不可误判），不是 bug。
但它意味着：口语场景下格式判据大面积不生效，而你交了 docx 也不会被拦。而 25 份旧语料里
**一条都没写过这种说法**——那些 `goalText` 是我看着 `declaredFormatOf` 的正则倒推出来的，
不是从真实用户话里采的。**照着实现写输入，就永远测不到实现的盲区。**

所以做了两件事：

- `declaredFormat` 现在**不许在 `case.json` 里手写**，测试脚手架强制从 `goalText` 调真实抽取函数
  （`tests/checks.test.mjs` 的 `derivedDeclaredFormat`）。手写了不一致的值会打警告并以实抽为准。
- 补了 `syn42`（真人口语，锁上面第二行这个取舍）和 `syn43`（`attribution` 完全缺失那一档）。
  `syn42` 做过变异验证：给抽取函数加上 `excel → xlsx` 的识别，它立刻变红。

剩下 4 个事实（`attribution` / `runtime` / `evidence` / `toolFailures`）**没法在测试里造出来**——
它们要真实磁盘、真实 trace、真实运行记录。这部分只有真机跑才能覆盖，缺口记在
`docs/known-gaps.md` 第 12 条。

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
tests/                  判据回归语料：真机 6 + 合成 21（每份带 case.json 期望判决）
gates/                  额外门禁：SSE 错误契约、判据覆盖、变异测试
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
npm run verify    # 五道门禁串跑
```

| 门禁 | 内容 | 当前 |
|---|---|---|
| `gate:sanitize` | 口令 / 内网 IP / 手机号 / sk- key 形态扫描（319 个文件，含 README 与 LICENSE） | 0 命中 |
| `gate:syntax` | `node --check` 全量（158 个文件） | 0 失败 |
| `test` | 判据回归（27 个用例：真机 6 + 合成 21 / 27 条断言） | 27/27 |
| `gate:coverage` | 逐条核对每条判据是否都有正反两侧断言 | 10/10（判据这一侧） |
| `gate:mutation` | 把每条判据的结论整体反转，测试必须变红 | 10/10 接线 |

CI 跑的就是这五道（`.github/workflows/ci.yml`），零依赖安装，不需要 Electron 运行时。

后三道是分开的，原因见上一节：总数门槛挡不住局部缺失；而"有断言"也不等于"断言在守着结论"。
`gate:coverage` 的判据清单是 `require` 判据模块的 `requiredChecks` 拿的，不是正则扫源码——
正则会在重构后静默失配（改了缩进就匹配不到，报表显示"全覆盖"），
程序接口拿不到就抛异常，不可能悄悄变成零。

脱敏门禁不是摆设：写它的时候，仓库里真的差点带出一个生产机 root 口令，藏在一段
"这算不算凭据"的示例注释里——人工 review 会直接滑过去。

`docs/evidence-log.md` 记了 9 轮迭代的真机记录，包括我自己判错又改回的完整过程（公开撤回 3 条结论）。
`docs/verification.md` 是一份 token 消耗与边界实测报告（130 个真实任务、逐行核对包内源码）。
`docs/known-gaps.md` 列了 7 条已知缺陷，包括最难看的那条：交付物门槛只判 `size > 0`，
一个 12 字节的 `placeholder.txt` 曾被判成交付物。

### 这段历史留着：10 条判据里曾经有 7 条是"死"的

2026-12-14 之前，这张表写的是「判据回归（6 个真机用例）｜6/6」。两句话各自都真，
放在一起读却是「六个用例把关了十条判据」。实际覆盖只有三条：

| 判据 | 被断言的用例 |
|---|---|
| `general_build_fresh` | run16 |
| `general_goal_numeric_consistent` | run17 / 20 / 21 / 22 |
| `general_deliverable_present` | run19 |

其余 **7 条零覆盖**。而这个结论不是数出来的，是**变异测出来的**：把 `general_stack_match`
的判断整个反转（`r.pass === true` → `!== true`），全量测试照样「断言 6 条，失败 0 条」。
那一刻说明的不是"测试写得少"，而是那 7 条判据**没有接线**——它们是文档里的 7 行字，
改坏了没有任何东西会响。

**现在同一个实验的结果反过来了**：

```bash
$ DOUYA_MUTATE=general_stack_match node tests/checks.test.mjs
【变异】general_stack_match 的结论已整体反转 —— 若测试仍然全绿，说明这条判据没有接线。
...
断言 25 条，失败 2 条          ← syn35 / syn36 变红
```

而且这件事已经自动化成 `npm run gate:mutation`：对 10 条判据逐一注入"结论整体反转"，
**哪条改坏却没人发现，门禁就指名道姓地红**。手工做一次会过期——判据一改、
语料一挪，上次的结论就不作数；门禁每次 CI 都重问一遍。

**关于「自己出题自己答」**：这话是对的，得认。合成语料是我照着判据注释造的，
所以它证明不了「判据的规则本身对不对」。它能证明的是另一件事——
**判据接线了，正反两侧都有人守着它的结论**。两件事不一样，所以语料分两层计
（真机 6 / 合成 19），从不合起来说"25 个真机验证"。规则本身对不对，
只能靠真机语料继续攒，这是 `docs/known-gaps.md` 第 8 条。

**为什么每个用例后面都印着 `整体 verdict=PARTIAL`**：绝大多数语料是"单判据靶场"，
只喂了那一两条判据需要的事实，其余 9 条必然 fail 或 unverified ⇒ 聚合必然 PARTIAL。
这是测试路径的副作用，不是业务结论。所以现在只有 `syn41-all-green`（十条全 pass 或不适用）
断言 verdict ——它验的是**聚合逻辑本身**。在此之前 verdict 从来没被断言过一次：
25 条断言里 24 条在测单条判据，没有一条在测"十条单判据都对，结论会不会拼错"。
单条全对、聚合却错，是这类系统最典型的失败方式，也是最难发现的一种。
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
