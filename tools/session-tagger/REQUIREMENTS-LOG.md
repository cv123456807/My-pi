# session-tagger · 需求日志

> 记录时间：2026-12-14 01:57（+08:00）
> 来源：用户本轮对话中与「AI 标签总结系统」相关的原话
> 完整对话归档：[`../REQUIREMENTS-LOG.md`](../REQUIREMENTS-LOG.md)

---

## 1. 用户原话（与本系统相关）

> 目前我是多开几个单独的pi来分别实现不同功能，比如现在电脑上运行另一个pi会话实现ai总结标签系统

> 方块显示的内容是根据ai总结标签系统得到的最新标签信息和标题总结，就是用这个ai标签总结系统输出来的这个pi会话内容的核心，方便我来阅读了解项目（这个系统现在在实现）

> 其实这个方块就和列表里的历史会话卡片一样，依旧有标签日志等功能。

> 空父类继承显示一开始的pi会话a的标签与显示标题

> 空父类会自动化更新标签与标题内容，更新依据是：子pi的更新的标签组和父类pi的会话内容，更新所调用的系统就是我们设计的ai标签总结系统。同步标签日志更新。

> 要求token消耗少，准确率与命中率高

---

## 2. 整理后的需求条目

| 编号 | 需求 | 验收口径 | 落地位置 |
|---|---|---|---|
| T1 | 为每个 pi 会话生成**最新标签组** | 每个会话有 3–8 个标签，带权重；权重随最近话题变化 | `src/tagger.mjs`、`src/store.mjs` |
| T2 | 为每个 pi 会话生成**标题/一句话总结** | 标题可直接作为方块标题；`summary` 可作为卡片摘要 | `state.title`、`state.summary` |
| T3 | 标签的**人类可读日志**随更新同步 | 每次增量更新写 `<sessionId>.log.md`，包含新增/提升/淘汰、采样、成本 | `src/log.mjs` |
| T4 | 会话卡片与逻辑视图方块**共用同一份标签数据** | 前端只读标签状态，不重复实现打标逻辑 | `~/.pi/agent/session-tags/<id>.json` |
| T5 | 作为父级/Σ 汇总的**数据来源**之一 | 父级汇总读取子会话最新标签组 + 父会话自身标签/摘要 | `store.publicTags()`、`viewer.enrichGraph()` |
| T6 | **增量更新**，不重读旧上下文 | 游标只处理新轮次；分支变化才全量重建 | `state.cursor`、`state.leafId` |
| T7 | **token 消耗少** | 只采样每轮用户开头 + 助手开头/结尾；单次增量约 $0.0004–0.0006 | `config.json` 的 `sampling` |
| T8 | **准确率与命中率高** | 标签是完整名词短语；英文/库名/命令原样保留；同名标签复用并加权 | `src/prompt.mjs`、`mergeTags()` |
| T9 | 子会话即使不在历史列表，也**必须正常打标** | 逻辑视图方块的标签/标题仍来自本系统 | 扩展 `session_shutdown` 调用 `tag-session.mjs` |

---

## 3. 对外契约（供 viewer / session-graph 使用）

`~/.pi/agent/session-tags/<sessionId>.json` 中与展示相关的字段：

```json
{
  "sessionId": "…",
  "file": "…",
  "title": "会话标题",
  "summary": "一句话总结",
  "tags": [{ "n": "标签名", "w": 0.92 }],
  "updates": 3,
  "updatedAt": "…"
}
```

- `publicTags(state)` 返回 `[{n, w}]`，按权重降序。
- `writeLog(state)` 生成可读日志；viewer 通过 `/api/tags?file=` 读取。
- `updateSession({ file, force, reason })` 执行一次增量更新；viewer 的「更新标签」按钮复用它。

---

## 4. 与父级自动汇总的边界

- 本系统只负责**单个会话**的标签/标题/摘要，不直接合并多会话。
- 父节点/Σ 的聚合由 `session-graph` 读取本系统的标签后做**确定性概率并集**，0 token。
- 可选的「AI 汇总」只发送标题 + 标签 + 摘要，由本系统的 `callLLM()` 执行，手动触发。
- 标签日志（本系统）与图汇总日志（`session-graph/logs/`）分开存放，互不覆盖。

---

## 5. 本轮非目标

- 不改变现有「单会话增量打标」的核心算法。
- 不引入向量检索或跨会话模型训练。

---

## 6. 第二轮补充（2026-12-14 · 任务发展概要 + 双通道）

| 编号 | 需求 | 验收口径 | 落地位置 |
|---|---|---|---|
| T10 | 日志以**任务发展概要**为主，标签弱化 | 日志首屏是「当前状态 + 阶段时间线」，标签压成一行 | `src/log.mjs` |
| T11 | **阶段性概要**：会话现在处在哪个阶段 | 阶段 ∈ {探索,定位,实施,验证,收尾,返工}，只前进不回退 | `src/stage.mjs` |
| T12 | 只读用户输入即可更新概要，**消除滞后** | 用户提交后约 1 s 时间线出现 `[意图]` 行，**0 token** | `src/fast.mjs` + 扩展 `message_end` |
| T13 | 任务卡标题 = 当前任务概要 | 抽取式取最像任务的一条意图；不每轮重算（避免标题乱跳） | `stage.pickTitleIntent`、`viewer/tasktitle.mjs` |
| T14 | 与慢通道**不互相拖累** | 两个游标（`fastCursor` / `cursor`）+ 同一把文件锁串行写 | `src/lock.mjs` |
| T15 | 意图未达成要**留痕**，不能静默覆盖 | 时间线出现 `[待确认]` 行（`flagOnRework`） | `tagger.mjs` |
| T16 | 时间线要**意图 ↔ 产出逐轮配对**，不能 N 意图 1 结果 | 每条意图都有对应产出行（没交付就不写），排列按事件时间 | `src/fast.mjs → updateOutcome` |
| T17 | 日志首行标题必须是**完整一句话**，不能半截 | 按断点收尾；来源优先级 manual > brief 主句 > 意图 | `stage.clipTitleSmart` / `leadClause` |

### 契约增量（v2 状态文件）

```json
{
  "version": 2,
  "stage": "实施", "stageAt": "…",
  "now": "把排查过程整理成 PPT", "nowAt": "…",
  "fastCursor": 12, "slowUpdatedAt": "…",
  "timeline": [{ "at": "…", "kind": "intent|result|flag", "text": "…", "stage": "实施", "turn": 11 }]
}
```

- `updatedAt` 每次（含快通道）都会变；**`slowUpdatedAt` 只在模型更新时变**，标题缓存只认它。
- 老状态（v1）自动迁移：`fastCursor` 退化为 `cursor`，`history[].summary` 补成 `timeline[result]`。
- v2 新增：`resultCursor`（产出通道游标）、`titleSource`（intent/brief/manual）。
