/**
 * 任务卡标题：把「标签日志」+「原标题」合成一句核心任务标题。
 *
 * 边界：只消费 session-tagger 的产物，不重复打标；模型调用复用它的 callLLM。
 *
 * 数据来源（~/.pi/agent/session-tags/<sid>.json）：
 *   tags     当前标签 + 权重（标签日志的结论）
 *   brief    模块职责（给协作者看的一句话）
 *   summary  一句话总结
 *   history  最近几次更新记录（新增/淘汰/提升）
 *
 * 规则（标题权重从高到低）：
 *   1) 基线标题（手填原标题优先，否则上一版结论）权重最高：
 *      它已经覆盖当前高权重标签时原样采用，0 token；
 *   2) 只有当标签日志的「方向」明显变了——覆盖率跌破下限 + 至少 2 个独立新方向 +
 *      连续 2 次判定一致——才调模型重组（模型可以原样返回基线）；
 *   3) 手改后 10 分钟内不自动重组（防手滑被盖）；
 *   4) 模型失败 / 还没有标签时，用本地规则兜底：brief -> 当前意图 -> 标签 -> summary；
 *   5) 最终标题会**回写**到会话状态（state.title）并重生成日志，
 *      保证「任务卡标题」与「日志首行」永远一致。
 *
 * 成本：一次重组 ≈ $0.00015；标签没变 / 方向没变 → 0 调用。
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { GRAPH_DIR } from "../session-graph/src/store.mjs";
import { callLLM, parseJsonLoose } from "../session-tagger/src/llm.mjs";
import { statePath } from "../session-tagger/src/config.mjs";
import { loadState, saveState } from "../session-tagger/src/store.mjs";
import { writeLog } from "../session-tagger/src/log.mjs";

export const TITLES_FILE = process.env.PI_TITLES_FILE || path.join(GRAPH_DIR, "titles.json");
export const TITLE_MAX = 16;
/** 旧口径（保留兼容）：参与「方向」判断的标签权重下限 */
export const HEAVY = 0.45;

/**
 * 标题重组判定参数（全部可调，也都可测）
 *   MIN_COVERAGE  基线标题对高权重标签的覆盖率低于此值，才算「方向变了」
 *   MIN_NOVEL_W   未被覆盖的新方向权重和门槛
 *   MIN_NOVEL_N   至少几个独立新方向（单个新标签不改标题，避免噪声）
 *   PERSIST       连续 N 次判定成立才重组（跳过一次性的标签尖尖）
 *   COOLDOWN_MS   手改后的保护期
 */
export const TITLE_RULES = {
  HEAVY: 0.45,
  MIN_COVERAGE: 0.5,
  MIN_NOVEL_W: 1.2,
  MIN_NOVEL_N: 2,
  PERSIST: 2,
  COOLDOWN_MS: 10 * 60 * 1000,
};

/* ==================== 可调参数（前端滑杆） ==================== */

/** 参数文件：改一次全图生效，重启不丢 */
export const TITLE_RULES_FILE = process.env.PI_TITLE_RULES_FILE || path.join(GRAPH_DIR, "title-rules.json");

/** 每个参数的合法区间 + 中文说明（前端直接拿来渲染滑杆） */
export const RULE_META = [
  { key: "MIN_COVERAGE", label: "覆盖率下限", min: 0.2, max: 0.9, step: 0.05, hint: "基线标题覆盖不了这么多比例的标签权重，才算方向变了" },
  { key: "MIN_NOVEL_W", label: "新方向权重和", min: 0.3, max: 4, step: 0.1, hint: "未被标题覆盖的标签权重之和门槛" },
  { key: "MIN_NOVEL_N", label: "新方向个数", min: 1, max: 5, step: 1, hint: "至少几个独立新方向（防止单个侧题改标题）" },
  { key: "PERSIST", label: "连续版本数", min: 1, max: 5, step: 1, hint: "连续几个标签版本都判定漂移才真的重组" },
  { key: "HEAVY", label: "标签权重下限", min: 0.2, max: 0.9, step: 0.05, hint: "低于这个权重的标签不参与方向判断" },
  { key: "COOLDOWN_MIN", label: "手改保护期(分)", min: 0, max: 60, step: 5, hint: "手改标题后多少分钟内不自动重组", derived: "COOLDOWN_MS" },
];

