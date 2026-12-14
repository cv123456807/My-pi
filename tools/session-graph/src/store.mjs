/**
 * 会话图（Session Graph）存储层
 *
 * 边界：本模块只负责「图」的持久化与纯函数计算，不解析 pi 的 JSONL、
 * 不调用模型、不启动进程。viewer.mjs 负责把会话/标签/终端接进来。
 *
 * 数据目录（都在 pi 扫描不到的地方）：
 *   ~/.pi/agent/session-graph/graphs.json   图定义（节点、边、坐标、AI 汇总）
 *   ~/.pi/agent/session-graph/index.json    子会话索引 -> 历史列表过滤依据
 *   ~/.pi/agent/session-graph/logs/<id>.md  人类可读的汇总日志
 *   ~/.pi/agent/session-graph/briefs/<id>/<node>.md  子 pi 的任务卡
 *
 * 关键性质：
 *   1) 图是树（一个子只有一个父），禁止环；
 *   2) 标签汇总用「概率并集」纯本地计算，0 token、可重复、无漂移；
 *   3) 所有写操作串行化 + 原子替换，两个请求同时改图不会互相覆盖。
 */
import { readFile, writeFile, mkdir, rename, appendFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

export const GRAPH_DIR = process.env.PI_GRAPH_DIR || path.join(os.homedir(), ".pi", "agent", "session-graph");
export const GRAPHS_FILE = path.join(GRAPH_DIR, "graphs.json");
export const INDEX_FILE = path.join(GRAPH_DIR, "index.json");
export const LOG_DIR = path.join(GRAPH_DIR, "logs");
export const BRIEF_DIR = path.join(GRAPH_DIR, "briefs");

const emptyData = () => ({ version: 1, graphs: {} });
const emptyIndex = () => ({ version: 1, children: {} });

/** UUIDv7：时间有序，便于排序/调试，也满足 pi --session-id 的字符约束 */
export function uuidv7() {
  const b = crypto.randomBytes(16);
  const ts = Date.now();
  b[0] = Math.floor(ts / 2 ** 40) & 0xff;
  b[1] = Math.floor(ts / 2 ** 32) & 0xff;
  b[2] = Math.floor(ts / 2 ** 24) & 0xff;
  b[3] = Math.floor(ts / 2 ** 16) & 0xff;
  b[4] = Math.floor(ts / 2 ** 8) & 0xff;
  b[5] = ts & 0xff;
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// 注意：UUIDv7 前 10 个 hex 是时间戳，同一毫秒内会重复；
// 这里取尾部随机段，避免图 ID / 节点 ID 撞车。
export const newId = (prefix) => prefix + uuidv7().replace(/-/g, "").slice(-12);
export const nowIso = () => new Date().toISOString();

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch { return fallback(); }
}

async function atomicWrite(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, text, "utf8");
  try { await rename(tmp, file); }
  catch {
    // Windows 上偶发 EPERM / 目标被占用：退回直接写，保证不丢操作
    await writeFile(file, text, "utf8");
  }
}

export async function loadGraphs() {
  const d = await readJson(GRAPHS_FILE, emptyData);
  return { version: 1, graphs: d.graphs && typeof d.graphs === "object" ? d.graphs : {} };
}
export async function saveGraphs(data) {
  await atomicWrite(GRAPHS_FILE, JSON.stringify(data, null, 1));
  return data;
}
export async function loadIndex() {
  const d = await readJson(INDEX_FILE, emptyIndex);
  return { version: 1, children: d.children && typeof d.children === "object" ? d.children : {} };
}
export async function saveIndex(data) {
  await atomicWrite(INDEX_FILE, JSON.stringify(data, null, 1));
  return data;
}

// ---------- 串行化写事务 ----------
let graphChain = Promise.resolve();
let indexChain = Promise.resolve();

export function withGraphs(fn) {
  const run = graphChain.then(async () => {
    const data = await loadGraphs();
    const result = await fn(data);
    await saveGraphs(data);
    return result;
  });
  graphChain = run.then(() => {}, () => {});
  return run;
}

export function withIndex(fn) {
  const run = indexChain.then(async () => {
    const data = await loadIndex();
    const result = await fn(data);
    await saveIndex(data);
    return result;
  });
  indexChain = run.then(() => {}, () => {});
  return run;
}

