# 需求日志索引

三个功能系统各有一份「需求日志」，只记录你提出的功能要求原文与落地结果，不含缺陷修复过程。

> 说明：本目录下另有一份 `REQUIREMENTS-LOG.md`，那是**另一个 pi 会话**（「多子 pi 并行 + 流程图」那条线）的需求归档，
> 与本索引覆盖的「前端 / 标签 / 分组」三件套无关，两者互不覆盖。流程图系统的需求见该文件。

| 系统 | 目录 | 需求日志 | 设计报告 | 实现日志 |
|---|---|---|---|---|
| 会话历史前端 | `session-viewer/` | [docs/REQUIREMENTS.md](session-viewer/docs/REQUIREMENTS.md) | README | — |
| 标签系统 | `session-tagger/` | [docs/REQUIREMENTS.md](session-tagger/docs/REQUIREMENTS.md) | [docs/DESIGN.md](session-tagger/docs/DESIGN.md) | [reports/IMPLEMENTATION-LOG.md](session-tagger/reports/IMPLEMENTATION-LOG.md) |
| 分组组件 | `session-clusterer/` | [docs/REQUIREMENTS.md](session-clusterer/docs/REQUIREMENTS.md) | [docs/DESIGN.md](session-clusterer/docs/DESIGN.md) | [reports/IMPLEMENTATION-LOG.md](session-clusterer/reports/IMPLEMENTATION-LOG.md) |
| 流程图（另一条线） | `session-graph/` | [REQUIREMENTS-LOG.md](REQUIREMENTS-LOG.md) | README | — |

## 需求条目对照

| 系统 | 条目 | 主题 |
|---|---|---|
| viewer | R1 | 前端雏形（缩略列表 + 点击查看） |
| viewer | R2 | 侧边历史列表，不打断当前会话、不增上下文 |
| viewer | R3 | 只留对话文本，pi 配色/方格，可打开该 pi |
| viewer | R4 | 左滑删除 + 启动 pi 自动打开前端且不重复 |
| viewer | R5 | 与 `D:\桌面\Pi.lnk` 对接 |
| viewer | R6 | 双击在 pi 中打开 |
| viewer | R7 | 字号可调 |
| viewer | R8 | 新建会话按钮 |
| viewer | R9 | 返回键 + 重要性标记 + 未归类分级 |
| viewer | R10 | 日常类置底 |
| viewer | R15 | 历史列表卡片 = 逻辑视图根节点内容（任务标题/标签/摘要，0 token） |
| viewer | R16 | 双击卡片 = 打开所属图的根节点逻辑视图（不再拉起 pi 会话） |
| viewer | R17 | 桌面 `Pi.lnk` 打开 pi 前端，不是 pi 会话 |
| viewer | R18 | 根节点模型 v2：会话 a 是根节点的直接子节点，不是主节点 |
| viewer | R19 | 根节点起初为空；可拥有自己的 pi 会话与标题（双击创建/打开） |
| viewer | R20 | 卡片两种指向：单子节点 → a；多子节点 → 根节点（历史先列根会话再列子节点标题） |
| viewer | R21 | 双击卡片真的能打开对应逻辑视图（双击窗口 500ms + 按 graphId 直达） |
| viewer | R22 | 双击后逻辑视图从被遮挡→完全显示；同一套窗口激活复用到创建/打开 pi 会话 |
| viewer | R23 | 逻辑视图删任务卡 / 删会话组 = 对应的 pi 会话移入回收站 |
| viewer | R24 | 双击任务卡不重复开 pi，只把原窗口完全显示 |
| viewer | R26 | 空节点（无连线可建）+ 连接编辑（改父/断开/拖圆点）+ 标题/标签自动更新 + 双击建自己的 pi 会话（与根节点同一套） |
| viewer | R25 | 任务卡标题 = 手填标题 = 日志首行（三者同源）；原标题权重高，方向明显变化且持续两版才重组 |
| viewer | R27 | 根节点概览「历史会话」子行：双击在右侧看对话（复用卡片 `open()`）、行右下 ⋮ 同一套菜单、返回键回到卡片默认展示面、点不同卡片直接替换 |
| tagger | R1 | 标签系统四要点（总分总/头尾采样/增量/关闭触发） |
| tagger | R2 | 标签日志目录 + 前端 ⋮ 入口 |
| tagger | R3 | 省 token + 高命中 + 可复用封装 |
| tagger | R4 | 概括项目、供协作（brief 模块职责） |
| tagger | R5 | 实时更新（每轮问答结束） |
| tagger | R6 | 任务发展概要为主、标签弱化；只读用户输入即可更新概要（快通道 0 token，消除滞后） |
| tagger | R7 | 阶段判定（探索/定位/实施/验证/收尾/返工）+ 阶段时间线 + 任务卡标题取自意图 |
| clusterer | R1 | 标签相似度分组、大组标签、训练出 a |
| clusterer | R2 | 时间序贪心，碰到 ≥a 就归组 |
| clusterer | R3 | 前端分组视图（tab / 大组卡片 / ⋮ 展开） |
| clusterer | R4 | 搜索按匹配度 |
| clusterer | R5 | 省 token / 高准确 / 可扩展 |
| clusterer | R6 | 未归类按会话长度分级重要性 |

## 运行时数据

```
~/.pi/agent/
├── AGENTS.md                          总—分—总输出规范（全局）
├── extensions/session-viewer.ts       自动启动前端 + 快通道（意图）+ 慢通道（结果/标签）
├── session-viewer-front.log           Pi.lnk 启动器的错误日志（无窗口，失败只写这里）
├── session-tags/<sid>.json            标签状态（真相源：阶段/意图/时间线/标签）
├── session-tags/<sid>.log.md          任务发展概要（当前状态 → 阶段时间线 → 标签）
├── session-clusters/model.json        θ + a + 训练指标
├── session-clusters/groups.json       聚类原始结果
├── session-clusters/importance.json   手动重要性
└── session-trash/                     删除的会话（回收站）
```