let rulesCache = null;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** 归一化 + 钳住区间，非法值一律回退默认 */
export function normalizeRules(patch = {}, base = TITLE_RULES) {
  const num = (k, lo, hi, fallback) => {
    const v = Number(patch[k]);
    return Number.isFinite(v) ? clamp(v, lo, hi) : fallback;
  };
  const cooldownMin = Number.isFinite(Number(patch.COOLDOWN_MIN))
    ? clamp(Number(patch.COOLDOWN_MIN), 0, 60)
    : Math.round((Number.isFinite(Number(patch.COOLDOWN_MS)) ? Number(patch.COOLDOWN_MS) : base.COOLDOWN_MS) / 60000);
  return {
    HEAVY: num("HEAVY", 0.2, 0.9, base.HEAVY),
    MIN_COVERAGE: num("MIN_COVERAGE", 0.2, 0.95, base.MIN_COVERAGE),
    MIN_NOVEL_W: num("MIN_NOVEL_W", 0.3, 4, base.MIN_NOVEL_W),
    MIN_NOVEL_N: Math.round(num("MIN_NOVEL_N", 1, 5, base.MIN_NOVEL_N)),
    PERSIST: Math.round(num("PERSIST", 1, 5, base.PERSIST)),
    COOLDOWN_MS: Math.round(cooldownMin * 60000),
  };
}

/** 当前生效参数（同步，供 shouldRecompose 用） */
export function titleRules() {
  return rulesCache || TITLE_RULES;
}

/** 读参数文件（ready() 里调一次） */
export async function loadRules() {
  if (rulesCache) return rulesCache;
  try {
    rulesCache = normalizeRules(JSON.parse(await readFile(TITLE_RULES_FILE, "utf8")));
  } catch {
    rulesCache = { ...TITLE_RULES };
  }
  return rulesCache;
}

/** 改参数：钳区间 → 写盘 → 清标题缓存（新参数立即对所有会话生效） */
export async function setRules(patch = {}) {
  rulesCache = normalizeRules(patch, titleRules());
  try {
    await mkdir(path.dirname(TITLE_RULES_FILE), { recursive: true });
    await writeFile(TITLE_RULES_FILE, JSON.stringify(rulesCache, null, 1), "utf8");
  } catch {
    /* 写不了盘也只影响持久化，内存里照样生效 */
  }
  // 参数变了，之前的「已判定」结论作废：保留标题，清漂移计数
  for (const e of entries.values()) {
    if (e && !e.manualAt) e.driftRun = 0;
  }
  return rulesCache;
}

export const SYSTEM_PROMPT =
  "你是任务卡命名器。只输出严格 JSON，无解释、无 markdown 围栏：{\"title\":\"核心任务标题\"}。\n" +
  "规则：\n" +
  "1) 标题是「这个方块要做的核心任务」，动词开头（如「修复逻辑视图重复开窗」「实现任务卡标题自动汇总」）；\n" +
  "2) 必须是任务短语，不是对话摘要，不要罗列标签；\n" +
  "3) 当前标题是上一版结论（可能是用户手填的），权重最高：它仍能概括核心任务时**必须原样返回**，一个字都不要改；\n" +
  "4) 只有当「新方向」确实是这次的主要工作时才重组，可保留当前标题里仍成立的部分；\n" +
  "5) 技术名（session-tagger、pi、PowerShell、session-graph）原样保留大小写；\n" +
  "6) 不超过 16 个汉字/字符，不带书名号、引号、结尾标点。";

const nowIso = () => new Date().toISOString();

