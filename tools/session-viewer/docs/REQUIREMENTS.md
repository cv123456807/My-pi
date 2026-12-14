# 需求日志 · 会话历史前端（session-viewer）

> 只记录你提出的功能要求原文与落地结果。缺陷修复过程不在此文档内（见 `reports/`）。
> 日期：2026-12-13 ～ 2026-12-14

---

> 本文件覆盖「会话历史前端 / 标签 / 分组」这条线的需求；同目录若另有 `REQUIREMENTS-LOG.md`，那属于另一条线（多子 pi 并行 + 流程图），两者互不覆盖。

## R1 · 前端雏形

> 要求建一个ui前端界面，主要实现功能为可以缩略展示我与你的每次对话主要内容，可以点击切换打开历史会话，这个怎么样，用什么方式实现不会掉你的性能，简单回答一下

**落地**

- 独立只读进程 `viewer.mjs`，旁路读取 `~/.pi/agent/sessions/*.jsonl`
- 左侧缩略列表（标题 + 摘要 + 轮数 + 体积 + 时间），点击切换右侧内容
- 不进入 agent 循环，不加任何对话延迟

---

## R2 · 侧边历史列表，不打断当前会话

> 就是简单的可以在我和你会话的基础上，旁边拓展一个前端的历史会话列表，方便我每次查询，点击自动打开该对话，不会关闭原来的会话。重点在于不会掉你的性能，也不会增加每次对话的上下文长度

**落地**

- 浏览器里另一个窗口的只读副本，与 TUI 会话完全解耦：点击**不会** `--resume`、不会关闭当前会话
- 列表摘要不调模型（首条用户消息 + 最后回复前 160 字），**0 token**
- 绑定 `127.0.0.1`，只读文件、不写 sessions 目录

---

## R3 · 可读性：只留对话，按 pi 的格式展示

> 你现在这个前端，点击历史会话只能展示过往信息，我要求可以同时打开该pi，并且你的展示过往信息可读性太差，有很多bash代码展示，要求只要保留你的输出结果对话，思考过程可以省略，并且直接按照pi的格式输出比如颜色，方格等

**落地**

- 右侧只渲染「你说的话 + 我输出的文本」：思考过程、工具调用、bash 输出、工具结果全部不显示（82 条原始记录 → 18 条对话）
- 配色取自 pi 内置 dark 主题（`dist/modes/interactive/theme/dark.json`，OKHSL 换算成 hex）：用户条带 `#293a44`、正文 `#dfe0e1`、标题 `#ca9b32`、代码 `#6ab68d`、链接 `#6faccc`
- 版式：用户消息整行深色条带 + 分隔线，回复为 markdown（表格/代码块/列表/引用），底部状态栏照 pi footer 样式（`↑新读 ↓输出 R缓存读 CH命中率 $成本`）
- 「同时打开该 pi」：右上角两个按钮，在新终端窗口执行 `pi --session` / `pi --fork`，工作目录自动切到会话记录的 `cwd`

---

## R4 · 左滑删除 + 启动 pi 时自动打开前端

> 给左侧会话一个左滑在右侧显示删除按键，可以进行删除历史会话。并且以后我打开pi都自动打开展开这个前端，但不要重复打开

**落地**

- 左滑（鼠标拖拽等效）露出红色「删除」，两次点击确认；删除是**移入回收站** `~/.pi/agent/session-trash/`，pi 扫描不到，可手动恢复
- 全局扩展 `~/.pi/agent/extensions/session-viewer.ts`：pi 启动时探测服务，没跑就拉起并打开一次浏览器；已在跑则只提示地址，**不重复开标签页**
- `/viewer` 命令可随时重新打开；`pi -p` / json / rpc 模式一律跳过
- 锁文件防止两个 pi 同时拉起两个服务

---

## R5 · 与桌面快捷方式对接

> 与D:\桌面\Pi.lnk相连接，确保功能完善

**落地**

- 该快捷方式启动链为 `wt.exe → powershell -Command pi`，扩展装在全局目录 `~/.pi/agent/extensions/`，**任何方式启动 pi 都会加载**，无需修改快捷方式
- 验证：`WT_OK` + 工作目录落盘校验通过

---

## R6 · 双击在 pi 中打开

> 左侧历史会话，双击就可以实现在pi中打开

