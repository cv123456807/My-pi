# session-graph · pi 多会话协同逻辑视图

把「一个任务拆成多个并行 pi 子会话」变成一张可操作的树：

```
根节点（hub，图的唯一锚点，起初为空）
  ├─ 会话 a（第一次创建的 pi 会话）
  ├─ 会话 b
  └─ 会话 c
       └─ 子会话 d
```

箭头方向固定为 **父 → 子**。

**v2 模型要点**：

- **根节点起初是空的**：没有自己的 pi 会话时，标题与标签都由**直接子节点**推导（标题概要 + 标签并集，0 token）。
- **会话 a 不是主节点**：它和后来创建的 b / c 同级，都是根节点的直接子节点。
- **根节点可以有自己的 pi 会话**：双击根节点创建/打开，与所有子节点分开，不共用。
  一旦有了自己的会话：标题 = 「原标题 + 标签日志」（复用 `session-tagger`/`tasktitle`），
  标签 = 「原标签组（子节点并集）+ 标签日志」（概率并集，0 token）。
- 子会话不会出现在历史会话列表 / 大组 / 搜索里，但仍会被 `session-tagger` 正常打标。
- 前端历史卡片两种模式：
  - 只有 1 个根子节点 a → 卡片指向 a，展示 a 的标题/标签/历史；
  - 有 1 个以上根子节点 → 卡片指向根节点，展示根节点的标题/标签系统（口径同上方）；根节点详情的历史会话 = 根节点自己的 pi 会话（创建了才显示）+ 所有根子节点标题。

## 为什么这样设计

| 问题 | 做法 | 收益 |
|---|---|---|
| 子会话和父会话怎么关联 | 启动时用 `pi --session-id <预生成 UUID>` | 启动前就知道 ID，零竞态 |
| 父节点标签怎么随子会话更新 | 本地「概率并集」`1-Π(1-w)`（只吃直接子节点） | 0 token、无漂移、可解释 |
| 空节点（没有 pi 会话）怎么显示 | 标题 = 直接子节点标题的公共核心；标签 = 直接子节点标签并集 | 0 token，不显示「未命名」 |
| 子 pi 要不要读父会话全文 | 不读。写一张任务卡文件，子 pi 只读卡 | 上下文 token 降低一个数量级 |
| 多并发会不会把关系弄乱 | 树形约束：一个子只有一个父，禁止环 | 永远可解释 |
| 子会话污染历史列表 | 侧车索引 `index.json` | 不改 pi JSONL，可随时恢复 |
| 模型汇总太贵 | 只保留「手动 AI 汇总」一个按钮 | 想花才花，输入只有标题+标签+摘要 |
| 一次开太多子 pi | `maxRunning`（默认 4）+ FIFO 队列 | 不炸机器、不抢 API 限流 |
| 子 pi 结果散落在对话里 | 结束时自动读「结果卡」写回父节点汇总 | 父节点一眼看到完成/未完成/改动/验证 |
| 重复弹逻辑视图窗口 | 服务端 SSE 连接判定窗口存活 + 开窗租约 | 已开就复用，不会开第二个 |

## 数据目录

所有文件都在 pi 扫描不到的目录：

```
~/.pi/agent/session-graph/
├── graphs.json                     图定义（节点、边、坐标、AI 汇总）
├── index.json                      子会话索引（历史列表过滤依据）
├── logs/<graphId>.log.md           人类可读的汇总日志
└── briefs/<graphId>/<nodeId>.md    子 pi 的任务卡
```

`graphs.json` 结构（节选，v2）：

