# 实现日志 · 会话标签系统

> 记录实际做了什么、遇到什么缺陷、怎么修的、验证数据。

---

## 2026-12-13 22:50–23:15 · v1.0 从零实现

### 时间线

| 时间 | 动作 | 结果 |
|---|---|---|
| 22:50 | 读 `models-store.json` / `auth.json` 结构（只看 key 名，不打印密钥） | 确认可直连 `deepseek-flash` |
| 22:55 | 写 `config.json` + `src/{config,extract,prompt,llm,store,log,tagger}.mjs` + `bin/tag-session.mjs` | 全部 `node --check` 通过 |
| 23:06 | 首个真实会话打标 | 335→95 tokens，$0.0002，标签「持续集成 / CI / 编程助手 / 自动化构建 / 概念解释」 |
| 23:07 | 幂等验证：同会话再跑 | `跳过：no-new-turns` ✅ |
| 23:08 | 33 个会话全量回填 | 34.6 s，$0.017 |
| 23:08 | **发现缺陷 1**：14/33 落兜底，原因全是 `invalid-json` | 见下 |
| 23:12 | 修复后重跑 + 清空基线 | 33/33 模型成功，0 兜底，$0.0170 |
| 23:12 | 前端接入：`⋮` 菜单 / 标签日志 / 更新标签 / chips | `/api/sessions`、`/api/tags`、`/api/tag-update` 全部 200 |
| 23:12 | 扩展接入 `session_shutdown` 自动触发 | detached 子进程，不阻塞退出 |
| 23:13 | 合成会话验证三条增量路径 | 全部通过（见验证表） |

### 缺陷 1：`max_tokens: 240` 导致 14/33 输出被截断

**现象**：33 个会话里 14 个落到本地兜底，错误统一为 `invalid-json`，
标签出现 `fetch_conten`、`的实验代` 这类半截词。

**定位**：直连探测发现 `deepseek-flash` 是推理模型，
`usage.completion_tokens_details.reasoning_tokens` 已经占 105–150，
240 的预算里只剩 ~90 留给正文 JSON，payload 一大就被腰斩。

```
max_tokens=240 -> completion=205, reasoning=105, content 完整（小输入）
max_tokens=700 -> completion=146, reasoning=55,  content 完整（同样输入）
```

**修复**：
1. `llm.maxTokens` 240 → 700（只是上限，实际按生成量计费，不额外花钱）
2. 新增 `REPAIR_PROMPT`：解析失败时用更严格指令重试一次
3. `history.error` 记录被截断的原文前 100 字符，便于事后诊断

**验证**：重跑 33 个会话 → 33 成功 / 0 兜底。

### 缺陷 2：标签名被硬切

**现象**：`fetch_content` → `fetch_conten`，`PowerPoint COM 渲染` → `PowerPoint COM 渲`。

**修复**：`store.clampTag()` 按语言分别处理
- 纯 ASCII 标识符：放宽到 24 字符，且在词边界截断
- 中英混排：优先在最后一个空格处截断，不做半词切割

### 缺陷 3：会话末尾的正文永远打不上标签

**现象**：会话进行中，最后一轮的助手回复先写一小段文字，工具调用结束后再补正文。
因为 `cursor` 已等于轮数，补进来的正文再也进不了标签。

**修复**：新增 `state.lastAssistLen`，当「轮数没变但末轮文本增长 >200 字符」时，
只重看这 1 轮（日志里记作 `reason: shutdown:tail`）。

**验证**：合成会话把末轮从 28 → 278 字符，第二次运行命中 tail 更新，
新增标签 `utf-8-sig 编码`、`Excel 乱码`。

### 验证数据

| 用例 | 输入 | 输出 | 结论 |
|---|---|---|---|
| 全量 2 轮 | 合成会话 2 轮 | 584→110 tokens，8 个标签 | ✅ |
| 增量 1 轮 | 追加 1 轮（62 字符） | 344→392 tokens，旧标签权重 0.95×0.9=0.855 保留 | ✅ 不重读旧上下文 |
| 幂等重跑 | 同一文件 | `跳过：no-new-turns` | ✅ |
| 尾巴增长 | 末轮 28→278 字符 | 1 轮 / 452→110 tokens | ✅ |
| 分支切换 | `cursor > turns.length` | 全量重建（日志标注） | ✅ 逻辑覆盖 |
| 越权路径 | `/api/tags?file=C:/Windows/win.ini` | `{"error":"bad path"}` | ✅ |
| 路径穿越 | `/api/delete` 伪造路径 | `{"error":"bad path"}` | ✅ |

