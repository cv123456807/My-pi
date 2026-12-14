# 实现日志 · 会话查看器 / 逻辑视图

> 只写真实发生过的事：现象、定位证据、改动、验证、清理。

---

## 2026-12-14 · 卡片=逻辑视图根节点；双击只开根节点图；Pi.lnk 开前端

### 需求（用户原话）

| # | 原话 |
|---|---|
| 1 | 「修改：pi前端历史会话列表展示的是逻辑视图的根节点pi」 |
| 2 | 「卡片=图根节点，我的意思是前端就展示逻辑视图的根节点内容」 |
| 3 | 「双击前端pi卡片不再是直接打开卡片pi会话，而是打开对应根节点的逻辑视图」 |
| 4 | 「桌面的 D:\桌面\Pi.lnk 打开的是pi前端而不是pi会话」 |

### 改动前的实测（先看真实数据，不猜）

| 检查 | 结果 |
|---|---|
| `/api/sessions` | 43 条，5 条标记 `child` 被隐藏；卡片标题全是会话首条消息原文 |
| `graphs.json` | 13 张图，5 张有真实根会话；8 张是隔离测试残留（`rootSessionId` 无文件） |
| 卡片 vs 图根节点 | `gf747` 根节点任务标题「实现Git提交校验与自动更新日志」，卡片却是「接下来我要对一个较大的项目…」 |
| 锚点会话为空 | `g825d` 的根会话 `01a270ae` 在列表显示「(空会话)」，但它有 2 个子 pi |
| 双击卡片 | 原逻辑：`openGraph(file)` + `launch("resume")`，会真的拉起一个 pi 会话 |
| `Pi.lnk` | `wt.exe -d D:\Desktop\pi powershell -NoLogo -NoExit -Command pi` → 开的是 pi 会话 |

### 改动

| 文件 | 改动 |
|---|---|
| `tasktitle.mjs` | 新增 `taskTitlePeek()`：只读缓存版（命中 `titles.json` 缓存 / 手动标题才用，否则走同一套本地规则），**不触发模型** |
| `viewer.mjs` | 新增 `rootCards()`（会话 → 所属图根节点，含标题/标签/摘要/子会话统计/rootFile；`graphs.json` mtime + 4 秒 TTL 缓存），`scan()` 给每条会话附 `graph` / `graphRoot` |
| `index.html` | 卡片标题/标签/摘要改读 `graph.*`，加 `Σ<n>` 角标；新增 `openRootGraph()`，双击 / `⋮` / 顶栏「逻辑视图」都走根节点；双击分支删掉 `launch()`；右侧顶栏标题也用根节点任务标题 |
| `pi-front.mjs` | 新增启动器：服务没在跑就拉起（无窗口）→ 历史视图已开则聚焦 → 没开则抢租约用 `--app` 开窗；失败写 `~/.pi/agent/session-viewer-front.log` |
| `pi-front.vbs` | 新增：`wscript` 无窗口调用 `node pi-front.mjs`（避免黑框闪一下） |
| `D:\桌面\Pi.lnk` | 目标改为 `wscript.exe "D:\Desktop\pi\tools\session-viewer\pi-front.vbs"`，工作目录 `tools\session-viewer` |
| `test/ui-card-dblclick.mjs` | 新增 UI 回归：真浏览器驱动双击，断言卡片=根节点、只开根节点图、0 次 `/api/open` |

### 验证

