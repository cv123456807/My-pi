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

# 回归测试（结果卡解析 + 图结构自愈）
node --test "tools/session-graph/test/*.test.mjs"
```

## 约定

- 运行时数据（会话 JSONL、标签、图）在 `~/.pi/agent/` 下，不进仓库。
- `tools/` 有自己的历史：改动先在那里提交，再回这里更新子模块指针。
