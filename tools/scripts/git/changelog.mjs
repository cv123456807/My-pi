#!/usr/bin/env node
/**
 * 全自动更新日志 / 版本记录（git 钩子驱动）
 *
 * 模式：
 *   commit-msg <file>   校验提交信息是否符合 Conventional Commits（不合格直接拒绝）
 *   post-commit         按提交类型自动写 CHANGELOG.md，并按 semver 更新 VERSION，
 *                       然后把这两个文件 amend 进同一个提交（一次提交 = 代码 + 日志）
 *   seed                按现有 git 历史回填 CHANGELOG.md（首次接入时用）
 *   init                只创建 CHANGELOG.md / VERSION 骨架
 *   tag                 给当前 VERSION 打注解标签 v<x.y.z>
 *   show                打印当前版本与最近的日志
 *
 * 版本规则（semver）：
 *   feat! / BREAKING CHANGE → major
 *   feat                    → minor
 *   fix / perf / refactor / revert → patch
 *   其余（docs/test/build/ci/style/chore）→ 不升版本，记入「未发布」
 *
 * 文档结构（自动归一化）：`## [未发布]` 永远在最前，版本段落按 semver 从新到旧。
 *
 * 边界：只用 git CLI 与 node 内置模块；不联网、不读密钥。
 * 安全：钩子触发的 amend 一律带 PI_CHANGELOG_AMEND=1，避免递归。
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

const TYPES = {
  feat: { icon: "✨", label: "功能", bump: "minor" },
  fix: { icon: "🐛", label: "修复", bump: "patch" },
  perf: { icon: "⚡", label: "性能", bump: "patch" },
  refactor: { icon: "♻️", label: "重构", bump: "patch" },
  docs: { icon: "📝", label: "文档", bump: null },
  test: { icon: "✅", label: "测试", bump: null },
  build: { icon: "📦", label: "构建", bump: null },
  ci: { icon: "👷", label: "CI", bump: null },
  style: { icon: "💄", label: "样式", bump: null },
  chore: { icon: "🔧", label: "杂项", bump: null },
  revert: { icon: "⏪", label: "回滚", bump: "patch" },
};

const SUBJECT_RE = /^(feat|fix|perf|refactor|docs|test|build|ci|style|chore|revert)(?:\(([^()\r\n]{1,40})\))?(!)?:[ \t]+(\S.{0,199})$/;
const SKIP_ENV = "PI_CHANGELOG_SKIP";
const HEADER = [
  "# 更新日志",
  "",
  "> 由 git 钩子自动维护：每次提交按类型写入对应版本段落，并把日志 amend 进同一个提交。",
  "> 手工编辑请保留 `## [未发布]` 与 `## [x.y.z] - YYYY-MM-DD` 两种标题。",
  "",
].join("\n");

const git = (args, opts = {}) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
const gitSafe = (args, opts = {}) => {
  try { return git(args, opts); } catch { return ""; }
};

const today = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const repoRoot = () => {
  const top = gitSafe(["rev-parse", "--show-toplevel"]);
  return top ? path.resolve(top) : process.cwd();
};

// ---------------- 提交信息 ----------------
export function parseSubject(subject) {
  const s = String(subject || "").trim();
  if (/^(Merge |Revert |fixup!|squash!)/.test(s)) return { skip: true, subject: s };
  const m = s.match(SUBJECT_RE);
  if (!m) return { error: true, subject: s };
  return { type: m[1], scope: m[2] || "", breaking: !!m[3], desc: m[4].trim(), subject: s };
}

function validateMessage(file) {
  const raw = readFileSync(file, "utf8");
  const subject = raw.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim() || "";
  const parsed = parseSubject(subject);
  if (parsed.skip || !parsed.error) return 0;
  console.error([
    "提交信息不符合 Conventional Commits，已拒绝提交。",
    "",
    "格式：<类型>(<范围>): <描述>",
    "  类型：feat fix perf refactor docs test build ci style chore revert",
    "  范围：可选，例如 viewer / tagger / graph",
    "  破坏性变更：类型后加 !，或在正文写 BREAKING CHANGE: ...",
    "",
    "示例：",
    "  feat(graph): 支持父子依赖边",
    "  fix(viewer): 结果卡模板不再被误判",
    "  docs: 补充 git 流程说明",
    "",
    `当前：${subject || "(空)"}`,
  ].join("\n"));
  return 1;
}

// ---------------- 版本 ----------------
const readVersion = () => {
  const f = path.join(repoRoot(), "VERSION");
  if (!existsSync(f)) return "0.0.0";
  const m = readFileSync(f, "utf8").trim().match(/^\d+\.\d+\.\d+/);
  return m ? m[0] : "0.0.0";
};

export function bumpVersion(version, level) {
  const [a, b, c] = String(version).split(".").map((n) => parseInt(n, 10) || 0);
  if (level === "major") return `${a + 1}.0.0`;
  if (level === "minor") return `${a}.${b + 1}.0`;
  if (level === "patch") return `${a}.${b}.${c + 1}`;
  return `${a}.${b}.${c}`;
}

const cmpVersion = (x, y) => {
  const ax = String(x).split(".").map(Number);
  const ay = String(y).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((ax[i] || 0) !== (ay[i] || 0)) return (ax[i] || 0) - (ay[i] || 0);
  return 0;
};

// ---------------- 文档结构 ----------------
function ensureChangelog(root) {
  const f = path.join(root, "CHANGELOG.md");
  if (!existsSync(f)) writeFileSync(f, `${HEADER}\n## [未发布]\n`, "utf8");
  return f;
}

function ensureVersion(root) {
  const f = path.join(root, "VERSION");
  if (!existsSync(f)) writeFileSync(f, "0.1.0\n", "utf8");
  return f;
}

const sectionVersion = (header) => {
  const m = String(header).match(/^## \[([^\]]+)\]/);
  return m ? m[1] : "";
};

/** 拆成前言 + 各 `## [..]` 段落 */
function splitDoc(text) {
  const preamble = [];
  const sections = [];
  let cur = null;
  for (const line of text.split("\n")) {
    if (/^## \[/.test(line)) {
      if (cur) sections.push(cur);
      cur = { header: line, body: [] };
    } else if (cur) cur.body.push(line);
    else preamble.push(line);
  }
  if (cur) sections.push(cur);
  return { preamble, sections };
}

