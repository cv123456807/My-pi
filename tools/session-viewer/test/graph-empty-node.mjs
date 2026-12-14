/**
 * 回归：逻辑视图「空节点 / 有会话节点」的标题与标签组更新口径。
 *
 * 口径（本轮需求）：
 *   1) 节点没有自己的 pi 会话（如初始根节点）：
 *      标题 = 直接子节点标题提炼出的概要；标签组 = 直接子节点的标签组并集。全程 0 token。
 *   2) 节点创建了自己的 pi 会话：
 *      标题 = 原标题 + 标签日志（复用 session-tagger/tasktitle）；
 *      标签组 = 原标签组（子节点并集）+ 标签日志（自己的会话标签）合并。
 *
 * 用法：node test/graph-empty-node.mjs
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PI_TEST_PORT || 7795);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "✓" : "✗"} ${msg}`);
  if (!cond) fails++;
};

async function api(pathname, body) {
  const res = await fetch(BASE + pathname, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

/** 会话 JSONL 只需 header + 一条 user 消息（viewer 只读这段） */
function sessionJsonl(sid, cwd, text) {
  return [
    JSON.stringify({ type: "session", id: sid, cwd, timestamp: new Date().toISOString() }),
    JSON.stringify({ type: "message", id: `${sid}-e1`, message: { role: "user", content: [{ type: "text", text }] }, timestamp: new Date().toISOString() }),
    JSON.stringify({ type: "message", id: `${sid}-e2`, parentId: `${sid}-e1`, message: { role: "assistant", content: [{ type: "text", text: "收到" }] }, timestamp: new Date().toISOString() }),
    "",
  ].join("\n");
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-empty-node-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJ = path.join(SESSIONS, "proj");
const GRAPHS = path.join(tmp, "session-graph");
const TAGS = path.join(tmp, "session-tags");
await mkdir(PROJ, { recursive: true });
await mkdir(TAGS, { recursive: true });

const SID = (n) => `0192bbbb-cccc-7ddd-8eee-${String(n).padStart(12, "0")}`;
const FILE = {};
for (let i = 1; i <= 4; i++) {
  FILE[i] = path.join(PROJ, `2026-01-01T00-00-0${i}Z_${SID(i)}.jsonl`);
  await writeFile(FILE[i], sessionJsonl(SID(i), path.join(tmp, "work"), `第 ${i} 个会话`), "utf8");
}

/** 标签状态：会话 1 / 2 的「标签日志」 */
const tagState = (sid, tags, title) => ({
  version: 2, sessionId: sid, file: "", title, titleSource: "manual",
  stage: "实施", now: title, tags, summary: title, brief: "",
  timeline: [], history: [], updates: 3,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), slowUpdatedAt: new Date().toISOString(),
  totals: { turns: 2, chars: 100, tokensIn: 0, tokensOut: 0, cost: 0, llmCalls: 0, fallbacks: 0 },
});
await writeFile(path.join(TAGS, `${SID(1)}.json`), JSON.stringify(tagState(SID(1), [{ n: "逻辑视图", w: 0.8 }, { n: "拖拽", w: 0.4 }], "修复逻辑视图重复开窗")), "utf8");
await writeFile(path.join(TAGS, `${SID(2)}.json`), JSON.stringify(tagState(SID(2), [{ n: "逻辑视图", w: 0.6 }, { n: "标签", w: 0.5 }], "修复逻辑视图删除会话")), "utf8");

const child = spawn(process.execPath, [path.join(ROOT, "viewer.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    PI_SESSIONS_DIR: SESSIONS,
    PI_GRAPH_DIR: GRAPHS,
    PI_AGENT_DIR: tmp,
    PI_TRASH_DIR: path.join(tmp, "session-trash"),
    PI_TAG_STATE_DIR: TAGS,
    PI_GRAPH_DRY: "1",
    PI_GRAPH_AUTO: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
let log = "";
child.stdout.on("data", (d) => { log += d; });
child.stderr.on("data", (d) => { log += d; });

async function waitServer() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(BASE + "/api/ping");
      if (r.ok) return true;
    } catch {}
    await sleep(150);
  }
  return false;
}

const byName = (tags, n) => (tags || []).find((t) => t.n === n) || {};

