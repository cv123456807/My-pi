#!/usr/bin/env node
/**
 * 安装/卸载全自动更新日志钩子。
 *
 * 用法：
 *   node tools/scripts/git/install.mjs            # 安装到 tools 仓库 + 其父目录里的 git 仓库
 *   node tools/scripts/git/install.mjs --global   # 额外设为全局默认（core.hooksPath），影响本机所有新仓库
 *   node tools/scripts/git/install.mjs --uninstall
 *   node tools/scripts/git/install.mjs --status
 *
 * 原理：不改 .git/hooks，而是把 core.hooksPath 指到本脚本旁边的 hooks/ 目录，
 * 这样钩子脚本随仓库版本管理，升级一次、所有已安装仓库立即生效。
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOKS = path.resolve(HERE, "hooks");

const args = new Set(process.argv.slice(2));
const GLOBAL = args.has("--global");
const UNINSTALL = args.has("--uninstall");
const STATUS = args.has("--status");

const git = (cwd, argv) => execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitSafe = (cwd, argv) => { try { return git(cwd, argv); } catch { return ""; } };
const isRepo = (dir) => gitSafe(dir, ["rev-parse", "--show-toplevel"]) !== "";
const toplevel = (dir) => path.resolve(gitSafe(dir, ["rev-parse", "--show-toplevel"]));

/** 本脚本所在仓库 + 其父目录（若父目录是仓库） */
function targets() {
  const self = toplevel(HERE);
  const out = [self];
  const parent = path.dirname(self);
  if (isRepo(parent)) out.push(toplevel(parent));
  return [...new Set(out)];
}

function status() {
  for (const repo of targets()) {
    const hp = gitSafe(repo, ["config", "--local", "--get", "core.hooksPath"]);
    console.log(`${repo}\n  core.hooksPath = ${hp || "(未设置)"}`);
  }
  const g = gitSafe(process.cwd(), ["config", "--global", "--get", "core.hooksPath"]);
  console.log(`全局 core.hooksPath = ${g || "(未设置)"}`);
}

function main() {
  if (!existsSync(path.join(HOOKS, "commit-msg")) || !existsSync(path.join(HOOKS, "post-commit"))) {
    console.error(`钩子目录不完整：${HOOKS}`);
    process.exit(1);
  }
  if (STATUS) return status();

  for (const repo of targets()) {
    if (UNINSTALL) {
      gitSafe(repo, ["config", "--local", "--unset", "core.hooksPath"]);
      console.log(`已卸载：${repo}`);
    } else {
      git(repo, ["config", "--local", "core.hooksPath", HOOKS]);
      console.log(`已安装：${repo} → ${HOOKS}`);
    }
  }

  if (GLOBAL) {
    if (UNINSTALL) {
      gitSafe(process.cwd(), ["config", "--global", "--unset", "core.hooksPath"]);
      console.log("已取消全局 core.hooksPath");
    } else {
      git(process.cwd(), ["config", "--global", "core.hooksPath", HOOKS]);
      console.log(`已设为全局默认：${HOOKS}`);
    }
  }

  if (!UNINSTALL) {
    console.log("\n验证：git log --oneline -1 && head -20 CHANGELOG.md");
    console.log("提示：钩子依赖 PATH 里的 node；若在 GUI 客户端提交失败，检查 PATH。");
  }
}

main();