// ---------- 只读快捷方式（给 clusterer / 同步过滤用） ----------
export function childIndexSync() {
  try {
    const d = JSON.parse(readFileSync(INDEX_FILE, "utf8"));
    return d.children && typeof d.children === "object" ? d.children : {};
  } catch { return {}; }
}
export const isChildSessionSync = (sid) => !!childIndexSync()[sid];

export async function markChild(sessionId, info) {
  return withIndex((idx) => {
    idx.children[sessionId] = { ...info, at: nowIso() };
    return idx.children[sessionId];
  });
}
export async function unmarkChildren(sessionIds) {
  return withIndex((idx) => {
    for (const sid of sessionIds) delete idx.children[sid];
  });
}

// ---------- 图的基本操作 ----------
export function findGraphBySession(data, sessionId) {
  if (!sessionId) return null;
  for (const graph of Object.values(data.graphs)) {
    for (const node of Object.values(graph.nodes || {})) {
      if (node.sessionId === sessionId) return { graph, node };
    }
  }
  return null;
}

/**
 * 图模型版本。v2：根节点（hub）才是唯一锚点，起初为空；
 * 最初创建的 pi 会话 a 降为根节点的直接子节点，与后来创建的根级子节点同级。
 */
export const MODEL_VERSION = 2;

/** 根节点自己的 pi 会话（可选，不占 nodes，也不与子节点共用） */
export function rootOwnSession(graph) {
  const hub = graph?.nodes?.hub;
  return {
    sessionId: hub?.sessionId || graph?.rootSessionId || null,
    file: hub?.file || graph?.rootFile || null,
  };
}

/** 空节点是否「有内容」：任务卡 / 手填标题 / 自己的 pi 会话 / 会话文件任一有值 */
const hasBody = (n) =>
  !!String(n?.brief || "").trim() || !!String(n?.title || "").trim() || !!n?.sessionId || !!n?.file;

/**
 * 根节点的直接子节点（会话 a 与后来创建的根级子节点都在这里，同级）。
 * 有内容的空节点（note）也算根子节点：它的标题/标签套用根节点同一套算法，
 * 空白空节点则天然 0 权重（标题被 usableTitle 过滤、标签被 unionTagGroups 的 minWeight 过滤）。
 * 注意：只用于「展示口径」（标题/标签/计数/卡片模式）；spawn、排队等调度口径用 directChildren。
 */
export function rootChildNodes(graph) {
  const out = [];
  for (const e of graph?.edges || []) {
    if (e.from !== "hub") continue;
    const n = graph.nodes?.[e.to];
    if (!n) continue;
    if (n.kind === "session" || (n.kind === "note" && hasBody(n))) out.push(n);
  }
  return out;
}

/**
 * 根节点标题（展示口径，0 token、可重复）：手填 graph.name > 根节点自己的标题 > 直接子节点标题概要。
 * 逻辑视图的根方块、顶栏图名下拉、历史列表卡片统一用它，避免各处显示「未命名」。
 *
 * @param {object} graph
 * @param {(sid: string) => (string|undefined)} [titleOfSession] 子节点会话的标题（meta.name / 任务标题）
 * @returns {string} 标题，取不到时返回空串（由调用方决定最终占位）
 */
export function rootTitleOf(graph, titleOfSession) {
  if (!graph || !graph.nodes) return "";
  const manual = String(graph.name || "").trim();
  if (manual) return manual;
  const own = String(graph.nodes.hub?.title || "").trim();
  if (own) return own;
  const titles = rootChildNodes(graph).map((n) =>
    String(n.title || "").trim() ||
    (n.sessionId && titleOfSession ? String(titleOfSession(n.sessionId) || "").trim() : "")
  );
  return summarizeTitles(titles);
}

/**
 * 新建一张图：根节点为空 + 第一个会话作为根节点的直接子节点。
 * 注意：不再把第一个会话的标题/标签种到根节点上（根节点起初就是空的）。
 */