try {
  ok(await waitServer(), "隔离实例已启动");
  if (fails) throw new Error("服务没起来：" + log.slice(0, 400));

  const g = (await api("/api/graph?file=" + encodeURIComponent(FILE[1]))).json;
  ok(!!g?.id, "图已创建（会话 1 作为根节点直接子节点）");
  const node1 = Object.values(g.nodes).find((n) => n.kind === "session")?.id;
  const addB = await api("/api/graph/node", { graphId: g.id, action: "add", parentNodeId: "hub", file: FILE[2] });
  const node2 = addB.json.nodeId;
  ok(!!node2, "会话 2 已挂成根节点的第二个子节点");

  // 子节点手填标题（= 任务卡标题，手填权重最高）
  await api("/api/graph/node", { graphId: g.id, action: "update", nodeId: node1, title: "修复逻辑视图重复开窗" });
  await api("/api/graph/node", { graphId: g.id, action: "update", nodeId: node2, title: "修复逻辑视图删除会话" });

  // ---- 1. 空根节点：标题/标签来自直接子节点 ----
  const empty = (await api(`/api/graph?id=${g.id}`)).json;
  const hub = empty.nodes.hub;
  ok(!hub.rootSessionId, "根节点此刻没有自己的 pi 会话（空节点）");
  ok(hub.title === "修复逻辑视图", `空根节点标题 = 子节点标题概要（实际：${hub.title}）`);
  ok(hub.titleSource === "derived", `标题来源标记为 derived（实际：${hub.titleSource}）`);
  ok(hub.titleDerived === true, "titleDerived 标记为 true");
  ok(hub.childTitleSummary === "修复逻辑视图", "根节点带 childTitleSummary 供前端解释");
  ok(byName(hub.tags, "逻辑视图").hits === 2, "根节点标签「逻辑视图」被 2 个子节点支持");
  ok(Math.abs(byName(hub.tags, "逻辑视图").w - 0.92) < 0.001, "标签权重是概率并集 1-(1-0.8)(1-0.6)=0.92");
  ok(byName(hub.tags, "拖拽").src === "child" && byName(hub.tags, "标签").src === "child", "标签来源标为 child（来自子节点）");
  ok(!(hub.tags || []).some((t) => t.src === "own"), "还没有自己的会话时没有 own 标签");

  // ---- 2. 历史卡片（多子节点 → 指向根节点）也用同一口径 ----
  const sessions = (await api("/api/sessions")).json;
  const card = sessions.find((s) => s.graph?.graphId === g.id);
  ok(!!card, "历史列表出现这张图的卡片");
  if (card) {
    ok(card.title === "修复逻辑视图", `卡片标题 = 根节点概要（实际：${card.title}）`);
    ok(byName(card.tags, "逻辑视图").hits === 2, "卡片标签 = 子节点并集");
  }

  // ---- 3. 根节点有了自己的 pi 会话：原标题 + 标签日志 ----
  // 直接改 graphs.json 模拟「双击根节点创建了它自己的会话」（避免测试里真的拉起 pi）
  const graphsFile = path.join(GRAPHS, "graphs.json");
  const data = JSON.parse(await readFile(graphsFile, "utf8"));
  const gg = data.graphs[g.id];
  gg.name = "实现逻辑视图自动汇总";
  gg.nameAuto = false;
  gg.nodes.hub.title = gg.name;
  gg.nodes.hub.sessionId = SID(3);
  gg.nodes.hub.file = FILE[3];
  gg.rootSessionId = SID(3);
  gg.rootFile = FILE[3];
  await writeFile(graphsFile, JSON.stringify(data, null, 1), "utf8");
  await writeFile(
    path.join(TAGS, `${SID(3)}.json`),
    JSON.stringify(tagState(SID(3), [{ n: "逻辑视图", w: 0.9 }], "实现逻辑视图自动汇总")),
    "utf8",
  );

  const withRoot = (await api(`/api/graph?id=${g.id}`)).json;
  const hub2 = withRoot.nodes.hub;
  ok(hub2.rootSessionId === SID(3), "根节点已绑定自己的 pi 会话");
  ok(hub2.title === "实现逻辑视图自动汇总", `标题 = 原标题（标签没跑偏，0 token 复用，实际：${hub2.title}）`);
  ok(hub2.titleSource === "manual", `标题来源 manual（实际：${hub2.titleSource}）`);
  ok(byName(hub2.tags, "逻辑视图").src === "both", "标签「逻辑视图」同时被自己的会话与子节点支持 → both");
  ok(byName(hub2.tags, "标签").src === "child", "子节点独有标签保留 → child");
  ok((hub2.rootTags || []).some((t) => t.n === "逻辑视图"), "rootTags 只放自己的会话标签");
  ok((hub2.derivedTags || []).some((t) => t.n === "标签"), "derivedTags 保留子节点并集（供前端解释）");
  ok(Math.abs(byName(hub2.tags, "逻辑视图").w - 0.992) < 0.002, "合并权重 = 1-(1-0.92)(1-0.9)≈0.992（钳到≤1）");

  // ---- 4. 只汇总直接子节点：孙节点不参与根节点概要 ----
  const addC = await api("/api/graph/node", { graphId: g.id, action: "add", parentNodeId: node2, file: FILE[4] });
  ok(!!addC.json.nodeId, "能挂孙节点");
  const deep = (await api(`/api/graph?id=${g.id}`)).json;
  ok(deep.nodes.hub.childTitleSummary === "修复逻辑视图", `孙节点不改变根节点概要（实际：${deep.nodes.hub.childTitleSummary}）`);
  const n2 = deep.nodes[node2];
  ok((n2.childTitleSummary || "").length > 0, "孙节点概要挂在它的直接父节点（子节点）上");
  ok(deep.nodes.hub.childCount === 2, "根节点只认直接子节点（孙节点不算）");

  // ---- 5. 0 token：全程不应产生模型调用日志 ----
  const titleCache = JSON.parse(await readFile(path.join(GRAPHS, "titles.json"), "utf8").catch(() => "{\"titles\":{}}"));
  const cost = Object.values(titleCache.titles || {}).reduce((a, t) => a + (t.cost || 0), 0);
  ok(cost === 0, `标题重组成本为 0（实际：$${cost}）`);
} finally {
  child.kill();
}

console.log(fails ? `\n✗ ${fails} 项失败` : "\n✓ 全部通过");
process.exit(fails ? 1 : 0);