### 真实成本账（全量回填 33 个会话）

```
输入 19,159 tokens   $0.00575
输出  9,382 tokens   $0.01126
合计              $0.01701      平均每会话 $0.00052
```

单次增量更新（1–2 轮新内容）实测 **$0.0004–0.0006**，
若按每天 10 次会话结束触发估算，月成本 ≈ **$0.15**。

---

## 未做 / 待办

| 项 | 原因 | 建议 |
|---|---|---|
| 前端截图验证 | 本机 Edge headless 报 `Abnormal renderer termination`，`--dump-dom` 也返回空 | 用户肉眼验收 |
| 并发写锁 | 关闭触发一次，冲突概率低 | 若将来做后台轮询，加文件锁 |
| 标签置信度/分类 | v1 只用权重 | 在 `prompt.mjs` 输出 schema 加 `k`（技术/任务/对象） |
| 影子对比（新旧提示词 A/B） | v1 无历史标签可比 | 用 `--force` 重算 + `history` 对比，已是现成能力 |

---

## 2026-12-14 01:45–02:10 · v1.2 实时更新 + brief

### 变更

| 项 | 之前 | 现在 |
|---|---|---|
| 触发时机 | 仅 `session_shutdown` | `agent_settled`（每轮问答结束）+ shutdown 兜底 |
| 触发频率控制 | 无 | 去抖 2.5s / 最小间隔 20s / 单飞 / 内容闸门 |
| 产出字段 | tags + summary | tags + summary + **brief（模块职责）** |
| 协作读取 | 无 | `--digest` 一次性输出所有会话的负责模块 |
| 并发安全 | 无 | 状态文件旁 `.lock`（`wx` 原子创建，turn 模式拿不到锁就放弃） |

### 缺陷与修复

| 缺陷 | 现象 | 修复 |
|---|---|---|
| E1 | `prompt.mjs` 里插入了真实换行 → 语法错误 | 用 `\n` 转义重写字符串 |
| E2 | `updateSession` 拆出锁之后，`runUpdate` 里的 `text` 变量越界（ReferenceError） | 让 `runUpdate` 自己读文件 |
| E3 | 锁目录靠字符串切路径，Windows 下会被反斜杠坑 | 直接用 config 导出的 `STATE_DIR` |
| E4 | `--digest` 的 `console.log` 里同样混入真实换行 | 转义修复 |
| E5 | `/api/sessions` 拿不到 brief（`tagsOf` 的缓存 entry 没带字段） | 在 entry 与 fallback 两处补 `brief` |
| E6 | 日常类被时间排序挤到中间 | 分类末尾把 `kind === "daily"` 移到数组末尾 |

### 验证

| 用例 | 结果 |
|---|---|
| `--reason turn` 单次实时更新 | 7 轮新增 → 采样 3 轮 → 737→344 tokens，$0.00063，新增 3 个标签 |
| 无新内容再跑 | `跳过：no-new-turns`（0 token） |
| 锁残留 | 0 |
| 全量回填 brief | 34/34 会话生成 brief，$0.0383（累计所有回填） |
| `--digest` | 34 条「负责 X，产出 Y」摘要，0 token |
| 列表展示 | 34/34 会话第二行显示「负责 …」 |
| 日常类置底 | 15 组中末位恒为 daily |

### brief 质量抽样

```
负责 PI 会话标签提取系统，产出标签/摘要与前端交互修复
负责批量生成Spring Boot章节技术报告，产出9份带截图Word及提交副本
负责桌面启动自动化，产出双击运行 pi 的 Windows Terminal 快捷方式
负责手机存储清理，产出ADB设备检测与清理方案确认
```

符合「负责 X，产出 Y」的协作视角，不是对话摘要。

---

## v1.3 · 双通道（意图 0 token / 结果走模型）

**目标**：日志从「标签 diff」改成「任务发展概要」，并把更新延迟从 20–40 s 降到 ~1 s。

### 新增 / 改动