**落地**

- 单击 = 右侧预览；双击 = 新窗口 `pi --session <文件>`
- 因列表会随 SSE 重绘导致浏览器原生 `dblclick` 失效，改为手动 240ms 判定

---

## R7 · 字号可调

> 前端的历史会话内容展示页面字体变大一点，方便阅读，提高可读性

**落地**

- 正文默认 15px（原 13px）、行高 1.9
- 右上角 `A−` / `A+`，范围 11–24px，选择记在 localStorage

---

## R8 · 新建会话按钮

> 在左侧顶端，创建一个创建新pi会话的按钮，实现点击创建一个新的pi对话

**落地**

- 左栏顶部 `＋ 新建会话`：新终端窗口启动全新 `pi`，工作目录取当前预览会话的 `cwd`（不存在则回退用户主目录）

---

## R9 · 返回键 + 重要性标记 + 未归类分级

> 前端有些问题，1，显示标签日志，右侧内容没有返回按键，前端所有页面操作都要求有返回键，在内容展示左上方。2更新这个匹配分组系统，就是未归类的这一批按会话长度来划分重要性，重要性低的归为日常类，重要性高的自成一类，。同时历史会话卡片右侧上方可以进行点击选取重要性，分2个等级次重要与重要。默认不展示图标，选取等级后就展示不同图标，也是参考分类依据。

**落地**

- 右侧内容区左上角 `←`，走**导航栈**（会话 / 标签日志 / 大组概览互相跳转都能返回），`Esc` 等效；栈空自动禁用
- 重要性两档：`★ 重要` / `☆ 次重要`，默认不显示、悬停才露出很淡的入口，标记后常显
- 未归类会话按会话长度分级：前 40%（且 `lenScore ≥ 20`）自成一类「◈ 自动·重要」，其余并入「日常类」
- 规则细节见 `../session-clusterer/docs/DESIGN.md` §9

---

## R10 · 日常类置底

> 分组中日常类固定在列表最下方

**落地**

- 后端分类排序末尾强制把 `kind === "daily"` 移到数组末位（不是前端样式），任何消费方看到同一顺序

---

## R11 · 前端网页也开成独立视图窗口

> 要求pi前端网页也变成独立的视图窗口

**落地**

- 历史页跟逻辑视图共用同一套窗口机制：扩展用 Edge/Chrome `--app=<URL>/?win=1` 拉起，**无地址栏、无标签页**，失败退回默认浏览器
- 存活判定：history 页的 `/api/events` SSE 连接数（`/api/viewer/window`），开着就不再开新窗口
- 已开时：扩展 `/viewer`、逻辑视图的「历史」按钮都发 `/api/viewer/show`，页面收到 `view` 事件后 `window.focus()` + 切到指定会话
- 开窗租约 `/api/viewer/window/lease`（6s）与逻辑视图一致，多个 pi 同时启动也只开一个窗
- pi 启动（root 会话、交互模式）自动确保历史视图窗口存在；`PI_VIEWER_WINDOW=0` 退回原来的浏览器标签页行为
- 退出策略：关窗口 = 断开 SSE，下次 `/viewer` 或 pi 启动会重新开；不影响服务进程

---

## R12 · 逻辑视图双击打开 pi（缺陷修复）

> 逻辑视图要求双击可以打开相应的pi会话，但是功能实现失败，优化修善

**落地**

- 双击改为**手动判定**（pointerdown 400ms 内同 id），不再依赖原生 `dblclick`；pointer capture 延迟到真正拖动时才抓，避免 `click`/`dblclick` 被重定向到 canvas
- Σ 汇总方块双击 → 打开主会话；`file` 缺失时用 `sessionId` 由服务端定位
- 终端拉起改成 argv 分参数传递 + 退出码判定 + `pi` 绝对路径预检，失败会在 toast / 节点 reason 上给出真实原因
- 定位证据与验证记录见 [`reports/IMPLEMENTATION-LOG.md`](reports/IMPLEMENTATION-LOG.md)

---

## R13 · 拉起 pi 的窗口必须是可见窗口（缺陷修复）

> 新建会话 / 双击方块 / 重新启动都报成功，但屏幕上没出现 pi

**落地**

