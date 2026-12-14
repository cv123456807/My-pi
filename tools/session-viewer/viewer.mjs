// pi 会话只读查看器 + 一键在新终端打开该会话
// 零依赖、只读、不启动 agent、列表阶段不产生任何 token 成本
// 用法: node viewer.mjs       浏览器打开 http://127.0.0.1:7788
import { createServer } from "node:http";
import { readFile, writeFile, readdir, stat, mkdir, rename, cp, unlink, rm, open } from "node:fs/promises";
import { watch, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { loadState, publicTags } from "../session-tagger/src/store.mjs";
import { updateSession } from "../session-tagger/src/tagger.mjs";
import { sessionIdOf, STATE_DIR as TAG_STATE_DIR } from "../session-tagger/src/config.mjs";
import { buildGroups, pickThresholdByClustering } from "../session-clusterer/src/cluster.mjs";
import { loadSessions as loadClusterSessions, loadModel as loadClusterModel, saveModel as saveClusterModel, loadGroups, saveGroups, CONFIG as CLUSTER_CFG } from "../session-clusterer/src/store.mjs";
import { DEFAULT_MODEL } from "../session-clusterer/src/scorer.mjs";
import { trainModel } from "../session-clusterer/src/train.mjs";
import { tagSim } from "../session-clusterer/src/taxonomy.mjs";
import {
  loadGraphs, withGraphs, loadIndex, findGraphBySession, createGraph, GRAPHS_FILE,
  addSessionNode, addNoteNode, aggregateGraphTags, directChildren, allChildren, summarizeTitles, mergeTagGroups, unionTagGroups,
  subtreeIds, wouldCycle, uuidv7,
  markChild, unmarkChildren, writeBrief, briefPath, BRIEF_DIR, ensureGraphLog, appendGraphLog,
  readGraphLog, graphStats, runningCount, queuedNodes, maxRunningOf, repairGraph,
  rootChildNodes, rootOwnSession, rootTitleOf,
} from "../session-graph/src/store.mjs";
import { callLLM, parseJsonLoose } from "../session-tagger/src/llm.mjs";
import { extractResultCard } from "../session-graph/src/resultcard.mjs";
import { taskTitleOf, taskTitlePeek, markTaskTitleManual, onTaskTitleUpdate, forceRecompose, titleRules, setRules as setTitleRules, TITLE_RULES, RULE_META } from "./tasktitle.mjs";
import { activateWindow, adoptConsoleTitle } from "./focus-window.mjs";

const SESSIONS = path.resolve(process.env.PI_SESSIONS_DIR || path.join(os.homedir(), ".pi", "agent", "sessions"));
const AGENT_DIR = path.resolve(process.env.PI_AGENT_DIR || path.dirname(SESSIONS));
const TRASH = path.resolve(process.env.PI_TRASH_DIR || path.join(AGENT_DIR, "session-trash")); // 在 sessions 之外，pi 扫描不到
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 7788);
// 独立视图窗口的标题（对应页面 <title>）：OS 级聚焦靠它在窗口列表里定位
const GRAPH_WIN_TITLE = "pi · 逻辑视图";
const VIEWER_WIN_TITLE = "pi · 会话历史";
/**
 * pi 可执行文件：优先 PI_VIEWER_PI，其次在 PATH 里解析成绝对路径。
 * 绝对路径很关键：终端窗口的 PATH 不一定和拉起服务时的进程一致。
 */
function resolvePiBin(name) {
  if (!name) return "pi";
  if (/[\\/]/.test(name)) return name;
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8", timeout: 4000 });
    const hits = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const pref = hits.find((h) => /\.(exe|cmd|bat)$/i.test(h)) || hits[0];
    if (pref && existsSync(pref)) return pref;
  } catch { /* 找不到就交给 PATH */ }
  return name;
}
const PI_BIN = resolvePiBin(process.env.PI_VIEWER_PI || "pi");
const PI_READY = /[\\/]/.test(PI_BIN) ? existsSync(PI_BIN) : true;

// ---------- 定价（用于底部状态栏的成本估算）----------
const PRICING = {};
try {
  const store = JSON.parse(await readFile(path.join(AGENT_DIR, "models-store.json"), "utf8"));
  for (const p of Object.values(store)) for (const m of p.models || []) if (m.cost) PRICING[m.id] = m.cost;
} catch {}

// ---------- 解析 ----------
function parseJsonl(text) {
  let header = null;
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // 正在写入的残行直接跳过
    if (e.type === "session" && !header) { header = e; continue; }
    if (e.id) entries.push(e);
  }
  return { header, entries };
}

// JSONL 是树：从最后一条沿 parentId 回溯出当前分支，fork/clone 的旁支不会串进来
function activeBranch(entries) {
  const map = new Map(entries.map((e) => [e.id, e]));
  let cur = entries[entries.length - 1];
  const chain = [], seen = new Set();
  while (cur && !seen.has(cur.id)) { seen.add(cur.id); chain.push(cur); cur = cur.parentId ? map.get(cur.parentId) : null; }
  return chain.reverse();
}

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n");
};
const clean = (s, n) => s.replace(/\s+/g, " ").trim().slice(0, n);

function buildMeta(file, header, branch, st) {
  let title = "", preview = "", users = 0, toolCalls = 0;
  for (const e of branch) {
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    if (m.role === "user") { users++; if (!title) title = clean(textOf(m.content), 80); }
    else if (m.role === "assistant") {
      const t = textOf(m.content);
      if (t.trim()) preview = clean(t, 160);
      for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "toolCall") toolCalls++;
    }
  }
  const nameEntry = branch.find((e) => e.name || e.type === "session_name" || e.type === "label");
  const name = (nameEntry && (nameEntry.name || nameEntry.label)) || header?.name || "";
  const last = branch[branch.length - 1];
  return {
    file, id: header?.id || path.basename(file), cwd: header?.cwd || "",
    title: title || name || "(空会话)", name, preview, users, toolCalls,
    entries: branch.length,
    startedAt: header?.timestamp || st.birthtime.toISOString(),
    lastAt: last?.timestamp || st.mtime.toISOString(),
    mtimeMs: st.mtimeMs, size: st.size,
    parentSession: header?.parentSession || null,
  };
}

const metaCache = new Map();

// ---------- 历史列表卡片 = 逻辑视图的卡片目标 ----------
/**
 * 两种卡片模式（需求原口径）：
 *   - 只有一个根子节点 a：卡片指向该子节点 a，展示 a 的标题/标签/历史。
 *   - 一个以上根子节点：卡片指向根节点，展示根节点自己的标签系统；
 *     根节点详情里的历史会话 = 根节点自己的 pi 会话（如果创建了）+ 所有根子节点标题。
 * 根节点起初为空：不继承任何子节点的标题/标签；可以有自己的 pi 会话（双击根节点创建）。
 * 只读：标题用 titles.json 缓存 + 本地规则（0 token），标签读 session-tags 状态文件。
 */
const cardCache = { at: 0, key: "", data: null };
/** 最近一次 scan 的结果：卡片标题/根图标题要复用，避免 scan ↔ enrich 互相递归 */
let lastMetas = null;

const EMPTY_TAG = () => ({ tags: [], brief: "", summary: "", history: [], updatedAt: null });

/** 历史列表读图前先做一次旧模型迁移（v1：会话 a 是主会话 → v2：根节点 + 子节点） */
async function ensureGraphModel() {
  const data = await loadGraphs();
  const legacy = Object.values(data.graphs || {}).some((g) =>
    Number(g.modelVersion || 1) < 2 ||
    Object.values(g.nodes || {}).some((n) => n.kind === "session" && n.role === "root")
  );
  if (!legacy) return;
  await withGraphs((d) => {
    for (const g of Object.values(d.graphs || {})) {
      if (Number(g.modelVersion || 1) < 2) repairGraph(g);
    }
  });
}

function syntheticGraphCard(info) {
  const ts = info.updatedAt || info.createdAt || new Date().toISOString();
  // 卡片标题就是根节点标题：手填 > 根节点自己的标题 > 子节点标题概要 > 工作目录名
  const title = info.title || info.derivedTitle || cwdName(info.cwd) || "";
  return {
    file: `graph:${info.graphId}`, id: `graph:${info.graphId}`, sid: `graph:${info.graphId}`,
    cwd: info.cwd || "", title, name: title || "根节点", preview: info.summary || "",
    users: 0, toolCalls: 0, entries: 0, startedAt: info.createdAt || ts, lastAt: ts,
    mtimeMs: 0, size: 0, parentSession: null,
    tags: info.tags || [], brief: info.brief || "", tagSummary: info.summary || "",
    child: null, imp: null, autoImp: 0, lenScore: 0,
    graph: info, graphRoot: true, synthetic: true,
  };
}

const cwdName = (cwd) => String(cwd || "").split(/[\\/]/).filter(Boolean).pop() || "";

