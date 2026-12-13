# pi 工作区

个人 pi 编码代理的工作目录 + 自建的会话协作工具链。

## 目录

| 路径 | 说明 |
|---|---|
| `tools/` | 自建工具链（**独立 git 仓库**，由子模块记录提交）：session-viewer 前端与逻辑视图、session-tagger AI 标签、session-clusterer 分组、session-graph 多子 pi 协同图 |
| `.pi/skills/` | 本地 pi 技能（pptx 等） |
| `pi-test/` | 临时试验目录 |
| `会话/`、`提交/`、`log/` | 日常整理用的空目录 |

## 快速开始

```bash
# 逻辑视图 / 历史列表（启动任一 pi 会话会自动拉起）
node tools/session-viewer/viewer.mjs     # http://127.0.0.1:7788

# 桌面 D:\桌面\Pi.lnk = 只打开前端（wscript pi-front.vbs）；要开 pi 会话用前端「＋ 新建会话」
# 回归测试（结果卡解析 + 图结构自愈 + 卡片/双击）
node --test "tools/session-graph/test/*.test.mjs"
node tools/session-viewer/test/ui-card-dblclick.mjs 7788   # 需 Edge/Chrome
```

## 约定

- 运行时数据（会话 JSONL、标签、图）在 `~/.pi/agent/` 下，不进仓库。
- `tools/` 有自己的历史：改动先在那里提交，再回这里更新子模块指针。

## 版本与更新日志

两个仓库都装了自动更新日志钩子（`core.hooksPath` 指向 `tools/scripts/git/hooks`）：

- 提交信息必须是 Conventional Commits（`feat: / fix: / docs: ...`），否则 `commit-msg` 直接拒绝；
- 提交成功后 `post-commit` 自动写 `CHANGELOG.md`、按 semver 更新 `VERSION`，并把两者 amend 进同一个提交；
- 每个仓库根目录看 `VERSION` 与 `CHANGELOG.md` 即可知道当前版本与历史变更。

安装 / 迁移到新机器：

```bash
node tools/scripts/git/install.mjs          # tools + 本工作区
node tools/scripts/git/install.mjs --global # 可选：本机所有新仓库默认启用
node tools/scripts/git/install.mjs --status
```

查看：`node tools/scripts/git/changelog.mjs show`
> 分支协作：功能分支不写日志，合并回 `main` 后下一次提交自动补记，或立即执行
> `node tools/scripts/git/changelog.mjs sync`。