| 验证 | 方法 | 结果 |
|---|---|---|
| 卡片内容 | `GET /api/sessions`（隔离图目录，port 7799） | `01a27105` → 标题「让 pi 会话列表展示逻辑根节点」、tags 4 个、`Σ0`；`01a27093` → 「实现Git提交校验与自动更新日志」，不再是首条消息原文 ✅ |
| 子会话映射 | 同上 | `01a270c3`（child）→ `rootFile` 指向 `g825d` 的锚点会话，双击会开父图 ✅ |
| 双击行为 | `node test/ui-card-dblclick.mjs 7799` | 卡片标题/标签/角标 = 根节点；`window.open` 仅 `/graph#s=<rootFile>`；`/api/open` 0 次 ✅ |
| 启动器聚焦路径 | 假服务（7813）记录请求 | `GET /api/ping → GET /api/viewer/window → POST /api/viewer/show`，没有抢租约/开新窗 ✅ |
| 桌面快捷方式 | `wscript ...\pi-front.vbs` → 日志 | `ok: focus`（无黑框，未新开窗）✅ |
| 语法 | `node --check` × 3 + `index.html`/`graph.html` 内联脚本 `new Function` | 通过 ✅ |

### 风险 / 回滚

- 风险 1：卡片标题现在来自 `tasktitle` 本地规则/缓存，标签更新后最迟 4 秒才上卡；「没图的旧会话」仍是原来样式（这是有意保留）
- 风险 2：双击不再顺带拉起 pi 会话（这是需求本身）；要开会话用右侧按钮 / 逻辑视图双击方块
- 风险 3：`Pi.lnk` 依赖 `%ProgramFiles%\nodejs\node.exe`（找不到时退回 PATH 里的 `node`）；失败只写日志不弹窗
- 回滚：`git checkout -- session-viewer/viewer.mjs session-viewer/index.html session-viewer/tasktitle.mjs`，删除 `pi-front.mjs`/`pi-front.vbs`，并把 `Pi.lnk` 目标改回 `wt.exe -d D:\Desktop\pi powershell -NoLogo -NoExit -Command pi`

### 清理

- 隔离实例（port 7799 / 7811）与临时图目录 `pi-test/front-iso` 已删除，真实 `graphs.json` 未被写

---

## 2026-12-14 · 根节点必须 resume 会话 a（不允许「新对话」）

### 需求（用户澄清）

| # | 用户原话 |
|---|---|
| 1 | 「逻辑视图的根节点一开始是空的，但是标签和标题是直接继承我们一开始创建的pi会话a的，可是会话是不继承的，也就是说双击根节点是新对话，而实际上是打开会话a」 |

### 定位（先查真实数据，不猜）

| 检查 | 结果 |
|---|---|
| 当前图 `gf747c1e9361f` 的 Σ | `sessionId=null / file=null`，`title` 是会话 a 的标题、`tags` 是聚合 → 确实「只继承标题标签，不继承会话」 |
| 双击 Σ（CDP 真事件 + 拦截 `/api/open`） | 已经能 resume 会话 a（`mode=resume`、`file` = a 的 JSONL） |
| `POST /api/graph/spawn` 传 `nodeId=hub` | **事故：返回 ok，给 Σ 生成了全新 session-id 并入队** —— 这就是「新对话」的真实入口 |
| `/api/graph/spawn` 传 root、`startNode()` | 空 `file` 的锚点同样会 `uuidv7()` 新开一个会话 |

### 改动

| 文件 | 改动 |
|---|---|
| `graph.html` | 新增 `resolveRootNode()`（`hub.rootNodeId` → `role=root` → 图记录 `rootSessionId/rootFile` 三级兜底）+ `openRootSession()`；双击 Σ、面板「打开主会话」都走它，只调 `openSession`（resume）；主会话不再显示「重新启动」；无 file/sessionId 时 toast 写明「不会新开对话」 |
| `viewer.mjs` | `/api/graph/spawn` 与 `startNode()` 对 `kind=hub` / `role=root` 返回 `400 root-is-anchor`；`enrichGraph()` 的 Σ 补 `rootFile`（节点数据被改坏也能 resume 回 a） |
| `docs/REQUIREMENTS.md` | 新增 R14：Σ / 主会话 / 子会话三类节点「能不能新开会话」的硬约定 |

### 验证