/** 什么都取不到的空图：用创建时间当标签，至少能区分，不再显示「未命名」 */
function emptyGraphLabel(stat) {
  const sp = stat || "";
  const d = new Date(sp);
  if (Number.isNaN(d.getTime())) return "空会话";
  const p = (n) => String(n).padStart(2, "0");
  return `空会话 · ${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function rootCards(metas) {
  await ensureGraphModel();
  let gStat = null;
  try { gStat = await stat(GRAPHS_FILE); } catch {}
  const key = gStat ? `${gStat.mtimeMs}:${gStat.size}` : "none";
  if (cardCache.key === key && cardCache.data && Date.now() - cardCache.at < 1000) return cardCache.data;

  const bySid = new Map(metas.map((m) => [m.id, m]));
  const bySession = new Map();
  const byGraph = new Map();
  let data = { graphs: {} };
  try { data = await loadGraphs(); } catch {}

  for (const g of Object.values(data.graphs || {})) {
    const nodes = Object.values(g.nodes || {});
    const hub = g.nodes?.hub || {};
    const allSessions = nodes.filter((n) => n.kind === "session");
    const direct = rootChildNodes(g);
    const rootSid = hub.sessionId || g.rootSessionId || null;
    const rootMeta = rootSid ? bySid.get(rootSid) : null;
    const rootFile = hub.file || g.rootFile || rootMeta?.file || null;
    const mode = direct.length === 1 ? "child" : "root";
    const target = mode === "child" ? direct[0] : null;
    const targetSid = mode === "child" ? (target?.sessionId || null) : rootSid;
    const targetMeta = targetSid ? bySid.get(targetSid) : null;
    const targetFile = mode === "child"
      ? (target?.file || targetMeta?.file || null)
      : rootFile;

    // 标题/标签只取卡片目标自己的能力：子节点模式取 a；根节点模式只取根节点自己的会话/手填标题
    const tag = targetFile ? await tagsOf(targetFile) : EMPTY_TAG();
    // 空根节点（没有自己的 pi 会话）的标题/标签从直接子节点提炼：0 token、可重复
    const kidTags = [];
    const kidTitles = [];
    for (const n of direct) {
      const f = n.file || (n.sessionId ? bySid.get(n.sessionId)?.file : null) || null;
      const t = f && f === targetFile ? tag : f ? await tagsOf(f) : EMPTY_TAG();
      kidTags.push(t.tags || []);
      const m = n.sessionId ? bySid.get(n.sessionId) : null;
      kidTitles.push(n.title || m?.name || m?.title || t.title || "");
    }
    const derivedRootTitle = summarizeTitles(kidTitles);
    const originTitle = mode === "child"
      ? (target?.title || "")
      : (String(g.name || "").trim() || derivedRootTitle || hub.title || "");
    const task = targetSid
      ? await taskTitlePeek({
          sid: targetSid, originTitle, tags: tag.tags,
          brief: tag.brief, summary: tag.summary, history: tag.history, updatedAt: tag.updatedAt || "",
        })
      : { title: "", source: "manual", pending: false };

    // 卡片标题：与逻辑视图里的方块同口径（同一个 enrichGraph 管线，peek = 只读缓存，0 token）。
    //   根节点模式 -> 根节点标题（子节点任务标题的概要）
    //   子节点模式 -> 该子节点在逻辑视图里的任务标题
    // 否则卡片会显示会话原始标题，跟图里那块写成两句话。
    let rootTitle = "";
    let nodeTitle = "";
    let titlePending = false;
    try {
      const view = await enrichCached(g, { peek: true, metas });
      rootTitle = String(view.rootTitle || "").trim();
      const targetId = mode === "child" ? direct[0]?.id : null;
      nodeTitle = String((targetId && view.nodes?.[targetId]?.title) || "").trim();
      // 标题正在后台重组（一次模型调用）：前端卡片上点亮一个小点，别让人以为没反应
      titlePending = !!(targetId ? view.nodes?.[targetId]?.titlePending : view.nodes?.hub?.titlePending);
    } catch (e) { console.error("[card-title]", g.id, e.message); }

    const title = mode === "child"
      ? (nodeTitle || task.title || target?.title || targetMeta?.name || targetMeta?.title || "")
      : (rootTitle || String(hub.title || g.name || "").trim() || task.title || derivedRootTitle || cwdName(g.cwd));
    // 根节点卡片标签 = 原标签组（直接子节点并集）+ 标签日志（根自己的会话），0 token
    const tags = mode === "child" ? (tag.tags || []) : mergeTagGroups(unionTagGroups(kidTags), tag.tags || []);

    const childList = direct.map((n) => {
      const m = n.sessionId ? bySid.get(n.sessionId) : null;
      return {
        nodeId: n.id, sessionId: n.sessionId || null, file: n.file || m?.file || null,
        title: n.title || m?.name || m?.title || "未命名子会话",
        status: n.status || (n.running ? "running" : "idle"),
        running: !!n.running, resultStatus: n.result?.status || null,
      };
    });

    const info = {
      graphId: g.id,
      mode,
      cwd: g.cwd || "",
      graphTitle: g.name || "",
      cardSessionId: mode === "child" ? (target?.sessionId || null) : rootSid,
      targetSessionId: targetSid,
      targetFile,
      rootSessionId: rootSid,
      rootFile,
      rootOwn: rootSid
        ? { sessionId: rootSid, file: rootFile, title: rootMeta?.name || rootMeta?.title || tag.title || "根 pi 会话" }
        : null,
      title,
      titlePending: titlePending || !!task.pending,
      derivedTitle: mode === "root" ? derivedRootTitle : "",
      tags,
      ownTags: tag.tags || [],
      summary: tag.summary || "",
      brief: tag.brief || "",
      stage: tag.stage || "",
      now: tag.now || "",
      children: childList,
      childCount: direct.length,
      running: allSessions.filter((n) => n.running).length,
      queued: allSessions.filter((n) => n.status === "queued").length,
      done: allSessions.filter((n) => n.result?.status === "done").length,
      createdAt: g.createdAt || null,
      updatedAt: g.updatedAt || null,
    };
    byGraph.set(g.id, info);

    const sids = new Set(allSessions.map((n) => n.sessionId).filter(Boolean));
    if (rootSid) sids.add(rootSid);
    for (const sid of sids) bySession.set(sid, { ...info, hidden: sid !== info.cardSessionId });
  }

  const result = { bySession, byGraph };
  cardCache.key = key; cardCache.at = Date.now(); cardCache.data = result;
  return result;
}

async function scan() {
  const out = [];
  let dirs = [];
  try { dirs = await readdir(SESSIONS, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(SESSIONS, d.name);
    let files = [];
    try { files = await readdir(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const file = path.join(dir, f);
      try {
        const st = await stat(file);
        const hit = metaCache.get(file);
        if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) { out.push(hit.meta); continue; }
        const { header, entries } = parseJsonl(await readFile(file, "utf8"));
        const meta = buildMeta(file, header, activeBranch(entries), st);
        metaCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, meta });
        out.push(meta);
      } catch {}
    }
  }
  // 附带标签（只读 JSON，mtime 缓存）+ 子会话标记 + 重要性
  const children = (await loadIndex()).children;
  const imp = await loadImp();
  for (const m of out) {
    const tg = await tagsOf(m.file);
    m.tags = tg.tags;
    m.brief = tg.brief || "";
    m.tagSummary = tg.summary || "";
    m.stage = tg.stage || "";
    m.now = tg.now || "";
    m.child = children[m.id] || null;
    m.sid = sessionIdOf(m.file);
    m.imp = imp[m.sid]?.level || null;   // 手动标记
    m.autoImp = autoLevel(m);            // 自动判定（仅用于未归组分类）
    m.lenScore = lenScore(m);
  }
  // 卡片目标：一个子节点 -> 指向 a；多个子节点 -> 指向根节点（无真实会话时合成卡片）
  const cards = await rootCards(out);
  for (const m of out) {
    const info = cards.bySession.get(m.id);
    if (!info) continue;
    m.graph = info;
    m.graphRoot = info.mode === "root";
    // 只有卡片目标的会话在列表里可见；同图其他会话（子节点/根节点会话）保持隐藏
    if (info.cardSessionId === m.id) m.child = null;
    else if (!m.child) m.child = { graphId: info.graphId, synthetic: true };
  }
  for (const info of cards.byGraph.values()) {
    // 卡片目标还没有会话文件（例如根 pi 会话刚创建、等首次输入落盘）→ 用合成卡片占位
    if (info.cardSessionId && out.some((m) => m.id === info.cardSessionId)) continue;
    out.push(syntheticGraphCard(info));
  }
  lastMetas = out;
  return out.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
}

// 只保留“说出来的话”：用户文本 + 助手文本，丢弃思考、工具调用、工具结果
async function detail(file) {
  const { header, entries } = parseJsonl(await readFile(file, "utf8"));
  const branch = activeBranch(entries);
  const conversation = [];
  const usage = { input: 0, output: 0, cacheRead: 0 };
  let model = "", cost = 0, toolCalls = 0;

  for (const e of branch) {
    if (e.type === "model_change" && e.modelId) model = e.modelId;
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    if (m.role === "system") continue;

    if (m.usage && model) {
      const p = PRICING[model];
      usage.input += m.usage.input || 0;
      usage.output += m.usage.output || 0;
      usage.cacheRead += m.usage.cacheRead || 0;
      if (p) cost += ((m.usage.input || 0) * p.input + (m.usage.output || 0) * p.output +
                     (m.usage.cacheRead || 0) * p.cacheRead + (m.usage.cacheWrite || 0) * (p.cacheWrite || 0)) / 1e6;
    }
    for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "toolCall") toolCalls++;

    if (m.role === "user" || m.role === "assistant") {
      const text = textOf(m.content).trim();
      if (text) conversation.push({ role: m.role, ts: m.timestamp || e.timestamp, text });
    }
  }
  const cacheRate = usage.input + usage.cacheRead > 0 ? usage.cacheRead / (usage.input + usage.cacheRead) : 0;
  return { header, model, conversation, usage, cost, cacheRate, toolCalls };
}

// ---------- 标签（复用 session-tagger 的产物，不重复实现解析/存储） ----------
const tagCache = new Map(); // sessionId -> {mtimeMs, tags, title, summary, updates, updatedAt}
async function tagsOf(file) {
  const id = sessionIdOf(file);
  try {
    const p = path.join(TAG_STATE_DIR, `${id}.json`);
    const st = await stat(p);
    const hit = tagCache.get(id);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit;
    const state = JSON.parse(await readFile(p, "utf8"));
    const entry = {
      mtimeMs: st.mtimeMs,
      tags: publicTags(state),
      title: state.title || "",
      brief: state.brief || "",
      summary: state.summary || "",
      stage: state.stage || "",
      now: state.now || "",
      stageAt: state.stageAt || null,
      timeline: (state.timeline || []).slice(-6),
      history: (state.history || []).slice(-3),
      updates: state.updates || 0,
      // 标题缓存只认慢通道时间，否则快通道每句话都打穿缓存（每轮白调一次模型）
      updatedAt: state.slowUpdatedAt || state.updatedAt || null,
    };
    tagCache.set(id, entry);
    return entry;
  } catch {
    return { mtimeMs: 0, tags: [], title: "", brief: "", summary: "", stage: "", now: "", stageAt: null, timeline: [], history: [], updates: 0, updatedAt: null };
  }
}

// ---------- 重要性标记（手动 > 自动） ----------
const IMP_PATH = path.join(AGENT_DIR, "session-clusters", "importance.json");

async function loadImp() {
  try { return JSON.parse(await readFile(IMP_PATH, "utf8")); } catch { return {}; }
}
async function saveImp(obj) {
  await mkdir(path.dirname(IMP_PATH), { recursive: true });
  await writeFile(IMP_PATH, JSON.stringify(obj, null, 1), "utf8");
}

/** 会话长度评分：轮数权重最高，工具调用次数作为工作量代理 */
const lenScore = (s) => (s.users || 0) * 3 + (s.toolCalls || 0);
/** 自动等级：只用于「未归组」会话的分类 */
const autoLevel = (s) => {
  const sc = lenScore(s);
  return sc >= 90 ? "important" : sc >= 30 ? "secondary" : "daily";
};

// ---------- 分组（复用 session-clusterer 组件） ----------
let groupCache = { at: 0, raw: null, data: null };
/** 把重要性规则套到聚类结果上 */
function classifyGroups(data, sessions, imp) {
  const bySid = new Map(sessions.map((s) => [s.sid, s]));
  const out = [];
  const loose = [];   // 未归组（单成员组）的会话，稍后按长度分类

  // ---- 1) 先把手动「重要」从大组里抽出来（手动优先于聚类） ----
  for (const g of data.groups || []) {
    const keep = [];
    for (const m of g.members) {
      const full = bySid.get(m.sid) || m;
      const level = imp[m.sid]?.level || null;
      if (level === "important") {
        out.push({
          id: "imp-" + m.sid, label: full.title || "(未命名)", kind: "manual-important",
          tags: full.tags || [], members: [{ ...full, imp: "important" }],
          firstAt: full.lastAt, lastAt: full.lastAt, imp: "important", from: g.label,
        });
      } else {
        keep.push({ ...full, imp: level, lenScore: lenScore(full) });
      }
    }
    if (!keep.length) continue;
    if (keep.length >= 2) out.push({ ...g, members: keep });
    else loose.push(keep[0]);
  }

  // ---- 2) 未归组按「会话长度」分重要性 ----
  //   手动等级优先，其次是相对分位：同批里靠前的自成一类，靠后的并入日常类
  const lenOf = (s) => lenScore(s);
  const manual = loose.filter((s) => imp[s.sid]?.level);
  const auto = loose.filter((s) => !imp[s.sid]?.level).sort((a, b) => lenOf(b) - lenOf(a));

  for (const m of manual) {
    const level = imp[m.sid].level;
    out.push({
      id: "imp-" + m.sid, label: m.title || "(未命名)",
      kind: level === "important" ? "manual-important" : "secondary",
      tags: m.tags || [], members: [{ ...m, lenScore: lenOf(m) }], firstAt: m.lastAt, lastAt: m.lastAt, imp: level,
    });
  }

  // 相对分位：前 40% 且长度达到下限 -> 自成一类（自动·重要），其余进日常类
  const MIN_LEN = 20;
  const cut = Math.max(1, Math.round(auto.length * 0.4));
  const day = { id: "daily", label: "日常类", kind: "daily", tags: [], members: [], firstAt: null, lastAt: null };
  auto.forEach((m, i) => {
    if (i < cut && lenOf(m) >= MIN_LEN) {
      out.push({
        id: "auto-" + m.sid, label: m.title || "(未命名)", kind: "auto-important",
        tags: m.tags || [], members: [{ ...m, lenScore: lenOf(m) }], firstAt: m.lastAt, lastAt: m.lastAt, imp: "important", auto: true,
      });
    } else {
      day.members.push(m);
      day.firstAt = day.firstAt || m.lastAt;
      day.lastAt = m.lastAt;
    }
  });

  if (day.members.length) {
    day.members.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
    day.label = `日常类 · ${day.members.length} 个短会话`;
    day.members = day.members.map((m) => ({ ...m, imp: m.imp || null, lenScore: lenOf(m) }));
    out.push(day);
  }

  out.sort((a, b) => Date.parse(b.lastAt || 0) - Date.parse(a.lastAt || 0));
  // 日常类固定置底：它是「兜底集合」，不该被最新一条会话的时间拉到中间
  const di = out.findIndex((g) => g.kind === "daily");
  if (di >= 0) out.push(out.splice(di, 1)[0]);
  return {
    ...data,
    groups: out,
    importanceRule: { method: "relative-40%", minLen: MIN_LEN, cohort: auto.length, cut },
  };
}

async function groupsNow({ refresh = false } = {}) {
  // 缓存分两层：raw（聚类原始结果）+ data（套过重要性规则的展示结果）
  // 只缓存 raw 才有意义——对已分类结果再分类会把「日常类」当成大组重复拆分
  if (!refresh && groupCache.raw && Date.now() - groupCache.at < 15000) return groupCache.data;

  let raw = refresh ? null : await loadGroups();
  if (!raw) {
    const cs = await loadClusterSessions();
    const model = (await loadClusterModel()) || DEFAULT_MODEL;
    const built = buildGroups(cs, { model, mode: CLUSTER_CFG?.cluster?.mode || "best", cfg: CLUSTER_CFG });
    raw = { builtAt: new Date().toISOString(), modelThreshold: model.threshold, model: { threshold: model.threshold, trained: model.trained || null }, ...built };
    await saveGroups(raw);
  }

  // 子会话不进入大组（即使 groups.json 是旧缓存，也在读取侧再过一遍）
  const children = (await loadIndex()).children;
  raw = {
    ...raw,
    groups: (raw.groups || [])
      .map((g) => ({ ...g, members: (g.members || []).filter((m) => !children[m.sid]) }))
      .filter((g) => g.members.length),
  };

  // 套用重要性规则：手动重要抽出、未归组按长度分类（每次读取都重算，标记后立刻生效）
  const metas = await scan();
  const bySid = new Map(metas.map((m) => [m.sid, m]));
  const sessions = (await loadClusterSessions()).map((s) => {
    const m = bySid.get(s.sid) || {};
    return { ...s, users: m.users || 0, toolCalls: m.toolCalls || 0, mtimeMs: m.mtimeMs, size: m.size };
  });
  const data = classifyGroups(raw, sessions, await loadImp());
  groupCache = { at: Date.now(), raw, data };
  return data;
}

const logOf = async (file) => {
  const id = sessionIdOf(file);
  try { return await readFile(path.join(TAG_STATE_DIR, `${id}.log.md`), "utf8"); }
  catch { return ""; }
};

// ---------- 会话图：解析 / 富化 / 父子关系 ----------
const summaryBusy = new Set();

/** 按 sessionId 找文件：只扫文件名，不重新解析全部会话 */
async function findSessionFile(sessionId) {
  if (!sessionId) return null;
  let dirs = [];
  try { dirs = await readdir(SESSIONS, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let files = [];
    try { files = await readdir(path.join(SESSIONS, d.name)); } catch { continue; }
    const hit = files.find((f) => f.endsWith(`_${sessionId}.jsonl`));
    if (hit) return path.join(SESSIONS, d.name, hit);
  }
  return null;
}

const parentOf = (graph, nodeId) => {
  const edge = (graph.edges || []).find((e) => e.to === nodeId);
  return edge ? graph.nodes[edge.from] || null : null;
};

/** 拿到会话所属的图；没有就当场建一个（根节点为空 + 该会话作为直接子节点） */
async function graphForFile(file) {
  const metas = await scan();
  const meta = metas.find((m) => m.file === file) || null;
  const sid = meta?.id || sessionIdOf(file);
  const tag = await tagsOf(file);
  const title = tag.title || meta?.name || meta?.title || "";

  let graph = null, created = false;
  await withGraphs(async (data) => {
    const hit = findGraphBySession(data, sid);
    if (hit) {
      // 同一个会话只允许一张图：命中就直接复用，顺手补齐历史数据里缺的文件路径
      graph = hit.graph;
      let dirty = false;
      if (!graph.file && file) { graph.file = file; dirty = true; }
      if (!hit.node.file && file) { hit.node.file = file; dirty = true; }
      if (graph.nodes?.hub?.sessionId === sid && !graph.nodes.hub.file) { graph.nodes.hub.file = file; dirty = true; }
      if (graph.rootSessionId === sid && !graph.rootFile) { graph.rootFile = file; dirty = true; }
      if (dirty) graph.updatedAt = new Date().toISOString();
      return;
    }
    const g = createGraph({ sessionId: sid, file, title: (title || "").slice(0, 60), cwd: meta?.cwd || "" });
    data.graphs[g.id] = g;
    graph = g;
    created = true;
    await ensureGraphLog(g);
    await appendGraphLog(g.id, [
      `创建图：会话 \`${title || sid}\` 挂为根节点的直接子节点`,
      "根节点起初为空（不继承子节点标题/标签）；双击根节点可创建它自己的 pi 会话",
      "箭头方向固定为 父 → 子",
    ]);
  });
  // 第一个会话在模型里也是「根节点的子节点」，写入子会话索引；卡片可见性由 rootCards 决定
  if (created) {
    const g = graph;
    const first = Object.values(g.nodes || {}).find((n) => n.kind === "session" && n.sessionId === sid);
    await markChild(sid, { graphId: g.id, nodeId: first?.id || null, parentNodeId: "hub" });
  }
  return graph;
}

/**
 * 图 + 每个节点的最新标签/标题/活跃状态 + 根节点自己的标签
 * peek=true 时标题只读缓存（任务卡/下拉列表用，绝不触发模型调用）。
 */