| 文件 | 作用 |
|---|---|
| `src/stage.mjs` | 阶段规则打分 + 意图抽取 + 阶段推进 + 标题选取（纯函数，0 token） |
| `src/fast.mjs` | 快通道：只读用户输入，写 `now`/`stage`/`timeline[intent]` |
| `src/lock.mjs` | 快慢通道共用一把文件锁（`wx` 创建 + 60 s 僵尸锁清理 + 可选等待） |
| `src/log.mjs` | 重写模板：当前状态 → 阶段时间线 → 阶段流转 → 标签（一行）→ 更新明细 |
| `src/store.mjs` | 状态 v2（`stage/now/timeline/fastCursor/slowUpdatedAt`）+ v1 迁移 + 时间线去重与上限 |
| `src/tagger.mjs` | 只做「确认/推进阶段」；追加 `result` 与 `[!]` 行；`--force` 时保留意图行、归零 totals |
| `bin/tag-session.mjs` | 新增 `--reason intent`、`--report`；`--all` 先快后慢 |
| `extensions/session-viewer.ts` | 新增 `message_end(user)` → 快通道（去抖 400 ms，单飞） |
| `session-viewer/` | `tagsOf` 暴露 `stage/now/timeline`；列表第二行显示「〔阶段〕正在做」；标题输入加 `stage/now` |

### 缺陷（本轮自己踩的）

| 编号 | 缺陷 | 修复 |
|---|---|---|
| E7 | 慢通道 `rebuild` 直接把时间线清空，把快通道刚写的意图行全冲掉（回填后平均只剩 1.0 条） | rebuild 只丢 `result`/`flag`，保留仍有效的 `intent` |
| E8 | `--force` 时 `totals` 累加历史版本 → `--report` 成本虚高 3.6 倍（$0.092 vs 实际 $0.029） | rebuild 时用量归零 |
| E9 | 标题用「第一条意图」，常是寒暄/路径（`Read the task`、`D:\Desktop\sprin`） | 路径只留末两段；`pickTitleIntent` 按阶段/长度打分 |
| E10 | 标题缓存键用 `updatedAt`，快通道每句话都改它 → 标题每轮重算（白调模型） | 新增 `slowUpdatedAt`，缓存键只认它 |
| E11 | `/[\ \ /]/` 在正则字面量里提前闭合 → `Invalid regular expression` | 改用 `replace(/\/g,"/")` 再 `split("/")` |
| E12 | 时间线把「跑标签的时间」当事件时间，回填后全挤到当下 | 用 `turn.ts`（这一轮的真实时间） |

### 验证

```
node --test "test/*.test.mjs"   → 24 项全绿（stage 8 / merge 6 / pipeline 7 / fast 3）
node --test "../session-viewer/test/*.test.mjs" → 12 项全绿
```

| 用例 | 结果 |
|---|---|
| 快通道单次 | `意图 +1 条 → 阶段=定位 正在做=…（0 token）`，约 100 ms |
| 快通道幂等 | 重复触发 → `跳过：no-new-turns`，时间线不重复 |
| 慢通道确认阶段 | 助手尾部判「验证」→ 从「实施」推进；判「探索」→ hold（不回退） |
| 全量回填 49 个会话 | 时间线 202 条（平均 4.1/会话），失败 0 |
| 成本 | $0.0290 / 49 会话 = **$0.00059/会话**（快通道 0 token） |
| `[!]` 标记 | 0 次误报（仅在 summary 明确含「未完成/失败/未验证」时写） |
| 阶段分布 | 实施 24 · 定位 9 · 探索 9 · 验证 4 · 收尾 2 · 空 1 |

### 成本结构（15 轮会话估算）

| 通道 | 次数 | 单次 | 小计 |
|---|---|---|---|
| 快（规则） | 15 | 0 | $0 |
| 慢（模型 + 四道闸门） | 3–5 | $0.0006 | ~$0.0025 |

首次可见延迟：**20–40 s → ~1 s**。

### v1.3.1 修复（用户反馈：标题半截 + 结果只有一条）

| 编号 | 问题 | 原因 | 修复 |
|---|---|---|---|
| E13 | 「结果」永远只有 1 条，和 N 条意图对不上 | 结果由模型写，模型一次只回一个 `summary` | 新增**产出通道** `updateOutcome`：逐轮从助手文本抽取（0 token），`resultCursor` 独立推进 |
| E14 | 时间线错位「意图1 意图2 意图3 产出1 产出2」 | 三通道各写各的、按写入顺序追加 | `orderedTimeline` 按事件时间稳定排序，日志与阶段流转都用它 |
| E15 | 标题是半截话（`我意思是直接弹出逻辑视图独立的窗`） | `titleFromIntent` 硬切 16 字 | `clipTitleSmart`：按断点收尾（max 22 / hard 28）；标题优先取 `brief` 主句 |
| E16 | 阶段误跳到「收尾」 | 助手句尾的「可以了」「就这样」被当成阶段信号 | 助手侧只允许推进 `定位/实施/验证`；`返工`/`收尾` 只认用户声明 |
| E17 | 产出行是助手的反问/清单 | 取最后一句，不看语义 | 从后往前找带交付特征（已/完成/生成/改好/定位到…）的句子；长回答无特征就不写产出 |
| E18 | 测试之间状态互相串（STATE_DIR 在 import 时固定） | `config.mjs` 缓存了 env 路径 | 测试改用共享状态目录 + 每个用例前清空 |
| E19 | `updateOutcome(force)` 把意图行冲掉 | force 直接清空 timeline | force 只重建 `result` 行，保留 `intent` |