- 根因：`spawnDetached()` 传了 `windowsHide: true` → `CreateProcess` 带 `CREATE_NO_WINDOW` → `wt.exe` 发出的新窗口被隐藏创建（进程在跑，窗口 `IsWindowVisible=false`）
- 已去掉 `windowsHide`，只保留 `detached`；`wt → cmd` argv 传递方式不变
- 定位证据与对照实验见 [`reports/IMPLEMENTATION-LOG.md`](reports/IMPLEMENTATION-LOG.md)

---

## R14 · 根节点必须硬绑定会话 a（双击 = resume，不是新对话）

> 我的意思是，逻辑视图的根节点一开始是空的，但是标签和标题是直接继承我们一开始创建的pi会话a的，可是会话是不继承的，也就是说双击根节点是新对话，而实际上是打开会话a

**约定（写死）**

| 对象 | 定位 | 能不能新开会话 |
|---|---|---|
| Σ 空父类（视觉上的根） | 虚拟节点，`sessionId=null`、`file=null`；标题/标签从会话 a 继承/聚合 | 不能。它只是视图，双击 = 打开会话 a |
| 主会话 a（锚点） | 建图时**必须**写入 `sessionId` + `file`，节点 `role=root` | 不能。只允许 `pi --session`（resume） |
| 子会话 | 预生成 session-id 启动，落盘后补 `file` | 可以（这是唯一能新开对话的地方） |

**落地**

- 前端新增 `resolveRootNode()`：Σ → `hub.rootNodeId` → `role=root` → 图记录的 `rootSessionId/rootFile` 三级兜底；双击 Σ、「打开主会话」都走它，解析结果只喂 `openSession`（`mode=resume`）
- `/api/graph/spawn`、`startNode()` 对 `kind=hub` / `role=root` 直接返回 `400 root-is-anchor`（以前 hub 或空 root 能被「重新启动」拉起一个全新 session-id = 新对话）
- 详情面板不再给主会话显示「重新启动」按钮；节点无 `file`/`sessionId` 时 toast 明确写「不会新开对话」
- `/api/graph` 的 Σ 里补 `rootFile`，节点数据被改坏也能 resume 回会话 a

**验收（实测）**

- `test/ui-dblclick.mjs 7788 "" hub` → 只发一次 `/api/open`，`mode=resume`，`file` 就是会话 a 的 JSONL
- `POST /api/graph/spawn {nodeId:"hub"}` / `{nodeId:<root>}` → `400 root-is-anchor`，`graphs.json` 节点数、边、hub 字段零变化

---

## R15 · 历史列表卡片 = 逻辑视图的根节点内容

> 修改：pi前端历史会话列表展示的是逻辑视图的根节点pi
> 卡片=图根节点，我的意思是前端就展示逻辑视图的根节点内容。

**约定**

| 项 | 规则 |
|---|---|
| 卡片代表谁 | 一张卡就是一个逻辑视图：内容取该图的**根节点（锚点会话 a）** |
| 标题 | 根节点的任务标题（`tasktitle.mjs`：标签日志 + 原标题 → 核心任务），与逻辑视图方块同一套口径 |
| 标签 chips | 根节点标签；根节点还没标签时退回 Σ 的聚合标签 |
| 摘要行 | 根节点 summary / brief（优先「负责 …」的模块职责） |
| 角标 | `Σ<子会话数>`（有运行/排队时带 `▶n` / `⏸n`） |
| 子会话 | 默认仍隐藏；勾选「显示子会话」时子会话卡也显示**同一张图根节点**的内容 |
| 没有图的会话 | 原样回退到会话文件（标题/预览/tags），行为不变 |
| token | 0：只读 `titles.json` 缓存 + `session-tags/*.json`，列表阶段绝不触发模型 |

**落地**

- `viewer.mjs` 新增 `rootCards()`：从 `graphs.json` 把每个会话映射到所属图的根节点，`/api/sessions` 每条附带 `graph = {graphId, rootFile, title, tags, summary, brief, count, running, queued, done, isRoot}`
- `tasktitle.mjs` 新增 `taskTitlePeek()`：只读缓存版，不触发模型；缓存未命中用同一套本地规则兜底
- `index.html` 卡片渲染改用 `graph.*`；右侧顶栏标题也用根节点任务标题
- `rootCards()` 结果按 `graphs.json` mtime + 4 秒 TTL 缓存，标签/标题更新最迟 4 秒内落到卡片

