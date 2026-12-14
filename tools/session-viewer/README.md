# pi 会话查看器

只读浏览 `~/.pi/agent/sessions/` 的历史会话，并能直接在这个页面里**打开 / 新建 / 删除** pi 会话。
浏览不花任何 token；只有你点「在 pi 中打开」才会真正启动 pi。

## 启动

```bash
cd D:/Desktop/pi/tools/session-viewer
node viewer.mjs
```

浏览器打开 http://127.0.0.1:7788 （改端口：`PORT=8899 node viewer.mjs`）

正常使用时**不需要手动启动**：pi 的扩展 `~/.pi/agent/extensions/session-viewer.ts` 会在你启动 pi 时自动把它拉起来，
并用 Edge/Chrome 的 `--app` 把**这个历史页也开成独立视图窗口**（无地址栏 / 无标签页，和逻辑视图同一套窗口机制）：

| 情况 | 行为 |
|---|---|
| 历史视图窗口没开 | 开一个新的 `--app` 窗口（`?win=1`） |
| 历史视图已开 | 点 `历史` / `/viewer` 只切换会话并聚焦，**不重复开窗** |
| 想退回普通标签页 | `PI_VIEWER_WINDOW=0` |

手动 `node viewer.mjs` 后用浏览器访问也是同样的页面，只是带标签栏。

### 桌面快捷方式 `D:\桌面\Pi.lnk`

快捷方式现在**只打开 pi 前端**（历史会话独立视图窗口），不再启动 pi 会话：

```
wscript.exe "D:\Desktop\pi\tools\session-viewer\pi-front.vbs"
  -> node pi-front.mjs   服务没在跑就后台拉起 viewer.mjs（无窗口）
  -> 历史视图已开 -> /api/viewer/show 聚焦（不重复开窗）
  -> 没开         -> 抢开窗租约 + Edge/Chrome --app 开窗
```

要开 pi 会话：前端左上「＋ 新建会话」，或终端里直接 `pi`。重复点快捷方式不会多开窗口/服务；
启动失败写日志 `~/.pi/agent/session-viewer-front.log`（不弹黑框）。

## 左侧列表的交互

| 操作 | 效果 |
|---|---|
| **单击** | 右侧预览该会话 |
| **双击** | 打开卡片目标所属逻辑视图（已开则切图聚焦）：单子节点 → 会话 a 的图；多子节点 → 根节点的图。**不再直接拉起 pi** |
| **左滑**（鼠标拖拽也行） | 露出红色「删除」键，点一次需再点一次确认（3 秒内） |
| **＋ 新建会话** | 在新窗口里启动一个全新的 `pi`，工作目录取当前预览会话的目录；逻辑视图自动等待挂载 |
| **时间 / 分组** | 搜索栏下的两个 tab，默认时间，选择记忆在 localStorage |
| 搜索框 | 按**标签相似度**排序（后端 /api/search），不是子串匹配；子会话不参与 |
| **右下 ⋮** | 下拉菜单：在逻辑视图中打开（同样按根节点） / 标签日志 / 更新标签 |
| **显示子会话** | 默认关闭。子 pi 会话不会出现在历史列表 / 大组 / 搜索里 |

想真正打开某个会话：右侧「在 pi 中打开」/「打开副本」，或逻辑视图里双击方块。

### 卡片内容 = 卡片目标（两种模式）

| 模式 | 何时 | 卡片内容 |
|---|---|---|
| **单子节点** | 图里只有 1 个根子节点 a | 指向 a：a 的标题/标签/摘要，单击看 a 的历史对话 |
| **根节点** | 图里有 ≥2 个根子节点 | 指向根节点：没有自己的 pi 会话时，标题 = 直接子节点标题概要、标签 = 直接子节点标签并集（0 token）；有了自己的会话后改为「原标题 + 标签日志」/「原标签组 + 标签日志」。详情页历史会话 = 根节点自己的 pi 会话（创建了才显示）+ 所有根子节点标题 |

