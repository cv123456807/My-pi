# session-tagger · pi 会话自动标签系统

给每个会话维护一份「**任务发展概要 + 标签**」。

核心是**双通道**：用户提交即写「本轮意图 + 阶段」（纯规则，**0 token**，约 1 s 可见），
助手回答结束后再用模型补齐「结果 + 标签」（只读每轮开头/结尾，成本约 `pi -p` 的 1/4）。

- 设计报告：[docs/DESIGN.md](docs/DESIGN.md)
- 需求原文：[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)、[REQUIREMENTS-LOG.md](REQUIREMENTS-LOG.md)
- 实现日志：[reports/IMPLEMENTATION-LOG.md](reports/IMPLEMENTATION-LOG.md)

## 用法

```bash
# 快通道：只读用户输入，写意图 + 阶段（0 token）
node bin/tag-session.mjs --session <file> --reason intent

# 慢通道：单个会话增量（只处理新轮次）
node bin/tag-session.mjs --session "C:/Users/you/.pi/agent/sessions/.../xxx.jsonl"

# 全部会话回填（先快通道，再慢通道）
node bin/tag-session.mjs --all

# 从头重建某个会话
node bin/tag-session.mjs --session <file> --force

# 查看已生成标签
node bin/tag-session.mjs --list

# 给「另一个 pi 会话」看的项目摘要（阶段 + 正在做 + 负责 + 标签，0 token）
node bin/tag-session.mjs --digest

# 回测基线：阶段分布 / 时间线长度 / 成本（只读状态，0 token）
node bin/tag-session.mjs --report

# 只重建时间线（意图 + 产出，0 token），并把标题从 brief 升级
node bin/tag-session.mjs --timeline --all

# 单元测试
node --test "test/*.test.mjs"
```

自动触发：

| 通道 | 触发 | 写什么 | 成本 |
|---|---|---|---|
| 快 | 用户提交（`message_end`） | 意图 / 阶段 / 时间线 | **0** |
| 产出 | 每轮问答结束（`agent_settled`，先跑） | 逐轮产出一句（抽取式） | **0** |
| 慢 | 每轮问答结束（`agent_settled`） | 标签 / summary / brief | $0.0006 |

慢通道有四道闸门：去抖 2.5s、最小间隔 20s、单飞、内容闸门（新内容 <60 字符或已被现有标签覆盖就不调模型）。
快通道只有去抖 400ms + 单飞 —— 因为它不花钱。

前端看日志：左侧列表项右下角 `⋮` → **标签日志**（也可以直接点卡片）。

## 产物

```
~/.pi/agent/session-tags/<sessionId>.json      状态（阶段 / 意图 / 时间线 / 标签 / 两个游标）
~/.pi/agent/session-tags/<sessionId>.log.md    任务发展概要（当前状态 → 阶段时间线 → 标签）
```

日志主输出是**任务发展概要**，标签压成一行辅助索引。

## 成本（49 个真实会话实测 · v1.3）

| 指标 | 值 |
|---|---|
| 全量回填（含快通道） | $0.0290（平均 **$0.00059/会话**） |
| 快通道（意图 + 阶段） | **0** token |
| 单次慢通道更新 | $0.0004–$0.0007 |
| 兜底（模型失败） | 0 元，本地关键词 |
| 首次可见延迟 | **~1 s**（原来是 20–40 s） |

回测基线（阶段分布）：实施 24 · 定位 9 · 探索 9 · 验证 4 · 收尾 2。

## 调参

全部在 [config.json](config.json)：模型、采样字数、最多轮数、标签上限、权重衰减、重试，
以及 `fast`（快通道）与 `stage`（阶段判定、时间线上限、`[!]` 标记）两段。