```json
{
  "graphs": {
    "g...": {
      "name": "根节点标题（用户填写）",
      "modelVersion": 2,
      "rootSessionId": "根节点自己的 pi 会话，未创建时为 null",
      "rootFile": "根节点自己的会话文件",
      "maxRunning": 4,
      "nodes": {
        "hub": { "kind": "hub", "role": "root", "sessionId": null, "file": null, "title": "" },
        "n...": { "kind": "session", "role": "child", "sessionId": "01a2...", "parentNodeId": "hub", "x": 380, "y": 120 },
        "n...": {
          "kind": "session", "role": "child", "sessionId": "01a2...",
          "status": "queued|spawning|spawned|running|done|failed",
          "running": true, "runStartedAt": "…",
          "brief": "…",
          "result": { "status": "done", "summary": "…", "files": "…", "verification": "…", "issues": "…" }
        }
      },
      "edges": [{ "from": "hub", "to": "n..." }]
    }
  }
}
```

## 使用

1. 在历史列表 **双击会话卡片**：打开卡片目标所属逻辑视图（单子节点 → a 的图；多子节点 → 根节点的图）。
2. 逻辑视图里 **单击方块** → 右侧面板；**双击方块** → 在 pi 中打开。
3. **双击根节点**：没有自己的 pi 会话就创建一个，已有就 resume；与子节点分开。
4. 方块右下 `＋`，或按 `n`：新建根级/子级会话。
4. 填任务卡（目标 / 范围 / 验收 / 背景），点「创建并启动 pi」。
5. 子 pi 启动后，方块自动从「等待会话文件」变成可读的标题 + 标签。
6. 并发超过上限（默认 4）时自动排队；方块显示「排队第 N 位」，有空位自动拉起。
7. 子 pi 结束时自动读取最后的「结果卡」，写回父方块的子会话汇总。
8. 从方块右侧圆点 **拖到另一个方块**：建立「父 → 子」关系（会重连父链接）。
9. 选中子方块的「移出图」：只从图里移除，会话文件不删。
10. 根节点面板可改「最大并发」；运行中的子会话可手动「标记完成」释放槽位。

快捷键：`f` 适应窗口 · `l` 整理布局 · `n` 新建子会话 · `Enter` 打开选中会话 · `Esc` 关弹窗。

顶栏「AI 汇总」是可选的：只把每个方块的 **标题 + 标签 + 一句话摘要** 发给模型，
生成项目级标题/总结/焦点，成本约 `$0.0002`，不点不花钱。

## 任务卡协议（省 token 的关键）

子 pi 收到的初始提示只有一句：

```
Read the task card at <brief.md> first. Do the task, then output a result card.
```

任务卡里包含目标、范围、验收、背景，以及固定格式的「结果卡」：

```markdown
## 结果卡
- 状态：完成 / 部分完成 / 未完成
- 摘要：一句话结论
- 改动文件：...
- 验证方式：...
- 遗留问题：无 / ...
```

会话结束时（扩展上报 `session_shutdown`，或 15 秒一次的后台兜底扫描），
服务端从 JSONL 尾部取最后一条助手正文，解析结果卡并写入节点；
父方块的 `childSummary` 和根节点的 `resultSummary` 随即更新。全程 **0 token**，不调用模型。

## 并发与排队

- 每张图独立的 `maxRunning`（默认 4，可在根节点面板改）。
- 只有图里的 **会话节点** 占槽位；根节点自己的 pi 会话不是节点，不占。
- 拉起时先入队：有空位立即启动，否则 `status=queued`，FIFO 等待。
- 子会话结束事件、手动「标记完成」、超时释放都会触发 `drainQueue`。
- 排队节点可「立即启动」（force，允许临时超过上限）。
- `runTimeoutMin`（默认 120）防止 pi 崩溃后 `running` 永远不释放。