---

## R16 · 双击卡片 = 打开根节点逻辑视图（不再开卡片自己的 pi）

> 同时修改一处：双击前端pi卡片不再是直接打开卡片pi会话，而是打开对应根节点的逻辑视图。

**规则**

| 操作 | 行为 |
|---|---|
| 双击卡片 | 只打开该卡所属图的根节点逻辑视图（`/graph#s=<rootFile>`）；窗口已开则切图聚焦 |
| 子会话卡（显示子会话时） | 同样打开**父图**的根节点逻辑视图，不会给子会话单独建图 |
| 双击卡片 | **不再**创建/拉起任何 pi 会话（全程 0 次 `/api/open`、0 次 `/api/graph/spawn`） |
| 想真正打开会话 | 右侧「在 pi 中打开」/「打开副本」按钮，或逻辑视图里双击方块 |
| `⋮` → 在逻辑视图中打开、顶栏「逻辑视图」 | 同样走根节点 |

**落地**

- `index.html` 新增 `openRootGraph(file)`：`meta.graph.rootFile` → 文件本身 两级兜底；双击、`⋮` 菜单、顶栏按钮统一走它
- 双击分支删除了原来的 `launch("resume")` 调用
- 无图的会话双击仍走 `openGraph(file)`（`graphForFile` 当场建图，自己就是根节点）

**验收**

- `node test/ui-card-dblclick.mjs 7799`（隔离实例 + 真浏览器）：卡片标题/标签 = 根节点、角标 `Σ0`、双击只 `window.open /graph#s=<rootFile>`、`/api/open` 0 次 ✅

---

## R17 · 桌面 Pi.lnk 打开 pi 前端（不是 pi 会话）

> 同时桌面的D:\桌面\Pi.lnk打开的是pi前端而不是pi会话。

**改动**

| 项 | 旧 | 新 |
|---|---|---|
| 目标 | `wt.exe -d D:\Desktop\pi powershell -NoLogo -NoExit -Command pi` | `wscript.exe "D:\Desktop\pi\tools\session-viewer\pi-front.vbs"` |
| 结果 | 开一个 pi 会话（顺带弹逻辑视图/前端窗口） | 只开 pi 前端「历史会话」独立视图窗口 |
| 出错 | 终端里能看见 | 写 `~/.pi/agent/session-viewer-front.log`，不弹窗不阻塞 |

**幂等**：服务没在跑 → 后台拉起 `viewer.mjs`（隐藏窗口）；历史视图窗口已开 → `/api/viewer/show` 聚焦；没开 → 抢开窗租约后用 Edge/Chrome `--app` 开窗。重复点快捷方式不会多开窗口或服务。

**要开 pi 会话**：前端左上「＋ 新建会话」，或终端里直接 `pi`。

**落地**

- 新增 `pi-front.mjs`（启动器，逻辑与扩展里的 `ensureViewerWindow()` 同源）+ `pi-front.vbs`（`wscript` 无窗口调用，避免黑框闪一下）
- 桌面快捷方式改写为 `wscript.exe` + 上面的 vbs；`PI_VIEWER_PORT` / `PI_VIEWER_WINDOW=0` 仍生效

---

## 交互总览

| 位置 | 操作 |
|---|---|
| 左栏顶部 | `＋ 新建会话` / `时间` `分组` 两个 tab / 搜索框（按标签相似度） |
| 会话行 | 单击预览 · 双击打开根节点逻辑视图 · 左滑删除 · 右上 `☆` 标重要性 · 右下 `⋮` 更多 |
| 大组卡片 | 单击看组概览 · 右下 `⋮` 展开组内会话 |
| 右侧顶部 | `←` 返回 · `A−` `A+` 字号 · `在 pi 中打开` · `打开副本` |
| 窗口 | 历史页 / 逻辑视图都是独立视图窗口（`--app`），不重复开；逻辑视图「历史」按钮回到历史窗口；桌面 `Pi.lnk` 只开历史页 |
| 逻辑视图 | 双击方块 = 终端打开 pi（Σ → 主会话，永远 resume 会话 a，不会新开对话）· 拖动方块 · 右下 `＋` 新建子会话 · 右侧圆点拖箭头 |

---