async function enrichGraph(graph, { peek = false, metas: metasIn = null } = {}) {
  const taskTitle = peek ? taskTitlePeek : taskTitleOf;
  // 结构自愈：先只读探测，真的坏了才写盘（读图每 4s 一次，不能每次都重写文件）
  let fixes = [];
  try {
    const probe = JSON.parse(JSON.stringify(graph));
    if (repairGraph(probe).length) {
      fixes = await withGraphs((data) => {
        const g = data.graphs[graph.id];
        return g ? repairGraph(g) : [];
      });
    }
  } catch { fixes = []; }
  if (fixes.length) {
    await appendGraphLog(graph.id, [
      "结构自愈：" + fixes.slice(0, 6).join("；") + (fixes.length > 6 ? " 等 " + fixes.length + " 项" : ""),
    ]).catch(() => {});
    graph = (await loadGraphs()).graphs[graph.id] || graph;
  }

  // metas 可由调用方带进来：scan() 自己会用到卡片标题（rootCards -> enrich 管线），
  // 这里再 scan() 会无限递归。没带就用最近一次 scan 的结果，首次才真扫。
  const metas = metasIn || lastMetas || (await scan());
  const byId = new Map(metas.map((m) => [m.id, m]));
  const tagsByNode = {};
  const nodes = {};

  for (const [nid, raw] of Object.entries(graph.nodes || {})) {
    const rawSid = raw.kind === "hub" ? (raw.sessionId || graph.rootSessionId || null) : raw.sessionId;
    const meta = rawSid ? byId.get(rawSid) : null;
    let file = raw.file || meta?.file || (raw.kind === "hub" ? graph.rootFile : null) || null;
    if (!file && rawSid) file = await findSessionFile(rawSid);
    const tag = file
      ? await tagsOf(file)
      : { tags: [], title: "", summary: "", updates: 0, updatedAt: null };

    const node = { ...raw, file };
    // 根节点：标题/标签在两阶段里定（先收子节点，再合并），这里只放「自己的 pi 会话」事实
    if (raw.kind === "hub") {
      node.kind = "hub";
      node.role = "root";
      node.sessionId = rawSid;
      node.originTitle = String(graph.name || "").trim();
      node.title = node.originTitle;          // 子节点推导的结果在下面「空节点汇总」阶段补上
      node.titleSource = node.originTitle ? "manual" : "derived";
      node.titlePending = false;
      node.ownTags = tag.tags || [];          // 根节点自己的 pi 会话标签（标签日志）
      node.tags = node.ownTags;
      node.brief = tag.brief || raw.brief || "";
      node.history = tag.history || [];
      node.summary = graph.ai?.summary || tag.summary || "";
      node.stage = tag.stage || "";
      node.now = tag.now || "";
      node.updates = tag.updates || 0;
      node.tagUpdatedAt = tag.updatedAt || null;
      node.meta = meta
        ? { users: meta.users, lastAt: meta.lastAt, mtimeMs: meta.mtimeMs, size: meta.size, preview: meta.preview, live: Date.now() - (meta.mtimeMs || 0) < 120000 }
        : null;
      node.running = false;
      node.pending = !file && !!node.sessionId;
      node.openIdle = !file && !!node.sessionId && raw.status === "open";
      node.status = raw.status === "open" ? "open" : node.pending ? "pending" : "hub";
      nodes[nid] = node;
      tagsByNode[nid] = node.tags;
      continue;
    }
    // 空节点（便签 / 指令占位）：没有 pi 会话，标题/标签全部本地推导（0 token）
    if (raw.kind === "note") {
      node.kind = "note";
      node.role = "note";
      node.originTitle = String(raw.title || "").trim();
      node.titleManual = raw.titleManual !== false && !!node.originTitle;
      node.tagsManual = Array.isArray(raw.tagsManual) ? raw.tagsManual.map(String).filter(Boolean) : [];
      // 与根节点完全同一套：空节点也可以有自己的 pi 会话（双击创建），字段含义一致
      node.sessionId = rawSid || null;
      node.file = file || null;
      node.ownTags = tag.tags || [];
      node.history = tag.history || [];
      node.noteBrief = String(raw.brief || "");          // 用户自己填的备注（详情面板可编辑）
      node.brief = String(tag.brief || raw.brief || "");   // 卡片/摘要用：标签系统的 brief 优先
      node.summary = tag.summary || "";
      node.stage = tag.stage || "";
      node.now = tag.now || "";
      node.updates = tag.updates || 0;
      node.tagUpdatedAt = tag.updatedAt || null;
      node.meta = meta
        ? { users: meta.users, lastAt: meta.lastAt, mtimeMs: meta.mtimeMs, size: meta.size, preview: meta.preview, live: Date.now() - (meta.mtimeMs || 0) < 120000 }
        : null;
      node.running = !!raw.running;
      node.pending = !file && !!node.sessionId;
      node.openIdle = !file && !!node.sessionId && raw.status === "open";
      node.title = node.originTitle;      // 派生/重组在「空节点汇总」里算
      node.titleSource = node.originTitle ? "manual" : "derived";
      node.tags = node.ownTags;
      node.status = node.running ? "running" : file ? "idle" : node.openIdle ? "open" : node.pending ? "pending" : "note";
      nodes[nid] = node;
      tagsByNode[nid] = node.tags;
      continue;
    }
    // 标题 = 「标签日志（tags/brief/summary/history）」+「原标题」合成一句核心任务；
    // 手填原标题权重最高，只有出现明显不同的高权重标签时才在后台重组。
    const originTitle = String(raw.title || "").trim();
    const task = raw.sessionId
      ? await taskTitle({
          sid: raw.sessionId,
          originTitle,
          tags: tag.tags,
          brief: tag.brief,
          summary: tag.summary,
          now: tag.now,
          stage: tag.stage,
          history: tag.history,
          updatedAt: tag.updatedAt || "",
        })
      : { title: "", source: "manual", pending: false };
    node.originTitle = originTitle || tag.title || "";
    node.titleSource = task.source;
    node.titlePending = !!task.pending;
    node.title = task.title || tag.title || raw.title || meta?.name || meta?.title || "未命名";
    node.tags = tag.tags || [];
    node.summary = tag.summary || meta?.preview || "";
    node.stage = tag.stage || "";
    node.now = tag.now || "";
    node.updates = tag.updates || 0;
    node.tagUpdatedAt = tag.updatedAt || null;
    node.meta = meta
      ? {
          users: meta.users, lastAt: meta.lastAt, mtimeMs: meta.mtimeMs,
          size: meta.size, preview: meta.preview,
          live: Date.now() - (meta.mtimeMs || 0) < 120000,
        }
      : null;
    if (raw.kind === "session") {
      node.running = !!raw.running;
      // 只填标题拉起的子会话（spawnSimple）不写提示词：pi 要等你输入第一条消息才会落会话文件。
      // 这不是“正在等文件”，而是“已打开、等你输入”，所以不能显示成 pending，也不能被判超时失败。
      node.openIdle = !file && !!raw.spawnSimple && raw.status !== "failed" && raw.status !== "queued";
      node.pending = !file && !node.openIdle && raw.status !== "failed" && raw.status !== "queued";
      if (!file) {
        node.status = raw.status === "failed" ? "failed" : raw.status === "queued" ? "queued" : node.openIdle ? "open" : "pending";
      } else if (raw.status === "queued") {
        node.status = "queued";
      } else if (raw.running) {
        node.status = "running";
      } else if (raw.status === "done") {
        node.status = "done";
      } else {
        node.status = node.meta?.live ? "live" : "idle";
      }
    }
    nodes[nid] = node;
    tagsByNode[nid] = node.tags;
  }

  // 排队位次（FIFO）
  const queued = Object.values(nodes).filter((n) => n.status === "queued")
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  queued.forEach((n, i) => { n.queuePosition = i + 1; });

  // 把直接子会话的结果卡汇总成父节点的可读摘要（确定性，0 token）
  for (const n of Object.values(nodes)) {
    n.childResults = (graph.edges || [])
      .filter((e) => e.from === n.id)
      .map((e) => nodes[e.to])
      .filter(Boolean)
      .map((k) => ({ id: k.id, title: k.title, status: k.status, running: !!k.running, result: k.result || null }));
    n.childSummary = childResultSummary(graph, n.id, nodes);
  }

  // 空节点汇总（0 token，确定性）
  // 没有自己的 pi 会话（如初始根节点 / 还没落盘的节点）：标题与标签都从「直接子节点」推导。
  // 有自己的 pi 会话：标题 = 原标题 + 标签日志（session-tagger/tasktitle），标签 = 原标签组 + 标签日志。
  // 子节点含空节点（allChildren）：空节点自己的标题/标签就是根节点同一套算出来的，空白的自然 0 权重。
  const deriveFromChildren = (nodeId) => {
    const kids = allChildren(graph, nodeId).map((k) => nodes[k.id]).filter(Boolean);
    return {
      titles: kids.map((k) => k.title).filter(Boolean),
      title: summarizeTitles(kids.map((k) => k.title)),
      tags: aggregateGraphTags(graph, tagsByNode, { parentId: nodeId }),
      count: kids.length,
    };
  };

  // ---------- 空节点（note）标题/标签 ----------
  // 口径与标签系统一致：手填权重最高，剩下的从内容与层级本地推导，0 token、可重复、无漂移。
  //   标题：手填 > 子节点标题概要 > 备注首行 > 空
  //   标签：子节点标签并集 + （备注/标题里出现的子节点标签 ↑ 提权）+ 手填标签
  // 必须先算（会话节点/根节点的推导会读它的标签）
  for (const n of Object.values(nodes)) {
    if (n.kind !== "note") continue;
    const kids = allChildren(graph, n.id).map((k) => nodes[k.id]).filter(Boolean);
    const childTitles = kids.map((k) => k.title).filter(Boolean);
    const childTags = unionTagGroups(kids.map((k) => tagsByNode[k.id] || []));
    const childTitle = summarizeTitles(childTitles);
    const briefLine = String(n.noteBrief || n.brief || "").split("\n").map((s) => s.trim()).find(Boolean) || "";
    const manual = String(n.originTitle || "").trim();
    const baseline = manual || childTitle || (briefLine ? clean(briefLine, 24) : "");
    // 与根节点同一套：有自己的 pi 会话时，标题 = 「原标题 + 标签日志」重组（tasktitle 组件，手填权重最高）
    const ownTask = n.sessionId && n.file
      ? await taskTitle({
          sid: n.sessionId,
          originTitle: baseline,
          tags: n.ownTags || [],
          brief: n.brief || "",
          summary: n.summary || "",
          now: n.now || "",
          stage: n.stage || "",
          history: n.history || [],
          updatedAt: n.tagUpdatedAt || "",
        })
      : null;
    n.childTitleSummary = childTitle;
    n.childTagUnion = childTags;
    n.childCount = kids.length;
    n.childSessions = kids.filter((k) => k.kind === "session").length;
    n.title = ownTask?.title || baseline || "";
    n.titleSource = manual && !ownTask ? "manual" : (ownTask?.source || (childTitle ? "derived" : briefLine ? "brief" : "none"));
    n.titlePending = !!ownTask?.pending;
    n.titleDerived = !manual && !!childTitle;
    n.derivedTitle = childTitle;
    // 标签：子节点并集 + 自有会话的标签日志 + （标题/备注命中的子节点标签 & 手填标签 ↑）
    const text = `${n.originTitle} ${n.brief}`.toLowerCase();
    const boost = [];
    for (const t of childTags) if (text.includes(String(t.n || "").toLowerCase())) boost.push({ n: t.n, w: 1, hits: 1 });
    for (const name of n.tagsManual || []) boost.push({ n: name, w: 1, hits: 1 });
    n.tags = mergeTagGroups(childTags, [...(n.ownTags || []), ...boost]);
    tagsByNode[n.id] = n.tags;
  }

  for (const n of Object.values(nodes)) {
    if (n.kind === "hub") continue;
    if (n.kind === "note") continue;   // 已在上面算完
    const derived = deriveFromChildren(n.id);
    n.childTitleSummary = derived.title;
    n.childTagUnion = derived.tags;
    if (!n.sessionId && !String(n.originTitle || "").trim()) {
      // 没有会话也没有手填标题：先给子节点概要，避免显示「未命名」
      n.title = derived.title || n.title || "";
      n.titleSource = "derived";
      n.titleDerived = !!derived.title;
      n.tags = derived.tags;
    }
  }

  // 根节点 = 空节点模型 + 有自己的会话时升级
  const hubNode = nodes.hub;
  if (hubNode) {
    const derived = deriveFromChildren("hub");
    const manual = String(graph.name || "").trim();
    // 原标题：手填优先，否则用子节点概要当基线（这样一旦有了自己的会话，AI 只做增量重组）
    const origin = manual || derived.title;
    const ownFile = hubNode.file || graph.rootFile || null;
    const hubTask = hubNode.sessionId && ownFile
      ? await taskTitle({
          sid: hubNode.sessionId,
          originTitle: origin,
          tags: hubNode.ownTags || [],       // 判方向只认自己的标签日志，避免子节点噪声
          brief: hubNode.brief || "",
          summary: hubNode.summary || "",
          now: hubNode.now || "",
          stage: hubNode.stage || "",
          history: hubNode.history || [],
          updatedAt: hubNode.tagUpdatedAt || "",
        })
      : null;
    hubNode.derivedTitle = derived.title;     // 子节点标题概要（0 token）
    hubNode.derivedTags = derived.tags;       // 子节点标签并集（0 token）
    hubNode.originTitle = origin;
    hubNode.title = hubTask?.title || manual || derived.title || "";
    hubNode.titleSource = manual && !hubTask ? "manual" : (hubTask?.source || (derived.title ? "derived" : "manual"));
    hubNode.titlePending = !!hubTask?.pending;
    hubNode.titleDerived = !manual && !(hubNode.ownTags || []).length && !!derived.title;
    // 标签组：原标签组（子节点并集）+ 标签日志（自己的 pi 会话），概率并集合并，0 token
    hubNode.ownTags = hubNode.ownTags || [];
    hubNode.tags = mergeTagGroups(derived.tags, hubNode.ownTags);
  }

  // 子节点标签并集：0 token，供 AI 汇总/可视化参考
  const aggregate = aggregateGraphTags(graph, tagsByNode);

  const all = Object.values(nodes).filter((n) => n.kind !== "hub");
  const kids = all;
  const done = kids.filter((n) => n.result?.status === "done").length;
  const runningN = kids.filter((n) => n.running).length;
  const queuedN = kids.filter((n) => n.status === "queued").length;
  const hub = nodes.hub || { id: "hub", kind: "hub" };
  const partialN = kids.filter((n) => n.result?.status === "partial").length;
  const reportedN = kids.filter((n) => n.result?.status === "reported").length;
  const blockedN = kids.filter((n) => n.result?.status === "blocked").length;
  const directNodes = rootChildNodes(graph).map((n) => nodes[n.id]).filter(Boolean);
  Object.assign(hub, {
    kind: "hub",
    role: "root",
    sessionId: graph.rootSessionId || hub.sessionId || null,
    file: hub.file || graph.rootFile || null,
    // 标题：空节点 → 直接子节点标题概要；有会话 → 原标题 + 标签日志（tasktitle 已合并判断）
    title: String(hub.title || graph.name || "").trim(),
    originTitle: String(graph.name || hub.originTitle || "").trim(),
    derivedTitle: hub.derivedTitle || "",
    titleSource: hub.titleSource || (graph.name ? "manual" : "derived"),
    titlePending: !!hub.titlePending,
    titleDerived: !!hub.titleDerived,
    // 标签组：原标签组（子节点并集）+ 标签日志（自己的 pi 会话），0 token
    tags: hub.tags || [],
    rootTags: hub.ownTags || [],             // 只来自根节点自己的 pi 会话
    ownTags: hub.ownTags || [],
    aggregateTags: hub.derivedTags || aggregate, // 直接子节点并集
    derivedTags: hub.derivedTags || [],
    summary: graph.ai?.summary || hub.summary || "",
    resultSummary: kids.some((n) => n.result)
      ? `完成 ${done}/${kids.length}` +
        (partialN ? ` · 部分 ${partialN}` : "") +
        (blockedN ? ` · 未完成 ${blockedN}` : "") +
        (reportedN ? ` · 已汇报 ${reportedN}` : "") +
        (runningN ? ` · 运行 ${runningN}` : "") +
        (queuedN ? ` · 排队 ${queuedN}` : "")
      : "",
    ai: graph.ai || null,
    rootNodeId: "hub",
    rootSessionId: graph.rootSessionId || hub.sessionId || null,
    rootFile: hub.file || graph.rootFile || null,
    childCount: directNodes.length,
    childTitleSummary: directNodes.length > 1 ? hub.derivedTitle || "" : "",
    children: directNodes.map((n) => ({ id: n.id, title: n.title, status: n.status, running: !!n.running, result: n.result || null })),
    runningCount: runningN,
    queuedCount: queuedN,
    maxRunning: maxRunningOf(graph),
  });
  const stats = graphStats({ ...graph, nodes });
  hub.stats = stats;
  nodes.hub = hub;
  // 根节点标题（展示口径）：手填 > 根节点自己的标题 > 子节点标题概要；顶栏图名与根方块共用
  const rootTitle = String(hub.title || graph.name || hub.derivedTitle || "").trim();
  return { ...graph, nodes, aggregate, stats, rootTitle };
}

/** 子 pi 默认用 flash（省 token）；可用 PI_GRAPH_MODEL 覆盖 */
const SPAWN_MODEL = process.env.PI_GRAPH_MODEL || "deepseek-flash";

/**
 * enrichGraph 结果缓存（下拉列表要用它算根节点标题）。
 * 为什么不直接用 graph.json 里的 name/hub.title：根节点标题是从「直接子节点的任务标题」
 * 概括出来的（LLM/手填），只有 enrichment 之后的节点标题才对，否则下拉列表会跟根方块不一。
 */
const enrichCache = new Map(); // "graphId|mode" -> { ver, at, data }
const ENRICH_TTL = 30000;
const graphVer = (g) => `${g?.updatedAt || ""}|${Object.keys(g?.nodes || {}).length}`;

/** 只看标题的指纹：用来判断 enrich 之后标题有没有变（变了就让历史卡片缓存失效） */
const titlesSig = (view) =>
  JSON.stringify([view?.rootTitle || "", Object.values(view?.nodes || {}).map((n) => n.title || "")]);

async function enrichCached(graph, { peek = false, metas = null } = {}) {
  const key = `${graph.id}|${peek ? "peek" : "full"}`;
  const ver = graphVer(graph);
  const hit = enrichCache.get(key);
  if (hit && hit.ver === ver && Date.now() - hit.at < ENRICH_TTL) return hit.data;
  const view = await enrichGraph(graph, { peek, metas });
  enrichCache.set(key, { ver, at: Date.now(), data: view });
  // 标题变了（通常是逻辑视图刚重组完）→ 历史列表卡片下一次请求重算，别让两边显示不一致
  if (hit && titlesSig(hit.data) !== titlesSig(view)) cardCache.at = 0;
  return view;
}

/**
 * 子 pi 的启动参数。
 * - 任务模式（写了任务卡）：把任务卡路径作为提示词，直接开始干活并回写结果卡。
 * - 简单模式（只填标题）：不带提示词，打开一个空白子会话，等你输入要求。
 */
const spawnArgs = (sessionId, briefFile, { simple = false } = {}) => {
  const posix = String(briefFile).replace(/\\/g, "/");
  const args = ["--session-id", sessionId, "--model", SPAWN_MODEL];
  if (!simple) args.push(`Read the task card at ${posix} first. Do the task, then output a result card.`);
  return args;
};

// ---------- 结果卡：从子会话最后一条助手文本里提取 ----------
const RESULT_CACHE = new Map(); // file -> {mtimeMs, size, result}
const resultSig = (r) => r ? [r.status, r.summary, r.files, r.verification, r.issues, r.raw].join("|") : "";

async function readSessionTail(file, maxBytes = 262144) {
  const st = await stat(file);
  const len = Math.min(maxBytes, st.size || 0);
  if (!len) return { text: "", mtimeMs: st.mtimeMs, size: st.size };
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, Math.max(0, st.size - len));
    let text = buf.toString("utf8");
    if (st.size > len) {
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return { text, mtimeMs: st.mtimeMs, size: st.size };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** 从尾部找最后一条有正文的 assistant 消息（跳过 thinking/toolCall/toolResult） */
function lastAssistantText(text) {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "message" || !e.message || e.message.role !== "assistant") continue;
    const t = textOf(e.message.content).trim();
    if (t) return t;
  }
  return "";
}

