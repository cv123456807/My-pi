# pi 工作区 · 会话协作工具链

一套围绕 [pi 编码代理](https://github.com/earendil-works/pi-coding-agent) 的个人工作区：
**`pi` 负责干活，仓库里的工具链负责「记住干过什么、怎么干的、彼此怎么关联」**。

核心诉求只有一句：*pi 会话越开越多以后，还能一眼看出哪个会话在做什么、和哪个会话属于同一件事、下一步该回到哪里。*

## 这套工具解决什么

| 痛点 | 做法 | 花不花 token |
|---|---|---|
| 历史会话只有一长串第一句话，看不出任务 | `session-tagger`：用户提交即写「本轮意图 + 阶段」，助手结束后补「结果 + 标签」 | 快通道 0 token，慢通道约 `pi -p` 的 1/4 |
| 会话之间有没有关系全靠记忆 | `session-clusterer`：本地特征 + 训练出的 θ 做相似度聚类 | 0 token（纯本地计算） |
| 一个任务拆到多个 pi 会话后，图与终端对不上 | `session-graph`：多子 pi 协同图（节点 / 边 / 坐标 / 汇总），可自愈修复 | 汇总阶段少量模型调用 |
| 想回到某个会话要点好多次 | `session-viewer`：只读前端 + 一键在新终端打开 / 新建 / 删除会话 | 浏览 0 token |

## 目录

```
.
├── tools/                     # 自建工具链（全部零依赖 Node 脚本）
│   ├── session-viewer/        # 前端 + 本地服务：历史列表、逻辑视图、打开/新建/删除会话
│   ├── session-tagger/        # 会话标签：意图 / 阶段 / 结果 / 标签，双通道生成
│   ├── session-clusterer/     # 会话聚类：相似度模型 + 分组结果
│   ├── session-graph/         # 会话图存储与修复（JSON 持久化 + 纯函数计算）
│   └── scripts/git/           # 自动更新日志 / 版本号钩子（Conventional Commits）
├── .pi/skills/pptx/           # 本地 pi 技能：PowerPoint 生成/改版
├── docs/agent-rules/          # pi 全局工作规则 v3 + A/B 对照实验与数据（诚实记录含被撤回的结论）
├── pi-test/                   # 临时试验脚本（诊断、截图，已忽略）
├── log/ 会话/ 提交/            # 本地整理用的空目录（不入库）
├── CHANGELOG.md  VERSION      # 由 git 钩子自动维护
└── README.md
```

每个模块都有自己的 `README.md`（用法与交互细节）和 `REQUIREMENTS-LOG.md`（需求与实现理由），
要改代码先看那一层的 README。

## 环境要求

| 项 | 版本 / 说明 |
|---|---|
| Node.js | ≥ 18（开发机用 v24），**不需要 `npm install`**：全部为 Node 内置模块 |
| pi | 已安装并可用（本仓库的工具读的是 pi 的会话数据） |
| 浏览器 | Edge 或 Chrome（`--app` 独立视图窗口） |
| 系统 | 主要面向 Windows（窗口聚焦 / 快捷方式走 PowerShell），其余功能跨平台可用 |

## 快速开始

```bash
git clone https://github.com/cv123456807/My-pi.git
cd My-pi

# 1) 起查看器（只读，浏览历史会话不花 token）
node tools/session-viewer/viewer.mjs      # http://127.0.0.1:7788
PORT=8899 node tools/session-viewer/viewer.mjs   # 换端口

# 2) 生成标签（快通道：只读用户输入，0 token）
node tools/session-tagger/bin/tag-session.mjs --session <会话.jsonl> --reason intent
node tools/session-tagger/bin/tag-session.mjs --all        # 全部会话回填

# 3) 会话聚类
node tools/session-clusterer/bin/cluster.mjs --train       # 训练 + 重建分组
node tools/session-clusterer/bin/cluster.mjs --list
```

正常使用时**不用手动起服务**：pi 扩展 `~/.pi/agent/extensions/session-viewer.ts` 会在启动 pi 时把它拉起来，
并把历史页开成独立视图窗口（无地址栏、无标签栏）。

> 扩展与技能放在 `~/.pi/agent/` 下，属于本机环境配置，**不在本仓库**；仓库只放可复用的工具代码。

### 回归测试

```bash
node --test "tools/session-graph/test/*.test.mjs"
node --test "tools/session-tagger/test/*.test.mjs"
node tools/session-viewer/test/ui-card-dblclick.mjs 7788   # UI 用例，需先起 viewer + Edge/Chrome
```

## 数据放在哪

运行时数据统一在 `~/.pi/agent/` 下，**不进仓库**（会话 JSONL 可能包含私人内容）：

| 路径 | 内容 |
|---|---|
| `~/.pi/agent/sessions/` | pi 原始会话 JSONL（本仓库只读它） |
| `~/.pi/agent/session-tags/<sid>.json` | 每个会话的标签状态（意图 / 阶段 / 结果 / 标签 / 游标） |
| `~/.pi/agent/session-graph/graphs.json` | 图定义（节点、边、坐标、AI 汇总） |
| `~/.pi/agent/session-graph/index.json` | 子会话索引（历史列表过滤依据） |
| `~/.pi/agent/session-graph/briefs/` | 子 pi 的任务卡 |

想清空重来：删掉对应目录即可，工具会自动重建（标签会重新花一次模型成本）。

## Git 工作流

两个约定：**Conventional Commits** + **提交即自动更新日志**。

- `commit-msg` 钩子校验提交信息（`feat: / fix: / docs: / chore: ...`），不合格直接拒绝；
- `post-commit` 钩子在默认分支上按 semver 更新 `VERSION`、写 `CHANGELOG.md`，并 amend 进同一个提交；
- 功能分支不写日志，合并回 `main` 后由下一次提交自动补记，或手动 `node tools/scripts/git/changelog.mjs sync`。

```bash
node tools/scripts/git/install.mjs          # 在本仓库安装钩子
node tools/scripts/git/install.mjs --status # 查看状态
node tools/scripts/git/changelog.mjs show   # 当前版本 + 最近日志
node tools/scripts/git/changelog.mjs tag    # 给当前版本打 v<x.y.z>
```

> 历史说明：`tools/` 早期是**独立 git 仓库**（由 `git submodule` 记录指针）。发布到本仓库时已并入主仓库，
> 现在是一个普通目录，改完直接在主仓库提交即可。

## 许可

个人项目，未附许可协议；引用请注明出处。第三方内容（如 `.pi/skills/pptx` 的 Office 校验脚本）
保留其原始 `LICENSE.txt` / `SOURCE.txt`。
