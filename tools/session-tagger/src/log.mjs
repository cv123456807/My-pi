/**
 * 日志层：把状态渲染成人类可读的 Markdown
 *
 * 重心已从「标签 diff」改为「任务发展概要」：
 *   1. 当前状态（覆盖式，只留最新一版）—— 扫一眼就知道在干什么
 *   2. 阶段时间线（append-only）        —— 任务怎么一步步走到现在
 *   3. 标签（辅助索引，压缩成一行）      —— 只给检索用，不再占据版面
 *
 * 仍然遵守「状态即真相」：日志完全由 state 渲染，所以可随时全量重生成。
 * 不使用 <details>/<table 嵌套> 等结构 —— 前端 md() 只实现了基础语法。
 */
import { writeFile, mkdir } from "node:fs/promises";
import { STATE_DIR, logPath } from "./config.mjs";
import { stageFlow } from "./stage.mjs";
import { orderedTimeline } from "./store.mjs";

const pad = (n) => String(n).padStart(2, "0");
const fmtDate = (iso) => {
  if (!iso) return "-";
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fmtClock = (iso) => {
  if (!iso) return "--:--";
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const num = (n) => (n || 0).toLocaleString("en-US");
/** 表格/行内语法兜底：避免内容里的竖线、反引号破坏渲染 */
const cell = (s) => String(s || "").replace(/\|/g, "／").replace(/`/g, "'").replace(/\n/g, " ").trim();
const KIND = { intent: "意图", result: "产出", flag: "待确认" };

/** 下一步：从时间线尾部推（确定性，0 token） */
function nextStep(state) {
  const tl = orderedTimeline(state);
  const last = tl[tl.length - 1];
  if (!last) return "";
  if (last.kind === "flag") return `确认是否完成：${last.text}`;
  if (last.kind === "intent") return `进行中：${last.text}`;
  return "";
}

export function renderLog(state) {
  const t = state.totals || {};
  const tl = orderedTimeline(state);
  const flow = stageFlow(tl);
  const lines = [];

  lines.push(`# ${state.title || "(未命名会话)"}`, "");
  lines.push(`> 会话文件：\`${state.file}\``);
  lines.push(`> 会话 ID：\`${state.sessionId}\``);
  const nIntent = tl.filter((e) => e.kind === "intent").length;
  const nResult = tl.filter((e) => e.kind === "result").length;
  lines.push(
    `> 阶段：**${state.stage || "-"}** · 模型更新 ${state.updates || 0} 次 · 意图 ${nIntent} 条 / 产出 ${nResult} 条 · 覆盖 ${t.turns || 0} 轮`,
  );
  lines.push(
    `> 累计：输入 **${num(t.tokensIn)}** / 输出 **${num(t.tokensOut)}** tokens · 成本 **$${(t.cost || 0).toFixed(5)}** · 兜底 ${t.fallbacks || 0} 次`,
  );
  lines.push(`> 最近更新：${fmtDate(state.updatedAt)}`, "");

  // ---- 1. 当前状态（覆盖式） ----
  lines.push("## 当前状态", "");
  lines.push("| 项 | 内容 |", "| --- | --- |");
  lines.push(`| 阶段 | ${cell(state.stage) || "-"}${state.stageAt ? `（自 ${fmtClock(state.stageAt)}）` : ""} |`);
  lines.push(`| 正在做 | ${cell(state.now) || "-"} |`);
  if (state.brief) lines.push(`| 负责 | ${cell(state.brief)} |`);
  if (state.summary) lines.push(`| 最近结论 | ${cell(state.summary)} |`);
  const nx = nextStep(state);
  if (nx) lines.push(`| 下一步 | ${cell(nx)} |`);
  lines.push("");

  // ---- 2. 阶段时间线（主输出） ----
  lines.push("## 阶段时间线", "");
  lines.push("> 意图 = 用户要做什么 · 产出 = 助手实际交付了什么 · 待确认 = 意图可能没达成", "");
  if (!tl.length) {
    lines.push("_还没有记录：等下一轮问答结束，或手动触发一次更新_", "");
  } else {
    for (const e of tl) {
      const tag = e.kind === "flag" ? "**待确认**" : `**${KIND[e.kind] || e.kind}**`;
      const st = e.stage ? ` · ${e.stage}` : "";
      lines.push(`- \`${fmtClock(e.at)}\` ${tag} ${cell(e.text)}${st}`);
    }
    lines.push("");
  }

  // ---- 3. 阶段流转 ----
  if (flow.length) {
    lines.push("## 阶段流转", "");
    lines.push(`\`${flow.join(" → ")}\` · 共 ${Math.max(0, flow.length - 1)} 次推进`, "");
  }

  // ---- 4. 标签（辅助索引，压缩） ----
  lines.push("## 标签（辅助索引）", "");
  if (!state.tags?.length) {
    lines.push("_暂无标签_", "");
  } else {
    lines.push(state.tags.map((g) => `\`${cell(g.n)}\` ${Number(g.w || 0).toFixed(2)}`).join(" · "), "");
  }

  // ---- 5. 更新明细（折叠为最近 5 条的紧凑列表，仅供排障） ----
  const history = [...(state.history || [])].reverse().slice(0, 5);
  if (history.length) {
    lines.push("## 更新明细（最近 5 次）", "");
    for (const h of history) {
      const bits = [`\`${fmtClock(h.at)}\``, h.reason || "update"];
      if (h.rebuild) bits.push("全量重建");
      bits.push(`${h.newTurns ?? 0} 轮`);
      if (h.added?.length) bits.push(`+${h.added.map((x) => `\`${cell(x)}\``).join(" ")}`);
      if (h.dropped?.length) bits.push(`-${h.dropped.map((x) => `\`${cell(x)}\``).join(" ")}`);
      bits.push(h.fallback ? "本地兜底" : `${num(h.tokensIn)}→${num(h.tokensOut)}t · $${(h.cost || 0).toFixed(5)}`);
      lines.push(`- ${bits.join(" · ")}`);
    }
    lines.push("");
  }

  lines.push("---", "", `<sub>由 session-tagger 自动生成 · ${fmtDate(state.updatedAt || new Date().toISOString())}</sub>`, "");
  return lines.join("\n");
}

export async function writeLog(state) {
  await mkdir(STATE_DIR, { recursive: true });
  const md = renderLog(state);
  await writeFile(logPath(state.sessionId), md, "utf8");
  return md;
}