/** 只有「写了任务卡」的子会话才是任务节点，才采集结果卡；只填标题的简单对话不采集 */
const isTaskNode = (n) => !!n && n.role === "child" && !!String(n.brief || "").trim();

/**
 * 读一个节点的结果卡。
 * - 找到结果卡：随时更新（子 pi 可能提前写卡）
 * - 没找到：只有 allowFallback（子会话结束）才落盘最后一段正文，避免把中间态当结果
 */
async function ingestNodeResult(node, { allowFallback = false } = {}) {
  if (!node?.file) return null;
  let st;
  try { st = await stat(node.file); } catch { return null; }
  const hit = RESULT_CACHE.get(node.file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.result;
  const { text } = await readSessionTail(node.file);
  const finalText = lastAssistantText(text);
  let card = extractResultCard(finalText);
  if (!card.found && !allowFallback) return null;
  if (!card.found && !finalText) return null;
  // 没有结构化结果卡但子会话确实结束了：记为「已汇报」而不是「未完成」，
  // 避免把「结束时只写了总结」误判成任务失败。
  if (!card.found) {
    card = { ...card, status: "reported", summary: clean(finalText, 160), raw: finalText.slice(-800) };
  }
  const result = {
    at: new Date().toISOString(),
    fileMtime: st.mtimeMs,
    fileSize: st.size,
    ...card,
  };
  RESULT_CACHE.set(node.file, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

const childResultSummary = (graph, nodeId, nodes) => {
  const kids = (graph.edges || []).map((e) => (e.from === nodeId ? nodes[e.to] : null)).filter(Boolean);
  if (!kids.length) return "";
  const done = kids.filter((k) => k.result?.status === "done").length;
  const running = kids.filter((k) => k.running).length;
  const queued = kids.filter((k) => k.status === "queued").length;
  const failed = kids.filter((k) => k.status === "failed").length;
  const reported = kids.filter((k) => k.result?.status === "reported").length;
  const partial = kids.filter((k) => k.result?.status === "partial").length;
  const blocked = kids.filter((k) => k.result?.status === "blocked").length;
  const parts = [`${kids.length} 个子会话`];
  if (done) parts.push(`完成 ${done}`);
  if (partial) parts.push(`部分 ${partial}`);
  if (blocked) parts.push(`未完成 ${blocked}`);
  if (reported) parts.push(`已汇报 ${reported}`);
  if (running) parts.push(`运行 ${running}`);
  if (queued) parts.push(`排队 ${queued}`);
  if (failed) parts.push(`失败 ${failed}`);
  const detail = kids.filter((k) => k.result?.summary).slice(0, 2)
    .map((k) => `${k.title}：${k.result.summary}`).join(" · ");
  return parts.join(" · ") + (detail ? ` — ${detail}` : "");
};

// ---------- 并发上限 / 排队启动 ----------
const nowIsoStr = () => new Date().toISOString();

const queuedPosition = (graph, nodeId) => {
  const i = queuedNodes(graph).findIndex((n) => n.id === nodeId);
  return i >= 0 ? i + 1 : 0;
};

/**
 * 真正拉起一个节点。调用前必须已经入队；这里只做：
 *   - 容量检查（force 可越过）
 *   - 写任务卡、解析 cwd、启动终端
 *   - 更新 running/status 并落日志
 */
async function startNode(graphId, nodeId, { force = false, focus = false, simple: forceSimple = null } = {}) {
  // 已经开着：不重复拉起 pi（同一会话两个 pi 会抢着写同一个 JSONL），只把窗口调到最前
  {
    const g = (await loadGraphs()).graphs[graphId];
    const n = g?.nodes?.[nodeId];
    if (n && n.kind === "session" && !n.file && n.sessionId) {
      const ex = await existingTerminal(n.sessionId);
      if (ex) {
        // pi 确实在跑：标记成运行中，否则它一直蹲在队列里被反复选中（也占不住并发槽位）
        await withGraphs((data) => {
          const g = data.graphs[graphId];
          const node = g?.nodes?.[nodeId];
          if (node) {
            node.status = "running";
            node.running = true;
            node.reason = null;
            node.queuedAt = null;
            node.runStartedAt = node.runStartedAt || nowIsoStr();
            node.updatedAt = nowIsoStr();
          }
          if (g) g.updatedAt = nowIsoStr();
        });
        if (focus && ex.focused && ex.title) focusTerminal(ex.title, { waitMs: 0 });
        await appendGraphLog(graphId, [ex.focused
          ? `会话已经开着，只把窗口调到最前（没有重复拉起）：\`${n.title || nodeId}\``
          : `会话进程还在，但窗口定位不到（老窗口标题被 pi 改了）：\`${n.title || nodeId}\``,
        ]).catch(() => {});
        return { ok: true, alreadyOpen: true, focused: !!ex.focused, nodeId, sessionId: n.sessionId, title: ex.title || null, dir: n.spawnCwd || "", brief: null, command: "" };
      }
    }
  }

  const plan = await withGraphs(async (data) => {
    const g = data.graphs[graphId];
    const n = g?.nodes?.[nodeId];
    if (!g || !n || n.kind !== "session") return { error: "no-node", code: 404 };
    if (n.file) return { error: "already-has-session", code: 400 };
    if (n.running) return { error: "already-running", code: 409 };
    if (!force && runningCount(g) >= maxRunningOf(g)) return { error: "capacity", code: 409 };

    const parentId = (g.edges || []).find((e) => e.to === nodeId)?.from || "hub";
    const parent = g.nodes[parentId];
    let dir = n.spawnCwd || "";
    try {
      if (!(await stat(dir)).isDirectory()) dir = "";
      else dir = path.resolve(dir);
    } catch { dir = ""; }
    if (!dir) {
      const parentMeta = parent?.sessionId ? (await scan()).find((m) => m.id === parent.sessionId) : null;
      dir = parentMeta?.cwd || g.cwd || os.homedir();
    }

    const sid = n.sessionId || uuidv7();
    n.sessionId = sid;
    n.status = "spawning";
    n.running = true;
    n.runStartedAt = nowIsoStr();
    n.runEndedAt = null;
    n.spawnCwd = dir;
    n.queuedAt = null;

    // simple：空对话（pi 起来等你说话）。双击空节点给的“自己的会话”走这个，不拿任务卡直接开干
    const simple = forceSimple === null ? !String(n.brief || "").trim() : !!forceSimple;
    n.spawnSimple = simple;
    const cardPath = await writeBrief({
      graph: g, node: n,
      parent: parent?.kind === "hub" ? null : parent,
      brief: n.brief,
    });
    g.updatedAt = nowIsoStr();
    return { nodeId, sid, dir, cardPath, title: n.title, parentNodeId: parentId, simple };
  });
  if (plan.error) return plan;

  const args = spawnArgs(plan.sid, plan.cardPath, { simple: plan.simple });
  const cmdline = [PI_BIN, ...args].map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ");
  // 子 pi 可能一次拉多个（并发上限 4）：只给窗口起名，不抢前台（抢了也是一片乱闪）
  const title = winTitleOf(plan.sid, plan.title);
  let ok = false;
  if (process.env.PI_GRAPH_DRY === "1") ok = true;
  else ok = await newTerminal(plan.dir, PI_BIN, args, { title, minimized: !focus });
  if (ok) trackTerminal(plan.sid, title);
  // 用户点了「＋ 新建子会话 / 立即启动」才把窗口拉到前台；排队/自动放行的那批只置前不抢焦点
  if (ok && focus) focusTerminal(title);   // 窗口最小化起的时候不去碰它，免得被 SHOWWINDOW 又抬出来

  await withGraphs((data) => {
    const g = data.graphs[graphId];
    const n = g?.nodes?.[plan.nodeId];
    if (n) {
      n.status = ok ? "spawned" : "failed";
      n.running = !!ok;
      n.updatedAt = nowIsoStr();
      if (!ok) {
        n.runEndedAt = nowIsoStr();
        n.reason = "终端拉起失败（未找到可用的终端程序或命令执行失败）。可点「重新启动」重试。";
      } else {
        n.reason = null;
      }
    }
    if (g) g.updatedAt = nowIsoStr();
  });
  if (ok) setTimeout(() => { resolveNodeFile(graphId, plan.nodeId).catch(() => {}); }, 2500).unref?.();
  await markChild(plan.sid, { graphId, nodeId: plan.nodeId, parentNodeId: plan.parentNodeId });
  await appendGraphLog(graphId, [
    ok ? `启动子会话 \`${plan.title}\`` : `启动失败 \`${plan.title}\``,
    `session-id: \`${plan.sid}\``,
    `工作目录: \`${plan.dir}\``,
    plan.simple ? "模式：简单对话（打开空白子会话，不读任务卡）" : `任务卡: \`${plan.cardPath}\``,
    `命令: \`${cmdline}\``,
    ok ? "终端已拉起" : "终端拉起失败（节点保留，可重试）",
  ]);
  return { ok, nodeId: plan.nodeId, sessionId: plan.sid, dir: plan.dir, brief: plan.cardPath, command: cmdline };
}

/** 有空位就按 FIFO 拉起排队节点 */
async function drainQueue(graphId, { focusNodeId = null } = {}) {
  for (let i = 0; i < 32; i++) {
    const next = await withGraphs((data) => {
      const g = data.graphs[graphId];
      if (!g) return null;
      if (runningCount(g) >= maxRunningOf(g)) return null;
      const q = queuedNodes(g)[0];
      return q ? { nodeId: q.id } : null;
    });
    if (!next) break;
    const r = await startNode(graphId, next.nodeId, { force: false, focus: next.nodeId === focusNodeId });
    if (r.error) {
      if (r.error === "capacity") break;
      // 这个节点无法启动：标记失败，继续下一个，避免死循环
      await withGraphs((data) => {
        const g = data.graphs[graphId];
        const n = g?.nodes?.[next.nodeId];
        if (n && n.status === "queued") {
          n.status = "failed";
          n.running = false;
          n.updatedAt = nowIsoStr();
        }
      });
      await appendGraphLog(graphId, [`排队节点启动失败：${next.nodeId} · ${r.error}`]);
    }
  }
}

/** 周期任务：读取结果卡、释放僵尸 running、补启动队列。0 token。 */
async function maintainGraph(graphId) {
  const updates = [];
  await withGraphs(async (data) => {
    const g = data.graphs[graphId];
    if (!g) return;
    const timeout = Math.max(5, Number(g.runTimeoutMin) || 120) * 60000;
    const grace = Math.max(30, Number(g.spawnGraceSec) || 180) * 1000;

    // 根节点自己的 pi 会话：补一次文件定位（不参与并发/结果卡）
    const hub = g.nodes?.hub;
    if (hub && hub.sessionId && !hub.file) {
      const found = await findSessionFile(hub.sessionId);
      if (found) {
        hub.file = found;
        g.rootFile = found;
        if (hub.status === "pending") hub.status = "hub";
        updates.push(`根 pi 会话文件已落盘 · ${hub.title || hub.sessionId}`);
      }
    }

    for (const n of Object.values(g.nodes || {})) {
      if (n.kind !== "session") continue;

      // 后台扫描本来只读文件；但拉起后的节点先没有 file，这里补一次定位，
      // 否则结果卡永远读不到（之前只能等 session-event 上报）。
      if (!n.file && n.sessionId) {
        const found = await findSessionFile(n.sessionId);
        if (found) {
          n.file = found;
          n.status = n.running ? "running" : (n.status === "queued" ? "queued" : "spawned");
        }
      }

      // 拉起后长时间没有会话文件：终端没起来，或 pi 启动失败。先标失败，留手动重试。
      // 例外：只填标题的简单子会话本来就不会先落文件（等你输入第一条消息），不能判失败。
      if (!n.file) {
        if (n.spawnSimple) {
          // 只释放“僵尸槽位”，不改状态：窗口可能一直开着等输入
          const started = n.runStartedAt ? Date.parse(n.runStartedAt) : 0;
          if (n.running && started && Date.now() - started > timeout) {
            n.running = false;
            n.status = "open";
            updates.push(`简单子会话久未输入，释放并发槽 · ${n.title || n.id}`);
          }
          continue;
        }
        const started = n.runStartedAt ? Date.parse(n.runStartedAt) : 0;
        if (n.running && started && Date.now() - started > grace) {
          n.running = false;
          n.status = "failed";
          n.runEndedAt = nowIsoStr();
          n.reason = "拉起后没等到会话文件：终端可能没启动，或 pi 启动失败。可点「重新启动」再试。";
          updates.push(`拉起失败（无会话文件）· ${n.title || n.id}`);
        }
        continue;
      }

      if (n.running && n.runStartedAt && Date.now() - Date.parse(n.runStartedAt) > timeout) {
        n.running = false;
        n.status = "done";
        n.runEndedAt = nowIsoStr();
        updates.push(`运行超时自动释放 · ${n.title || n.id}`);
      }
      const result = isTaskNode(n) ? await ingestNodeResult(n, { allowFallback: !n.running }) : null;
      if (result && resultSig(result) !== resultSig(n.result)) {
        n.result = result;
        updates.push(`结果卡更新 · ${n.title || n.id} · ${result.status}${result.summary ? ` · ${result.summary.slice(0, 60)}` : ""}`);
      }
    }
    if (updates.length) g.updatedAt = nowIsoStr();
  });
  if (updates.length) {
    for (const line of updates) await appendGraphLog(graphId, [line]);
    await drainQueue(graphId);
  }
}

async function maintainAllGraphs() {
  let data;
  try { data = await loadGraphs(); } catch { return; }
  for (const id of Object.keys(data.graphs || {})) {
    try { await maintainGraph(id); } catch { /* 单图失败不影响其他图 */ }
  }
}

// ---------- 在新终端打开 ----------
/**
 * 拉起进程并等它真的起来。spawn 成功不代表窗口里跑起来了：
 * wt/cmd 可能立刻以非 0 退出（参数或环境不对），以前一律当成功，用户点完什么都没发生。
 */
function spawnDetached(exe, args, opts = {}, graceMs = 1400) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    let child;
    try {
      // 注意：不能加 windowsHide:true —— 它会给 CreateProcess 带 CREATE_NO_WINDOW，
      // 导致 Windows Terminal 的新窗口以隐藏状态创建（进程在跑、窗口看不见）。
      child = spawn(exe, args, { ...opts, detached: true, stdio: "ignore" });
    } catch { return done(false); }
    child.once("error", () => done(false));
    child.once("exit", (code) => { try { child.unref(); } catch {} done(code === 0); });
    const t = setTimeout(() => { try { child.unref(); } catch {} done(true); }, graceMs);
    t.unref?.();
  });
}

/**
 * 在新终端窗口里跑 exe args...。
 * 关键：不要把整条命令行拼成一个字符串交给 cmd —— node 会给它加反斜杠转义引号，
 * 而 cmd.exe 不认这种转义，参数会被拆坏（历史缺陷：双击 / 子 pi 拉起的 pi 打不开会话）。
 * 分开传 argv，node 只给带空格的单个参数加引号，cmd 能正确解析。
 *
 * title：给窗口起个可识别的名字（wt --title / start 的窗口标题）。
 * 拉起后要靠它把窗口从“被遮住 / 最小化”拉到前台（activateWindow），所以命名要能对上。
 */
async function newTerminal(dir, exe, args = [], { title = "", minimized = false } = {}) {
  // 后台（自动）拉起时先记下当前前台窗口：窗口一建出来 Windows 就会抢焦点，
  // 建完立刻把新窗口改成“最小化 + 不激活”，再把你原来的焦点还回去。
  const prevHwnd = minimized ? await foregroundWindow() : 0;
  const attempts = minimized ? [
    // 后台自动拉起（子 pi / 排队放行）用最小化窗口：不入前台，不抢用户正在打字的焦点
    () => spawnDetached("cmd.exe", ["/c", "start", "/min", title || "", "cmd", "/k", exe, ...args], { cwd: dir }),
    () => spawnDetached("wt.exe", ["-w", "new", "-d", dir, ...(title ? ["--title", title] : []), "--suppressApplicationTitle", "cmd", "/k", exe, ...args]),
  ] : [
    // Windows Terminal：新窗口，不合并到现有标签。
    // --suppressApplicationTitle 很关键：不給它的话 pi 一启动就把控制台标题抢成 `π - <cwd>`
    //（node 的 process.title），窗口就没法按标题认出来了，双击就只能看着又开一个。
    () => spawnDetached("wt.exe", ["-w", "new", "-d", dir, ...(title ? ["--title", title] : []), "--suppressApplicationTitle", "cmd", "/k", exe, ...args]),
    // 普通 cmd 新窗口（start 的第一个引号参数就是窗口标题）
    () => spawnDetached("cmd.exe", ["/c", "start", title || "", "cmd", "/k", exe, ...args], { cwd: dir }),
  ];
  for (const run of attempts) {
    if (await run()) {
      if (minimized && title) {
        activateWindow({ title, waitMs: 4000, key: "min:" + title, minimize: true, prevHwnd }).catch(() => {});
      }
      return true;
    }
  }
  return false;
}

