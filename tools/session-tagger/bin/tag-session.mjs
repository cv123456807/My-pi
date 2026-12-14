#!/usr/bin/env node
/**
 * CLI 入口
 *
 *   node bin/tag-session.mjs --session <jsonl 路径> [--reason shutdown] [--force] [--json]
 *   node bin/tag-session.mjs --all [--force]        为所有会话补标签（首次上线/重建用）
 *   node bin/tag-session.mjs --list                 列出已生成的标签
 */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { SESSIONS_DIR, STATE_DIR, sessionIdOf } from "../src/config.mjs";
import { updateSession } from "../src/tagger.mjs";
import { updateIntent, updateOutcome } from "../src/fast.mjs";
import { loadState, appendTimeline } from "../src/store.mjs";
import { stageFlow } from "../src/stage.mjs";
import { writeLog } from "../src/log.mjs";
import { readFile } from "node:fs/promises";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};

async function allSessions() {
  const out = [];
  for (const d of await readdir(SESSIONS_DIR, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = join(SESSIONS_DIR, d.name);
    for (const f of await readdir(dir)) if (f.endsWith(".jsonl")) out.push(join(dir, f));
  }
  return out;
}

async function main() {
  if (has("--digest")) {
    // 给「另一个 pi 会话」看的项目摘要：会话 -> 负责模块 + 关键标签（0 token，只读本地）
    const files = [];
    try {
      for (const f of await readdir(STATE_DIR)) if (f.endsWith(".json")) files.push(join(STATE_DIR, f));
    } catch {}
    const rows = [];
    for (const f of files) {
      const s = JSON.parse(await readFile(f, "utf8"));
      rows.push(s);
    }
    rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    console.log("# pi 会话模块摘要（供协作者快速了解各会话负责什么）\n");
    for (const s of rows) {
      const tags = (s.tags || []).slice(0, 6).map((t) => t.n).join(" / ");
      console.log(`- 会话：${s.title || "(未命名)"}`);
      console.log(`  阶段：${s.stage || "-"}${s.now ? ` · 正在做：${s.now}` : ""}`);
      console.log(`  负责：${s.brief || s.summary || "-"}`);
      console.log(`  时间线：${(s.timeline || []).length} 条`);
      console.log(`  标签：${tags || "-"}`);
      console.log(`  更新：${s.updates || 0} 次 · ${String(s.updatedAt || "").slice(0, 16).replace("T", " ")}`);
    }
    return;
  }

  if (has("--report")) {
    // 回测基线：阶段分布 + 时间线长度 + 成本（不调模型，只读状态）
    const files = [];
    try {
      for (const f of await readdir(STATE_DIR)) if (f.endsWith(".json")) files.push(join(STATE_DIR, f));
    } catch {}
    const rows = [];
    for (const f of files) {
      try { rows.push(JSON.parse(await readFile(f, "utf8"))); } catch {}
    }
    rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    const dist = {};
    let cost = 0, tin = 0, tout = 0, tl = 0, flagged = 0;
    for (const s of rows) {
      dist[s.stage || "-"] = (dist[s.stage || "-"] || 0) + 1;
      cost += s.totals?.cost || 0;
      tin += s.totals?.tokensIn || 0;
      tout += s.totals?.tokensOut || 0;
      tl += (s.timeline || []).length;
      flagged += (s.timeline || []).filter((e) => e.kind === "flag").length;
    }
    console.log(`# 回测基线（${rows.length} 个会话）\n`);
    console.log(`| 指标 | 值 |`);
    console.log(`| --- | --- |`);
    console.log(`| 阶段分布 | ${Object.entries(dist).map(([k, v]) => `${k}:${v}`).join(" · ")} |`);
    console.log(`| 时间线条目 | ${tl}（平均 ${rows.length ? (tl / rows.length).toFixed(1) : 0}/会话） |`);
    console.log(`| 待确认标记 | ${flagged} |`);
    console.log(`| 累计 token | ${tin} → ${tout} |`);
    console.log(`| 累计成本 | $${cost.toFixed(4)}（平均 $${rows.length ? (cost / rows.length).toFixed(5) : 0}/会话） |`);
    console.log(`\n## 逐会话\n`);
    console.log(`| 标题 | 阶段 | 流转 | 时间线 | 成本 |`);
    console.log(`| --- | --- | --- | --- | --- |`);
    for (const s of rows) {
      const flow = stageFlow(s.timeline || []).join("→") || "-";
      console.log(`| ${(s.title || "(未命名)").replace(/\|/g, "／")} | ${s.stage || "-"} | ${flow} | ${(s.timeline || []).length} | $${(s.totals?.cost || 0).toFixed(5)} |`);
    }
    return;
  }

  if (has("--list")) {
    const files = [];
    try {
      for (const f of await readdir(STATE_DIR)) if (f.endsWith(".json")) files.push(join(STATE_DIR, f));
    } catch { /* 还没有 */ }
    if (!files.length) return console.log("(还没有任何标签)");
    for (const f of files) {
      const s = JSON.parse(await readFile(f, "utf8"));
      console.log(`${s.title || "(未命名)"}\n  标签: ${(s.tags || []).map((t) => `${t.n}(${t.w.toFixed(2)})`).join(" ") || "-"}\n  更新 ${s.updates} 次 · ${s.sessionId}`);
    }
    return;
  }

  const stamp = () => new Date().toISOString().slice(11, 19);

  if (has("--timeline")) {
    // 只重建时间线（意图 + 产出，全部 0 token），并把标题从 brief 升级。不动标签/摘要。
    const files = has("--all") ? (await allSessions()).sort() : [val("--session") || val("-s")].filter(Boolean);
    if (!files.length) return console.error("用法: --timeline --all | --timeline --session <file>");
    const { leadClause } = await import("../src/stage.mjs");
    const { saveState } = await import("../src/store.mjs");
    const { writeLog } = await import("../src/log.mjs");
    for (const file of files) {
      try {
        await updateIntent({ file, force: true });
        await updateOutcome({ file, force: true });
        const sid = sessionIdOf(file);
        const st = await loadState(sid, file);
        const lead = leadClause(st.brief || "");
        if (lead && st.titleSource !== "manual") {
          st.title = lead;
          st.titleSource = "brief";
        }
        await saveState(st);
        await writeLog(st);
        console.log(`${stamp()} ${(st.title || "-").slice(0, 24)}  时间线 ${(st.timeline || []).length} 条 · ${st.stage || "-"}`);
      } catch (err) {
        console.error(`${stamp()} 失败 ${file}: ${err.message}`);
      }
    }
    return;
  }

  if (has("--all")) {
    const files = (await allSessions()).sort();
    console.log(`共 ${files.length} 个会话`);
    for (const file of files) {
      try {
        // 先快通道（0 token，写意图/阶段/时间线），再产出，最后慢通道（模型确认与标签）
        const f = await updateIntent({ file, force: has("--force") });
        const o = await updateOutcome({ file, force: has("--force") });
        const r = await updateSession({ file, force: has("--force"), reason: "backfill" });
        console.log(
          `${stamp()} ${r.skipped ? "跳过" : "完成"} 阶段=${r.stage || "-"} 意图=${f.newIntents ?? 0} 产出=${o.newResults ?? 0} r=${r.newTurns ?? 0} tags=${(r.tags || []).map((t) => t.n).join(",") || "-"}`,
        );
      } catch (err) {
        console.error(`${stamp()} 失败 ${file}: ${err.message}`);
      }
    }
    return;
  }

  const file = val("--session") || val("-s");
  if (!file) {
    console.error("用法: tag-session.mjs --session <file.jsonl> | --all | --list | --digest | --report");
    process.exit(2);
  }
  const reason = val("--reason") || "manual";

  // 快通道：只读用户输入，0 token
  if (reason === "intent" || has("--intent")) {
    const f = await updateIntent({ file, force: has("--force") });
    if (has("--json")) return console.log(JSON.stringify(f, null, 1));
    if (f.skipped) return console.log(`跳过：${f.reason}`);
    return console.log(`⚡ 意图 +${f.newIntents} 条 → 阶段=${f.stage} 正在做=${f.now}（0 token）`);
  }

  const r = await updateSession({ file, force: has("--force"), reason });
  if (has("--json")) return console.log(JSON.stringify(r, null, 1));
  if (r.skipped) return console.log(`跳过：${r.reason}`);
  console.log(`✅ ${r.newTurns} 轮 -> 阶段=${r.stage || "-"} ${r.tags.map((t) => `${t.n}(${t.w.toFixed(2)})`).join(" ")}`);
  console.log(`   采样 ${r.sampled} 轮 / ${r.chars} 字符 · ${r.fallback ? "本地兜底" : `${r.usage.input}→${r.usage.output} tokens · $${r.cost.toFixed(5)}`}`);
}

main().catch((err) => {
  console.error("失败:", err.message);
  process.exit(1);
});