/** 段落正文排版：一个空行开头，空行分隔子标题，去掉多余空行 */
function tidyBody(bodyLines) {
  const out = [];
  for (const raw of bodyLines) {
    const line = String(raw).replace(/\s+$/, "");
    if (line === "") {
      if (!out.length || out[out.length - 1] === "") continue;
      out.push("");
      continue;
    }
    if (/^#{3,6} /.test(line) && out.length && out[out.length - 1] !== "") out.push("");
    out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.length ? `\n\n${out.join("\n")}` : "";
}

/** 归一化：未发布永远在最前，版本段落从新到旧 */
export function normalizeDoc(text) {
  const { preamble, sections } = splitDoc(text);
  const isUnreleased = (s) => /^## \[未发布/.test(s.header);
  const unreleased = sections.find(isUnreleased) || { header: "## [未发布]", body: [] };
  const versions = sections
    .filter((s) => !isUnreleased(s) && /^\d+\.\d+\.\d+/.test(sectionVersion(s.header)))
    .sort((a, b) => cmpVersion(sectionVersion(b.header), sectionVersion(a.header)));
  const fmt = (s) => `${s.header}${tidyBody(s.body)}`;
  const pre = preamble.join("\n").replace(/\s+$/, "");
  const body = [pre, fmt(unreleased), ...versions.map(fmt)].filter(Boolean).join("\n\n");
  return `${body}\n`;
}

// ---------------- 条目 ----------------
const bullet = (entry) => `- ${entry.scope ? `**${entry.scope}**：` : ""}${entry.desc}`;
/** 幂等键：范围 + 描述（amend 后哈希会变，不能用哈希） */
const entryKey = (entry) => `${entry.scope || ""}|${entry.desc}`;

function topEntryKey(text) {
  const m = String(text).match(/^## \[[^\]]+\][\s\S]*?\n- (.*)$/m);
  if (!m) return "";
  const line = m[1].trim();
  const sm = line.match(/^\*\*([^*]+)\*\*：(.+)$/);
  return sm ? `${sm[1]}|${sm[2].trim()}` : `|${line}`;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function applyEntry(text, entry) {
  const meta = TYPES[entry.type] || { icon: "🔧", label: "其他", bump: null };
  const bump = entry.breaking ? "major" : (meta.bump || null);
  const current = entry.version || readVersion();
  const head = `### ${meta.icon} ${meta.label}`;

  if (bump) {
    const next = bumpVersion(current, bump);
    const out = `${text.replace(/\s*$/, "")}\n\n## [${next}] - ${entry.date}\n\n${head}\n\n${bullet(entry)}\n`;
    return { text: normalizeDoc(out), version: next, bumped: true };
  }

  const lines = text.split("\n");
  let ui = lines.findIndex((l) => /^## \[未发布\]/.test(l));
  if (ui < 0) {
    lines.push("## [未发布]");
    ui = lines.length - 1;
  }
  let end = lines.length;
  for (let i = ui + 1; i < lines.length; i++) {
    if (/^## \[/.test(lines[i])) { end = i; break; }
  }
  const hi = lines.findIndex((l, i) => i > ui && i < end && l.trim() === head);
  if (hi >= 0) {
    // 已有该类型子标题：插到它下面的第一条记录之前
    let pos = hi + 1;
    while (pos < end && lines[pos].trim() === "") pos++;
    lines.splice(pos, 0, bullet(entry));
  } else {
    // 新类型子标题：紧跟在「未发布」后面
    lines.splice(ui + 1, 0, "", head, "", bullet(entry));
  }
  return { text: normalizeDoc(lines.join("\n")), version: current, bumped: false };
}

// ---------------- post-commit ----------------
const currentBranch = () => gitSafe(["symbolic-ref", "--short", "-q", "HEAD"]);

/** 默认分支：可用 `git config pi.changelogBranch <name>` 覆盖 */
function defaultBranch() {
  const cfg = gitSafe(["config", "--get", "pi.changelogBranch"]);
  if (cfg) return cfg.trim();
  for (const b of ["main", "master"]) {
    if (gitSafe(["rev-parse", "-q", "--verify", `refs/heads/${b}`])) return b;
  }
  return currentBranch();
}

function entryOf(subject, date, body) {
  const parsed = parseSubject(subject);
  if (!parsed || parsed.skip || parsed.error) return null;
  return {
    type: parsed.type,
    scope: parsed.scope,
    desc: parsed.desc,
    date: date || today(),
    breaking: parsed.breaking || /BREAKING[ -]CHANGE:/i.test(body || ""),
    version: "",
  };
}

/**
 * 最近 N 条非合并提交（旧 → 新）。
 * 用「扫描尾部 + 按内容去重」而不是「只记当前这一条」，好处：
 *   - 合并 / squash / 钩子失败后，下一次提交会自动补齐；
 *   - rebase 后哈希变了但内容相同，不会重复记录；
 *   - 不需要额外状态文件，CHANGELOG.md 本身就是快照。
 */
const SYNC_LIMIT = 30;
function recentEntries(limit = SYNC_LIMIT) {
  const out = gitSafe(["log", `-n${limit}`, "--no-merges", "--pretty=%s%x1f%cs%x1f%b%x1e"]);
  if (!out) return [];
  const list = [];
  for (const chunk of out.split("\x1e")) {
    const raw = chunk.trim();
    if (!raw) continue;
    const [subject, date, body] = raw.split("\x1f");
    const e = entryOf(subject, date, body);
    if (e) list.push(e);
  }
  return list.reverse(); // 旧 → 新，保证版本号递增
}

/** 写入条目 + 升版本 + amend 进当前提交 */
function applyAndAmend(root, entries, label) {
  const file = ensureChangelog(root);
  ensureVersion(root);
  const before = readFileSync(file, "utf8");
  let text = before;
  let version = readVersion();
  let added = 0;
  for (const e of entries) {
    e.version = version;
    if (text.includes(bullet(e))) continue; // 已经记过（amend / 重复扫描）
    const r = applyEntry(text, e);
    if (r.text === text) continue;
    text = r.text;
    version = r.version;
    added += 1;
  }
  if (!added) return { added: 0, version };

  writeFileSync(file, text, "utf8");
  writeFileSync(path.join(root, "VERSION"), `${version}\n`, "utf8");

  // 合并创建时 MERGE_HEAD 还在，git 不允许 amend：留成暂存改动，由下次提交带上
  if (gitSafe(["rev-parse", "-q", "--verify", "MERGE_HEAD"])) {
    gitSafe(["add", "CHANGELOG.md", "VERSION"]);
    console.error(`[changelog] 已写入 v${version}（+${added} 条）；当前在合并中，已暂存，随下次提交生效`);
    return { added, version };
  }

  try {
    git(["add", "CHANGELOG.md", "VERSION"]);
    git(["commit", "--amend", "--no-edit", "--no-verify"], {
      env: { ...process.env, PI_CHANGELOG_AMEND: "1", [SKIP_ENV]: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    console.error(`[changelog] 已记录 v${version}（+${added} 条） · ${label}`);
  } catch (err) {
    console.error("[changelog] 日志写入失败（代码已提交，可手动 git add CHANGELOG.md VERSION && git commit --amend）：", err.message);
  }
  return { added, version };
}

function postCommit() {
  if (process.env[SKIP_ENV] === "1" || process.env.PI_CHANGELOG_AMEND === "1") return 0;
  // rebase / cherry-pick / am：历史重放，不重复记录
  if (/rebase|cherry-pick|format-patch/i.test(process.env.GIT_REFLOG_ACTION || "")) return 0;

  // 非默认分支不写日志：避免多条分支同时改 CHANGELOG 造成冲突，合并回默认分支后自动补记
  const branch = currentBranch();
  const base = defaultBranch();
  if (branch && base && branch !== base) {
    console.error(`[changelog] 分支 ${branch} 不是默认分支 ${base}：本次不写日志，合并回 ${base} 后自动补记`);
    return 0;
  }

  applyAndAmend(repoRoot(), recentEntries(), gitSafe(["log", "-1", "--pretty=%s"]));
  return 0;
}

/** 手动补记（合并完不想等下一次提交时用） */
function syncCmd() {
  const r = applyAndAmend(repoRoot(), recentEntries(50), "手动 sync");
  if (!r.added) console.error("[changelog] 没有需要补记的提交");
  return 0;
}

// ---------------- seed / init / tag / show ----------------
function seed() {
  const root = repoRoot();
  const file = ensureChangelog(root);
  ensureVersion(root);
  let text = readFileSync(file, "utf8");
  let version = readVersion();
  const log = gitSafe(["log", "--reverse", "--pretty=%s%x1f%cs%x1f%b%x1e"]);
  if (!log) return 0;
  let count = 0;
  for (const chunk of log.split("\x1e")) {
    const raw = chunk.trim();
    if (!raw) continue;
    const [subject, date, body] = raw.split("\x1f");
    const parsed = parseSubject(subject);
    if (parsed.skip || parsed.error) continue;
    const entry = {
      type: parsed.type, scope: parsed.scope, desc: parsed.desc, date: date || today(),
      breaking: parsed.breaking || /BREAKING[ -]CHANGE:/i.test(body || ""), version,
    };
    if (text.includes(bullet(entry))) continue;
    const r = applyEntry(text, entry);
    text = r.text;
    if (r.bumped) {
      version = r.version;
      writeFileSync(path.join(root, "VERSION"), `${version}\n`, "utf8");
    }
    count += 1;
  }
  writeFileSync(file, text, "utf8");
  console.error(`[changelog] 已回填 ${count} 条历史记录；当前版本 v${readVersion()}`);
  return 0;
}

function tag() {
  const name = `v${readVersion()}`;
  if (gitSafe(["tag", "-l", name])) {
    console.error(`[changelog] 标签 ${name} 已存在`);
    return 0;
  }
  git(["tag", "-a", name, "-m", `release ${name}`]);
  console.error(`[changelog] 已打标签 ${name}`);
  return 0;
}

function show() {
  console.log(`版本: v${readVersion()}`);
  const f = path.join(repoRoot(), "CHANGELOG.md");
  if (!existsSync(f)) return console.log("(还没有 CHANGELOG.md)");
  const text = readFileSync(f, "utf8");
  console.log(text.split("\n").slice(0, 28).join("\n"));
  return 0;
}

// ---------------- 入口 ----------------
const [mode, arg] = process.argv.slice(2);
let code = 0;
switch (mode) {
  case "commit-msg": code = validateMessage(arg); break;
  case "post-commit": code = postCommit(); break;
  case "sync": code = syncCmd(); break;
  case "seed": code = seed(); break;
  case "init": ensureChangelog(repoRoot()); ensureVersion(repoRoot()); console.error(`[changelog] 已初始化 v${readVersion()}`); break;
  case "tag": code = tag(); break;
  case "show": code = show(); break;
  default:
    console.error("用法: node changelog.mjs <commit-msg <file>|post-commit|sync|seed|init|tag|show>");
    code = 1;
}
process.exit(code);