/**
 * 把刚拉起的窗口拉进前台：新建窗口默认可能被当前前台（浏览器）遮住。
 * 先用窗口标题定位（wt --title / start 设的），标题对不上（例如控制台代码页把中文吃了）
 * 就退回“最新的终端窗口”。失败不影响主流程（窗口已经起来了，只是没抢到焦点）。
 */
function focusTerminal(title, extra = {}) {
  const noActivate = !!extra.noActivate;
  const key = "term:" + title + (noActivate ? ":nofocus" : "");
  const waitMs = extra.waitMs ?? 5000;
  activateWindow({ title, waitMs, key, noActivate }).then((r) => {
    // 只有“标题压根没找到”才退回按进程找；不抢前台的调用根本不退回（否则又抢了）
    if (r.ok || r.reason !== "not-found") return;
    if (noActivate) return;
    activateWindow({
      processNames: ["WindowsTerminal", "OpenConsole", "conhost", "cmd"],
      waitMs: 2500,
      key: key + ":proc",
    }).catch(() => {});
  }).catch(() => {});
}

/*
 * 一个 pi 会话只允许有一个终端窗口（双击方块 = “让我看到它”，不是“再来一个 pi”）。
 * 做法：所有入口（双击方块 / ＋ 子会话 / 双击根节点 / 历史列表“在 pi 中打开”）
 * 都给窗口起同一套标题 —— `pi · 会话 <sid8>`；已开着的就只把那个窗口调到最前。
 */
const sessionWinTitle = (sid) => `pi · 会话 ${String(sid || "").slice(0, 8)}`;
/** 窗口标题就用任务卡标题（找不到标题才回落到 `pi · 会话 <sid8>`） */
const winTitleOf = (sid, cardTitle) => {
  const t = String(cardTitle || "").replace(/\s+/g, " ").trim();
  return t ? `pi · ${t.slice(0, 60)}` : sessionWinTitle(sid);
};
/** 会话对应的任务卡标题（图节点标题，读不到就空） */
async function cardTitleOf(sid) {
  try {
    const hit = findGraphBySession(await loadGraphs(), String(sid || ""));
    return (hit && (hit.node?.title || hit.graph?.rootTitle)) || "";
  } catch { return ""; }
}
// 旧版本的子会话窗口叫「pi · 子会话 <sid8>」：升级后也能认出来，不会因为改了名又开一个
const legacyWinTitles = (sid) => (sid ? [`pi · 子会话 ${String(sid).slice(0, 8)}`] : []);
const termWindows = new Map();   // sid -> 我们拉起的终端窗口标题（探测不到就删，下次双击照常新开）
const rememberTerm = (sid, title) => {
  if (!sid || !title) return;
  termWindows.set(String(sid), title);
  if (termWindows.size > 200) termWindows.delete(termWindows.keys().next().value);   // 长跑的 viewer 不要把 map 涨到无限
};

/** 这个会话是否“应该已经开着一个 pi 窗口”：本进程拉起过、或图里标着运行中/已打开 */
async function maybeOpen(sid) {
  const s = String(sid || "");
  if (!s) return false;
  if (termWindows.has(s)) return true;
  try {
    const hit = findGraphBySession(await loadGraphs(), s);
    const n = hit?.node;
    if (n && (n.running || n.openIdle || n.status === "running" || n.status === "open")) return true;
  } catch {}
  return false;
}

/**
 * 探测窗口是否还开着；开着就顺手拉到前台（完全显示），返回命中的标题。
 * 注意：失败时只清内存里的旧标题，**不动登记表里的 pid** —— 有 pid 才能去 AdoptConsole 改标题。
 */
async function focusOpenTerminal(sid) {
  const rec = (await loadTerms()).terms[String(sid || "")];
  // 标题也用任务卡标题：识别已开的窗口既靠登记表，也靠这个标题
  const titles = [...new Set([rec?.title, termWindows.get(String(sid)), winTitleOf(sid, await cardTitleOf(sid)), sessionWinTitle(sid), ...legacyWinTitles(sid)].filter(Boolean))];
  if (!titles.length) return null;
  const hits = await Promise.all(titles.map((title) =>
    activateWindow({ title, waitMs: 0, key: "probe:" + title })
      .then((r) => ({ title, r }))
      .catch(() => null)
  ));
  for (const h of hits) if (h && (h.r.ok || h.r.reason === "debounced")) return h.title;
  termWindows.delete(String(sid));
  return null;
}

/*
 * 终端登记表（持久化）：sid -> { pid, title }。
 * 为什么不只用窗口标题：pi 启动时会把控制台标题改成 `π - <cwd>`（node 的 process.title），
 * 同一个 cwd 下的所有 pi 窗口标题一模一样 —— 只靠标题既认不出“已开”也定位不到具体窗口。
 * 现在给新窗口带 --suppressApplicationTitle（标题不会被抢），老窗口则靠 pid + AttachConsole 改回标题。
 */
const TERMS_FILE = path.join(AGENT_DIR, "session-viewer-terms.json");
let termsCache = { at: 0, data: null };
const pidAlive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadTerms() {
  if (termsCache.data && Date.now() - termsCache.at < 2000) return termsCache.data;
  let data = { version: 1, terms: {} };
  try {
    const raw = JSON.parse(await readFile(TERMS_FILE, "utf8"));
    if (raw && raw.terms && typeof raw.terms === "object") data = { version: 1, terms: raw.terms };
  } catch {}
  termsCache = { at: Date.now(), data };
  return data;
}
async function saveTerms(data) {
  termsCache = { at: Date.now(), data };
  try {
    await mkdir(AGENT_DIR, { recursive: true });
    await writeFile(TERMS_FILE, JSON.stringify(data, null, 1), "utf8");
  } catch {}
}
async function setTerm(sid, patch) {
  const s = String(sid || "");
  if (!s) return;
  const d = await loadTerms();
  d.terms[s] = { ...(d.terms[s] || {}), ...patch, at: new Date().toISOString() };
  await saveTerms(d);
}
async function dropTerm(sid) {
  const s = String(sid || "");
  const d = await loadTerms();
  if (!d.terms[s]) return;
  delete d.terms[s];
  await saveTerms(d);
}

function psOnce(script, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch { return resolve(""); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(out); }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve(""); });
    child.on("close", () => { clearTimeout(timer); resolve(out); });
  });
}

/** 扫一遗正在跑的 pi 进程（cmdline 里的 session-id = 它打开的是哪个会话） */
const PI_SCAN_PS = [
  "$t = New-Object System.Collections.ArrayList",
  "foreach ($p in Get-CimInstance Win32_Process) {",
  "  $cl = [string] $p.CommandLine",
  "  if (-not $cl) { continue }",
  "  if ($cl -notmatch '--session|pi\\.cmd|pi-coding-agent|pi-launcher') { continue }",
  "  [void] $t.Add(([string] $p.ProcessId) + [char] 9 + $cl)",
  "}",
  "$t -join [char] 10",
].join("\n");

let termScanning = null;
/** 把“现在跑着的 pi 进程”写进登记表（1.5s 左右，只在启动和拉起新会话后跑，不在双击热路径上） */
function refreshTermRegistry() {
  if (process.platform !== "win32") return Promise.resolve();
  if (termScanning) return termScanning;
  termScanning = (async () => {
    const out = await psOnce(PI_SCAN_PS);
    if (!out) return;
    const d = await loadTerms();
    let dirty = false;
    for (const line of out.split(/\r?\n/)) {
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const pid = Number(line.slice(0, tab));
      const cmd = line.slice(tab + 1);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      const sid = (cmd.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [])[0];
      if (!sid) continue;
      const prev = d.terms[sid] || {};
      if (prev.pid !== pid) { d.terms[sid] = { ...prev, pid, at: new Date().toISOString() }; dirty = true; }
    }
    // 清掉进程已经不在的旧条目
    for (const [sid, rec] of Object.entries(d.terms)) {
      if (rec?.pid && !pidAlive(rec.pid)) { delete d.terms[sid]; dirty = true; }
    }
    if (dirty) await saveTerms(d);
  })().catch(() => {}).finally(() => { termScanning = null; });
  return termScanning;
}

/**
 * 这个会话是不是已经开着？是 → 尽力把那个窗口调到最前。
 * 返回 null = 没开（调用方照常新开）；返回 { focused:false } = 开着但窗口定位不到。
 */
async function existingTerminal(sid) {
  const s = String(sid || "");
  if (!s) return null;
  const rec = (await loadTerms()).terms[s];
  const alive = rec?.pid && pidAlive(rec.pid) ? Number(rec.pid) : null;
  // 先按标题探一次：标题是我们自己起的（--suppressApplicationTitle 保证没被 pi 抢成 π - cwd），
  // 这是不依赖登记表的唯一硬证。以前先看登记表→登记表被清空就误报“已关”，
  // 明明窗口开着却说没法暴露。
  const hitFirst = await focusOpenTerminal(s);
  if (hitFirst) return { ok: true, focused: true, title: hitFirst, pid: alive };

  // 没登记、也没有“开着”的迹象 → 当没开（不花第二次 PowerShell 去探，免得每次双击都等）
  const suspect = alive || rec?.title || (await maybeOpen(s));
  if (!suspect) {
    if (rec) await dropTerm(s);
    refreshTermRegistry().catch(() => {});   // 后台重扫：手动起的 pi 也能被“认回来”，下次双击就不会重复开
    return null;
  }

  const hit = await focusOpenTerminal(s);           // 标题还在（新窗口 / 上次已改回标题）
  if (hit) return { ok: true, focused: true, title: hit, pid: alive };
  if (!alive) { await dropTerm(s); return null; }   // 进程也没了、窗口也没了 → 当没开
  // 有 pi 进程、但窗口标题被 pi 抢成了 `π - <cwd>`：借它的控制台把标题改回规范值，再找一次
  const title = sessionWinTitle(s);
  if (await adoptConsoleTitle(alive, title)) {
    await setTerm(s, { title, pid: alive });
    rememberTerm(s, title);
    await sleep(350);
    const hit2 = await focusOpenTerminal(s);
    if (hit2) return { ok: true, focused: true, title: hit2, pid: alive, adopted: true };
  }
  return { ok: true, focused: false, title: null, pid: alive };
}

/** 拉起终端后：登记标题，并稍后在后台解析它的 pi 进程 pid（WMI 慢，不能放在双击热路径上） */
function trackTerminal(sid, title) {
  rememberTerm(sid, title);
  setTerm(sid, { title }).catch(() => {});
  for (const ms of [2200, 6000]) setTimeout(() => { refreshTermRegistry().catch(() => {}); }, ms).unref?.();
}

async function openInPi(file, mode, cwd, title = "") {
  if (!PI_READY) return false;
  const flag = mode === "fork" ? "--fork" : "--session";
  const dir = cwd && cwd.length ? cwd : os.homedir();
  return newTerminal(dir, PI_BIN, [flag, file], { title });
}

/** 拉起后补一次会话文件定位：pi 落盘很快，不必等 15s 后台扫描 */
async function resolveNodeFile(graphId, nodeId) {
  try {
    return await withGraphs(async (data) => {
      const g = data.graphs[graphId];
      const n = g?.nodes?.[nodeId];
      if (!n || n.file || !n.sessionId) return null;
      const file = await findSessionFile(n.sessionId);
      if (!file) return null;
      n.file = file;
      n.updatedAt = nowIsoStr();
      if (n.running) n.status = "running";
      g.updatedAt = n.updatedAt;
      return file;
    });
  } catch { return null; }
}

// ---------- HTTP ----------
const clients = new Set();
const graphClients = new Set(); // 逻辑视图窗口的 SSE 连接：有连接就代表窗口还活着
// 任务卡标题在后台重组完成：让开着的前端 / 逻辑视图 1 秒内刷新（不用等 4 秒轮询）
onTaskTitleUpdate(() => {
  for (const c of clients) {
    try { c.write("data: change\n\n"); } catch {}
  }
  for (const c of graphClients) {
    try { c.write("data: change\n\n"); } catch {}
  }
});
let graphOpenLease = 0;          // 防止多个 pi 同时启动时各开一个窗口
let viewerOpenLease = 0;         // 前端历史页（独立视图窗口）的开窗租约
const send = (res, code, body, type = "application/json; charset=utf-8") => {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const safePath = (p) => {
  const abs = path.resolve(p || "");
  return abs.startsWith(SESSIONS + path.sep) && abs.endsWith(".jsonl") ? abs : null;
};

const readBody = async (req) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  try { return JSON.parse(body || "{}"); } catch { return {}; }
};

/**
 * 把会话 JSONL 移入回收站（不是物理删除：可手动恢复，pi 扫描不到）。
 * 文件不存在（还没落盘 / 已被删过）返回 null。
 */