| 卡片位置 | 数据来源 |
|---|---|
| 标题 | 卡片目标的标题（标签日志 + 原标题 → 核心任务；软上限 16 字，按断点截断） |
| 标签 chips | 空节点（如初始根节点 / 尚未落盘的会话）= 直接子节点标签并集；有会话 = 原标签组 + 自己的标签日志 |
| 摘要行 | 卡片目标的 summary / 模块职责（`负责 …`） |
| 角标 | 单子节点 `Σ1`；多子节点 `根N`，有运行时 `▶n`、排队时 `⏸n` |
| 没有逻辑视图的会话 | 原样回退到会话文件（标题/预览/tags） |

列表阶段 **0 token**：标题只读 `titles.json` 缓存（未命中用同一套本地规则），标签只读 `session-tags/*.json`，
不会因为打开列表触发模型调用。缓存按 `graphs.json` mtime + 4 秒 TTL 失效。

列表项还会显示该会话的标签 chips（取权重最高的 4 个）。

### 重要性（v1.1）

| 操作 | 效果 |
|---|---|
| 标为 **★ 重要** | 从所在大组抽出，单独成卡（金色 ★） |
| 标为 **☆ 次重要** | 未归组的单独成卡；已在大组的保留原位，只显示冷色 ☆ |
| 自动判定 | 仅用于未归组：按 `轮数×3 + 工具调用数` 取前 40%（且 ≥20）升级为「◈ 自动·重要」，其余并入「日常类」 |
| 日常类 | 短会话合集，不显示标签（共同点只是「短」，聚合标签无意义），**固定排在分组列表最下方** |

规则设计与参数说明见 [session-clusterer 设计报告 §9](../session-clusterer/docs/DESIGN.md)。

### 分组视图

- 只显示**大组卡片**：大组标签 chips + 会话数 + 阈值 a
- 卡片右下 `⋮` → 在卡片下方展开组内会话（按时间倒序，紧凑行）
- 卡片本体 → 右侧显示组概览（大组标签、阈值、成员列表）
- 组内会话保留全部功能：单击预览 / 双击打开 pi / 左滑删除 / `⋮` 标签日志
- 相似度未达阈值的会话归入底部「未归组」段

分组逻辑不在本目录，而在 [`../session-clusterer`](../session-clusterer/docs/DESIGN.md)（0 token 本地计算）。

删除是把 JSONL **移动**到 `~/.pi/agent/session-trash/`，不是物理删除，可手动恢复；pi 扫描不到该目录。

## 逻辑视图（多 pi 协同）

打开 pi 会话时默认自动弹出独立的逻辑视图窗口 `http://127.0.0.1:7788/graph#s=<会话文件>`；
如果窗口已经开着，只会**切换/聚焦**，不会重复开第二个。详细设计见 [`../session-graph/README.md`](../session-graph/README.md)。

```
根节点（hub，起初为空，可拥有自己的 pi 会话）
  ├─ 会话 a（第一次创建，与 b/c 同级）
  ├─ 会话 b
  └─ 会话 c
       └─ 子会话 d
```