export function createGraph({ sessionId, file, title, cwd }) {
  const id = newId("g");
  let childId = newId("n");
  while (childId === id) childId = newId("n");
  const at = nowIso();
  return {
    id,
    modelVersion: MODEL_VERSION,
    name: "",           // 根节点标题：用户填写优先，否则由直接子节点标题推导（展示层计算）
    cwd: cwd || "",
    rootSessionId: null, // 根节点自己的 pi 会话（可选，双击根节点时创建）
    rootFile: null,
    createdAt: at,
    updatedAt: at,
    ai: null,
    nameAuto: false,
    maxRunning: 4,        // 同一张图里最多同时拉起的子 pi 数
    runTimeoutMin: 120,   // 超过这个时间仍标记 running 的节点视为僵尸，自动释放
    spawnGraceSec: 180,   // 拉起后多久没等到会话文件就判定失败（秒）
    nodes: {
      // 根节点：图的唯一锚点，起初为空；可以拥有自己的 pi 会话与标题
      hub: {
        id: "hub", kind: "hub", role: "root", sessionId: null, file: null,
        title: "", brief: "",
        x: 40, y: 120, createdAt: at, updatedAt: at, status: "hub",
      },
      [childId]: {
        id: childId, kind: "session", role: "child", sessionId, file,
        title: title || "", brief: "", parentNodeId: "hub",
        x: 380, y: 120, createdAt: at, updatedAt: at, status: "idle",
      },
    },
    edges: [{ from: "hub", to: childId }],
  };
}

export function addSessionNode(graph, { sessionId, file, title, brief, parentNodeId, x, y, role = "child" }) {
  let id = newId("n");
  while (graph.nodes[id]) id = newId("n");
  const at = nowIso();
  const parent = graph.nodes[parentNodeId] ? parentNodeId : "hub";
  graph.nodes[id] = {
    id, kind: "session", role, sessionId, file: file || null,
    title: title || "", brief: brief || "",
    parentNodeId: parent,   // 冗余记录父链接：即使 edges 丢失也能自愈
    x: Number.isFinite(Number(x)) ? Number(x) : 0,
    y: Number.isFinite(Number(y)) ? Number(y) : 0,
    createdAt: at, updatedAt: at, status: file ? "idle" : "pending",
  };
  graph.edges = (graph.edges || []).filter((e) => e.to !== id);
  graph.edges.push({ from: parent, to: id });
  graph.updatedAt = at;
  return graph.nodes[id];
}

/**
 * 空节点（kind:"note"）：没有 pi 会话、没有任务卡、可以完全独立（不连任何线）。
 * 用来当「分类/指令」占位：把两个会话方块挂到它下面，或把它自己挂到某个节点下。
 * 与会话节点的区别：没有 sessionId/file，不占并发槽位，不参与结果卡。
 */
export function addNoteNode(graph, { title, brief, tags, parentNodeId, x, y }) {
  let id = newId("t");
  while (graph.nodes[id]) id = newId("t");
  const at = nowIso();
  const node = {
    id, kind: "note", role: "note", sessionId: null, file: null,
    title: String(title || "").slice(0, 120), brief: String(brief || ""),
    tagsManual: Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 10) : [],
    titleManual: !!String(title || "").trim(),
    parentNodeId: null,
    x: Number.isFinite(Number(x)) ? Number(x) : 0,
    y: Number.isFinite(Number(y)) ? Number(y) : 0,
    createdAt: at, updatedAt: at, status: "note",
  };
  graph.nodes[id] = node;
  // 默认独立（没有任何边）；指定了父节点才连线
  if (parentNodeId && parentNodeId !== id && graph.nodes[parentNodeId]) {
    graph.edges = (graph.edges || []).filter((e) => e.to !== id);
    graph.edges.push({ from: parentNodeId, to: id });
    node.parentNodeId = parentNodeId;
  }
  graph.updatedAt = at;
  return node;
}

/**
 * 结构自愈：把读到的图修正成合法树，返回修了哪些地方。
 *
 * 幂等、纯本地、0 token。目的：历史数据里出现过的「子节点没连线」「重复父边」
 * 「root 被塞了结果卡」这些问题，不需要人工改 JSON，读一次就自动修好。
 *
 * 规则：
 *   0) 旧模型（会话 a = 主会话）升级：a 降为根节点的直接子节点；根节点清空继承来的标题；
 *   1) 悬空边 / 指向根节点的边 / 自环 / 重复父边一律删除；
 *   2) 所有会话节点都是根节点的子节点（role=child），子子关系继续用边表达；
 *   3) 没有入边的会话节点：优先用 node.parentNodeId，其次挂到根节点；
 *   4) 坐标必须是有限数字，缺失时按网格补一个，避免整张图叠在 (0,0)。
 */