| 验证 | 方法 | 结果 |
|---|---|---|
| 双击 Σ | `node test/ui-dblclick.mjs 7788 "" hub` | 1 次 `/api/open`，`mode=resume`，`file` 为会话 a 的 JSONL ✅ |
| 双击方块 | `node test/ui-dblclick.mjs 7788 "" dbl` | 同上，全程没有 `/api/graph/spawn` ✅ |
| 锚点拦新开 | `POST /api/graph/spawn`（hub / root）、`/api/graph/run` start | 三者都 `400 root-is-anchor`，`graphs.json` 节点数、边、hub 字段零变化 ✅ |
| 语法 | `node --check viewer.mjs` + 内联脚本 `new Function` | 通过 ✅ |

### 清理

- 事故产生的假状态已回滚：Σ 上的 `sessionId/queuedAt/status` 等 spawn 字段已删除、`index.json` 里 `01a27105-…` 的 child 记录已删、`briefs/gf747c1e9361f/hub.md` 已删；确认没有真实 pi 被拉起（`01a27105` 落盘数 0）
- 7788 服务已重启（最新代码在跑），逻辑视图窗口刷新即生效

### 风险 / 回滚

- 风险：Σ / 主会话从此不能通过 UI「重新启动」，只能 resume（这是需求本身）；子会话不受影响
- 回滚：`git checkout -- session-viewer/viewer.mjs session-viewer/graph.html session-viewer/docs/REQUIREMENTS.md`，然后重启 7788 进程

---

## 2026-12-14 · 方块标题 = 标签日志 + 原标题；同一会话只开一张图

### 需求

| # | 用户原话 |
|---|---|
| 1 | 「我的任务卡的标题是根据自己的标签日志以及原标题来总结得出的本任务卡的核心任务是什么」 |
| 2 | 「标签日志是调用我的标签系统 session-tagger 来实现总结的」 |
| 3 | 「一个历史会话 pi 的逻辑视图不重复打开」/「多次点击一个历史会话打开同一个逻辑视图」 |

### 改动

| 文件 | 改动 |
|---|---|
| `tasktitle.mjs`（新） | 标题合成：标签日志（tags/brief/summary/history）+ 原标题 → 一句核心任务。手填标题覆盖当前高权重标签时 0 token 直接用；出现明显不同的高权重标签才调 deepseek-flash 重组；失败走本地兜底（brief 主句 → 前两标签 → summary）。按 `标签版本 + 标签快照 + 原标题` 缓存到 `session-graph/titles.json`，同一版本不重复调模型 |
| `viewer.mjs` | `tagsOf()` 额外带 `history`；`enrichGraph()` 用合成标题，并回传 `originTitle / titleSource / titlePending`；标题后台生成完广播 SSE；`graphForFile()` 命中已有图时复用并补齐缺失的 file/rootFile，绝不新建第二张；手动改标题走 `markTaskTitleManual()`（立刻生效，旧标签不覆盖） |
| `graph.html` | 方块 hover 显示原标题/任务卡；详情面板新增「标题」输入框 + 保存、显示标题来源；`api()` 带 payload，挂载会话遇到 409（已在别张图）自动切到那张图，不新建方块 |
| `index.html` | `openGraph()` 按会话文件做连点去抖：同一会话 900ms 内多次点击只算一次，点别的会话照常切换 |
| `test/tasktitle.test.mjs`（新） | 12 条回归：覆盖判断、显著差异门槛、噪声不触发、本地兜底、同版本不重复调模型、失败不重试、手填优先与新版本才重组 |

### 验证

| 验证 | 方法 | 结果 |
|---|---|---|
| 标题合成 | 起隔离实例 `PORT=7799`，打开已有图 | 主会话标题从首条消息变成 `实现pi前端多子pi并行协同`（llm，$0.00014 / 403→13 tokens），图名同步升级 ✅ |
| 手填优先 | POST `/api/graph/node action=update title=…` | 立刻生效，`source=manual`、`pending=false`，旧标签不覆盖 ✅ |
| 同一会话不重复建图 | 并发两次 `/api/graph?file=<root>` | 两次都返回同一 `graphId`，图数量不变（11）✅ |
| 跨图挂载 | 把 A 图会话挂到 B 图 | 返回 409 + `graphId`，前端提示并切到 A 图 ✅ |
| 单测 | `node --test test/tasktitle.test.mjs` | 12/12 通过 ✅ |