| 操作 | 效果 |
|---|---|
| 单击方块 | 右侧查看标题/标签/摘要/任务卡/标签日志 |
| 方块标题 | **标签日志 + 原标题**合成一句核心任务；手填标题是基线（保护期 10 分钟），只有当标签日志**方向明显变了**（覆盖率 <0.5 + ≥2 个独立新方向 + 连续 2 版）才自动重组，否则 0 调用 |
| 重复打开 | **一个会话只对应一张图**：多次点击同一历史会话只切换/聚焦现有窗口，不会新建第二张图或第二个方块 |
| 调标题手感 | 详情面板「标题重组参数」折叠块：6 个滑杆（覆盖率下限/新方向权重/新方向个数/连续版本数/标签权重/手改保护期）+ 「强制重组标题」按钮，立即生效并落盘 |
| 改标题 | 详情面板「标题」输入框：手填后立刻生效并**回写到标签日志首行**；保护期内不被自动覆盖，过期后仍需漂移持续 2 版才重组 |
| 双击方块 | 在终端里打开对应 pi 会话；**会话已经开着就只把那个窗口调到最前（完全显示），不会再拉第二个 pi**；双击根节点 = 打开/创建根节点自己的 pi 会话（不与子节点共用）；手动 400ms 判定 |
| 方块右下 `＋` | 新建子 pi：写任务卡 → 用预生成的 session-id 启动 pi |
| 顶栏「**＋ 空节点**」 | 建一个**没有 pi 会话**的空节点（指令 / 分类占位）：标题、标签、备注可填；父节点可留空 = 一根线也不连的独立方块 |
| 空节点的标题 | 手填优先；有自己的会话时走 tasktitle（原标题 + 标签日志）重组；没会话时自动推导（子节点标题概括 → 备注首行 → 空），随子节点变化刷新（0 token） |
| 空节点自己的 pi 会话 | **与根节点同一套**（`POST /api/graph/root {graphId, nodeId}`）：双击（或右栏按钮）→ 节点写 `sessionId`、pi 用 `--session-id` 起一个**空对话**（不读任务卡、不直接开干）；已开就只聚焦；`kind` 保持 `note`（仍是空节点，不占子会话并发槽位） |
| 空节点的标签 | 子节点标签并集 + 它自己会话的标签日志 + 标题/备注命中的标签提权到 1 + 手填标签，概率并集（口径同标签系统与根节点，0 token） |
| 双击空节点 | **打开/创建它自己的 pi 会话**（同双击根节点）：标题/标签之后由「原标题 + 标签日志」与子节点并集自动更新；再双击只聚焦，不重复开 |
| 右侧「连接（父 → 子）」 | **父节点下拉 + 应用** = 改父（选「无」= 断开父链接）；**子节点行尾 ✕** = 断开该条连线（根节点面板的「根子节点」列表也有 ✕）；只改连线，不动任何会话文件；断开后的方块**保持独立**（结构自愈不会挂回根节点） |
| 从右侧圆点拖到另一个方块 | 建立父 → 子关系（拖到已存在的方块上 = 把它的父改成你）；一个子只有一个父，禁止环；空节点同样可用 |
| 拖动方块 / 滚轮 / 空白拖拽 | 移动节点 / 缩放 / 平移，位置自动保存 |
| 「整理」 | 按层级重新排布 |
| 「AI 汇总」 | 可选，手动一次，只发送标题+标签+摘要，约 $0.0002 |
| 「最大并发」 | 根节点面板设置，默认 4；超出的子会话自动排队 |
| 子会话结束 | 自动读取「结果卡」，写回父方块汇总 + 图日志 |
| 右侧「**删除任务卡**」 | 方块 + 它的任务卡文件从图里删掉，**它对应的 pi 会话一起移入回收站**；它的子方块保留，改挂到它的父方块下 |
| 顶栏项目图下拉 → 行尾 **✕** | 删掉该根节点对应的**整个会话组**：图记录 + 任务卡文件 + 组内所有 pi 会话（含根节点自己的会话）移入回收站 |

两种删除都是「移入回收站」而不是物理删除：

- 目标目录 `~/.pi/agent/session-trash/`（`PI_TRASH_DIR` 可覆盖），文件名 `时间戳__会话目录__原文件名.jsonl`；
- 要恢复：把 `.jsonl` 拷回 `sessions/<原目录>/` 即可，pi 立刻能扫到；
- 卡片本身（父/子关系、任务卡 Markdown）不做回收：图记录删了就没有引用它的地方了；
- 组里的 pi 还开着时先关掉再删，否则它可能继续往被移走的文件里写入会话结束消息。

旧入口仍然保留、语义不变：根节点面板的「删除图（保留会话）」只删图记录；子方块面板的「移出图」只把方块移出图、会话文件原地不动。

关键点：

- **空节点的标题/标签来自直接子节点**（0 token）：根节点没有自己的 pi 会话时，标题取子节点标题的公共核心、标签取子节点标签的概率并集；
  一旦创建了自己的 pi 会话，标题改成「原标题 + 标签日志」（`session-tagger`/`tasktitle`），标签改成「原标签组（子节点并集）+ 标签日志」。
- **一个 pi 会话只有一个终端窗口**：双击方块 / ＋ 子会话 / 双击根节点 / 历史列表「在 pi 中打开」全部用同一套窗口标题 `pi · 会话 <sid8>`；
  已开着的就不再拉第二个 pi，只用 `activateWindow` 把原窗口从“被遮挡/最小化”拉到“完全显示”。
  两个 pi 同时写同一个 JSONL 会互相踩，所以这一条不只是体验问题。