async function trashSessionFile(file) {
  const abs = safePath(file);
  if (!abs || !existsSync(abs)) return null;
  await mkdir(TRASH, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(TRASH, stamp + "__" + path.basename(path.dirname(abs)) + "__" + path.basename(abs));
  try { await rename(abs, dest); }
  catch { await cp(abs, dest); await unlink(abs); }
  metaCache.delete(abs);
  try { tagCache.delete(sessionIdOf(abs)); } catch {}
  return dest;
}

/** 会话目录/图数据变了：让历史页和逻辑视图窗口都刷新一次 */
function broadcastChange() {
  for (const c of clients) { try { c.write("data: change\n\n"); } catch {} }
  for (const c of graphClients) { try { c.write("data: change\n\n"); } catch {} }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname === "/") return send(res, 200, await readFile(path.join(HERE, "index.html"), "utf8"), "text/html; charset=utf-8");
    if (url.pathname === "/graph" || url.pathname === "/graph.html") return send(res, 200, await readFile(path.join(HERE, "graph.html"), "utf8"), "text/html; charset=utf-8");
    if (url.pathname === "/api/ping") return send(res, 200, { ok: true, version: 5, sessions: SESSIONS, pi: PI_BIN, piReady: PI_READY });

    // 调试/回归用：当前认得的终端登记表（sid -> pid/title）
    if (url.pathname === "/api/terms") {
      const d = await loadTerms();
      const terms = {};
      for (const [sid, rec] of Object.entries(d.terms)) terms[sid] = { ...rec, alive: rec?.pid ? pidAlive(rec.pid) : false };
      return send(res, 200, { terms, file: TERMS_FILE });
    }
    // 强制重扫一次正在跑的 pi（调试/回归用；平时是启动时 + 定期 + 拉起后自动跑）
    if (url.pathname === "/api/terms/scan" && req.method === "POST") {
      await refreshTermRegistry();
      return send(res, 200, { ok: true, file: TERMS_FILE });
    }

    if (url.pathname === "/api/sessions") return send(res, 200, await scan());

    // ---------------- 会话图 ----------------
    if (url.pathname === "/api/graph/list") {
      const data = await loadGraphs();
      const metas = await scan();
      const bySid = new Map(metas.map((m) => [m.id, m]));
      const graphs = Object.values(data.graphs);
      // 根节点标题与逻辑视图里的根方块保持完全一致：走同一条 enrichGraph 管线（带 30s 缓存）
      const titles = new Map();
      await Promise.all(graphs.map(async (g) => {
        if (String(g.name || "").trim()) { titles.set(g.id, String(g.name).trim()); return; }
        try {
          const view = await enrichCached(g, { peek: true, metas });
          titles.set(g.id, String(view.rootTitle || "").trim());
        } catch {
          // enrichment 出错时退回图记录里的标题（手填 / 节点标题概要），至少不说「未命名」
          titles.set(g.id, rootTitleOf(g));
        }
      }));
      const list = graphs
        .map((g) => {
          const own = rootOwnSession(g);
          const root = own.sessionId ? bySid.get(own.sessionId) : null;
          const children = rootChildNodes(g);
          // 下拉列表里显示的就是根节点标题（而不是图记录里可能为空的 name）
          const rootTitle = titles.get(g.id) || cwdName(g.cwd) || emptyGraphLabel(g.createdAt || g.updatedAt);
          return {
            id: g.id, name: rootTitle || g.name, rootName: g.name || "", rootTitle, cwd: g.cwd,
            rootSessionId: own.sessionId, rootFile: own.file,
            nodes: Object.keys(g.nodes || {}).length - 1,
            children: children.length,
            mode: children.length === 1 ? "child" : "root",
            createdAt: g.createdAt, updatedAt: g.updatedAt,
            live: root ? Date.now() - (root.mtimeMs || 0) < 120000 : false,
          };
        })
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return send(res, 200, { graphs: list });
    }

    // 逻辑视图窗口的存活探测：有 SSE 连接就代表窗口还开着，不需要重复打开
    if (url.pathname === "/api/graph/window") {
      return send(res, 200, { alive: graphClients.size > 0, clients: graphClients.size });
    }

    // 查一个会话是不是某张图的子节点：扩展据此决定“不自动弹窗”
    if (url.pathname === "/api/graph/session") {
      const file = safePath(url.searchParams.get("file"));
      if (!file) return send(res, 400, { error: "bad path" });
      const data = await loadGraphs();
      const sid = sessionIdOf(file);
      const hit = findGraphBySession(data, sid);
      if (!hit) return send(res, 200, { found: false });
      const isHub = hit.node.kind === "hub";
      const direct = rootChildNodes(hit.graph);
      const cardSid = direct.length === 1 ? (direct[0].sessionId || null) : (hit.graph.nodes?.hub?.sessionId || hit.graph.rootSessionId || null);
      return send(res, 200, {
        found: true,
        graphId: hit.graph.id,
        nodeId: hit.node.id,
        role: isHub ? "root" : "child",
        kind: hit.node.kind,
        // 卡片目标（只有一个根子节点时是 a；多个根子节点时是根节点）：扩展据此决定是否自动弹图
        cardTarget: isHub || (!!cardSid && cardSid === sid),
        childCount: direct.length,
      });
    }

    // 前端历史页（独立视图窗口）的存活探测：页面还连着 /api/events 就算窗口开着
    if (url.pathname === "/api/viewer/window") {
      return send(res, 200, { alive: clients.size > 0, clients: clients.size });
    }

    // 前端历史页的开窗租约：多个 pi 同时启动时只允许一个去开窗
    if (url.pathname === "/api/viewer/window/lease" && req.method === "POST") {
      if (clients.size > 0) return send(res, 200, { open: false, alive: true });
      const now = Date.now();
      if (now - viewerOpenLease < 6000) return send(res, 200, { open: false, alive: false, wait: true });
      viewerOpenLease = now;
      return send(res, 200, { open: true, alive: false });
    }

    // 让已经开着的前端历史页切换/聚焦到某个会话；delivered=0 说明页面已关
    if (url.pathname === "/api/viewer/show" && req.method === "POST") {
      const payload = await readBody(req);
      const file = payload.file ? safePath(payload.file) : null;
      const msg = `event: view\ndata: ${JSON.stringify({ file })}\n\n`;
      let delivered = 0;
      for (const c of clients) {
        try { c.write(msg); delivered++; } catch {}
      }
      // 只有“用户点了什么”才抢前台（focus:true）：扩展在 pi 启动时也会调 view，
      // 那一下不能把历史窗口盖到刚拉起的终端上面
      // 结果要回给调用方：page 连着 SSE 不等于窗口看得见（Edge 的 --app 窗口可能是隐藏态），
      // 聚焦失败时开窗器必须补开一扇窗，不能报个 ok 就收工。
      let focus = null;
      if (delivered && payload.focus === true) {
        focus = await activateWindow({ title: VIEWER_WIN_TITLE, waitMs: 600, key: "viewer" }).catch(() => null);
      }
      return send(res, 200, { ok: true, delivered, focus });
    }

    // 开窗租约：多个 pi 同时启动时只允许一个去开窗
    if (url.pathname === "/api/graph/window/lease" && req.method === "POST") {
      if (graphClients.size > 0) return send(res, 200, { open: false, alive: true });
      const now = Date.now();
      if (now - graphOpenLease < 6000) return send(res, 200, { open: false, alive: false, wait: true });
      graphOpenLease = now;
      return send(res, 200, { open: true, alive: false });
    }

    if (url.pathname === "/api/graph/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(": graph connected\n\n");
      graphClients.add(res);
      graphOpenLease = 0;
      for (const c of clients) {
        try { c.write(`event: window\ndata: ${JSON.stringify({ alive: true })}\n\n`); } catch {}
      }
      req.on("close", () => {
        graphClients.delete(res);
        for (const c of clients) {
          try { c.write(`event: window\ndata: ${JSON.stringify({ alive: graphClients.size > 0 })}\n\n`); } catch {}
        }
      });
      return;
    }

    // 让已经开着的逻辑视图窗口切换/聚焦到某个会话；返回 delivered=0 说明窗口已关
    if (url.pathname === "/api/graph/show" && req.method === "POST") {
      const payload = await readBody(req);
      const msg = `event: graph\ndata: ${JSON.stringify({
        id: payload.id || null,
        file: payload.file || null,
        cwd: payload.cwd || null,
        since: Number(payload.since) || 0,
        reload: !!payload.reload,
      })}\n\n`;
      let delivered = 0;
      for (const c of graphClients) {
        try { c.write(msg); delivered++; } catch {}
      }
      // 双击卡片 / 根节点按钮的统一收口：窗口可能被浏览器、终端遮住或已最小化，
      // 页面里的 window.focus() 对“非用户手势触发的跨窗口聚焦”通常无效，所以补一次 OS 级激活。
      // 只在 focus:true（用户点出来的）时抢前台：扩展在 pi 启动时也会发 show，
      // 那一下如果抢了前台，就会把刚拉起的 pi 终端盖掉。
      if (delivered && payload.focus === true) activateWindow({ title: GRAPH_WIN_TITLE, waitMs: 600, key: "graph" }).catch(() => {});
      return send(res, 200, { ok: true, delivered });
    }

    if (url.pathname === "/api/graph") {
      const id = url.searchParams.get("id");
      const fileParam = url.searchParams.get("file");
      const cwdParam = url.searchParams.get("cwd");
      const since = Number(url.searchParams.get("since") || 0);
      let graph = null;

      if (id) {
        graph = (await loadGraphs()).graphs[id] || null;
      } else if (fileParam) {
        const file = safePath(fileParam);
        if (!file) return send(res, 400, { error: "bad path" });
        graph = await graphForFile(file);
      } else if (cwdParam) {
        // 新会话刚启动时文件可能还没落盘：前端带 since 轮询，这里只认新文件
        const metas = await scan();
        const cand = metas
          .filter((m) => !m.child && m.cwd === cwdParam && (m.mtimeMs || 0) >= since)
          .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))[0];
        if (!cand) return send(res, 200, { pending: true, cwd: cwdParam, since });
        graph = await graphForFile(cand.file);
      } else {
        const data = await loadGraphs();
        graph = Object.values(data.graphs).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] || null;
        if (!graph) {
          const newest = (await scan()).find((m) => !m.child);
          if (newest) graph = await graphForFile(newest.file);
        }
      }
      if (!graph) return send(res, 404, { error: "no-graph" });
      const view = await enrichGraph(graph);
      // 顺手给下拉列表用：同一次 enrichment 结果直接进缓存，不重复计算
      enrichCache.set(`${graph.id}|full`, { ver: graphVer(graph), at: Date.now(), data: view });
      return send(res, 200, view);
    }

    // ---------- 标题重组参数（前端滑杆） ----------
    if (url.pathname === "/api/title-rules") {
      if (req.method === "POST") {
        const payload = await readBody(req);
        const rules = await setTitleRules(payload || {});
        return send(res, 200, { ok: true, rules, defaults: TITLE_RULES, meta: RULE_META });
      }
      return send(res, 200, { rules: titleRules(), defaults: TITLE_RULES, meta: RULE_META });
    }

    // ---------- 强制重组一个会话的标题（忽略挂起/保护期） ----------
    if (url.pathname === "/api/title-recompute" && req.method === "POST") {
      const payload = await readBody(req);
      const sid = String(payload.sid || sessionIdOf(safePath(payload.file || "") || "") || "");
      if (!sid) return send(res, 400, { error: "no-session" });
      let st = null;
      try {
        st = JSON.parse(await readFile(path.join(TAG_STATE_DIR, `${sid}.json`), "utf8"));
      } catch {}
      if (!st) return send(res, 404, { error: "no-state" });
      const r = await forceRecompose({
        sid,
        file: st.file,
        originTitle: String(payload.originTitle || ""),
        tags: st.tags || [],
        brief: st.brief || "",
        summary: st.summary || "",
        history: st.history || [],
        updatedAt: st.slowUpdatedAt || st.updatedAt || "",
        stage: st.stage || "",
        now: st.now || "",
      });
      tagCache.delete(sid);
      return send(res, 200, { ok: true, ...r });
    }

    if (url.pathname === "/api/graph/meta" && req.method === "POST") {
      const payload = await readBody(req);
      const id = String(payload.id || "");
      if (!id) return send(res, 400, { error: "no-id" });
      const g = await withGraphs((data) => {
        const graph = data.graphs[id];
        if (!graph) return null;
        if (typeof payload.name === "string") {
          graph.name = payload.name.trim().slice(0, 80);
          graph.nameAuto = false;
          if (graph.nodes?.hub) graph.nodes.hub.title = graph.name;
        }
        if (Number.isFinite(Number(payload.maxRunning))) graph.maxRunning = Math.max(1, Math.min(16, Number(payload.maxRunning)));
        if (Number.isFinite(Number(payload.runTimeoutMin))) graph.runTimeoutMin = Math.max(5, Math.min(1440, Number(payload.runTimeoutMin)));
        if (Number.isFinite(Number(payload.spawnGraceSec))) graph.spawnGraceSec = Math.max(30, Math.min(1800, Number(payload.spawnGraceSec)));
        graph.updatedAt = new Date().toISOString();
        return graph;
      });
      if (!g) return send(res, 404, { error: "no-graph" });
      const notes = [`项目重命名为 \`${g.name}\``];
      if (Number.isFinite(Number(payload.maxRunning))) notes.push(`最大并发设为 ${g.maxRunning}`);
      await appendGraphLog(id, notes);
      await drainQueue(id);
      const fresh = (await loadGraphs()).graphs[id] || g;
      return send(res, 200, await enrichGraph(fresh));
    }

    if (url.pathname === "/api/graph/delete" && req.method === "POST") {
      const payload = await readBody(req);
      const id = String(payload.id || "");
      // trash:true = 会话也一起删（移入回收站）；false/省略 = 只删图记录，会话文件保留
      const trash = payload.trash === true;
      if (!id) return send(res, 400, { error: "no-id" });
      const outcome = await withGraphs((data) => {
        const graph = data.graphs[id];
        if (!graph) return null;
        const items = [];
        for (const n of Object.values(graph.nodes || {})) {
          if (n.kind === "hub") continue;   // 根节点自己的会话在下面单独加
          if (!n.sessionId) continue;        // 没会话的空节点：没有文件要收
          items.push({ nodeId: n.id, sessionId: n.sessionId || null, file: n.file || null });
        }
        const own = rootOwnSession(graph);
        const sids = items.map((x) => x.sessionId).filter(Boolean);
        if (own.sessionId) sids.push(own.sessionId);
        delete data.graphs[id];
        return { sids, name: graph.name, items, rootFile: own.file || null, rootSid: own.sessionId || null };
      });
      if (!outcome) return send(res, 404, { error: "no-graph" });
      await unmarkChildren(outcome.sids);

      let trashed = 0;
      if (trash) {
        const files = outcome.items.map((x) => x.file || null);
        // 没有 file 的节点（刚创建还没落盘 / 从没起来过）用 sessionId 反查一次
        for (let i = 0; i < outcome.items.length; i++) {
          if (!files[i] && outcome.items[i].sessionId) files[i] = await findSessionFile(outcome.items[i].sessionId);
        }
        const rootFile = outcome.rootFile || (outcome.rootSid ? await findSessionFile(outcome.rootSid) : null);
        if (rootFile) files.push(rootFile);
        for (const f of new Set(files.filter(Boolean))) {
          const dest = await trashSessionFile(f).catch(() => null);
          if (dest) trashed++;
        }
        // 任务卡文件跟着图一起清掉：图都没了，卡片里的父/子引用全部失效
        await rm(path.join(BRIEF_DIR, id), { recursive: true, force: true }).catch(() => {});
      }
      await appendGraphLog(id, [
        trash
          ? `删除图记录，并把 ${trashed} 个 pi 会话移入回收站：${outcome.name || id}`
          : `删除图记录（会话文件全部保留）：${outcome.name || id}`,
      ]).catch(() => {});
      if (trash) broadcastChange();
      return send(res, 200, { ok: true, trashed, trashDir: TRASH });
    }

    // 根节点自己的 pi 会话：双击根节点时调用。已存在就返回 resume 目标；没有就创建一个独立会话。
    if (url.pathname === "/api/graph/root" && req.method === "POST") {
      const payload = await readBody(req);
      const graphId = String(payload.graphId || "");
      const nodeId = String(payload.nodeId || "hub");
      if (!graphId) return send(res, 400, { error: "no-graph-id" });

      let planned = null;
      await withGraphs(async (data) => {
        const g = data.graphs[graphId];
        if (!g) return;
        const isHub = nodeId === "hub";
        if (isHub && !g.nodes.hub) g.nodes.hub = { id: "hub", kind: "hub", role: "root", x: 40, y: 120, createdAt: nowIsoStr(), updatedAt: nowIsoStr() };
        const node = g.nodes[nodeId];
        if (!node || node.kind === "session") return;   // 会话方块走 /api/open，不走这里
        if (isHub && typeof payload.title === "string" && payload.title.trim()) {
          g.name = payload.title.trim().slice(0, 80);
          node.title = g.name;
        }
        let sid = isHub ? (node.sessionId || g.rootSessionId || null) : (node.sessionId || null);
        let file = node.file || (isHub ? g.rootFile : null) || (sid ? await findSessionFile(sid) : null);
        if (file) {
          node.sessionId = sid;
          node.file = file;
          if (isHub) { g.rootSessionId = sid; g.rootFile = file; }
          planned = { existed: true, sid, file, dir: null, nodeId, isHub, title: node.title || "" };
          return;
        }
        const reused = !!sid;
        sid = sid || uuidv7();
        let dir = (node.spawnCwd || g.cwd || "").trim() || os.homedir();
        try { if (!(await stat(dir)).isDirectory()) dir = os.homedir(); else dir = path.resolve(dir); } catch { dir = os.homedir(); }
        node.sessionId = sid;
        node.file = null;
        node.status = "open";
        node.spawnCwd = dir;
        node.reason = null;
        node.running = false;
        node.updatedAt = nowIsoStr();
        if (isHub) { g.rootSessionId = sid; g.rootFile = null; }
        g.updatedAt = nowIsoStr();
        planned = { existed: false, reused, sid, file: null, dir, nodeId, isHub, title: node.title || "" };
      });
      if (!planned) return send(res, 404, { error: "no-graph" });
      // 根节点 / 空节点自己的会话也不进入历史分组/搜索（它们属于图）
      if (planned.sid) {
        await markChild(planned.sid, {
          graphId, nodeId: planned.nodeId,
          parentNodeId: planned.isHub ? "root" : "note",
        });
      }
      const who = planned.isHub ? "根节点" : `空节点「${planned.title || planned.nodeId}」`;

      let ok = true;
      if (!planned.existed) {
        // 已经开着（比如终端没关又双击了一次）就只调窗口，不再拉一个 pi
        const open = await existingTerminal(planned.sid);
        if (open) {
          ok = true;
          if (open.focused && open.title) focusTerminal(open.title, { waitMs: 0 });
          await appendGraphLog(graphId, [open.focused
            ? `${who}的 pi 会话已经开着，只把窗口调到最前：\`${planned.sid}\``
            : `${who}的 pi 会话进程还在，但窗口定位不到：\`${planned.sid}\``,
          ]).catch(() => {});
        } else {
          const args = spawnArgs(planned.sid, "", { simple: true });
          const title = winTitleOf(planned.sid, planned.title);
          ok = process.env.PI_GRAPH_DRY === "1" ? true : await newTerminal(planned.dir, PI_BIN, args, { title });
          if (ok) trackTerminal(planned.sid, title);
          if (ok) focusTerminal(title);   // 用户双击 = 创建它自己的 pi 会话：窗口要到前台
          await withGraphs((data) => {
            const g = data.graphs[graphId];
            const n = g?.nodes?.[planned.nodeId];
            if (!n) return;
            n.status = ok ? "open" : "failed";
            n.reason = ok ? null : "终端拉起失败（未找到可用的终端程序）。可再双击重试。";
            n.updatedAt = nowIsoStr();
            if (g) g.updatedAt = nowIsoStr();
          });
          await appendGraphLog(graphId, [
            ok ? `创建${who}自己的 pi 会话` : `${who}的 pi 会话拉起失败`,
            `session-id: \`${planned.sid}\``,
            `工作目录: \`${planned.dir}\``,
            "自有会话与所有子节点分开，不共用",
          ]);
        }
      }
      const fresh = (await loadGraphs()).graphs[graphId];
      return send(res, 200, {
        ok, existed: planned.existed, reused: !!planned.reused, sessionId: planned.sid, rootFile: planned.file, nodeId: planned.nodeId,
        ...(fresh ? await enrichGraph(fresh) : {}),
      });
    }

    if (url.pathname === "/api/graph/node" && req.method === "POST") {
      const payload = await readBody(req);
      const graphId = String(payload.graphId || "");
      if (!graphId) return send(res, 400, { error: "no-graph-id" });
      const action = payload.action || "add";

      if (action === "add") {
        const parentNodeId = String(payload.parentNodeId || "hub");
        let file = payload.file ? safePath(payload.file) : null;
        let sid = payload.sessionId ? String(payload.sessionId) : null;
        if (!file && sid) file = await findSessionFile(sid);
        if (!sid && file) {
          const metas = await scan();
          sid = metas.find((m) => m.file === file)?.id || sessionIdOf(file);
        }
        if (!sid) return send(res, 400, { error: "no-session" });

        const outcome = await withGraphs((data) => {
          const g = data.graphs[graphId];
          if (!g) return { error: "no-graph", code: 404 };
          if (!g.nodes[parentNodeId]) return { error: "no-parent", code: 400 };
          const existing = findGraphBySession(data, sid);
          if (existing) {
            return existing.graph.id === graphId
              ? { node: existing.node, graph: g, existing: true }
              : { error: "session-already-in-graph", code: 409, graphId: existing.graph.id };
          }
          if (sid === g.rootSessionId || sid === g.nodes.hub?.sessionId) {
            return { error: "root-session-cannot-be-child", code: 400, hint: "根节点自己的 pi 会话不当作子节点；双击根节点打开/创建它" };
          }
          const node = addSessionNode(g, {
            sessionId: sid, file, title: payload.title || "", brief: payload.brief || "",
            parentNodeId, x: payload.x, y: payload.y,
          });
          return { node, graph: g };
        });
        if (outcome.error) return send(res, outcome.code || 400, outcome);
        if (!outcome.existing) {
          await markChild(sid, { graphId, nodeId: outcome.node.id, parentNodeId });
          await appendGraphLog(graphId, [
            `挂载已有会话 \`${outcome.node.title || sid}\` 到 \`${parentNodeId}\``,
            "根节点标签 = 原标签组（子节点并集）+ 标签日志（自己的会话），概率并集、0 token",
          ]);
        }
        const fresh = (await loadGraphs()).graphs[graphId];
        return send(res, 200, { ok: true, nodeId: outcome.node.id, ...(fresh ? await enrichGraph(fresh) : {}) });
      }

      if (action === "add-note") {
        // 空节点：没有 pi 会话，可以完全独立（不连任何线）；parentNodeId 给了才连线
        const parentNodeId = payload.parentNodeId ? String(payload.parentNodeId) : "";
        const rawTags = Array.isArray(payload.tags) ? payload.tags : String(payload.tags || "").split(/[,，\s]+/);
        const outcome = await withGraphs((data) => {
          const g = data.graphs[graphId];
          if (!g) return { error: "no-graph", code: 404 };
          if (parentNodeId && !g.nodes[parentNodeId]) return { error: "no-parent", code: 400 };
          const node = addNoteNode(g, {
            title: payload.title, brief: payload.brief, tags: rawTags,
            parentNodeId, x: payload.x, y: payload.y,
          });
          return { node, graph: g };
        });
        if (outcome.error) return send(res, outcome.code, outcome);
        await appendGraphLog(graphId, [
          `新建空节点 \`${outcome.node.title || outcome.node.id}\``,
          outcome.node.parentNodeId ? `挂在 \`${outcome.node.parentNodeId}\` 下` : "独立节点（没有任何连线）",
          "空节点没有 pi 会话：标题/标签按标签系统同一套口径本地推导（0 token）",
        ]).catch(() => {});
        const freshNote = (await loadGraphs()).graphs[graphId];
        return send(res, 200, { ok: true, nodeId: outcome.node.id, ...(freshNote ? await enrichGraph(freshNote) : {}) });
      }

      if (action === "update") {
        const nodeId = String(payload.nodeId || "");
        const ok = await withGraphs(async (data) => {
          const g = data.graphs[graphId];
          const n = g?.nodes?.[nodeId];
          if (!n) return false;
          for (const k of ["x", "y"]) if (Number.isFinite(Number(payload[k]))) n[k] = Number(payload[k]);
          if (typeof payload.title === "string" && payload.title.trim() !== (n.title || "")) {
            n.title = payload.title.slice(0, 120);
            if (nodeId === "hub") {
              // 根节点标题独立填写，不继承任何子节点
              g.name = n.title.trim();
              g.nameAuto = false;
            } else if (n.kind === "note") {
              // 空节点：手填标题永远是权威（与标签系统「手填权重最高」一致）
              n.titleManual = !!n.title.trim();
            } else {
              // 手填标题立刻生效；之后只有标签日志出新版本才会重组
              markTaskTitleManual(n.sessionId, n.title);
            }
          }
          if (payload.tags !== undefined && n.kind === "note") {
            const arr = Array.isArray(payload.tags) ? payload.tags : String(payload.tags || "").split(/[,，\s]+/);
            n.tagsManual = arr.map((t) => String(t).trim()).filter(Boolean).slice(0, 10);
          }
          if (typeof payload.brief === "string") n.brief = payload.brief.slice(0, 8000);
          n.updatedAt = new Date().toISOString();
          g.updatedAt = n.updatedAt;
          if (n.kind === "session" && typeof payload.brief === "string") {
            try {
              await writeBrief({ graph: g, node: n, parent: parentOf(g, nodeId), brief: n.brief });
            } catch { /* 任务卡写失败不影响图 */ }
          }
          return true;
        });
        return send(res, ok ? 200 : 404, { ok });
      }

      if (action === "detach") {
        const nodeId = String(payload.nodeId || "");
        const outcome = await withGraphs((data) => {
          const g = data.graphs[graphId];
          const n = g?.nodes?.[nodeId];
          if (!n) return { error: "no-node", code: 404 };
          if (nodeId === "hub" || n.kind === "hub") return { error: "cannot-detach-anchor", code: 400 };
          const ids = subtreeIds(g, nodeId);
          const sids = ids.map((id) => g.nodes[id]?.sessionId).filter(Boolean);
          for (const id of ids) delete g.nodes[id];
          g.edges = (g.edges || []).filter((e) => !ids.includes(e.from) && !ids.includes(e.to));
          g.updatedAt = new Date().toISOString();
          return { ids, sids, graph: g };
        });
        if (outcome.error) return send(res, outcome.code, outcome);
        await unmarkChildren(outcome.sids);
        await appendGraphLog(graphId, [
          `移出图（会话文件保留）：${outcome.ids.join(", ")}`,
          "子会话不再出现在历史列表",
        ]);
        return send(res, 200, { ok: true, ...(await enrichGraph(outcome.graph)) });
      }

      if (action === "delete") {
        const nodeId = String(payload.nodeId || "");
        const outcome = await withGraphs((data) => {
          const g = data.graphs[graphId];
          const n = g?.nodes?.[nodeId];
          if (!n) return { error: "no-node", code: 404 };
          if (nodeId === "hub" || n.kind === "hub") return { error: "cannot-delete-anchor", code: 400 };
          const parentId = (g.edges || []).find((e) => e.to === nodeId)?.from || "hub";
          const kids = (g.edges || []).filter((e) => e.from === nodeId).map((e) => e.to).filter((k) => g.nodes[k]);
          delete g.nodes[nodeId];
          g.edges = (g.edges || []).filter((e) => e.from !== nodeId && e.to !== nodeId);
          // 子卡片不跟着死：改挂到被删卡片的父节点下，避免误删别的会话
          for (const k of kids) g.edges.push({ from: parentId, to: k });
          g.updatedAt = new Date().toISOString();
          return { graph: g, node: n, kids, parentId };
        });
        if (outcome.error) return send(res, outcome.code, outcome);
        const n = outcome.node;
        const file = n.file || (n.sessionId ? await findSessionFile(n.sessionId) : null);
        const dest = file ? await trashSessionFile(file).catch(() => null) : null;
        await unlink(briefPath(graphId, nodeId)).catch(() => {});   // 任务卡文件跟着卡片一起走
        if (n.sessionId) {
          await unmarkChildren([n.sessionId]);
          tagCache.delete(n.sessionId);
        }
        await appendGraphLog(graphId, [
          `删除任务卡 \`${n.title || nodeId}\``,
          dest ? `pi 会话已移入回收站：\`${dest}\`` : "这个卡片没有关联的会话文件（只删卡片）",
          outcome.kids.length ? `子卡片保留，改挂到 \`${outcome.parentId}\`` : "",
        ].filter(Boolean)).catch(() => {});
        broadcastChange();
        return send(res, 200, { ok: true, trashed: dest ? 1 : 0, ...(await enrichGraph(outcome.graph)) });
      }

      return send(res, 400, { error: "bad-action" });
    }

    if (url.pathname === "/api/graph/edge" && req.method === "POST") {
      const payload = await readBody(req);
      const graphId = String(payload.graphId || "");
      const from = String(payload.from || "");
      const to = String(payload.to || "");
      const outcome = await withGraphs((data) => {
        const g = data.graphs[graphId];
        if (!g?.nodes?.[from] || !g?.nodes?.[to]) return { error: "no-node", code: 400 };
        if (to === "hub" || from === to) return { error: "bad-edge", code: 400 };
        if (payload.remove) {
          g.edges = (g.edges || []).filter((e) => !(e.from === from && e.to === to));
          // 子节点已经没有父边 → 明确标记成“独立方块”，否则结构自愈会把它又挂回根节点
          const child = g.nodes[to];
          if (child && !(g.edges || []).some((e) => e.to === to)) child.parentNodeId = null;
        } else {
          if (wouldCycle(g, from, to)) return { error: "cycle", code: 400 };
          g.edges = (g.edges || []).filter((e) => e.to !== to); // 一个子只有一个父：重连即改父
          g.edges.push({ from, to });
          if (g.nodes[to]) g.nodes[to].parentNodeId = from;
        }
        g.updatedAt = new Date().toISOString();
        return { graph: g };
      });
      if (outcome.error) return send(res, outcome.code, outcome);
      await appendGraphLog(graphId, [
        payload.remove ? `断开 \`${from}\` → \`${to}\`` : `连接 \`${from}\` → \`${to}\`（父 → 子）`,
      ]);
      return send(res, 200, { ok: true, ...(await enrichGraph(outcome.graph)) });
    }

    if (url.pathname === "/api/graph/spawn" && req.method === "POST") {
      const payload = await readBody(req);
      const graphId = String(payload.graphId || "");
      if (!graphId) return send(res, 400, { error: "no-graph-id" });

      const planned = await withGraphs(async (data) => {
        const g = data.graphs[graphId];
        if (!g) return { error: "no-graph", code: 404 };
        const parentNodeId = String(payload.parentNodeId || "hub");
        const parent = g.nodes[parentNodeId];
        if (!parent) return { error: "no-parent", code: 400 };

        const nodeId = payload.nodeId ? String(payload.nodeId) : "";
        let node = nodeId ? g.nodes[nodeId] : null;
        if (nodeId && !node) return { error: "no-node", code: 404 };
        // 根节点本身不能作为「新子会话」拉起；双击根节点会走 /api/graph/root 创建它自己的 pi 会话
        if (node && node.kind === "hub") {
          return { error: "root-is-anchor", code: 400, hint: "根节点的 pi 会话用双击根节点创建，不与子节点共用" };
        }
        if (node?.file) return { error: "already-has-session", code: 400 };
        if (node?.running) return { error: "already-running", code: 409 };

        const sid = node?.sessionId || payload.sessionId || uuidv7();
        if (!node) {
          // 默认把新方块放到父方块右侧，保证「父 → 子」箭头和初始 hub→root 一致可见
          const siblingCount = (g.edges || []).filter((e) => e.from === parentNodeId).length;
          const px = Number.isFinite(Number(parent?.x)) ? Number(parent.x) : 40;
          const py = Number.isFinite(Number(parent?.y)) ? Number(parent.y) : 120;
          const x = Number.isFinite(Number(payload.x)) ? Number(payload.x) : px + 360;
          const y = Number.isFinite(Number(payload.y)) ? Number(payload.y) : py + siblingCount * 56;
          node = addSessionNode(g, {
            sessionId: sid, file: null, title: payload.title || "新子会话",
            brief: payload.brief || "", parentNodeId, x, y,
          });
        } else {
          node.title = payload.title || node.title;
          if (typeof payload.brief === "string") node.brief = payload.brief;
          // 旧数据可能缺入边：补一条父 → 子箭头，方向和初始箭头一致
          const hasInEdge = (g.edges || []).some((e) => e.to === node.id);
          if (!hasInEdge) g.edges.push({ from: parentNodeId, to: node.id });
        }
        // 先入队，再由 drainQueue 按并发上限启动；force 时立即启动
        node.sessionId = sid;
        node.status = "queued";
        node.running = false;
        node.reason = null;
        node.queuedAt = node.queuedAt || nowIsoStr();
        node.runStartedAt = null;
        node.runEndedAt = null;
        if (typeof payload.cwd === "string" && payload.cwd.trim()) node.spawnCwd = payload.cwd.trim();

        let dir = node.spawnCwd || "";
        try {
          if (!(await stat(dir)).isDirectory()) dir = "";
          else dir = path.resolve(dir);
        } catch { dir = ""; }
        if (!dir) {
          const parentMeta = parent.sessionId ? (await scan()).find((m) => m.id === parent.sessionId) : null;
          dir = parentMeta?.cwd || g.cwd || os.homedir();
        }
        node.spawnCwd = dir;

        const cardPath = await writeBrief({
          graph: g, node,
          parent: parent.kind === "hub" ? null : parent,
          brief: node.brief,
        });
        g.updatedAt = nowIsoStr();
        return { graphId, nodeId: node.id, sid, parentNodeId, cardPath, title: node.title };
      });
      if (planned.error) return send(res, planned.code, planned);

      await markChild(planned.sid, { graphId, nodeId: planned.nodeId, parentNodeId: planned.parentNodeId });
      let started = null;
      if (payload.force) started = await startNode(graphId, planned.nodeId, { force: true, focus: true });
      else await drainQueue(graphId, { focusNodeId: planned.nodeId });

      const fresh = (await loadGraphs()).graphs[graphId];
      const node = fresh?.nodes?.[planned.nodeId];
      const queued = node?.status === "queued";
      const alreadyOpen = !!(started && started.alreadyOpen);
      if (queued) {
        await appendGraphLog(graphId, [
          `排队子会话 \`${planned.title}\``,
          `位置：第 ${queuedPosition(fresh, planned.nodeId)} 位 · 并发 ${runningCount(fresh)}/${maxRunningOf(fresh)}`,
        ]);
      }
      return send(res, 200, {
        ok: node?.status !== "failed",
        alreadyOpen,
        queued,
        nodeId: planned.nodeId,
        sessionId: planned.sid,
        brief: planned.cardPath,
        position: queuedPosition(fresh, planned.nodeId),
        ...(fresh ? await enrichGraph(fresh) : {}),
      });
    }

    // pi 启动/结束事件：扩展在每个 pi 进程里 fire-and-forget 调用，
    // 用于精确维护 running、结束结果卡、释放队列。
    if (url.pathname === "/api/graph/session-event" && req.method === "POST") {
      const payload = await readBody(req);
      const event = payload.event === "shutdown" ? "shutdown" : "start";
      const sid = String(payload.sessionId || (payload.file ? sessionIdOf(String(payload.file)) : ""));
      if (!sid) return send(res, 400, { error: "no-session" });

      let hit = null;
      await withGraphs((data) => {
        const found = findGraphBySession(data, sid);
        if (!found) return;
        const g = found.graph;
        const n = found.node;
        hit = { graphId: g.id, nodeId: n.id };
        if (n.kind === "hub") {
          // 根节点自己的 pi 会话：只是“是否打开着”，不参与子任务状态/结果卡/并发槽位
          n.running = event === "start";
          n.status = "hub";
          n.reason = null;
        } else if (event === "start") {
          n.running = true;
          n.status = "running";
          n.runStartedAt = n.runStartedAt || nowIsoStr();
          n.runEndedAt = null;
          n.queuedAt = null;
          n.reason = null;
        } else {
          n.running = false;
          n.status = "done";
          n.runEndedAt = nowIsoStr();
        }
        g.updatedAt = nowIsoStr();
      });
      if (!hit) return send(res, 200, { ok: true, ignored: true });

      if (event === "shutdown") {
        await withGraphs(async (data) => {
          const g = data.graphs[hit.graphId];
          const n = g?.nodes?.[hit.nodeId];
          if (!n) return;
          if (!n.file && n.sessionId) {
            n.file = await findSessionFile(n.sessionId);
            if (n.kind === "hub" && n.file) g.rootFile = n.file;
          }
          // 只有「写了任务卡」的子会话才是子任务；根节点会话/简单对话不产生结果卡
          const result = isTaskNode(n) ? await ingestNodeResult(n, { allowFallback: true }) : null;
          if (result) n.result = result;
          g.updatedAt = nowIsoStr();
        });
        const fresh = (await loadGraphs()).graphs[hit.graphId];
        const n = fresh?.nodes?.[hit.nodeId];
        await appendGraphLog(hit.graphId, [
          `${n?.kind === "hub" ? "根 pi 会话结束" : "会话结束"} · ${n?.title || sid}`,
          `结果：${n?.result?.status || "未提供结果卡"}${n?.result?.summary ? ` · ${n.result.summary.slice(0, 100)}` : ""}`,
        ]);
        if (n?.kind !== "hub") await drainQueue(hit.graphId);
      }
      return send(res, 200, { ok: true, ...hit });
    }

    // 手动控制：排队节点立即启动 / 运行节点标记完成
    if (url.pathname === "/api/graph/run" && req.method === "POST") {
      const payload = await readBody(req);
      const graphId = String(payload.graphId || "");
      const nodeId = String(payload.nodeId || "");
      if (!graphId || !nodeId) return send(res, 400, { error: "bad-request" });
      const action = payload.action === "done" ? "done" : "start";

      if (action === "start") {
        const r = await startNode(graphId, nodeId, { force: true, focus: true });
        const fresh = (await loadGraphs()).graphs[graphId];
        return send(res, r.ok ? 200 : 400, { ...r, ...(fresh ? await enrichGraph(fresh) : {}) });
      }

      await withGraphs(async (data) => {
        const g = data.graphs[graphId];
        const n = g?.nodes?.[nodeId];
        if (!n) return;
        if (!n.file && n.sessionId) n.file = await findSessionFile(n.sessionId);
        n.running = false;
        n.status = "done";
        n.runEndedAt = nowIsoStr();
        const result = isTaskNode(n) ? await ingestNodeResult(n, { allowFallback: true }) : null;
        if (result) n.result = result;
        g.updatedAt = nowIsoStr();
      });
      await appendGraphLog(graphId, [`手动标记完成 · ${nodeId}`]);
      await drainQueue(graphId);
      const fresh = (await loadGraphs()).graphs[graphId];
      return send(res, 200, { ok: true, ...(fresh ? await enrichGraph(fresh) : {}) });
    }

    if (url.pathname === "/api/graph/tag" && req.method === "POST") {
      const payload = await readBody(req);
      const graphId = String(payload.graphId || "");
      const nodeId = String(payload.nodeId || "");
      const g = (await loadGraphs()).graphs[graphId];
      const n = g?.nodes?.[nodeId];
      if (!n) return send(res, 404, { error: "no-node" });
      const file = n.file || (await findSessionFile(n.sessionId));
      if (!file) return send(res, 400, { error: "no-session-file" });
      const r = await updateSession({ file, force: !!payload.force, reason: "graph" });
      tagCache.delete(sessionIdOf(file));
      await appendGraphLog(graphId, [
        `更新标签 \`${n.title || nodeId}\`：${r.skipped ? r.reason : `+${r.newTurns} 轮 / 采样 ${r.sampled || 0} 轮`}`,
        "根节点标签 = 原标签组（子节点并集）+ 标签日志（自己的会话），概率并集、0 token",
      ]);
      const fresh = (await loadGraphs()).graphs[graphId];
      return send(res, 200, { ...r, ...(fresh ? await enrichGraph(fresh) : {}) });
    }

    if (url.pathname === "/api/graph/summarize" && req.method === "POST") {
      const payload = await readBody(req);
      const graphId = String(payload.id || payload.graphId || "");
      if (!graphId) return send(res, 400, { error: "no-id" });
      if (summaryBusy.has(graphId)) return send(res, 409, { error: "busy" });
      summaryBusy.add(graphId);
      try {
        const g = (await loadGraphs()).graphs[graphId];
        if (!g) return send(res, 404, { error: "no-graph" });
        const enriched = await enrichGraph(g);
        const input = {
          project: g.name,
          hubTags: enriched.aggregate.slice(0, 10).map((t) => `${t.n}(${t.w})`),
          sessions: Object.values(enriched.nodes)
            .filter((n) => n.kind !== "hub")
            .map((n) => ({
              title: n.title,
              tags: (n.tags || []).slice(0, 4).map((t) => t.n),
              summary: (n.summary || "").slice(0, 80),
              status: n.pending ? "pending" : n.status,
            })),
        };
        const system =
          "你是多任务项目摘要器。只输出严格 JSON，无解释、无 markdown 围栏。" +
          '格式：{"title":"项目名(≤20字)","summary":"进展总结(≤60字)","focus":["焦点1","焦点2","焦点3"]}。' +
          "规则：只依据输入，不编造；focus 用输入里的标签或标题原文；总数不超过 5 个。";
        const llm = await callLLM({ system, user: JSON.stringify(input) });
        const parsed = llm.ok ? parseJsonLoose(llm.content) : null;
        if (!parsed) return send(res, 502, { error: llm.error || "invalid-json" });
        const ai = {
          at: new Date().toISOString(),
          title: String(parsed.title || "").slice(0, 40),
          summary: String(parsed.summary || "").slice(0, 120),
          focus: Array.isArray(parsed.focus) ? parsed.focus.slice(0, 5).map(String) : [],
          model: llm.model,
          usage: llm.usage,
          cost: llm.cost || 0,
        };
        await withGraphs((data) => {
          const gg = data.graphs[graphId];
          if (gg) { gg.ai = ai; gg.updatedAt = ai.at; }
        });
        await appendGraphLog(graphId, [
          `AI 汇总（手动触发）：${ai.title}`,
          `焦点：${ai.focus.join(" / ") || "-"}`,
          `成本：$${(ai.cost || 0).toFixed(5)} · ${llm.usage?.input || 0}→${llm.usage?.output || 0} tokens`,
        ]);
        const fresh = (await loadGraphs()).graphs[graphId];
        return send(res, 200, { ok: true, ai, ...(fresh ? await enrichGraph(fresh) : {}) });
      } finally {
        summaryBusy.delete(graphId);
      }
    }

    if (url.pathname === "/api/graph/log") {
      const id = url.searchParams.get("id");
      if (!id) return send(res, 400, { error: "no-id" });
      return send(res, 200, { log: await readGraphLog(id) });
    }

    if (url.pathname === "/api/session") {
      const file = safePath(url.searchParams.get("file"));
      if (!file) return send(res, 400, { error: "bad path" });
      return send(res, 200, await detail(file));
    }

    if (url.pathname === "/api/new" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      // 目录必须真实存在，否则退回用户主目录
      let cwd = typeof payload.cwd === "string" ? payload.cwd : "";
      let ok = false;
      try { ok = (await stat(cwd)).isDirectory(); } catch {}
      if (!ok) cwd = os.homedir();
      // 窗口标题 = 拉起后的定位依据（新建的终端窗口常常落在浏览器下面）；
      // 一定带 --session-id：否则 pi 拿到会话 id 后没人知道这个窗口是哪个会话，
      // 双击那张卡片就只能报“已关”（没法暴露），甚至再拉一个新 pi。
      const newSid = uuidv7();
      const title = sessionWinTitle(newSid);
      const started = PI_READY ? await newTerminal(cwd, PI_BIN, ["--session-id", newSid], { title }) : false;
      if (started) { trackTerminal(newSid, title); focusTerminal(title); }
      return send(res, 200, { ok: started, cwd, bin: PI_BIN, sessionId: newSid, title: started ? title : null });
    }

    if (url.pathname === "/api/open" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      let file = safePath(payload.file);
      // 图节点可能只有 sessionId（会话文件还没落盘 / 索引里没写 file），服务端兜底定位
      if (!file && payload.sessionId) file = await findSessionFile(String(payload.sessionId));
      if (!PI_READY) return send(res, 500, { ok: false, error: `找不到 pi 可执行文件：${PI_BIN}` });
      const cwd = payload.cwd && !/^[a-z]+:\/\/[^\s]*$/.test(payload.cwd) ? payload.cwd : "";
      const mode = payload.mode === "fork" ? "fork" : "resume";
      const sid = sessionIdOf(file || "") || String(payload.sessionId || "");
      const shortId = String(sid || "").slice(0, 8);
      const title = mode === "fork"
        ? `pi · 副本 · ${(String(payload.title || "").trim() || shortId || "会话").slice(0, 56)}`
        : winTitleOf(sid, payload.title);
      // 已经开着就不重复开：只把那个窗口调到最前（双击方块是要“看见它”，不是再开一个 pi）
      if (mode === "resume" && sid) {
        const ex = await existingTerminal(sid);
        if (ex) {
          return send(res, 200, {
            ok: true, alreadyOpen: true, focused: !!ex.focused,
            file: file || null, sessionId: sid, title: ex.title || null, pid: ex.pid || null, bin: PI_BIN,
            reason: ex.focused ? undefined : "window-not-found",
          });
        }
      }
      // 根节点的 pi 会话刚创建、还没写第一条消息时没有文件：用同一个 session-id 拉起/恢复
      // 注意：这里必须用 `--session <id>`（按 id 打开已有会话），不能用 `--session-id`
      // —— `--session-id` 是「有就打开、没有就新建」，定位不到文件时会拿同一个 id 再新建一个
      // 会话文件，界面上就多出一个「相同的副本会话」。宁可 pi 报找不到，也不要静默造副本。
      if (!file && payload.sessionId) {
        const ok = process.env.PI_GRAPH_DRY === "1"
          ? true
          : await newTerminal(cwd || os.homedir(), PI_BIN, ["--session", sid], { title });
        if (ok) { trackTerminal(sid, title); focusTerminal(title, { waitMs: 9000 }); } // 自动认领这份会话的 pi 进程（新窗口标题已被改写，靠 pid 扫回来）
        return send(res, ok ? 200 : 500, {
          ok, file: null, sessionId: sid, bin: PI_BIN,
          error: ok ? undefined : "终端窗口没能启动（wt / cmd 都失败；若提示找不到会话，说明它还没落盘）",
        });
      }
      if (!file) return send(res, 400, { ok: false, error: "找不到会话文件（可能还没落盘）" });
      const ok = await openInPi(file, mode, cwd, title);
      if (ok) { trackTerminal(sid, title); focusTerminal(title); }
      return send(res, ok ? 200 : 500, {
        ok, file, bin: PI_BIN,
        error: ok ? undefined : "终端窗口没能启动（wt / cmd 都失败）",
      });
    }

    if (url.pathname === "/api/tags") {
      const file = safePath(url.searchParams.get("file"));
      if (!file) return send(res, 400, { error: "bad path" });
      const t = await tagsOf(file);
      return send(res, 200, { ...t, log: await logOf(file) });
    }

    if (url.pathname === "/api/tag-update" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      const file = safePath(payload.file);
      if (!file) return send(res, 400, { error: "bad path" });
      const r = await updateSession({ file, force: !!payload.force, reason: "viewer" });
      tagCache.delete(sessionIdOf(file));
      const t = await tagsOf(file);
      return send(res, 200, { ...r, tags: t.tags, log: await logOf(file), updates: t.updates });
    }

    if (url.pathname === "/api/delete" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      const file = safePath(payload.file);
      if (!file) return send(res, 400, { error: "bad path" });
      // 移入回收站目录，而不是直接删：可恢复，pi 也扫不到
      const dest = await trashSessionFile(file);
      if (!dest) return send(res, 404, { error: "找不到会话文件（可能已被删除）" });
      broadcastChange();
      return send(res, 200, { ok: true, trash: dest });
    }

    if (url.pathname === "/api/groups") {
      return send(res, 200, await groupsNow({ refresh: url.searchParams.get("refresh") === "1" }));
    }

    if (url.pathname === "/api/cluster" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      const sessions = await loadClusterSessions();
      let model = (await loadClusterModel()) || DEFAULT_MODEL;
      let trained = null;
      if (payload.train) {
        const out = trainModel(sessions, CLUSTER_CFG, {});
        model = out.model;
        await saveClusterModel(model);
        trained = model.trained;
      }
      const built = buildGroups(sessions, { model, mode: CLUSTER_CFG?.cluster?.mode || "best", cfg: CLUSTER_CFG });
      const data = { builtAt: new Date().toISOString(), modelThreshold: model.threshold, model: { threshold: model.threshold, trained }, ...built };
      await saveGroups(data);
      groupCache = { at: 0, raw: null, data: null };  // 让下次读取重新分类
      return send(res, 200, { ok: true, groups: data.groups.length, threshold: model.threshold, trained });
    }

    if (url.pathname === "/api/importance" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      const file = safePath(payload.file);
      if (!file) return send(res, 400, { error: "bad path" });
      const sid = sessionIdOf(file);
      const level = payload.level;
      const imp = await loadImp();
      if (!level || level === "none") delete imp[sid];
      else if (level === "important" || level === "secondary") imp[sid] = { level, at: new Date().toISOString() };
      else return send(res, 400, { error: "bad level" });
      await saveImp(imp);
      groupCache = { at: 0, raw: null, data: null };
      return send(res, 200, { ok: true, sid, level: imp[sid]?.level || null });
    }

    if (url.pathname === "/api/search") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return send(res, 200, { q: "", results: [] });
      const sessions = await loadClusterSessions();
      const children = (await loadIndex()).children;
      const results = [];
      for (const s of sessions) {
        if (children[s.sid]) continue; // 子会话不参与历史搜索
        let best = 0, bestTag = "";
        for (const t of s.tags || []) {
          // 标签名相似度 × 该标签在该会话中的分量
          const sim = tagSim(q.toLowerCase(), String(t.n).toLowerCase());
          const v = sim * (0.55 + 0.45 * (Number(t.w) || 0));
          if (v > best) { best = v; bestTag = t.n; }
        }
        // 标题直接命中给一个补偿分，避免「用户记得标题里的词」搜不到
        if (String(s.title).toLowerCase().includes(q.toLowerCase())) best = Math.max(best, 0.8);
        if (best >= 0.45) results.push({ sid: s.sid, file: s.file, title: s.title, score: Number(best.toFixed(3)), tag: bestTag, lastAt: s.lastAt });
      }
      results.sort((a, b) => b.score - a.score);
      return send(res, 200, { q, results: results.slice(0, 200) });
    }

    if (url.pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(": connected\n\n");
      clients.add(res);
      viewerOpenLease = 0;
      // 连上就把逻辑视图的存活状态告诉页面，避免首屏按钮状态不准
      try { res.write(`event: window\ndata: ${JSON.stringify({ alive: graphClients.size > 0 })}\n\n`); } catch {}
      req.on("close", () => clients.delete(res));
      return;
    }
    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 500, { error: String((err && err.message) || err) });
  }
});