export function repairGraph(graph) {
  const fixes = [];
  if (!graph || typeof graph !== "object") return fixes;
  if (!graph.nodes || typeof graph.nodes !== "object") { graph.nodes = {}; fixes.push("重建 nodes 表"); }
  if (!Array.isArray(graph.edges)) { graph.edges = []; fixes.push("重建 edges 表"); }

  const at = nowIso();
  if (!graph.nodes.hub) {
    graph.nodes.hub = {
      id: "hub", kind: "hub", role: "root", sessionId: null, file: null,
      title: "", brief: "", x: 40, y: 120, createdAt: at, updatedAt: at, status: "hub",
    };
    fixes.push("重建根节点");
  }
  const hub = graph.nodes.hub;
  hub.kind = "hub";
  hub.role = "root";
  if (typeof hub.title !== "string") hub.title = "";

  // ---- 0) 旧模型迁移 ----
  if (Number(graph.modelVersion || 1) < MODEL_VERSION) {
    const oldName = String(graph.name || "").trim();
    let demoted = 0;
    for (const n of Object.values(graph.nodes)) {
      if (n.kind === "session" && n.role === "root") {
        n.role = "child";
        n.parentNodeId = "hub";
        demoted += 1;
      }
    }
    // 旧 rootSessionId/rootFile 指向的是会话 a（第一个子节点），不是根节点自己的会话
    graph.rootSessionId = null;
    graph.rootFile = null;
    // 根节点起初为空：自动继承会话 a 得到的名字/标题清空；用户手填过的保留
    if (graph.nameAuto !== false) {
      if (oldName) fixes.push(`根节点不再继承会话 a 的标题 \`${oldName.slice(0, 24)}\``);
      graph.name = "";
      graph.nameAuto = false;
    }
    // hub.title 与 graph.name 对齐：旧默认的「项目汇总」不能冒充根节点标题
    hub.title = String(graph.name || "").trim();
    if (demoted) fixes.push(`升级根节点模型：${demoted} 个旧主会话改为根节点的直接子节点`);
    graph.modelVersion = MODEL_VERSION;
  }

  // ---- 1) 边清洗 ----
  const incoming = new Set();
  const clean = [];
  for (const e of graph.edges) {
    if (!e || !graph.nodes[e.from] || !graph.nodes[e.to]) {
      fixes.push(`移除悬空边 ${e?.from || "?"}→${e?.to || "?"}`);
      continue;
    }
    if (e.from === e.to || e.to === "hub") {
      fixes.push(`移除非法边 ${e.from}→${e.to}`);
      continue;
    }
    if (incoming.has(e.to)) {
      fixes.push(`移除重复父边 ${e.from}→${e.to}`);
      continue;
    }
    incoming.add(e.to);
    clean.push({ from: e.from, to: e.to });
  }
  graph.edges = clean;

  // ---- 2) 会话节点规范化：一律是根节点的子节点；根节点自己的会话只挂在 hub 上 ----
  const hubSid = String(hub.sessionId || graph.rootSessionId || "").trim();
  if (hubSid) {
    // 根节点自己的会话不能同时作为子节点出现（避免同一会话两条身份）
    for (const n of Object.values(graph.nodes)) {
      if (n.kind === "session" && n.sessionId === hubSid) {
        graph.edges = graph.edges.filter((e) => e.to !== n.id && e.from !== n.id);
        delete graph.nodes[n.id];
        fixes.push(`根节点会话不重复挂成子节点：${n.id}`);
      }
    }
    hub.sessionId = hubSid;
    if (!graph.rootSessionId) graph.rootSessionId = hubSid;
  }
  for (const n of Object.values(graph.nodes)) {
    if (n.kind !== "session") continue;
    if (n.role !== "child") { n.role = "child"; fixes.push(`修正会话角色 ${n.id} → 根节点的子节点`); }
  }

  // ---- 3) 孤立方块：会话节点按 parentNodeId → 根节点 的顺序补父边；
  //         空节点（note）允许真的没爹（独立占位），只补坐标，不强行挂回树里 ----
  const parentOk = (pid, id) => {
    if (!pid || pid === id || !graph.nodes[pid]) return false;
    // 不能把自己的后代当父（会成环）
    const kids = new Map();
    for (const e of graph.edges) {
      if (!kids.has(e.from)) kids.set(e.from, []);
      kids.get(e.from).push(e.to);
    }
    const stack = [id];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (cur === pid) return false;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const c of kids.get(cur) || []) stack.push(c);
    }
    return true;
  };
  let i = 0;
  for (const n of Object.values(graph.nodes)) {
    if (n.kind === "note") {
      n.role = "note";
      // 空节点和根节点一样：可以有自己的 pi 会话（双击创建），sessionId/file 必须保留
      if (!Array.isArray(n.tagsManual)) n.tagsManual = [];
      if (!Number.isFinite(Number(n.x)) || !Number.isFinite(Number(n.y))) {
        n.x = 380 + (i % 3) * 300;
        n.y = 120 + Math.floor(i / 3) * 172;
        fixes.push(`补齐空节点坐标 ${n.id}`);
      }
      i += 1;
      continue;
    }
    if (n.kind !== "session") continue;
    if (!Number.isFinite(Number(n.x)) || !Number.isFinite(Number(n.y))) {
      n.x = 380 + (i % 3) * 300;
      n.y = 120 + Math.floor(i / 3) * 172;
      fixes.push(`补齐坐标 ${n.id}`);
    }
    i += 1;
    if (incoming.has(n.id)) continue;
    // parentNodeId === null = 用户明确断开过（独立方块），不要自作主张挂回根节点
    if (n.parentNodeId === null) continue;
    const want = n.parentNodeId;
    const parent = parentOk(want, n.id) ? want : "hub";
    graph.edges.push({ from: parent, to: n.id });
    incoming.add(n.id);
    n.parentNodeId = parent;
    fixes.push(`补回父链接 ${parent}→${n.id}`);
  }

  // ---- 4) parentNodeId 与实际边对齐 ----
  for (const e of graph.edges) {
    const n = graph.nodes[e.to];
    if (n && n.parentNodeId !== e.from) n.parentNodeId = e.from;
  }

  // ---- 5) 环自愈：从「所有没有父节点的根」（hub + 独立方块）出发都走不到的节点，说明卡在环里 ----
  // 注意：独立空节点（note）是合法的根——挂在它下面的会话不属于主树，也不能被强行拉回 hub。
  const incomingNow = new Set(graph.edges.map((e) => e.to));
  const roots = [...new Set(["hub", ...Object.values(graph.nodes)
    .filter((n) => n.id !== "hub" && !incomingNow.has(n.id))
    .map((n) => n.id)])];
  const reach = new Set(roots);
  const stack = [...roots];
  const kids = new Map();
  for (const e of graph.edges) {
    if (!kids.has(e.from)) kids.set(e.from, []);
    kids.get(e.from).push(e.to);
  }
  while (stack.length) {
    const cur = stack.pop();
    for (const c of kids.get(cur) || []) {
      if (!reach.has(c)) { reach.add(c); stack.push(c); }
    }
  }
  for (const n of Object.values(graph.nodes)) {
    if (n.kind !== "session" || reach.has(n.id)) continue;
    graph.edges = graph.edges.filter((e) => e.to !== n.id);
    graph.edges.push({ from: "hub", to: n.id });
    n.parentNodeId = "hub";
    fixes.push(`断开环并重新挂载 ${n.id} → hub`);
  }

  if (fixes.length) graph.updatedAt = at;
  return fixes;
}