## R21 · 双击卡片真的能打开对应的逻辑视图（缺陷修复）

> 编号说明：R18～R20（根节点模型 v2 / 根节点起初为空 / 卡片两种指向）记在 `../REQUIREMENTS-LOG.md` 那条线，本文件接着往下编号。

> 修复：双击前端的历史会话卡片可以打开其对应的逻辑视图

**现象**

双击卡片后没有任何窗口变化：逻辑视图窗口还停在原来的图上（没开窗口时也不会弹窗）。

**根因（复现得到，不是猜）**

| # | 缺陷 | 细节 |
|---|---|---|
| 1 | 双击判定窗口只有 240ms | 两次点击间隔一旦 > 240ms（人手常规 250～450ms），第一击的预览定时器已把 `pendingFile` 清空，第二击被当成**新的单击** → 只再预览一次，永远走不到双击分支 |
| 2 | 卡片目标按 file 拼 URL | 单子节点卡片走 `openGraph(rootFile || file)`；合成卡（`file = "graph:<id>"`、会话文件已移走时产生）会拼出 `/graph#s=graph:gxxxx`，服务端 `safePath` 直接 400 → 视图打不开 |

**改动**

| 位置 | 改动 |
|---|---|
| `index.html` | 双击判定改为「同 file 且间隔 ≤ 500ms（系统双击阈值）」；`openRootGraph()` 优先按 `meta.graph.graphId` 直达 → `/graph#g=<graphId>`，不再依赖 file 拼路径；另加原生 `dblclick` 快路径（内部 900ms 同目标去重，不会开两个窗口） |
| `test/ui-card-graph.mjs` | 新增真端到端回归：同时开「历史页 + 逻辑视图页」，用真实指针事件按 350ms / 450ms 间隔双击，断言逻辑视图页 `state.graph.id` = 卡片 `graph.graphId`，且 0 次 `/api/open` |
| `test/ui-card-dblclick.mjs` | 双击间隔 60ms → 300ms；断言目标改为 `graphId`；弹窗改为用 CDP `targetCreated` 统计（见下） |

**踩坑（已写进测试注释）**

`index.html` 曾把会话预览定义成全局 `async function open(file)`，**覆盖了 `window.open`**：逻辑视图窗口没开着时双击卡片，`popGraph()` 实际调到预览函数 → `/api/session?file=/graph%23g=...` 404 → 右侧只显示「读取失败」，图窗口不开。测试里覆盖 `window.open = …` 也会把页面自己的 `open()` 一起换掉，导致假阴性。

**已修**：函数改名为 `openChat(file)`（声明 + 5 处调用），`window.open` 恢复原生；`test/ui-card-dblclick.mjs` 冷启动弹窗改为从 `/json/list` 取真实地址（`Target.targetCreated` 里新窗口 url 为空）。

**验收**

| 命令 | 结果 |
|---|---|
| `node test/ui-card-graph.mjs 7788 350` | 单子节点卡 + 根节点卡都切到对应图，`/api/open` 0 次 ✅ |
| `node test/ui-card-graph.mjs 7788 450` | 同上（接近系统双击阈值上限）✅ |
| `node test/ui-card-dblclick.mjs 7788` | 卡片=根节点、双击只切图、不拉 pi ✅ |
| `node test/ui-dblclick.mjs 7788 "" dbl` | 逻辑视图双击方块仍能打开 pi（未被本次改动影响）✅ |

---

## R22 · 双击后逻辑视图从「被遮挡」到「完全显示」（并复用到 pi 会话）

> 我要求双击后逻辑视图是可以从被遮挡到完全显示，这个功能逻辑对于创建pi会话与双击打开pi会话也是同样的复用

**约定**

| 场景 | 期望 |
|---|---|
| 双击历史卡片 | 逻辑视图窗口：被别的窗口遮住 → 升到最前；已最小化 → 还原；最终完全可见 + 前台 |
| 创建 pi 会话（＋ 新建会话 / 双击根节点创建根会话） | 新终端窗口拉起来后在最前，不是缩在浏览器后面 |
| 双击打开 pi 会话（双击方块 / 右侧「在 pi 中打开」「打开副本」） | 同上 |
| 逻辑视图「＋」新建子会话（含排队节点点「立即启动」） | 同上；排队自动放行的那批不抢前台 |
| 复用 | 三个入口共用同一套「窗口激活」实现，不各写一份 |
| 反例（不能做） | pi 启动时自动弹逻辑视图那种「非用户手势」的聚焦，**不能**把刚拉起的 pi 终端盖掉 |