let timer = null;
const bumpAll = () => {
  for (const c of clients) { try { c.write("data: change\n\n"); } catch {} }
  for (const c of graphClients) { try { c.write("data: change\n\n"); } catch {} }
};
try {
  watch(SESSIONS, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(bumpAll, 150);
  });
} catch {}

// 标题/图数据不在 SESSIONS 下：titles.json（任务卡标题重组、手改）和 graphs.json 只有这里看得到。
// 不监听的话前端历史列表要等到下次会话文件变动才刷新，标题就一直停在旧值（逻辑视图有 4s 轮询所以看不出来）。
try {
  watch(path.dirname(GRAPHS_FILE), () => {
    clearTimeout(timer);
    timer = setTimeout(bumpAll, 150);
  });
} catch {}

// 结果卡 / 排队 / 僵尸释放：15 秒一轮，纯本地读文件，0 token
setInterval(() => { maintainAllGraphs().catch(() => {}); }, 15000);
// 兜底：定期重扫“正在跑的 pi”（手动在终端里起的也能认出来），避免“重启后才想起”的重复开窗
setInterval(() => { refreshTermRegistry().catch(() => {}); }, 120 * 1000).unref?.();

server.listen(PORT, "127.0.0.1", () => {
  console.log(`pi 会话查看器: http://127.0.0.1:${PORT}`);
  console.log(`只读目录: ${SESSIONS}`);
  console.log(`pi 可执行: ${PI_BIN}${PI_READY ? "" : "（未找到！新终端里拉不起来）"}`);
  console.log("此进程不写任何文件、不调用模型。Ctrl+C 退出。");
  // 启动时补一次终端登记：本进程是重启过的，但之前开着的 pi 还在跑，不能因为它们就再开第二个
  refreshTermRegistry().catch(() => {});
});