- **pi 会把窗口标题抢走**：pi 启动时 `process.title = π`（node 行为），Windows Terminal 跟着把窗口标题改成 `π - <cwd>` ——
  同一个 cwd 下所有 pi 窗口长得一模一样，只按标题根本认不出“这个会话开着了”。所以三件事一起做：

  | 手段 | 作用 |
  |---|---|
  | `wt --suppressApplicationTitle` | 新窗口的标题不会被 pi 抢，`pi · 会话 <sid8>` 一直在 |
  | 终端登记表 `~/.pi/agent/session-viewer-terms.json` | `sid → {pid, title}`；`process.kill(pid,0)` 验活（1ms），双击热路径不调 WMI |
  | `focus-window.ps1 -AdoptPid/-AdoptTitle` | 老窗口：`AttachConsole(pid)` + `SetConsoleTitleW(规范标题)` 把标题**改回来**，再按标题聚焦 |

  登记表的 pid 靠 `Get-CimInstance Win32_Process` 扫出来（1.4s，**只在启动、拉起新会话后、以及每 120s 定时跑**，不在双击热路径上）；
  扫描只认命令行里带 `--session` 且带 `pi-coding-agent`/`pi-launcher` 的进程。
  确实定位不到窗口时（进程还在但标题改不动）返回 `{alreadyOpen:true, focused:false}`：不再开第二个 pi，只提示手动切过去。
- `focus-window.ps1` 必须是 **UTF-8 with BOM**：PowerShell 5.1 对无 BOM 文件按 ANSI 解释，中文注释变乱码后整个脚本 ParseError（`adoptConsoleTitle` 会静默失败）。
- 子会话启动时只收到 **任务卡文件路径**，不复制父会话上下文。
- 子会话记录在 `~/.pi/agent/session-graph/index.json`，历史列表、大组、搜索在读取侧统一过滤。
- 默认新开/恢复 pi 时自动弹逻辑视图；`PI_GRAPH_AUTO=0` 关闭，`/graph` 仍可手动打开。
- 窗口存活由 SSE 连接精确判定，开窗有 6 秒租约：多个 pi 同时启动也只会开一个窗口。
- 双击 / 子 pi 拉起都走 `newTerminal(dir, exe, argv)`：**分开传参数**，不拼命令行字符串（`wt → cmd` 上的引号转义会把参数拆坏）；拉起失败（退出码非 0 / `pi` 不存在）直接报错，不再假成功。
- **不要给拉起终端的 `spawn` 加 `windowsHide: true`**：它会给 `CreateProcess` 带 `CREATE_NO_WINDOW`，`wt.exe` 转发后新窗口是隐藏在跑（进程正常、窗口看不见）。只用 `detached: true`。
- 定位与验证过程见 [`reports/IMPLEMENTATION-LOG.md`](reports/IMPLEMENTATION-LOG.md)。
- 子 pi 自己启动时**不会**弹/抢逻辑视图，父图会通过标签和结果卡自动刷新。
- 运行中的子会话可手动「标记完成」释放槽位；`runTimeoutMin` 默认 120 分钟自动释放僵尸状态。

### 窗口激活：被遮挡 / 最小化 → 完全显示（`focus-window.ps1`）

页面里的 `window.focus()` 是**页面级**的：跨窗口、且由服务端 SSE 触发的（不是用户手势）时会被浏览器丢掉，
OS 窗口还压在其他窗口下面。所以由服务端做 OS 级激活，**同一个函数复用到三个入口**：

| 入口 | 触发 | 目标窗口 |
|---|---|---|
| 双击历史卡片 / ⋮ → 在逻辑视图中打开 / 顶栏按钮 | `POST /api/graph/show` 带 `focus:true` | `pi · 逻辑视图` |
| 逻辑视图「历史」按钮、桌面 `Pi.lnk`、`/viewer` 命令 | `POST /api/viewer/show` 带 `focus:true` | `pi · 会话历史` |
| ＋ 新建会话 / 双击方块打开 pi / 双击根节点 / 打开副本 / 逻辑视图 ＋ 新建子会话（点「立即启动」） | `/api/new`、`/api/open`、`/api/graph/root`、`/api/graph/spawn`、`/api/graph/run` 拉起终端后 | 刚拉起的终端（按 `wt --title` 匹配，对不上就退回“最新终端窗口”） |