**落地**

- 新增 `focus-window.ps1` + `focus-window.mjs`：`activateWindow({title|processNames, waitMs})`
  → 按标题找窗口 → `ShowWindowAsync(SW_RESTORE)`（还原最小化）→ `SetWindowPos(HWND_TOP)+BringWindowToTop`（升 z 序）
  → `SetForegroundWindow`，被前台锁拦住时 `AttachThreadInput` + 注入 ALT 解锁后重试；前台切换异步，轮询 ≤400ms 再判定
- `viewer.mjs` 三个入口统一调用：`/api/graph/show`、`/api/viewer/show`、`/api/new` + `/api/open` + `/api/graph/root` + `/api/graph/spawn`/`/api/graph/run`
  （`startNode({focus})`：只有用户点出来的那一扇终端激活，`drainQueue` 自动放行的不抢）
- 终端窗口有名字了（`wt --title` / `start "标题"`）：`pi · 新会话` / `pi · 会话 <sid8>` / `pi · 副本 <sid8>` / `pi · 根会话` / `pi · 子会话 <sid8>`；激活按标题匹配，标题对不上退回“最新终端窗口”
- 只有用户点出来的请求才抢前台（`focus:true`）：`index.html` 的三个切图入口、`graph.html` 的「历史」按钮、`pi-front.mjs`、扩展的 `/viewer` `/graph` 命令；
  扩展在 pi 启动时自动 `show` 不带 `focus`，不会盖掉刚拉起的终端
- `index.html` 双击卡片 / `⋮` / 顶栏按钮 → 逻辑视图切图并激活；逻辑视图窗口没开时仍然只是 `window.open` 新开（新窗口本来就在前台）

**验收**

| 命令 / 操作 | 结果 |
|---|---|
| `node test/focus-window.mjs` | 拉探测终端 → 最小化（`iconic=True`）→ `activateWindow()` → `ok:true`、`iconic=False`；不存在标题返回 `reason:"not-found"` ✅ |
| 把真实逻辑视图窗口最小化后，`node test/ui-card-graph.mjs 7788 350` | 双击卡片 → 窗口 `iconic=False`、`isForeground=True`，并切到对应图 ✅ |
| 隔离实例（`PI_VIEWER_PI=cmd.exe`）`POST /api/new`、`POST /api/open` | 终端窗口标题按预期生成，激活日志 `foreground:true` ✅ |
| `POST /api/viewer/show {}`（无 `focus`） | 只切会话不抢前台（扩展自动调用时不会打断终端）✅ |

---

## R23 · 逻辑视图里删任务卡 / 删会话组 = 会话进回收站

> 我要求在逻辑视图可以对任务卡进行删除，就是连带着对应的 pi 会话都移入回收站。
>
> 这个下拉框里的不同根节点对应的会话组都可以删除。

**约定**

| 场景 | 期望 |
|---|---|
| 右栏「删除任务卡」 | 方块 + 它的任务卡 Markdown 从图里移除；**它对应的 pi 会话 `.jsonl` 移入回收站**；它的子方块保留，改挂到它的父方块下 |
| 顶栏项目图下拉 → 行尾 `✕` | 删掉该根节点对应的整组：图记录 + 父子关系 + 任务卡文件 + 组内**所有** pi 会话（含根节点自己的会话）→ 回收站 |
| 删的是当前组 | 自动切到剩下的图；一个都不剩 → 空态「还没有逻辑视图」，右栏同步清空 |
| 回收站语义 | 只移走、不物理删：`~/.pi/agent/session-trash/<时间戳>__<原目录>__<原文件名>.jsonl`；拷回 `sessions/<原目录>/` 即可恢复 |
| 旧语义不回退 | 「删除图（保留会话）」只删图记录；子方块「移出图」只改图不动文件 |
| 正在运行的会话 | 不阻塞删除，但确认框会提示先关掉它的 pi 终端 |

**落地**