/** 从节点出发的所有后代（含自身） */
export function subtreeIds(graph, nodeId) {
  const children = new Map();
  for (const e of graph.edges || []) {
    if (!children.has(e.from)) children.set(e.from, []);
    children.get(e.from).push(e.to);
  }
  const out = [];
  const stack = [nodeId];
  const seen = new Set();
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const c of children.get(id) || []) stack.push(c);
  }
  return out;
}

/** 加边前检查：从 to 能否走回 from */
export function wouldCycle(graph, from, to) {
  if (from === to) return true;
  const out = new Map();
  for (const e of graph.edges || []) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(e.to);
  }
  const stack = [to];
  const seen = new Set();
  while (stack.length) {
    const id = stack.pop();
    if (id === from) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const c of out.get(id) || []) stack.push(c);
  }
  return false;
}

// ---------- 直接子节点 ----------
/** 某个节点的直接子会话节点（只认 kind=session，不递归） */
export function directChildren(graph, nodeId = "hub") {
  const out = [];
  for (const e of graph?.edges || []) {
    if (e.from !== nodeId) continue;
    const n = graph.nodes?.[e.to];
    if (n && n.kind === "session") out.push(n);
  }
  return out;
}

/** 任意类型（会话节点 / 空节点）的直接子节点：层级展示、标签汇总用 */
export function allChildren(graph, nodeId = "hub") {
  const out = [];
  for (const e of graph?.edges || []) {
    if (e.from !== nodeId) continue;
    const n = graph.nodes?.[e.to];
    if (n && n.kind !== "hub") out.push(n);
  }
  return out;
}