激活步骤（`focus-window.ps1`，PowerShell + user32）：

1. 按标题子串匹配可见顶层窗口（同标题多扇时优先“没最小化”的，再取进程启动最新的）；
2. `ShowWindowAsync(SW_RESTORE)` 还原最小化，`SetWindowPos(HWND_TOP)` + `BringWindowToTop` 升 z 序；
3. `SetForegroundWindow`；被前台锁拦住时 `AttachThreadInput` + 注入一次 ALT 解锁后重试（ALT 只按下并立即抬起）。

细节：

- **只有用户点出来的才抢前台**（请求里 `focus:true`）。扩展在 pi 启动时会自动 `show`，那一下**不抢**，否则会把刚拉起的 pi 终端盖掉。
- 前台切换是**异步**的：`SetForegroundWindow` 返回成功时 `GetForegroundWindow()` 还可能报旧窗口，所以脚本轮询 ≤400ms 再判定。
- 同一目标 900ms 内只激活一次（连点双击不叠一堆 powershell）。
- 排队自动放行的子 pi 不抢前台（一次放行几扇窗会乱闪），只有用户点出来的那一扇会激活。
- 失败不影响主流程：窗口已经起来了，只是没抢到焦点；`PI_FOCUS_LOG=1` 可把每次结果写进 `~/.pi/agent/session-viewer-focus.log`。
- 非 Windows 直接返回 `{ok:false, reason:"platform"}`。

回归：`node test/focus-window.mjs`（拉一个带标题的探测终端 → 最小化 → `activateWindow()` → 断言 `iconic=false`，最后自动关窗口）。

### 删除 / 不重复开窗回归

| 脚本 | 覆盖 |
|---|---|
| `node test/delete-trash.mjs` | API 层：删卡片 / 删组（trash:true）/ 删图（保留会话）；会话真的进回收站、子卡片改挂父级、任务卡文件被清 |
| `node test/ui-graph-delete.mjs` | UI 层（headless Edge + CDP）：下拉框 ✕ 删组、右栏「删除任务卡」、删完最后一个组后的空态 |
| `node test/no-duplicate-open.mjs` | 双击不重复开：用「会抢标题的假 pi」真拉窗口 → 再 open 返回 `alreadyOpen`、窗口数仍为 1 → 最小化后能还原；再造一个标题已被抢成 `π - ...` 的老窗口，验证 `AttachConsole` 改回标题并聚焦；顺带校验 `focus-window.ps1` 的 UTF-8 BOM |
| `node test/ui-dblclick.mjs 7788 "" nodup` | UI 层：服务端回 `alreadyOpen:true` 时只提示“已把窗口调到最前”，不再说“已在终端打开 pi” |
| `node test/note-node.mjs` | 空节点与连接编辑（API）：独立空节点无连线 / 改父替换旧边 / 断开 / 防环 / 派生标题与标签 / 删空节点不动会话文件 |
| `node test/ui-note-node.mjs` | 空节点与连接编辑（UI）：＋ 空节点弹窗、父节点下拉应用、拖圆点改父、子节点 ✕ 断开、双击不拉 pi |
| `node test/ui-root-child-row.mjs` | 根节点详情「历史会话」子行：单击只选中 / 双击在右侧看对话（复用卡片 `openChat()`）/ 行右下 ⋮ 同一套菜单 / 返回键回到卡片默认展示面 / 点别的卡片直接替换 |

前三个脚本都自建临时 `sessions / session-graph / session-trash / session-tags` 目录并拉起完整实例，最后自动清理；`no-duplicate-open` 会真的在屏幕上闪一扇测试终端（结束自动关）。

---

## 阅读区

- **只显示对话文字**：思考过程、工具调用、bash 输出、工具结果全部不显示。
- 版式与配色取自 pi 内置 dark 主题（`dist/modes/interactive/theme/dark.json`，OKHSL 已换算成 hex）。
- 字号可调：右上角 `A−` / `A+`，范围 11–24px，默认 15px，记在 localStorage。
- 底部状态栏照 pi footer：`↑新读 ↓输出 R缓存读 CH命中率 $成本`，成本按 `models-store.json` 单价估算。
- 直链：`http://127.0.0.1:7788/#<会话文件路径>`。