- `viewer.mjs`：抽出 `trashSessionFile(file)` + `broadcastChange()`，历史列表左滑删除 / 删任务卡 / 删会话组共用同一套回收站实现（顺带失效 meta/tag 缓存并推送 SSE）
- `POST /api/graph/node {action:"delete"}`：删卡片 + 会话入回收站 + 子卡片改挂父级 + `index.json` 子会话标记清理
- `POST /api/graph/delete {id, trash:true}`：删图记录 + 组内会话入回收站 + 清掉 `session-graph/briefs/<graphId>/`；不带 `trash` 时行为与旧版一致
- `graph.html`：原生 `<select>` 换成自定义下拉菜单（每行 `✕` 删除，行尾提示语义）；右栏新增「删除任务卡」；根节点面板补「删组 + 会话入回收站」
- 顶栏原来是 `overflow:hidden`，会把下拉菜单裁掉 → 改成 `overflow:visible` + `position:relative;z-index:40`
- 隔离测试用的环境变量：`PI_AGENT_DIR`（默认 = sessions 的父目录）、`PI_TRASH_DIR`

**验收**

| 命令 / 操作 | 结果 |
|---|---|
| `node test/delete-trash.mjs` | API 层 20 项：删卡片 / 删组 / 只删图记录；会话真的进回收站、子卡片改挂 hub、任务卡文件被清、索引清理 ✅ |
| `node test/ui-graph-delete.mjs` | UI 层 18 项（headless Edge + CDP）：下拉框可见且每组都有 `✕`、删非当前组/当前组、删到空态、右栏「删除任务卡」✅ |

---

## R24 · 双击任务卡不重复开 pi，只把原窗口完全显示

> 要求双击逻辑视图的任务卡不重复打开 pi 会话，就把原来的完全显示出来就行。

**约定**

| 场景 | 期望 |
|---|---|
| 双击方块（会话已经开着） | 不再拉起第二个 pi；只把那个终端窗口从「被遮挡 / 最小化」变成「完全显示 + 前台」 |
| 双击方块（没开过） | 照常在新终端里打开 |
| ＋ 子会话 / 立即启动 / 重新启动（窗口还开着） | 同样不重复拉起，只调窗口；节点标成运行中，不占着队列反复被选中 |
| 窗口已关 | 下次双击照常新开（探测不到窗口就清掉“已开”记录） |
| 提示语 | 「这个会话已经开着，已把它的 pi 窗口调到最前（没有重复打开）」 |
| 反面 | 同一会话两个 pi 进程抢着写同一个 JSONL —— 这是要避免的实质风险，不只是窗口数量问题 |

**落地**

- 窗口标题统一：`pi · 会话 <sid8>`（双击方块 / ＋ 子会话 / 双击根节点 / 历史列表「在 pi 中打开」全用这一套；旧标题 `pi · 子会话 <sid8>` 也认）
- `viewer.mjs`：`sessionWinTitle()` + `termWindows` 登记表 + `maybeOpen()`（本进程拉起过，或图里标着 `running/openIdle`）
  → `focusOpenTerminal()` 用 `activateWindow({title, waitMs:0})` 并行探测候选标题，命中即聚焦
- `/api/open`（resume）先探测再决定：已开 → `{ok:true, alreadyOpen:true, focused:true}`；`fork` 不参与（副本本来就是另一个会话）
- `startNode()` 前置探测：节点有 sessionId 但还没落盘、窗口还开着 → 只调窗口 + 标记运行中（否则队列会反复选中它）
- `/api/graph/root` 创建根节点会话也会先探测；`graph.html` / `index.html` 按 `alreadyOpen` 换提示文案

**验收**

| 命令 / 操作 | 结果 |
|---|---|
| `node test/no-duplicate-open.mjs` | 真拉起一扇终端：首次 open 建窗；再次 open `alreadyOpen:true` 且窗口数 = 1；最小化后 open → `iconic=false` ✅ |
| `node test/ui-dblclick.mjs 7788 "" nodup` | 双击只发 1 次 `/api/open`，toast 只讲“调到最前” ✅ |

**补记：第一版没生效的原因**

pi 启动时会把控制台标题改成 `π - <cwd>`（node 的 `process.title`），Windows Terminal 跟着改窗口标题 ——
同一个 cwd 下所有 pi 窗口标题一样，所以“按标题判断这个会话开没开”根本不成立，双击还是又开一个。