### 清理

- 测试期间改过的真实节点标题已还原为标签系统给的原标题；删除测试生成的 `titles.json` 条目；
- 停掉 7799 冒烟实例，未动用户正在用的 7788 服务（需重启一次才加载新代码）。

### 风险 / 回滚

- 风险：标签版本频繁变化时，每个版本最多 1 次标题调用（deepseek-flash，约 $0.0002）；不主动改标签就没有新调用。
- 回滚：`git checkout -- session-viewer/viewer.mjs session-viewer/graph.html session-viewer/index.html`，删除 `tasktitle.mjs` 与 `test/tasktitle.test.mjs`；`titles.json` 可整文件删除，不影响标签与会话。

## 2026-12-14 · 逻辑视图「双击打开 pi」失效（v0.4.0）

### 现象

| # | 用户可见现象 |
|---|---|
| 1 | 逻辑视图里双击方块（Σ / 主会话 / 子会话）**没有任何反应**，也不会弹出终端 |
| 2 | 从「＋」新建的子会话状态停在 `failed`，原因 `拉起后没等到会话文件：终端可能没启动，或 pi 启动失败` |

### 定位（先复现，不猜）

用 CDP 驱动真 Edge 打开 `/graph`，在 `document` 上挂捕获阶段事件探针，再派发真实鼠标事件（`Input.dispatchMouseEvent`）：

```
pointerdown -> span.tag
pointerup   -> canvas        ← 被 setPointerCapture 重定向
click       -> canvas #1
click       -> canvas #2
dblclick    -> canvas #2     ← 委托在 #nodes 的 dblclick 永远收不到
```

两条独立根因：

| # | 根因 | 影响 |
|---|---|---|
| 1 | `canvas.pointerdown` 里对节点**立刻** `setPointerCapture`，后续 `click` / `dblclick` 的目标被改成 `canvas` | `#nodes` 上的 `dblclick` 委托不触发；`canvas` 上的 `dblclick`（本是空白双击 `fit`）看到 `target=canvas`，双击节点反而触发「适应窗口」 |
| 2 | 打开终端时把整条命令拼成一个字符串交给 `wt → cmd /k "<整条命令>"`；node 给内嵌引号加 `\"` 转义，**cmd.exe 不认 `\"`** | 参数被拆坏 → pi 起不来（子 pi 的 `failed` 同源）；`spawnDetached` 当时只看 `spawn` 事件，照样返回成功，用户点完什么都没发生 |

补充：`spawnDetached` 只看 `spawn`，所以 `wt` 立刻非 0 退出也算成功，错误被吞掉。

### 改动

| 文件 | 改动 |
|---|---|
| `graph.html` | 双击改成**手动判定**（`pointerdown` 记录 `{id, at}`，400ms 内同 id 且未拖动 → `openNode`）；`setPointerCapture` 延迟到真正拖动首次超过 4px；`hub` → 打开 `rootNodeId` 主会话；`openSession(n, mode)` 支持 `file` 缺失时用 `sessionId`；`state.opening` 防连点重复拉起 |
| `viewer.mjs` | `newTerminal(dir, exe, args)` 改成 **argv 分参数传递**（node 只给带空格的单个参数加引号，cmd 能正确解析）；`spawnDetached` 改看**退出码**（立刻非 0 退出 = 失败）；`PI_BIN` 启动时解析成**绝对路径**（`where pi` → 优先 `.exe/.cmd`），`PI_READY` 预检；`/api/open` 支持 `sessionId` 兜底定位 + 返回真实错误文本；`/api/ping` 带 `pi`/`piReady`，版本 4 → 5 |
| `spawnCommand` → `spawnArgs` | 子 pi 启动同样走 argv，不再拼命令字符串 |