## 自动启动（扩展）

`~/.pi/agent/extensions/session-viewer.ts`：

| 情况 | 行为 |
|---|---|
| 服务没在跑 | 拉起 `viewer.mjs`，然后打开**逻辑视图**（Edge/Chrome `--app` 独立窗口，失败退回默认浏览器） |
| 逻辑视图已开着 | 发 `graph/show` 让现有窗口切换/聚焦，**不重复开窗** |
| 历史页（前端网页） | 同样是 `--app` 独立视图窗口 `?win=1`：没开才开，已开发 `viewer/show` 切换/聚焦 |
| 多个 pi 同时启动 | 服务端 6 秒开窗租约，只允许一个去开窗，其余等 SSE 连上后切换 |
| 子 pi 启动 | 查 `graph/session` 发现 role=child，**不弹窗**，只上报 running |
| 随时想打开历史列表 | 在 pi 里输入 `/viewer`（复用窗口，不重复开） |
| 随时想打开逻辑视图 | 在 pi 里输入 `/graph` |
| 非交互模式 | `-p` / `--mode json` / RPC 一律跳过，不弹浏览器 |

扩展带锁文件 `~/.pi/agent/session-viewer.lock`，两个 pi 同时启动也不会拉起两个服务。
扩展跑在 pi 进程里，用 `session_start` 事件 + `ctx.mode === "tui"` 做守卫，失败一律吞掉，不会挡住 pi 启动。

环境变量：`PI_VIEWER_DIR`（查看器所在目录）、`PI_VIEWER_PORT`（端口）、`PI_VIEWER_PI`（pi 可执行文件）、`PI_GRAPH_AUTO=0`（关闭自动弹逻辑视图）；
测试/多实例隔离：`PI_SESSIONS_DIR`、`PI_AGENT_DIR`（默认 = sessions 的父目录）、`PI_TRASH_DIR`、`PI_GRAPH_DIR`、`PI_TAG_STATE_DIR`、`PI_GRAPH_DRY=1`。

## 为什么不影响性能

| 设计 | 原因 |
|---|---|
| 独立进程，只读文件 | 完全不进入 pi 的 agent 循环 |
| 不做模型摘要 | 标题取首条用户消息，摘要取最后一条回复前 160 字 → **0 token** |
| mtime + size 缓存 | 未变动的会话不重复解析 |
| 点击才解析全文 | 列表阶段只做一次顺序扫描 |
| 绑定 127.0.0.1 | 不对外暴露 |
| 扩展只做一次探测 | `session_start` 里 400ms 超时的 ping，失败吞掉 |

渲染是纯正则的极简 markdown，实测全部会话渲染总耗时 **4 ms**。

## 实现要点