**重建时间线命令（0 token）**：`node bin/tag-session.mjs --timeline --all`

### 验证（v1.3.1）

| 指标 | 值 |
|---|---|
| 单元测试 | **30 项全绿**（stage 12 / merge 6 / pipeline 7 / fast 5） |
| 时间线条目 | 292 条（平均 6.0/会话），意图与产出基本 1:1 |
| 阶段分布 | 实施 14 · 验证 12 · 探索 10 · 定位 10 · 收尾 1 · 空 2 |
| 标题 | 最长 23 字，无半截（`clipTitleSmart` + brief 主句） |
| 成本 | $0.0316 / 49 会话 = $0.00064/会话（产出通道与快通道均 0 token） |

---

## v1.3.2 · 标题统一 + 重组算法

**问题**：逻辑视图任务卡的标题与手填标题不一致，日志首行又是第三个版本。

| 编号 | 问题 | 修复 |
|---|---|---|
| E20 | 标题三个版本（titles.json / state.title / 日志首行） | 新增 `syncStateTitle()`：命名器结果回写 `state.title` 并重生成日志；tagger 不再覆盖 `tasktitle`/`manual` 来源 |
| E21 | 手填标题被"2 个 0.45 标签"轻易冲掉 | 改为 `titleDrift`：覆盖率 <0.5 ∧ 新方向权重 ≥1.2 ∧ 新方向 ≥2 |
| E22 | 标签偶尔冒一个高权重就改标题（抖动） | `PERSIST=2`：连续两个标签版本都判定漂移才重组 |
| E23 | 手改完立刻被覆盖 | 手改保护期 10 分钟（`COOLDOWN_MS`），期内只累积 drift |
| E24 | 每个标签版本都重算一次标题（成本） | 基线 = 手填或上一版结论；方向没变 → 0 调用 |
| E25 | 模型超 16 字时被硬切（`实现pi多子任务与CHANGEL`） | `clipTitle` 改为断点收尾，软上限 16 / 硬上限 22 |
| E26 | 缓存命中后不补回写，状态里留旧标题 | 缓存命中时若 `synced !== title` 就补一次异步回写 |
| E27 | `titles.json` 有乱码「自检/测试」残留条目 | 清掉 4 条（含一条 GBK 乱码） |

**新增命令**

```bash
node session-viewer/bin/sync-titles.mjs        # 全量对齐标题（有基线 0 调用）
node session-viewer/bin/sync-titles.mjs <sid>  # 只对齐一个会话
```

**验证**

| 项 | 结果 |
|---|---|
| 三者一致（titles.json / state.title / 日志首行） | **49/49** |
| viewer 测试 | **15 项全绿**（新增 `titleDrift` / `shouldRecompose` / `clipTitle` 用例） |
| tagger 测试 | 30 项全绿 |
| 标题质量 | 全部为动词开头的任务短语，如「修复逻辑视图子节点创建」「实现任务卡标题生成与逻辑视图复用」 |
| 成本 | 全量对齐 ≈$0.002（只有新增/漂移的会话才调模型） |

### v1.3.3 · 参数可调（前端滑杆）

| 项 | 内容 |
|---|---|
| 后端 | `tasktitle.mjs` 的阈值改为可读写：`titleRules()` / `setRules()` / `loadRules()` / `normalizeRules()`（全部钳区间），落盘 `~/.pi/agent/session-graph/title-rules.json` |
| 接口 | `GET/POST /api/title-rules`（返回 `rules` + `defaults` + `meta` 供前端直接渲染）、`POST /api/title-recompute`（强制重组，忽略漂移与保护期） |
| 前端 | 逻辑视图右栏「标题重组参数」折叠块：6 个 range 滑杆 + 保存/恢复默认/强制重组 |
| 立即生效 | 改参数后清所有非手填条目的 `driftRun`（旧判定作废），新参数下一次渲染即生效 |
| 测试 | viewer **17 项全绿**（新增钳区间与强制重组用例） |
| 实测 | `POST /api/title-rules` 落盘 ✔；`POST /api/title-recompute` → `解释持续集成概念`，$0.00013，三种标题一致 ✔ |