### 验证（每条都有证据）

| 验证 | 方法 | 结果 |
|---|---|---|
| 双击主会话方块 | CDP 真 Edge 派发 press/release ×2（clickCount 1→2） | `POST /api/open {file, mode:"resume"}` 被调用，toast 显示会话标题 |
| 双击 Σ 汇总方块 | 同上，目标 `.node.hub` | 打开 `rootNodeId` 对应主会话 ✅ |
| 拖拽不误触发 | 先拖 30px 再双击 | 拖动只移动节点，仅双击那一次触发 `/api/open`（1 次） |
| 事件落点 | 捕获阶段探针 | `pointerup/click/dblclick -> span.tag`（不再是 canvas） |
| argv 传参 | `PI_VIEWER_PI=fakepi.cmd` 记录 `%*` | `--session C:\...\jsonl`、`--session-id <sid> "Read the task card at C:/... first. ..."` 原样到达，cwd 正确 |
| 子 pi 拉起链路 | `POST /api/graph/spawn` + fakepi | `ok:true`，参数与任务卡路径完整（修前该分支抛 `cmdline is not defined`，已修） |
| 真 pi 端到端 | 对真实会话文件 `POST /api/open` | 新终端里出现 `node pi-launcher.js --session <file>` 进程，链路通 |
| 回归 | `node --test "tools/session-graph/test/*.test.mjs"` | 12 项全绿 |

### 测试污染与回滚（已做）

- 真 pi 端到端测试会给被打开的旧会话追加一条 resume 记录 → 测完用备份把 `2026-12-13T18-33-20-925Z_01a270ae....jsonl` 还原，md5 回到 `46a24b4f22fdaf1d9270e8478c20034f`；测试拉起的 pi 进程按命令行匹配后 `Stop-Process` 清理。
- `/api/graph/spawn` 测试会写 `graphs.json` / `index.json` / `briefs/*.md` → 跑前备份、跑后还原（md5 一致）并删除临时任务卡。
- 服务需重启才加载新代码：`/api/ping` 的 `version` 从 4 → 5 可直接判断是否已更新。

---

## 2026-12-14 · 窗口起来了但「看不见 pi」（v0.4.2）

### 现象

v0.4.1 之后仍然打不开：

| # | 用户可见现象 |
|---|---|
| 1 | 历史页点「＋ 新建会话」：按钮短暂变成「已在新窗口打开」，但屏幕上看不到任何新窗口 |
| 2 | 逻辑视图双击方块 / 点「重新启动」：toast 报成功，同样看不到 pi |

### 定位（对照实验，不猜）

用 `user32.EnumWindows` 枚举 `CASCADIA_HOSTING_WINDOW_CLASS` 顶层窗口，读 `IsWindowVisible`：

- 机器上已积累 **43 个 `Vis=False` 的 Windows Terminal 窗口**，每个里面都有完整的 `cmd /k pi.cmd …` → `node pi-launcher.js` → `cli.js` 进程链；
- 也就是说：**pi 确实起来了，只是窗口被隐藏创建**；`/api/ping`、`spawnDetached` 退出码、会话文件全部正常，所以一路「假成功」。

逐项对照（同一台机器、同一个 `wt.exe`）：

| 方式 | 结果 |
|---|---|
| `spawn("wt.exe", …, { stdio:"ignore" })` | 窗口 `Vis=True` ✅ |
| `spawn("wt.exe", …, { detached:true, stdio:"ignore" })` | 窗口 `Vis=True` ✅ |
| `spawn("wt.exe", …, { detached:true, stdio:"ignore", windowsHide:true })` | 窗口 `Vis=False` ❌ |

