
## Git 流程（自动更新日志）

本目录遵守 Conventional Commits，提交时由钩子自动维护 `CHANGELOG.md` 与 `VERSION`。

```bash
node tools/scripts/git/install.mjs            # 装到 tools + 其父仓库
node tools/scripts/git/install.mjs --global   # 可选：本机所有新仓库默认启用
node tools/scripts/git/install.mjs --status
node tools/scripts/git/install.mjs --uninstall

node tools/scripts/git/changelog.mjs show     # 看当前版本与最近日志
node tools/scripts/git/changelog.mjs sync     # 手动补记（合并后不想等下次提交）
node tools/scripts/git/changelog.mjs tag      # 给当前版本打 v<x.y.z>
```

| 提交类型 | 语义 | 版本动作 |
|---|---|---|
| `feat!:` 或正文 `BREAKING CHANGE:` | 破坏性功能 | major +1 |
| `feat:` | 新功能 | minor +1 |
| `fix:` / `perf:` / `refactor:` / `revert:` | 修复/性能/重构/回滚 | patch +1 |
| `docs:` `test:` `build:` `ci:` `style:` `chore:` | 文档/测试/构建/CI/样式/杂项 | 不升版本，记入「未发布」 |

工作方式（为分支协作设计）：

1. `commit-msg` 校验格式，不合格直接拒绝（`Merge`/`Revert`/`fixup!`/`squash!` 放行）；
2. `post-commit` 只在**默认分支**（默认 `main`，可用 `git config pi.changelogBranch` 改）写日志：
   按 semver 升版本、写 `CHANGELOG.md`，再 `git commit --amend` 并进同一个提交；
3. 功能分支不写日志（避免多分支同时改同一文件冲突）；合并回默认分支后，
   下一次提交会自动扫描尾部并**补记**合并进来的提交，或立即 `changelog.mjs sync`；
4. 记录按「范围 + 描述」去重：amend、rebase、重复合并都不会写重复行；
5. rebase / cherry-pick / 合并提交本身不产生日志条目。

> 日志里不写提交哈希：日志会被 amend 进同一个提交，写入时最终哈希还不存在，写死会变成坏链接。