| 手段 | 作用 |
|---|---|
| `wt --suppressApplicationTitle` | 新窗口的标题不会被 pi 抢，`pi · 会话 <sid8>` 一直在 |
| 终端登记表 `~/.pi/agent/session-viewer-terms.json`（`sid → pid/title`） | 判定“是否在跑”以 pid 为准（`process.kill(pid,0)`），不依赖窗口标题 |
| `focus-window.ps1 -AdoptPid/-AdoptTitle` | 老窗口：`AttachConsole(pid)` + `SetConsoleTitleW(规范标题)` 把标题改回来 → 再按标题聚焦 |
| `{alreadyOpen:true, focused:false}` | 进程在但窗口定位不到时兜底：**绝不再拉第二个 pi**，只提示手动切过去 |

pid 来源：`Get-CimInstance Win32_Process`（1.4s，只在启动 / 拉起后 / 每 120s 跑，不进双击热路径；`POST /api/terms/scan` 可强制）。
`focus-window.ps1` 必须 UTF-8 **with BOM**（否则 PowerShell 5.1 按 ANSI 读、中文注释乱码 → ParseError，adopt 静默失败）。

---

## R26 · 空节点与连接编辑（标题/标签按标签系统口径自动更新）

> 逻辑视图里，扩充操作指令，允许创建无任何连接的空节点，允许修改节点与节点之间的连接方式，比如，我想创建个“修改指令”的空节点（有标题），然后可以取消连接操作，同时我还可以再连接操作，把两个节点的父类节点改为这个空节点，把这个空节点作为莫个节点的子类。同时按照标签系统 session-tagger 系统和相关节点标题和标签更新的已经实现的功能设计，自动更新标题与标签。

**约定**

| 场景 | 期望 |
|---|---|
| ＋ 空节点 | 弹窗：标题 / 标签 / 备注 / 父节点（可留空）。留空 = **一根线也没有的独立空节点** |
| 空节点是什么 | `kind:"note"`：没有 pi 会话、没有任务卡、不占并发槽位、不产生结果卡 |
| 改连接（三种等价入口） | ① 右栏「父节点」下拉 + 应用（选「无」= 断开）；② 子节点行尾 ✕ 断开该边；③ 拖右侧圆点到目标方块（目标改父为它）。全部禁止环，只改 `edges` |
| 空节点的标题 | 手填优先；有自己的会话时走 tasktitle（原标题 + 标签日志）；没会话时 = 子节点标题概括 → 备注首行 → 空 |
| 空节点的标签 | 子节点标签并集 + **它自己会话的标签日志** + 命中提权 + 手填标签（与根节点同一套，概率并集、0 token） |
| 双击空节点 | **和双击根节点完全同一条路**（/api/graph/root + nodeId）：写 sessionId、pi 用 --session-id 起空对话；kind 保持 note；再双击只聚焦 |
| 删除空节点 | 只删卡片：`trashed=0`，子节点保留并改挂到它的父节点下 |
| 独立空节点 | 是合法根：挂在它下面的会话**不会**被结构自愈拉回 hub |

**落地**

- `session-graph/src/store.mjs`：`addNoteNode()`、`allChildren()`；`repairGraph()` 增加空节点规范化（清 sessionId/file、补坐标），环自愈改成「从所有无父根出发算可达性」
- `viewer.mjs`：`enrichGraph()` 增加空节点段（标题推导 + 标签汇总）；`POST /api/graph/node` 新增 `action:"add-note"`，`action:"update"` 支持 `tags`（空节点手填标签）
- `graph.html`：顶栏「＋ 空节点」+ `#noteModal`；`connectBlockHtml()`（父节点下拉 / 子节点 ✕）；空节点 inspector（标题/标签/备注/连接/删除）；空节点卡片样式（虚线 + 角标「空」）

**验收**

| 命令 | 结果 |
|---|---|
| `node test/note-node.mjs` | 24 项：独立空节点 0 条边、改父替换旧边、断开、防环 400、派生标题随子节点出现/消失、备注命中标签提权、删空节点不动会话 ✅ |
| `node test/ui-note-node.mjs` | 20 项：UI 建独立空节点、下拉改父、拖圆点改父、✕ 断开、双击不拉 pi、删卡不动文件 ✅ |