## API（由 `../session-viewer/viewer.mjs` 提供）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/graph?file=` | 打开/创建某个会话所属的图 |
| GET | `/api/graph?id=` | 按图 ID 取图（含实时标签/状态/结果/排队位次） |
| GET | `/api/graph?cwd=&since=` | 新会话落盘前轮询挂载 |
| GET | `/api/graph/list` | 所有图 |
| GET | `/api/graph/session?file=` | 查会话的角色（root/child）与是否卡片目标 |
| POST | `/api/graph/root` | 创建/打开根节点自己的 pi 会话（不与子节点共用） |
| GET | `/api/graph/window` | 逻辑视图窗口是否存活 |
| GET | `/api/graph/events` | 逻辑视图窗口的 SSE（change + 点名切换） |
| POST | `/api/graph/window/lease` | 开窗租约，防止并发启动开多个窗口 |
| POST | `/api/graph/show` | 让已开窗口切换/聚焦到某会话 |
| POST | `/api/graph/meta` | 重命名 / `maxRunning` / `runTimeoutMin` |
| POST | `/api/graph/delete` | 删除图记录（会话文件保留） |
| POST | `/api/graph/node` | `add` / `update` / `detach` |
| POST | `/api/graph/edge` | 连接/断开（父 → 子） |
| POST | `/api/graph/spawn` | 写任务卡 + 入队/启动子 pi |
| POST | `/api/graph/session-event` | pi 启动/结束上报（扩展调用） |
| POST | `/api/graph/run` | 排队节点立即启动 / 运行节点标记完成 |
| POST | `/api/graph/tag` | 手动增量打标 |
| POST | `/api/graph/summarize` | 可选 AI 汇总（手动） |
| GET | `/api/graph/log?id=` | 汇总日志 Markdown |

## 边界

- 本目录不解析 pi JSONL、不调用模型、不启动进程；这些都在 `viewer.mjs`。
- 标签逻辑仍归 `../session-tagger` 所有；这里只读它的状态文件。
- 分组逻辑仍归 `../session-clusterer` 所有；它在读取侧跳过子会话。

## 准确率与数据自愈（本轮强化）

### 结果卡解析：精确率优先

`src/resultcard.mjs` 是「子 pi 结束自动回写父摘要」的唯一入口，独立成模块以便单测。

误报比漏报更贵：假结果会一路污染父节点摘要和根节点面板。因此：

| 防线 | 规则 |
|---|---|
| 代码围栏 | ```` ``` ```` / `~~~` 里的示例直接剔除（README、任务卡模板都写在围栏里） |
| 占位符 | `...`、`一句话结论`、`TBD`、`无 / ...` 视为空 |
| 多选模板 | 「完成 / 部分完成 / 未完成」每一段都只是状态词时视为空 |
| 实质性 | 至少一个字段有实义内容，才判定 `found` |

调用方规则：

- 根节点自己的 pi 会话 **永不**解析结果卡——它不是子任务；
- 子会话结束但没写结果卡时，记为 `reported`（已汇报）+ 最后一段正文摘要，而不是 `blocked`（未完成）；
- 父节点摘要按 `完成 / 部分 / 未完成 / 已汇报 / 运行 / 排队 / 失败` 分项计数。

### 图结构自愈

`repairGraph()`（`src/store.mjs`）在每次读图时执行，幂等、0 token：

- 悬空边 / 自环 / 指向根节点的边 / 重复父边 → 删除；
- 孤儿方块 → 按 `parentNodeId` → 根节点的顺序补回父链接；
- 环 → 断开并重新挂到主树；
- 旧模型迁移 → 会话 a 降为根节点的直接子节点，根节点清空继承来的标题；
- 坐标非数字 → 按网格补位，避免所有方块叠在 (0,0)。

修了什么会写进 `logs/<graphId>.log.md`，一眼能看出历史数据被纠正过。

### 拉起失败不再“假装成功”

- `spawnDetached()` 区分 `spawn` 与 `error` 事件：`wt.exe` 不存在时不再返回 `true`；
- 拉起后 2.5s 补一次会话文件定位，不必等 15s 后台扫描；
- 超过 `spawnGraceSec`（默认 180s）仍没有会话文件 → `status=failed`，方块显示可操作的原因，点「重新启动」重试；
- 子会话结束、超时、手动完成都会触发 `drainQueue()`，FIFO 队列不会卡住。

### 测试

```bash
node --test "tools/session-graph/test/*.test.mjs"
```

覆盖：真实卡识别、围栏模板、无围栏模板、要求输出模板、状态映射、孤儿挂载、环/悬空边/重复父边、幂等性。
