/**
 * 回归：空节点（kind:"note"）与连接编辑。
 *
 * 覆盖：
 *   1. 创建空节点：可完全独立（不连任何线），也可指定父节点；
 *   2. 连接编辑：改父（父 → 子边替换）、断开（remove）、防环（cycle）；
 *   3. 标题/标签自动更新（口径同标签系统：手填权重最高，其余本地推导 0 token）：
 *      - 无手填标题 → 子节点标题概括；
 *      - 子节点标签并集 → 空节点标签；标题/备注命中子节点标签名 → 该标签提权；
 *      - 子节点连线撤掉后，派生标题/标签跟着消失；
 *   4. 删除空节点不会动任何会话文件（trashed=0）。
 *
 * 用法：node test/note-node.mjs
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PI_TEST_PORT || 7795);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? "✓" : "✗"} ${msg}`); if (!cond) fails++; };

async function api(pathname, body) {
  const res = await fetch(BASE + pathname, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const graphOf = async (id) => (await api("/api/graph?id=" + encodeURIComponent(id))).json;
const edgesInto = (g, id) => (g.edges || []).filter((e) => e.to === id);
const edgesFrom = (g, id) => (g.edges || []).filter((e) => e.from === id);

const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-note-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJ = path.join(SESSIONS, "proj");
const TAGS = path.join(tmp, "session-tags");
await mkdir(PROJ, { recursive: true });
await mkdir(TAGS, { recursive: true });

const SID = (n) => `0192ffff-1111-7222-8333-${String(n).padStart(12, "0")}`;
const FILE = {};
for (const i of [1, 2]) {
  FILE[i] = path.join(PROJ, `2026-01-01T00-00-0${i}Z_${SID(i)}.jsonl`);
  await writeFile(FILE[i], [
    JSON.stringify({ type: "session", id: SID(i), cwd: path.join(tmp, "work"), timestamp: new Date().toISOString() }),
    JSON.stringify({ type: "message", id: `${SID(i)}-e1`, message: { role: "user", content: [{ type: "text", text: `会话 ${i}：逻辑视图删除任务卡` }] }, timestamp: new Date().toISOString() }),
    "",
  ].join("\n"), "utf8");
}
// 标签状态（真相源就是这些 json）：让空节点能算出「子节点标签并集」
await writeFile(path.join(TAGS, `${SID(1)}.json`), JSON.stringify({
  version: 2, sessionId: SID(1), tags: [{ n: "删除任务卡", w: 0.9 }, { n: "逻辑视图", w: 0.6 }], updates: 2,
}), "utf8");
await writeFile(path.join(TAGS, `${SID(2)}.json`), JSON.stringify({
  version: 2, sessionId: SID(2), tags: [{ n: "连接编辑", w: 0.8 }], updates: 1,
}), "utf8");

const child = spawn(process.execPath, [path.join(ROOT, "viewer.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env, PORT: String(PORT), PI_SESSIONS_DIR: SESSIONS,
    PI_GRAPH_DIR: path.join(tmp, "session-graph"), PI_AGENT_DIR: tmp,
    PI_TRASH_DIR: path.join(tmp, "session-trash"), PI_TAG_STATE_DIR: TAGS,
    PI_GRAPH_DRY: "1", PI_GRAPH_AUTO: "0",
  },
  stdio: "ignore", windowsHide: true,
});

try {
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + "/api/ping")).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  ok(up, "隔离实例已启动");
  if (up) {
    const g0 = (await api("/api/graph?file=" + encodeURIComponent(FILE[1]))).json;
    const gid = g0.id;
    ok(!!gid, "图已建立");

    // ---- 1. 独立空节点（一根线都没有）----
    const n1 = (await api("/api/graph/node", {
      graphId: gid, action: "add-note", title: "修改指令", brief: "把两个方块挂到我下面；删除任务卡相关的都归这里", x: 900, y: 300,
    })).json;
    const note1 = n1.nodeId;
    ok(!!note1 && n1.nodes[note1].kind === "note", "创建空节点成功（kind=note）");
    ok(edgesInto(n1, note1).length === 0 && edgesFrom(n1, note1).length === 0, "独立空节点：没有任何连线");
    ok(n1.nodes[note1].title === "修改指令" && n1.nodes[note1].titleSource === "manual", "手填标题直接生效（来源 manual）");
    ok(!n1.nodes[note1].sessionId && !n1.nodes[note1].file, "空节点没有 pi 会话");

    // ---- 2. 带父节点的空节点 ----
    const n2 = (await api("/api/graph/node", { graphId: gid, action: "add-note", title: "分类", parentNodeId: "hub", x: 380, y: 420 })).json;
    const note2 = n2.nodeId;
    ok(edgesInto(n2, note2).some((e) => e.from === "hub"), "指定父节点时自动连线 hub → 空节点");

    // ---- 3. 把两个会话方块挂到空节点下（改父）----
    const nodeA = Object.values(g0.nodes || {}).find((x) => x.kind === "session").id;
    await api("/api/graph/edge", { graphId: gid, from: note1, to: nodeA });
    const sess = (await api("/api/graph/node", { graphId: gid, action: "add", parentNodeId: note1, file: FILE[2] })).json;
    const nodeB = sess.nodeId;
    ok(!!nodeB, "会话方块已挂到空节点下");
    ok(edgesInto(sess, nodeB).some((e) => e.from === note1), "边：空节点 → 会话方块");
    ok(edgesFrom(sess, note1).length === 2, `空节点下两个子方块（实际 ${edgesFrom(sess, note1).length}）`);
    ok(edgesInto(sess, nodeB).length === 1, "一个子只有一个父（不会同时留两条入边）");

    // ---- 4. 标签自动汇总：子节点并集 + 标题/备注命中提权 ----
    const g1 = await graphOf(gid);
    const nt1 = g1.nodes[note1];
    const names = (nt1.tags || []).map((t) => t.n);
    ok(names.includes("连接编辑") && names.includes("逻辑视图"), `空节点标签含子节点标签（${names.join("/") || "空"}）`);
    const hit = (nt1.tags || []).find((t) => t.n === "删除任务卡");
    ok(!!hit && hit.w === 1, `备注命中子节点标签“删除任务卡”→ 提权到 1（实际 ${hit?.w}）`);
    ok(nt1.childCount === 2 && nt1.childSessions === 2, "空节点统计子节点数正确");

    // ---- 5. 改父：把会话方块改挂到根节点 ----
    const moved = (await api("/api/graph/edge", { graphId: gid, from: "hub", to: nodeB })).json;
    ok(edgesInto(moved, nodeB).length === 1 && edgesInto(moved, nodeB)[0].from === "hub", "改父：旧的父边被替换成 hub → 方块");
    ok(!edgesFrom(moved, note1).some((e) => e.to === nodeB), "方块 B 已从空节点下移走");
    ok(edgesFrom(moved, note1).some((e) => e.to === nodeA), "方块 A 仍在空节点下（不受影响）");

    // ---- 5b. 断开会话方块的父边后，它真的保持独立（不会被结构自愈挂回根节点）----
    await api("/api/graph/edge", { graphId: gid, from: note1, to: nodeA, remove: true });
    const reread = await graphOf(gid);
    ok(!(reread.edges || []).some((e) => e.to === nodeA), "断开后会话方块没有父边（独立方块）");
    const reread2 = await graphOf(gid);
    ok(!(reread2.edges || []).some((e) => e.to === nodeA), "再次读图：没有被结构自愈挂回根节点");

    // ---- 6. 断开空节点的父链接 ----
    const cut = (await api("/api/graph/edge", { graphId: gid, from: "hub", to: note2, remove: true })).json;
    ok(edgesInto(cut, note2).length === 0, "断开后空节点变成独立方块");

    // ---- 7. 防环 ----
    await api("/api/graph/edge", { graphId: gid, from: note1, to: note2 });   // note1 → note2
    const cyc = await api("/api/graph/edge", { graphId: gid, from: note2, to: note1 });
    ok(cyc.status === 400 && cyc.json.error === "cycle", "反向连接被拒绝（防环）");

    // ---- 8. 派生标题：没手填标题的空节点 = 子节点标题概括 ----
    const n3 = (await api("/api/graph/node", { graphId: gid, action: "add-note", x: 700, y: 600 })).json;
    const note3 = n3.nodeId;
    const beforeTitle = n3.nodes[note3].title || "";
    ok(beforeTitle === "", "没手填标题的空节点起初标题为空");
    const g2 = (await api("/api/graph/edge", { graphId: gid, from: note3, to: nodeB })).json;
    ok(!!g2.nodes[note3].title, `子节点挂上后标题自动派生为「${g2.nodes[note3].title}」`);
    ok(g2.nodes[note3].titleSource === "derived", "派生标题来源标记 = derived");
    const g3 = (await api("/api/graph/edge", { graphId: gid, from: note3, to: nodeB, remove: true })).json;
    ok(!g3.nodes[note3].title, "子节点撤掉后派生标题跟着消失");

    // ---- 9. 手填标签 + 改标题 ----
    await api("/api/graph/node", { graphId: gid, action: "update", nodeId: note3, title: "改连接", tags: "整理, 布局" });
    const g4 = await graphOf(gid);
    const t4 = (g4.nodes[note3].tags || []).map((t) => t.n);
    ok(g4.nodes[note3].title === "改连接", "空节点标题可改");
    ok(t4.includes("整理") && t4.includes("布局"), `手填标签生效（${t4.join("/")}）`);

    // ---- 9b. 双击空节点 = 它自己的 pi 会话（与根节点同一套：/api/graph/root + nodeId）----
    const beforeOwn = await graphOf(gid);
    const own = await api("/api/graph/root", { graphId: gid, nodeId: note2 });
    ok(own.status === 200 && !!own.json.sessionId, "给空节点建出自己的 session-id");
    const withOwn = own.json.nodes[note2];
    ok(withOwn.kind === "note", `空节点仍是空节点（kind=${withOwn.kind}），不做类型升级`);
    ok(withOwn.title === "分类", "标题保留（手填优先）");
    ok(withOwn.sessionId === own.json.sessionId, "sessionId 写回节点（和根节点一样）");
    ok((own.json.edges || []).length === (beforeOwn.edges || []).length, "连接不变（边数一致）");
    const again = await api("/api/graph/root", { graphId: gid, nodeId: note2 });
    ok(again.json.sessionId === own.json.sessionId && again.json.reused === true, "再次双击不换 session-id（reused=true）");

    // ---- 10. 删除空节点：不动任何会话文件 ----
    const del = await api("/api/graph/node", { graphId: gid, action: "delete", nodeId: note3 });
    ok(del.status === 200 && del.json.trashed === 0, "删除空节点：trashed=0（没有会话被动）");
    ok(!del.json.nodes[note3], "空节点已从图里消失");
  }
} catch (err) {
  ok(false, "异常：" + (err?.message || err));
} finally {
  child.kill();
  await sleep(200);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

console.log(fails ? `\n${fails} 项未通过` : "\n全部通过");
process.exit(fails ? 1 : 0);