- JSONL 是**树**（`id` / `parentId`），从最后一条沿 `parentId` 回溯当前分支，`/fork` `/clone` 的旁支不会串进正文。
- 跳过 `role: system`（完整系统提示与工具声明）。
- 正在写入的残行解析失败 → 跳过，不崩。
- `/api/session`、`/api/open`、`/api/delete` 都校验路径必须在 sessions 目录内且以 `.jsonl` 结尾。
- 单击/双击不用浏览器原生 `dblclick`（列表会重绘导致失效），改用手动判定：同 file 且间隔 ≤ 500ms（系统双击阈值）算双击；双击直接用卡片上的 `graphId` 打开 `/graph#g=<id>`，不走 file 拼路径（合成卡 `graph:<id>` 会拼出非法路径）。
- 页面的会话预览函数叫 `openChat(file)`，**不要**改名回 `open()`：全局函数声明会顶掉浏览器的 `window.open`，逻辑视图窗口没开着时 `popGraph()` 就打不开窗口（双击卡片右侧只显示「读取失败」）。现在 `window.open` 是原生方法，冷启动双击能正常弹 `/graph#g=<id>`。
- 写回归脚本时：`window.open` 可以用；但冷启动弹窗在 CDP `Target.targetCreated` 里 `url` 还是空的，要从 `/json/list` 取真实地址（`ui-card-dblclick.mjs` 就这么取）。
- 该会话最近 2 分钟有写入时，默认按钮变为「打开副本（fork）」，避免两个 pi 同时写同一个 JSONL。

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ping` | 存活探测（扩展用） |
| GET | `/api/terms` | 终端登记表 `sid → {pid, title, alive}`（调试/回归用） |
| POST | `/api/terms/scan` | 立即重扫一次“正在跑的 pi 进程”（平时是启动时 + 拉起后 + 每 120s） |
| GET | `/api/sessions` | 会话列表；带 `graph` 字段（所属图的根节点标题/标签/摘要/rootFile/子会话统计） |
| GET | `/api/session?file=` | 单个会话的对话文本 + token/成本 |
| POST | `/api/open` | `{file, mode:"resume"\|"fork", cwd}` 在新窗口打开（窗口标题 `pi · 会话 <sid8>` / `pi · 副本 <sid8>`，拉起后自动激活）；**这个会话已经开着时不再拉起，返回 `{alreadyOpen:true, focused}` 并只把原窗口激活**（`focused:false` = 进程在但窗口定位不到） |
| POST | `/api/new` | `{cwd}` 新窗口启动全新 pi（窗口标题 `pi · 新会话`，拉起后自动激活） |
| POST | `/api/delete` | `{file}` 移入回收站 |
| GET | `/api/events` | SSE，文件变动推送 |
| POST | `/api/viewer/show` | 历史窗口切会话/聚焦；`{focus:true}` 时做 OS 级激活 |
| GET | `/api/tags?file=` | 标签 + 可读日志 Markdown |
| POST | `/api/tag-update` | `{file, force?}` 手动跑一次增量打标 |
| GET | `/graph` | 逻辑视图页面 |
| GET | `/api/graph?file=\|id=\|cwd=&since=` | 图的实时视图（节点标签/标题/状态/结果/排队位次） |
| GET | `/api/graph/list` | 所有图 |
| GET | `/api/graph/session?file=` | 会话角色（root/child） |
| GET | `/api/graph/window` | 逻辑视图窗口是否存活 |
| GET | `/api/graph/events` | 逻辑视图 SSE（change + 点名切换） |
| POST | `/api/graph/window/lease` | 开窗租约 |
| POST | `/api/graph/show` | 让已开窗口切换/聚焦；`{focus:true}` 时做 OS 级激活（被遮挡/最小化也拉到最前） |
| POST | `/api/graph/meta` | 重命名 / 最大并发 / 超时 |
| POST | `/api/graph/delete` | `{id, trash?}` 删图记录；`trash:true` 时组内所有 pi 会话一并移入回收站 |
| POST | `/api/graph/node` | `action`：`add` 添加会话 / `add-note` 新建空节点（`title/brief/tags/parentNodeId?/x/y`）/ `update` 改标题·标签·任务卡·坐标 / `detach` 移出图（会话保留）/ `delete` 删卡片+会话进回收站（子卡片改挂父级） |
| POST | `/api/graph/edge` | 连接/断开父子关系 |
| POST | `/api/graph/spawn` | 写任务卡 + 入队/启动子 pi |
| POST | `/api/graph/session-event` | pi 启动/结束上报 |
| POST | `/api/graph/run` | 排队节点立即启动 / 运行节点标记完成 |
| POST | `/api/graph/tag` | 子会话增量打标 |
| POST | `/api/graph/summarize` | 可选 AI 汇总 |
| GET | `/api/graph/log?id=` | 图汇总日志 |
| GET | `/api/groups` | 分组结果（`?refresh=1` 强制重建） |
| POST | `/api/cluster` | `{train?}` 重建分组，可选重训模型 |
| GET | `/api/search?q=` | 按标签相似度搜索会话 |
| POST | `/api/importance` | `{file, level:"important"|"secondary"|"none"}` |

## 标签系统

标签逻辑不在本目录，而在 [`../session-tagger`](../session-tagger/docs/DESIGN.md)。
本服务只做两件事：读它的状态文件、调用它的 `updateSession()`。