// ---------- 纯本地标签汇总（0 token） ----------
/**
 * 汇总规则：同一个标签在多个子会话出现时，用概率并集 1-Π(1-w) 合并。
 * 好处：
 *   - 有界（永远 <=1），不会因为子会话多而溢出；
 *   - 单调（新增子会话只会加强，不会突然丢掉已有主题）；
 *   - 可解释（hits 记录被几个会话支持）。
 * 这是「父类标签随子会话自动更新」的实现，不经过模型，因此不会漂移。
 *
 * @param {{parentId?:string}} [opts] 只汇总某个节点的直接子节点（空节点推导用）；
 *   省略时保持旧口径 = 图里全部会话节点。
 */
export function aggregateGraphTags(graph, tagsByNode, opts = {}) {
  const lists = [];
  // 两种口径都含空节点：空节点的标题/标签本身就是从它的子节点推导的，聚合时必须一起进并集
  const nodes = opts.parentId ? allChildren(graph, opts.parentId) : Object.values(graph.nodes || {}).filter((n) => n.kind !== "hub");
  for (const node of nodes) lists.push(tagsByNode[node.id] || []);
  return unionTagGroups(lists);
}

/**
 * 多组标签 → 一组（概率并集，0 token，确定性）。
 * scale 可以给某一组降权（例如子节点推导出的「原标签组」略弱于本会话标签日志）。
 */
export function unionTagGroups(groups, { minWeight = 0.15, max = 10 } = {}) {
  const acc = new Map();
  for (const group of groups || []) {
    for (const t of group || []) {
      const name = String(t?.n || "").trim();
      if (!name) continue;
      const weight = Math.max(0, Math.min(1, Number(t?.w) || 0));
      const cur = acc.get(name);
      if (!cur) acc.set(name, { n: name, w: weight, hits: 1 });
      else {
        cur.w = 1 - (1 - cur.w) * (1 - weight);
        cur.hits += 1;
      }
    }
  }
  return [...acc.values()]
    .filter((t) => t.w >= minWeight)
    .sort((a, b) => b.w - a.w || a.n.localeCompare(b.n))
    .slice(0, max)
    .map((t) => ({ n: t.n, w: Number(t.w.toFixed(3)), hits: t.hits }));
}

/**
 * 「原标签组 + 标签日志总结」的合并（0 token）。
 * 原标签组（空节点时来自直接子节点，或本会话之前的标签）先打底，本会话标签日志叠加在上，
 * 同名标签取概率并集，并标出 src 便于前端解释权重来源。
 */
export function mergeTagGroups(origin = [], incoming = [], { minWeight = 0.15, max = 10 } = {}) {
  const merged = unionTagGroups([origin, incoming], { minWeight, max });
  const own = new Set((incoming || []).map((t) => String(t?.n || "").trim()).filter(Boolean));
  // 原标签组已经带 hits（子节点被几个会话支持），合并时不能丢
  const baseHits = new Map();
  for (const t of origin || []) {
    const name = String(t?.n || "").trim();
    if (name) baseHits.set(name, Number(t?.hits) || 1);
  }
  return merged.map((t) => ({
    ...t,
    hits: (baseHits.get(t.n) || 0) + (own.has(t.n) ? 1 : 0),
    src: own.has(t.n) && baseHits.has(t.n) ? "both" : own.has(t.n) ? "own" : "child",
  }));
}

// ---------- 空节点的标题推导（0 token，确定性） ----------
const TITLE_NOISE = /^(未命名|未命名会话|未命名子会话|子任务|新会话|根节点.*|空)$/;