根因：`windowsHide: true` 会让 node 给 `CreateProcess` 带上 `CREATE_NO_WINDOW`，`wt.exe`（Store 应用执行别名）转发这个标志给新窗口，于是窗口以隐藏状态创建。`detached` 本身无影响。

### 改动

| 文件 | 改动 |
|---|---|
| `viewer.mjs` | `spawnDetached()` 去掉 `windowsHide: true`（保留 `detached`），并加注释说明原因；`wt → cmd` 的 argv 传递方式不变 |

### 验证

| 验证 | 方法 | 结果 |
|---|---|---|
| `/api/open`（resume） | 重启服务后 POST 真实会话文件 | 新窗口 `Vis=True`，`cli.js --session <file>` 在跑 ✅ |
| `/api/new`（新会话） | POST `{"cwd":"D:/Desktop/pi"}` | 新窗口 `Vis=True`，`cli.js`（无参）在跑 ✅ |
| 子 pi / 重新启动 | 与上面同一函数 `newTerminal()` → `spawnDetached()` | 同一代码路径，已随上面两条验证 ✅ |
| 服务是否更新 | `/api/ping` | `version:5`、`piReady:true` ✅ |

### 清理

- 停掉为测试拉起的重复 pi（同一会话被打开多次的）、结束对应空白 shell，只保留用户正在用的会话窗口；
- `WM_CLOSE` 关掉 43 个隐藏窗口 + 3 个测试残留的空 `cmd` 窗口；
- 清理脚本：`pi-test/cleanup2.ps1`、`pi-test/close-hidden.ps1`（工作区，不进 tools 仓库）。

## 2026-12-14 · 双击历史卡片打不开对应逻辑视图（v0.6.2）

### 现象

| # | 用户可见现象 |
|---|---|
| 1 | 双击左侧历史卡片，逻辑视图窗口没有任何变化（仍停在上一张图） |
| 2 | 逻辑视图窗口没开时，双击也不弹窗；偶尔只看到右侧预览又刷新了一次 |

### 复现（先复现，不猜）

新写 `test/ui-card-graph.mjs`：真 Edge（headless）+ 两个真页面（历史页 / 逻辑视图页），真实指针事件，两次点击间隔 350ms。

```
RESULT gap=350
  child 卡：expectId=g3fb35eca88a2  gotId=g8d11c491ba8d  ❌（停在“另一张图”上，没切）
  root  卡：expectId=g54bfa8095e93  gotId=g54bfa8095e93  ✅
```

同时抓到 `#ttl` 变成了会话标题、`window.open` 一次都没被调用 → 两次点击都被当成**单击预览**。

### 定位

| # | 根因 | 证据 |
|---|---|---|
| 1 | 双击判定窗口 240ms < 人手双击间隔 | 第一击后 240ms 定时器已执行（清空 `pendingFile`），第二击在 350ms 落地时 `clickTimer && pendingFile === file` 为 false → 重新开始一轮单击 |
| 2 | 单子节点卡按 file 拼 `/graph#s=` | 合成卡 `file = "graph:<id>"`（会话文件已移走）→ `/graph#s=graph%3Axxx` → `safePath` 400，图打不开 |

顺带发现测试侧的假阴性来源：`index.html` 的 `async function open()` 是全局声明，已经占住了 `window.open`；回归脚本里 `window.open = …` 拦截弹窗会把页面的 `open()` 一起替换掉。三个 UI 脚本均已改掉。

**后续修（同一根因的产品 bug）**：这个占用同时让「逻辑视图窗口没开着 → 双击卡片」开不出窗口（`popGraph()` 的 `window.open` 实际跑了预览函数，右侧显示「读取失败」）。现已把页面函数改名 `openChat()`，`window.open` 恢复原生；`ui-card-dblclick.mjs` 冷启动改从 `/json/list` 取弹窗地址后重新通过。

### 改动