/** 归一化：去掉空白与常见标点，便于判断「标题是否已覆盖某个标签」 */
const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[\s\u3000_\-·/\\|,，.。:：;；"'`()（）\[\]【】「」<>《》+*#@!！?？、=]+/g, "");

/**
 * 标题是否已经覆盖某个标签（标题是标签的超集，或英文复合词的核心词命中）。
 * 例：标题「修复逻辑视图开窗」覆盖标签「逻辑视图」；
 *     标题「实现 session 图」覆盖标签「session-graph」的核心词 session。
 */
export function titleCovers(title, tag) {
  const t = norm(title);
  const g = norm(tag);
  if (!t || !g) return false;
  if (t.includes(g)) return true;
  if (/^[\x20-\x7f]+$/.test(g)) {
    const head = g.split(/[-_]/)[0];
    if (head.length >= 5 && t.includes(head)) return true;
  }
  return false;
}

/** 原标题没覆盖到的高权重标签 */
export function novelHeavyTags({ originTitle = "", tags = [] } = {}) {
  const title = String(originTitle || "").trim();
  if (!title) return [];
  return (tags || []).filter((t) => Number(t.w) >= HEAVY && !titleCovers(title, t.n));
}

/**
 * 是否需要调模型重组标题：
 *  - 没有手填标题 -> 需要（首版生成）；
 *  - 手填标题但出现明显不同的高权重标签 -> 需要。
 * 「明显」= 至少 2 个高权重标签没被覆盖，或 1 个权重很高（≥0.9）的标签没被覆盖。
 */
export function needsRebuild({ originTitle = "", tags = [] } = {}) {
  if (!String(originTitle || "").trim()) return true;
  const novel = novelHeavyTags({ originTitle, tags });
  return novel.length >= 2 || novel.some((t) => Number(t.w) >= 0.9);
}

/** 新标签是不是「已覆盖标签的细分/超集」（如 已覆盖「pi会话去重」→ 新「去重」） */
export function isRefinement(name, covered = []) {
  const n = norm(name);
  if (n.length < 2) return false;
  return covered.some((c) => {
    const k = norm(c);
    return !!k && (n.includes(k) || k.includes(n));
  });
}

/**
 * 量化「标题偏了多少」：
 *   coverage    基线标题覆盖了多少高权重标签（按权重）
 *   novel       真正的新方向（未覆盖且不是已覆盖标签的细分）
 *   novelWeight 新方向的权重和
 */
export function titleDrift({ originTitle = "", tags = [] } = {}) {
  const title = cleanTitle(originTitle);
  const floor = titleRules().HEAVY;
  const heavy = (tags || []).filter((t) => Number(t.w) >= floor);
  const totalWeight = heavy.reduce((a, t) => a + Number(t.w || 0), 0);
  const covered = heavy.filter((t) => (title ? titleCovers(title, t.n) : false));
  const names = covered.map((t) => t.n);
  const coveredWeight = covered.reduce((a, t) => a + Number(t.w || 0), 0);
  const novel = heavy.filter((t) => !covered.includes(t) && !isRefinement(t.n, names));
  return {
    totalWeight,
    coverage: totalWeight ? coveredWeight / totalWeight : 1,
    novel: novel.map((t) => t.n),
    novelWeight: novel.reduce((a, t) => a + Number(t.w || 0), 0),
  };
}

/**
 * 要不要重组标题（核心判定，纯函数）。
 *
 * 三道门槛缺一不可，再加一道持续性：
 *   1) 覆盖率跌破 MIN_COVERAGE（标题管不住现在的标签了）
 *   2) 新方向权重和 ≥ MIN_NOVEL_W（不是一两个淡标签）
 *   3) 独立新方向 ≥ MIN_NOVEL_N（单个新标签不改标题）
 *   4) 连续 PERSIST 次判定一致（跳过一次性的标签尖尖）
 * 另外：手改后 COOLDOWN_MS 内不重组，但仍然累积 driftRun。
 *
 * @returns {{recompose:boolean, reason:string, driftRun:number, drift:object}}
 */
export function shouldRecompose({ originTitle = "", tags = [], driftRun = 0, manualAt = null, now = Date.now() } = {}) {
  const R = titleRules();
  const base = cleanTitle(originTitle);
  if (!base) return { recompose: true, reason: "no-baseline", driftRun: 0, drift: titleDrift({ originTitle: "", tags }) };

  const drift = titleDrift({ originTitle: base, tags });
  const passes =
    drift.coverage < R.MIN_COVERAGE &&
    drift.novelWeight >= R.MIN_NOVEL_W &&
    drift.novel.length >= R.MIN_NOVEL_N;
  if (!passes) return { recompose: false, reason: "baseline-fits", driftRun: 0, drift };

  const at = manualAt ? Date.parse(manualAt) : NaN;
  if (Number.isFinite(at) && now - at < R.COOLDOWN_MS) {
    return { recompose: false, reason: "manual-cooldown", driftRun: (driftRun || 0) + 1, drift };
  }

  const run = (driftRun || 0) + 1;
  if (run < R.PERSIST) return { recompose: false, reason: "drift-pending", driftRun: run, drift };
  return { recompose: true, reason: "drift-confirmed", driftRun: run, drift };
}

/** 按语言感知截断，宁可在空格处断也不砍半个词 */
/**
 * 标题截断：不在词中间切断。
 * 模型偶尔会超出 16 字，硬切会得到「实现pi多子任务与CHANGEL」这种半截标题。
 * 规则：max 以内最后一个自然断点收尾；只能超过 max 时取最近断点（≤ hard）；完全无断点才硬切。
 */
export function clipTitle(s, max = TITLE_MAX, hard = max + 6) {
  const str = String(s || "").trim();
  if (!str) return "";
  // max 是软上限：只超一点点（≤ hard）就整句留着，宁可长一点也不要半截
  if (str.length <= hard) return str;
  const cuts = [];
  for (const m of str.matchAll(/[\s、，,·:：]/g)) cuts.push(m.index);
  for (const m of str.matchAll(/的/g)) if (m.index > 0) cuts.push(m.index);
  const floor = max * 0.45;
  const within = cuts.filter((i) => i >= floor && i <= max);
  let at;
  if (within.length) at = Math.max(...within);
  else {
    const beyond = cuts.filter((i) => i > max && i <= hard);
    at = beyond.length ? Math.min(...beyond) : Math.min(hard, str.length);
  }
  return str.slice(0, at).replace(/[\s、，,·:：]+$/, "").trim();
}

/** 去掉模型常带的装饰：引号、书名号、结尾标点、「核心任务：」前缀 */
export function cleanTitle(raw) {
  let s = String(raw || "").trim();
  // 先剥引号/书名号，再剥「核心任务：」前缀（模型两种顺序都可能出现）
  s = s.replace(/^["'`「『《【(\s]+|[)"'`」』》】\s]+$/g, "");
  s = s.replace(/^(核心任务|任务|标题)\s*[:：]\s*/, "");
  s = s.replace(/[。.！!？?,，；;：:]+$/, "");
  s = s.replace(/\s+/g, " ").trim();
  return clipTitle(s);
}

/** brief 取主句：「负责 X，产出 Y」->「X」 */
export function leadClause(brief) {
  let s = String(brief || "").trim();
  if (!s) return "";
  s = s.replace(/^(负责|从事|主要做|本会话负责)\s*/, "");
  s = s.split(/[，,;；]|\s产出/)[0] || "";
  return clipTitle(s.replace(/[。.\s]+$/, ""));
}

/** 最近几次标签变化 -> 一行行短文本（喂给模型） */
export function recentChanges(history = [], limit = 3) {
  return (history || [])
    .slice(-limit)
    .map((h) => {
      const parts = [];
      if (h.added?.length) parts.push("新增 " + h.added.slice(0, 4).join(" / "));
      if (h.boosted?.length) parts.push("提升 " + h.boosted.slice(0, 3).join(" / "));
      if (h.dropped?.length) parts.push("淘汰 " + h.dropped.slice(0, 3).join(" / "));
      return parts.join("；");
    })
    .filter(Boolean);
}

/** 本地兜底标题（0 token） */
export function localTitle({ originTitle = "", tags = [], brief = "", summary = "", now = "" } = {}) {
  const manual = cleanTitle(originTitle);
  if (manual) return manual;
  const fromBrief = leadClause(brief);
  if (fromBrief) return fromBrief;
  // 慢通道还没跑过（新会话）：直接用快通道的当前意图，标题立刻可用且不调模型
  if (now) return clipTitle(cleanTitle(now));
  const top = (tags || []).slice(0, 2).map((t) => String(t.n || "").trim()).filter(Boolean);
  if (top.length) return clipTitle(top.join("·"));
  return cleanTitle(summary);
}

/** 缓存键：标签版本 + 标签快照 + 标题相关字段；任一变化才重算
 *  ⚠ updatedAt 必须是「慢通道更新时间」：快通道每句话都更新会打穿缓存，变成每轮调一次模型。
 */
export function cacheKey({ originTitle = "", tags = [], brief = "", summary = "", updatedAt = "", stage = "" } = {}) {
  const sig = (tags || []).map((t) => `${t.n}:${(Number(t.w) || 0).toFixed(2)}`).join(",");
  return [updatedAt, sig, brief, summary, stage, originTitle].join("|");
}

/** 给模型的输入：只放标签日志的结论，不放对话原文 */
export function buildPayload({ originTitle = "", currentTitle = "", tags = [], brief = "", summary = "", history = [], stage = "", now = "", drift = null } = {}) {
  const cur = String(currentTitle || originTitle || "").slice(0, 60);
  const manual = String(originTitle || "").slice(0, 60);
  return JSON.stringify({
    当前标题: cur,
    手填标题: manual && manual !== cur ? manual : undefined,
    标题未覆盖的新方向: drift?.novel?.length ? drift.novel.slice(0, 4) : undefined,
    当前阶段: String(stage || "").slice(0, 12),
    正在做: String(now || "").slice(0, 40),
    当前标签: (tags || []).slice(0, 6).map((t) => `${t.n}(${Number(t.w).toFixed(2)})`),
    模块职责: String(brief || "").slice(0, 80),
    一句话总结: String(summary || "").slice(0, 80),
    最近变化: recentChanges(history),
  });
}

/* ==================== 缓存 / 后台生成 ==================== */

const entries = new Map(); // sid -> {sid,key,title,origin,source,at,pending,error,cost,usage,model}
const inflight = new Map(); // sid -> Promise
let llmFn = callLLM;
let onUpdate = null;
let loaded = null;
let writeTimer = 0;
let writeChain = Promise.resolve();

/** 测试注入点：替换模型调用 */
export function setTaskTitleLLM(fn) {
  llmFn = typeof fn === "function" ? fn : callLLM;
}
/** 标题变化后的回调（viewer 用它广播 SSE，让前端 1 秒内刷新） */
export function onTaskTitleUpdate(fn) {
  onUpdate = typeof fn === "function" ? fn : null;
}

async function ready() {
  if (loaded) return loaded;
  loaded = (async () => {
    await loadRules();
    try {
      const raw = JSON.parse(await readFile(TITLES_FILE, "utf8"));
      for (const [sid, e] of Object.entries(raw.titles || {})) {
        if (e && e.key && e.title && !entries.has(sid)) entries.set(sid, { ...e, pending: false });
      }
    } catch { /* 首次运行没有缓存文件 */ }
  })();
  return loaded;
}

/**
 * 强制重组（前端按钮用）：忽略漂移判定与手改保护期，立即调一次模型。
 * 只重建这一张卡，不影响其他会话。
 */
export async function forceRecompose(input = {}) {
  await ready();
  const sid = String(input.sid || "");
  if (!sid) return viewOf(null);
  const cur = entries.get(sid);
  if (cur) {
    cur.manualAt = null;
    cur.driftRun = titleRules().PERSIST;
  }
  const view = await taskTitleOf({ ...input, force: true });
  await flushTaskTitles();
  return entries.get(sid) ? viewOf(entries.get(sid)) : view;
}

function schedulePersist() {
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    writeTimer = 0;
    writeChain = writeChain
      .then(async () => {
        const titles = {};
        for (const [sid, e] of entries) {
          if (!e.key || !e.title) continue;
          titles[sid] = {
            key: e.key, title: e.title, origin: e.origin || "", source: e.source || "local",
            at: e.at || nowIso(), manualAt: e.manualAt || null,
            cost: e.cost || 0, usage: e.usage || null, model: e.model || "",
            error: e.error || null,
          };
        }
        await mkdir(path.dirname(TITLES_FILE), { recursive: true });
        await writeFile(TITLES_FILE, JSON.stringify({ version: 1, titles }, null, 1), "utf8");
      })
      .catch(() => {});
  }, 400);
  if (writeTimer.unref) writeTimer.unref();
}

/**
 * 手动改标题：立即生效，并记下“手填时间”。
 * 之后只有标签日志真的有新版本（updatedAt 更新）时才会重组，
 * 避免手改完下一秒就被旧标签覆盖。
 */
export function markTaskTitleManual(sid, title) {
  const id = String(sid || "");
  const text = cleanTitle(title);
  if (!id || !text) return;
  const at = nowIso();
  entries.set(id, {
    sid: id, key: "manual:" + at, title: text, origin: text,
    source: "manual", at, manualAt: at, pending: false, cost: 0, driftRun: 0,
  });
  schedulePersist();
  // 手改也要回写：日志首行与任务卡必须一致
  syncStateTitle(id, text, "manual").catch(() => {});
}

/**
 * 把最终标题回写到会话状态（state.title）并重生成日志。
 * 这是「任务卡标题 == 日志首行」的唯一保证点；失败不影响前端渲染。
 */
export async function syncStateTitle(sid, title, source = "tasktitle") {
  const id = String(sid || "");
  const text = cleanTitle(title);
  if (!id || !text) return false;
  try {
    const raw = JSON.parse(await readFile(statePath(id), "utf8"));
    if (raw.title === text && raw.titleSource === (source === "manual" ? "manual" : "tasktitle")) return false;
    const next = {
      ...raw,
      title: text,
      titleSource: source === "manual" ? "manual" : "tasktitle",
      titleSyncedAt: nowIso(),
    };
    await saveState(next);
    await writeLog(next);
    return true;
  } catch {
    return false;
  }
}

/** 测试/重置用：清掉该会话的缓存 */
export function invalidateTaskTitle(sid) {
  if (!sid) return;
  entries.delete(sid);
  schedulePersist();
}

const viewOf = (e) => e
  ? {
      title: e.title || "", originTitle: e.origin || "", source: e.source || "local",
      pending: !!e.pending, error: e.error || null, cost: e.cost || 0,
    }
  : { title: "", originTitle: "", source: "local", pending: false, error: null, cost: 0 };

/**
 * 取这个会话的任务卡标题（同步返回当前最优，后台按需重组）。
 * @param {{sid:string, originTitle?:string, tags?:Array, brief?:string, summary?:string, history?:Array, updatedAt?:string}} input
 */
export async function taskTitleOf(input = {}) {
  await ready();
  const sid = String(input.sid || "");
  if (!sid) return viewOf(null);

  const key = cacheKey(input) + (input.force ? "|force:" + Date.now() : "");
  const cur = entries.get(sid);
  if (!input.force && cur && cur.key === key) {
    // 缓存命中：只要状态文件的标题还没对齐（外部改过 / 旧版本残留），就补一次回写
    if (cur.title && cur.synced !== cur.title) {
      syncStateTitle(sid, cur.title, cur.source)
        .then((ok) => { if (ok) cur.synced = cur.title; })
        .catch(() => {});
    }
    return viewOf(cur);
  }

  const manual = cleanTitle(input.originTitle);
  // 基线 = 手填标题，否则上一版结论。两者都不空时才算「有基线」，可以 0 调用直接沿用。
  const baseline = manual || cleanTitle(cur?.title || "");
  const decision = input.force
    ? { recompose: true, reason: "forced", driftRun: 0, drift: titleDrift({ originTitle: baseline, tags: input.tags }) }
    : shouldRecompose({
        originTitle: baseline,
        tags: input.tags,
        driftRun: cur?.driftRun || 0,
        manualAt: cur?.manualAt || null,
        now: Number.isFinite(input.now) ? input.now : Date.now(),
      });

  // 1) 方向没变：直接沿用基线（0 token）
  if (!decision.recompose) {
    const title = baseline || localTitle(input);
    const e = {
      sid, key, title, origin: manual || cur?.origin || "",
      source: manual ? "manual" : cur?.source === "llm" ? "llm" : "local",
      at: nowIso(), manualAt: cur?.manualAt || null,
      pending: false, error: null,
      cost: cur?.cost || 0, usage: cur?.usage || null, model: cur?.model || "",
      driftRun: decision.driftRun, driftReason: decision.reason,
    };
    entries.set(sid, e);
    schedulePersist();
    if (await syncStateTitle(sid, title, e.source)) e.synced = title;
    return viewOf(e);
  }

  // 2) 需要重组（或还没有任何标题）：先给旧标题/本地兜底，后台调模型
  const provisional = baseline || localTitle(input);
  const entry = {
    sid, key, title: provisional, origin: manual || cur?.origin || "",
    source: manual ? "manual" : cur?.source === "llm" ? "llm" : "local",
    at: nowIso(), manualAt: cur?.manualAt || null, pending: true, error: null,
    cost: cur?.cost || 0, usage: cur?.usage || null, model: cur?.model || "",
    driftRun: decision.driftRun, driftReason: decision.reason,
  };
  entries.set(sid, entry);

  if (!inflight.has(sid)) {
    const p = generate({ ...input, currentTitle: baseline, drift: decision.drift }, key)
      .catch(() => {})
      .finally(() => { inflight.delete(sid); });
    inflight.set(sid, p);
  }
  return viewOf(entry);
}

/**
 * 只读版：绝不触发模型调用，给「不能产生 token」的场景（历史列表卡片）用。
 * 缓存命中（或用户手填过）就返回图里显示的任务标题；否则用同一套本地规则兜底。
 */
export async function taskTitlePeek(input = {}) {
  await ready();
  const sid = String(input.sid || "");
  const cur = sid ? entries.get(sid) : null;
  if (cur && cur.title && (cur.manualAt || cur.key === cacheKey(input))) return viewOf(cur);
  return { title: localTitle(input), originTitle: "", source: "local", pending: false, error: null, cost: 0 };
}

async function generate(input, key) {
  const sid = String(input.sid || "");
  const manual = cleanTitle(input.originTitle);
  const baseline = cleanTitle(input.currentTitle || manual || "");
  // 兜底：基线 > brief 主句 > 当前意图 > 标签 > 总结
  const fallback = baseline || localTitle(input);
  let next;
  try {
    const res = await llmFn({ system: SYSTEM_PROMPT, user: buildPayload({ ...input, currentTitle: baseline }) });
    const parsed = res && res.ok ? parseJsonLoose(res.content) : null;
    const title = cleanTitle(parsed?.title);
    if (title) {
      next = {
        sid, key, title, origin: manual, source: "llm", at: nowIso(),
        pending: false, error: null, cost: res.cost || 0, usage: res.usage || null, model: res.model || "",
        driftRun: 0,
      };
    } else {
      next = {
        sid, key, title: fallback, origin: manual, source: "local", at: nowIso(),
        pending: false, error: (res && res.error) || "invalid-json", cost: res?.cost || 0,
        driftRun: 0,
      };
    }
  } catch (err) {
    next = {
      sid, key, title: fallback, origin: manual, source: "local", at: nowIso(),
      pending: false, error: String((err && err.message) || err),
      driftRun: 0,
    };
  }
  // 期间被新版本覆盖或手动改名：丢弃这次结果，避免旧标题回写
  const cur = entries.get(sid);
  if (cur && cur.key !== key) return;
  entries.set(sid, next);
  schedulePersist();
  // 回写：日志首行 = 任务卡标题
  try {
    if (await syncStateTitle(sid, next.title, next.source)) next.synced = next.title;
  } catch {
    /* 回写失败不影响标题展示 */
  }
  // 把 synced 写进缓存（schedulePersist 已经排过，再排一次带 synced 的版本）
  schedulePersist();
  try { onUpdate?.(sid, next); } catch { /* 广播失败不影响标题 */ }
}

/** 测试辅助：等后台生成结束 */
export function flushTaskTitles() {
  return Promise.all([...inflight.values()]);
}
/** 测试辅助：清空内存状态 */
export function resetTaskTitleCache() {
  entries.clear();
  inflight.clear();
  loaded = null;
  clearTimeout(writeTimer);
  writeTimer = 0;
}