/** 清洗子节点标题：去引号/前缀/结尾标点 */
export function cleanChildTitle(s) {
  return String(s || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/^["'`「『《【(\s]+|[)"'`」』》】\s]+$/g, "")
    .replace(/^(核心任务|任务|标题)\s*[:：]\s*/, "")
    .replace(/[。.！!？?,，；;：:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const usableTitle = (s) => {
  const t = cleanChildTitle(s);
  return !!t && t.length >= 2 && !TITLE_NOISE.test(t);
};

const trimEdges = (s) => String(s || "").replace(/^[\s、，,·:：\-—/|]+|[\s、，,·:：\-—/|]+$/g, "");

/** 太泛的 2 字核心：单独当标题没有信息量，宁可换成「A 等N项」 */
const GENERIC_CORE = new Set([
  "修复", "实现", "优化", "更新", "新增", "添加", "删除", "修改", "处理", "支持", "测试", "调试",
  "重构", "检查", "分析", "设计", "汇总", "完善", "补充", "升级", "调整", "代码", "问题", "功能",
]);

/** 全部标题共有的最长子串（≥3 字符），用来提炼「它们其实在做同一件事」 */
export function commonCore(list = []) {
  if (list.length < 2) return "";
  const titles = list.map(cleanChildTitle).filter(Boolean);
  if (titles.length < 2) return "";
  const first = titles[0];
  const shortest = titles.reduce((a, t) => (t.length < a.length ? t : a), first);
  const src = shortest;
  for (let len = src.length; len >= 2; len--) {
    for (let i = 0; i + len <= src.length; i++) {
      const cand = trimEdges(src.slice(i, i + len));
      // 中文两字词（蓝牙 / 开窗）就是有意义的主题；英文 2–3 字母太碎，不当作核心
      if (cand.length < 3 && !(cand.length === 2 && /^[\u4e00-\u9fa5]{2}$/.test(cand))) continue;
      if (titles.every((t) => t.includes(cand))) return cand;
    }
  }
  return "";
}

/** 按分隔符切词 + 中文 n-gram，统计「被几个标题支持」，用于没有公共核心时提炼主题词 */
function themeTokens(list = []) {
  const counts = new Map();
  const bump = (t, at) => {
    const key = t.toLowerCase();
    const cur = counts.get(key);
    if (cur) cur.hits += 1;
    else counts.set(key, { n: t, hits: 1, at });
  };
  for (const title of list) {
    const seen = new Set();
    const add = (raw) => {
      const t = trimEdges(raw);
      if (t.length < 2 || t.length > 10) return;
      if (/^[\d.%$]+$/.test(t)) return;
      const key = t.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      bump(t, counts.size);
    };
    for (const raw of String(title).split(/[\s、，,·:：;；/|＋+()（）\[\]【】「」]+/)) add(raw);
    // 中文没有空格：补 4/3/2 字 n-gram，让「蓝牙」「逻辑视图」这类共同词能被抽到
    const cjk = String(title).replace(/[^\u4e00-\u9fa5]/g, " ").split(/\s+/).filter(Boolean);
    for (const run of cjk) {
      for (let n = 4; n >= 2; n--) {
        for (let i = 0; i + n <= run.length; i++) add(run.slice(i, i + n));
      }
    }
  }
  return [...counts.values()].filter((t) => t.hits >= 2).sort((a, b) => b.hits - a.hits || b.n.length - a.n.length || a.at - b.at);
}

const clipLocal = (s, max) => {
  const str = String(s || "").trim();
  if (str.length <= max) return str;
  const cuts = [];
  for (const m of str.matchAll(/[\s、，,·:：\/]/g)) if (m.index > max * 0.4 && m.index <= max) cuts.push(m.index);
  const at = cuts.length ? Math.max(...cuts) : max;
  return trimEdges(str.slice(0, at));
};

/**
 * 空节点标题：把「直接子节点标题」提炼成一句概要。
 *   1) 只有一个子节点 → 直接用它（0 信息损失）；
 *   2) 多个子节点有公共核心（≥3 字）→ 公共核心（如「修复逻辑视图」）；
 *   3) 没有公共核心 → 主题词（被 ≥2 个子节点支持）拼成「A·B」；
 *   4) 再不行 → 第一个标题 + 「等N项」。
 * 全程 0 token，可重复、无漂移；想要更漂亮的措辞用根节点面板的「AI 汇总」（手动）。
 */
export function summarizeTitles(titles = [], { max = 16 } = {}) {
  const list = [];
  for (const raw of titles || []) {
    if (!usableTitle(raw)) continue;
    const t = cleanChildTitle(raw);
    if (!list.includes(t)) list.push(t);
  }
  if (!list.length) return "";
  if (list.length === 1) return clipLocal(list[0], max);

  const core = commonCore(list);
  if (core.length >= 3 || (core.length === 2 && !GENERIC_CORE.has(core))) return clipLocal(core, max);

  // 主题词：去重包含关系（「逻辑视图」与「视图」只留更长那个），最多两个
  const picked = [];
  for (const t of themeTokens(list)) {
    if (GENERIC_CORE.has(t.n)) continue;
    if (picked.some((p) => p.includes(t.n) || t.n.includes(p))) continue;
    picked.push(t.n);
    if (picked.length === 2) break;
  }
  const joined = trimEdges(picked.join("·"));
  if (joined.length >= 3 && joined.length <= max) return joined;

  const head = clipLocal(list[0], Math.max(6, max - 5));
  return list.length > 1 ? `${head} 等${list.length}项` : head;
}

// ---------- 任务卡 ----------
export async function writeBrief({ graph, node, parent, brief }) {
  await mkdir(path.join(BRIEF_DIR, graph.id), { recursive: true });
  const file = path.join(BRIEF_DIR, graph.id, `${node.id}.md`);
  const body = String(brief ?? node.brief ?? "").trim() || "（待补充：在流程图右侧面板填写目标、范围、验收标准）";
  const text = [
    `# 任务卡 · ${node.title || "子任务"}`,
    "",
    `- 所属项目：${graph.name || "未命名项目"}`,
    `- 父会话：${parent?.title || "Σ 项目汇总"}${parent?.sessionId ? `（${parent.sessionId}）` : ""}`,
    `- 工作目录：${graph.cwd || "-"}`,
    `- 创建时间：${nowIso()}`,
    "",
    "## 目标",
    body,
    "",
    "## 交付要求",
    "1. 先读完本任务卡，再开始动手。",
    "2. 只处理本任务；不要修改父会话或其他子会话负责的文件。",
    "3. 复用父会话已有结论，不要重复探索；需要背景时只读任务卡提到的文件。",
    "4. 结束前在回复末尾严格按下面格式输出「结果卡」，方便父节点自动汇总：",
    "",
    "## 结果卡",
    "- 状态：完成 / 部分完成 / 未完成",
    "- 摘要：一句话结论",
    "- 改动文件：...",
    "- 验证方式：...",
    "- 遗留问题：无 / ...",
    "",
    "5. 不要修改 ~/.pi/agent/session-graph/ 下的任何文件。",
    "",
  ].join("\n");
  await writeFile(file, text, "utf8");
  return file;
}

export const briefPath = (graphId, nodeId) => path.join(BRIEF_DIR, graphId, `${nodeId}.md`);

// ---------- 汇总日志 ----------
export async function ensureGraphLog(graph) {
  const file = path.join(LOG_DIR, `${graph.id}.log.md`);
  if (existsSync(file)) return file;
  await mkdir(LOG_DIR, { recursive: true });
  await writeFile(
    file,
    `# 会话图日志 · ${graph.name || "未命名项目"}\n\n> 图 ID：\`${graph.id}\`\n> 根节点自己的 pi 会话：\`${rootOwnSession(graph).sessionId || "未创建"}\`\n\n` +
      "> 标签汇总是本地确定性计算（概率并集），不调用模型；AI 汇总只在手动点击时发生。\n",
    "utf8",
  );
  return file;
}

export async function appendGraphLog(graphId, lines) {
  await mkdir(LOG_DIR, { recursive: true });
  const file = path.join(LOG_DIR, `${graphId}.log.md`);
  if (!existsSync(file)) await writeFile(file, `# 会话图日志 · ${graphId}\n`, "utf8");
  const stamp = nowIso().replace("T", " ").slice(0, 16);
  const text = `\n## ${stamp}\n${lines.filter(Boolean).map((l) => `- ${l}`).join("\n")}\n`;
  await appendFile(file, text, "utf8");
}

export async function readGraphLog(graphId, maxChars = 12000) {
  try {
    const text = await readFile(path.join(LOG_DIR, `${graphId}.log.md`), "utf8");
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch { return ""; }
}

// ---------- 展示辅助 ----------
export const maxRunningOf = (graph) => Math.max(1, Math.min(16, Number(graph?.maxRunning) || 4));

export function runningCount(graph) {
  // 根节点自己的会话不是节点，天然不占并发槽位；所有会话节点都是根节点的子节点
  return Object.values(graph.nodes || {})
    .filter((n) => n.kind === "session" && n.running).length;
}

/** 排队中的节点，FIFO */
export function queuedNodes(graph) {
  return Object.values(graph.nodes || {})
    .filter((n) => n.kind === "session" && n.status === "queued")
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
}

export function graphStats(graph) {
  const nodes = Object.values(graph.nodes || {}).filter((n) => n.kind !== "hub");
  return {
    nodes: nodes.length,
    pending: nodes.filter((n) => n.status === "pending").length,
    queued: nodes.filter((n) => n.status === "queued").length,
    running: nodes.filter((n) => n.running).length,
    done: nodes.filter((n) => n.status === "done").length,
    live: nodes.filter((n) => n.running || n.meta?.live || n.status === "live").length,
    maxRunning: maxRunningOf(graph),
  };
}