| 文件 | 改动 |
|---|---|
| `index.html` | 双击判定 = 同 file 且间隔 ≤ 500ms（`DBL_MS`），单击预览仍是 240ms 后才出（`SINGLE_MS`）；`openRootGraph()` 优先 `graph.graphId` → `openGraphById` → `/graph#g=<id>`，file 只做兜底；新增原生 `dblclick` 快路径（900ms 同目标去重） |
| `test/ui-card-graph.mjs` | 新增端到端回归（真 SSE + 真切换） |
| `test/ui-card-dblclick.mjs` | 间隔 60→300ms、期望目标改 graphId、弹窗改用 CDP `targetCreated` 统计 |

### 验证

| 命令 | 结果 |
|---|---|
| `node test/ui-card-graph.mjs 7788 350` | child / root 卡都切到对应图，`/api/open` = 0 ✅ |
| `node test/ui-card-graph.mjs 7788 450` | 同上 ✅ |
| `node test/ui-card-dblclick.mjs 7788` | `show=[{id:g3fb35eca88a2}]`、`/api/open` = 0 ✅ |
| `node test/ui-dblclick.mjs 7788 "" dbl` | 逻辑视图双击方块仍触发 `/api/open` ✅ |
| `node --test session-viewer/test/tasktitle.test.mjs session-graph/test/*.test.mjs` | 29/29 ✅ |

### 风险 / 回滚

- 风险：双击上限 500ms 后，用户在 500ms 内连点同一张卡都会被判为双击（会顺手开图，不会开 pi）；`⋮` / 删除 / 重要性按钮已排除在双击逻辑外。
- 回滚：`git checkout -- session-viewer/index.html` 即可恢复旧的 240ms 判定（图仍能开，但慢双击仍会失效）。

## 2026-12-14 · 窗口激活：被遮挡 / 最小化 → 完全显示（v0.6.3）

### 需求

双击卡片后逻辑视图要从「被遮挡」变「完全显示」；同一套逻辑复用到「创建 pi 会话」「双击打开 pi 会话」。

### 为什么页面里的 `window.focus()` 不够

| 现象 | 原因 |
|---|---|
| 切图后逻辑视图窗口没反应（仍被遮住/最小化） | `window.focus()` 是页面级操作；这次触发来自服务端 SSE，不是用户手势，且是跨窗口，浏览器直接丢弃 |
| 拉起的新终端缩在浏览器后面 | 新窗口是别的进程（Windows Terminal）的，浏览器/服务端都没有把「别人」的窗口提到前台的能力 |

### 做法

| 文件 | 内容 |
|---|---|
| `focus-window.ps1`（新） | 枚举可见顶层窗口 → 标题/进程名匹配 → `ShowWindowAsync(SW_RESTORE)` → `SetWindowPos(HWND_TOP)+BringWindowToTop` → `SetForegroundWindow`；失败时 `AttachThreadInput`+注入一次 ALT 解锁后重试；输出单行 JSON |
| `focus-window.mjs`（新） | `activateWindow({title, processNames, waitMs})`：spawn 隐藏 powershell、解析 JSON、900ms 同目标去重、永不 reject；`PI_FOCUS_LOG=1` 写 `~/.pi/agent/session-viewer-focus.log` |
| `viewer.mjs` | `newTerminal(..., {title})` 给窗口起名；`focusTerminal()` 拉起后激活；`/api/graph/show`、`/api/viewer/show` 收到 `focus:true` 时激活对应视图窗口；`/api/new`、`/api/open`、`/api/graph/root` 拉起后激活终端 |
| `index.html` / `graph.html` / `pi-front.mjs` | 用户手势触发的 `show` 请求带上 `focus:true` |
| `~/.pi/agent/extensions/session-viewer.ts` | `/viewer`、`/graph` 命令带 `focus:true`；session_start 自动 `show` **不带**（避免盖掉刚拉起的 pi 终端） |

### 踩坑（都是实测出来的）

| # | 现象 | 原因 / 处理 |
|---|---|---|
| 1 | 脚本报 `ok:false`，随后兜底把**别的**终端窗口（用户正在用的 pi）拉到前台 | `SetForegroundWindow` 返回成功时 `GetForegroundWindow()` 仍是旧窗口（异步切换）→ 改成轮询 ≤400ms 再判定；多扇同标题窗口优先“未最小化”的 |
| 2 | `GetForegroundWindow()` 偶发返回 0，`GetWindowThreadProcessId` 直接抛异常 → `Activate` 整体失败 | 前台为空时跳过 `AttachThreadInput`，直接走 ALT 解锁后重试 |
| 3 | 用 bash 的 `powershell -Command "...\$pid..."` 调试时满屏报错 | `$pid` 是 PowerShell 只读自动变量；改名为 `$procId` |
| 4 | 想用 `-ProcessName a,b` 传多个进程名 | `-File` 调用不会按逗号拆数组 → 改成字符串 + 脚本内 `-split ','` |
| 5 | 测量“是否到前台”时总是别的窗口 | 用户正在用微信/终端：前台本来就是别人的。判定以脚本内日志（`foreground` 字段）与 `iconic` 状态为准 |

### 验证（真实窗口，非 mock）

| 验证 | 步骤 | 结果 |
|---|---|---|
| 辅助脚本 | `node test/focus-window.mjs`：`wt --title` 探测窗口 → 最小化 → `activateWindow()` | `iconic=True → False`，`ok:true`；不存在标题 → `not-found` ✅ |
| 双击卡片 → 逻辑视图 | 真实逻辑视图窗口先最小化，再跑 `node test/ui-card-graph.mjs 7788 350` | 窗口 `iconic=False`、`isForeground=True`，同时切到对应图；`/api/open` 0 次 ✅ |
| 逻辑视图「历史」/ Pi.lnk | `POST /api/viewer/show {focus:true}` | 历史窗口升到前台 ✅ |
| 创建 pi 会话 | 隔离实例（`PI_VIEWER_PI=cmd.exe`）`POST /api/new` | 窗口 `pi · 新会话 - …cmd.exe`，日志 `foreground:true, how:attach-alt` ✅ |
| 双击打开 pi 会话 | 同上 `POST /api/open {file}` | 窗口 `pi · 会话 01a2ffff - …`，日志 `foreground:true` ✅ |
| 不打扰 | `POST /api/viewer/show {}`（无 `focus`） | 不发激活请求（扩展 pi 启动自动调用时不会抢前台）✅ |
| 回归 | `node --test session-viewer/test/tasktitle.test.mjs session-graph/test/*.test.mjs` | 29/29 ✅ |

### 风险 / 回滚

- 风险：抢前台会**真的**把焦点从你正在用的窗口拿走（这正是需求）；ALT 注入是瞬时按下+抬起，不会在目标窗口留下菜单状态。
- 标题匹配依赖窗口标题：`wt` 不可用退回 `cmd start "标题"`，中文在非中文代码页可能被替换 → 此时自动退回“最新终端窗口”，只影响精度不影响功能。
- 回滚：删掉 `focus-window.ps1`/`focus-window.mjs` 并 `git checkout -- viewer.mjs index.html graph.html pi-front.mjs`；缺脚本时 `activateWindow` 直接返回 `{ok:false, reason:"no-script"}`，其余功能不受影响。

### 补充：子 pi 也走同一套（2026-12-14）

逻辑视图「＋ 新建子会话」也是「创建 pi 会话」，同样要窗口到前台：

- `startNode(graphId, nodeId, { focus })` 新增 `focus`：拉起成功且 `focus` 才 `focusTerminal()`；
- `/api/graph/spawn` 把新建的 nodeId 传给 `drainQueue({ focusNodeId })`，只有**刚点出来的那一个**激活；
- 排队节点点「立即启动」（`/api/graph/run`）→ `focus: true`；
- 定时任务/队列自动放行（`maintainGraph` 等）→ 不激活，避免一次放行几扇窗乱闪。
