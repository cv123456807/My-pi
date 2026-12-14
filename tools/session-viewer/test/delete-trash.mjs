/**
 * 回归：逻辑视图「删任务卡 / 删会话组」= 连带把 pi 会话移入回收站。
 *
 * 覆盖三条路径（全部走隔离目录，不碰真实 ~/.pi/agent）：
 *   1. POST /api/graph/node {action:"delete"}  → 卡片消失、它的 .jsonl 进回收站、子卡片改挂到父节点
 *   2. POST /api/graph/delete {trash:true}     → 图记录 + 任务卡文件清掉、组内所有 .jsonl 进回收站
 *   3. POST /api/graph/delete（不带 trash）    → 只删图记录，会话文件原地保留（旧行为不回退）
 *
 * 用法：node test/delete-trash.mjs
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PI_TEST_PORT || 7791);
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

const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-del-trash-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJ = path.join(SESSIONS, "proj");
const TRASH = path.join(tmp, "session-trash");
const GRAPHS = path.join(tmp, "session-graph");
const TAGS = path.join(tmp, "session-tags");
await mkdir(PROJ, { recursive: true });
await mkdir(TAGS, { recursive: true });

const SID = (n) => `0192aaaa-bbbb-7ccc-8ddd-${String(n).padStart(12, "0")}`;
const FILE = {};
for (let i = 1; i <= 5; i++) {
  FILE[i] = path.join(PROJ, `2026-01-01T00-00-0${i}Z_${SID(i)}.jsonl`);
  await writeFile(FILE[i], sessionJsonl(SID(i), projCwd(), `第 ${i} 个会话：实现删除任务卡`), "utf8");
}
function projCwd() { return path.join(tmp, "work"); }

const child = spawn(process.execPath, [path.join(ROOT, "viewer.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    PI_SESSIONS_DIR: SESSIONS,
    PI_GRAPH_DIR: GRAPHS,
    PI_AGENT_DIR: tmp,
    PI_TRASH_DIR: TRASH,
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

const trashed = async () => {
  try { return (await readdir(TRASH)).filter((f) => f.endsWith(".jsonl")); } catch { return []; }
};
const sessionExists = (i) => existsSync(FILE[i]);

try {
  ok(await waitServer(), "隔离实例已启动");
  if (fails) throw new Error("服务没起来：" + log.slice(0, 400));

  // ---- 建图 1：s1 → 子节点 b(s2) → 子节点 c(s3) ----
  const g1 = (await api("/api/graph?file=" + encodeURIComponent(FILE[1]))).json;
  ok(!!g1?.id, "图 1 已创建");
  const addB = await api("/api/graph/node", { graphId: g1.id, action: "add", parentNodeId: "hub", file: FILE[2] });
  const nodeB = addB.json.nodeId;
  ok(!!nodeB, "已挂载 s2 为方块 b");
  const addC = await api("/api/graph/node", { graphId: g1.id, action: "add", parentNodeId: nodeB, file: FILE[3] });
  const nodeC = addC.json.nodeId;
  ok(!!nodeC, "已挂载 s3 为 b 的子方块 c");

  // ---- 1. 删任务卡 b：b 的会话进回收站，c 改挂到 hub ----
  const del = await api("/api/graph/node", { graphId: g1.id, action: "delete", nodeId: nodeB });
  ok(del.status === 200 && del.json.trashed === 1, "删任务卡返回 trashed=1");
  ok(!del.json.nodes?.[nodeB], "方块 b 已从图里消失");
  ok(!sessionExists(2), "b 的 pi 会话已从 sessions 目录消失");
  ok((await trashed()).some((f) => f.includes(SID(2))), "b 的 pi 会话已在回收站");
  ok(sessionExists(3), "c 的会话没被误删");
  ok(!!del.json.nodes?.[nodeC], "子方块 c 保留在图里");
  ok((del.json.edges || []).some((e) => e.from === "hub" && e.to === nodeC), "c 改挂到 hub 下");

  // ---- 2. 删会话组（trash:true）：图 + 任务卡文件 + 组内全部会话 ----
  const g2 = (await api("/api/graph?file=" + encodeURIComponent(FILE[4]))).json;
  ok(!!g2?.id, "图 2 已创建（s4）");
  await mkdir(path.join(GRAPHS, "briefs", g2.id), { recursive: true });
  await writeFile(path.join(GRAPHS, "briefs", g2.id, "node-x.md"), "# 任务卡\n", "utf8");
  const dt = await api("/api/graph/delete", { id: g2.id, trash: true });
  ok(dt.status === 200 && dt.json.trashed === 1, "删组返回 trashed=1");
  ok(!sessionExists(4), "组内会话 s4 已移出 sessions");
  ok((await trashed()).some((f) => f.includes(SID(4))), "组内会话 s4 已在回收站");
  ok(!existsSync(path.join(GRAPHS, "briefs", g2.id)), "任务卡文件随图一起清掉");
  const list1 = (await api("/api/graph/list")).json.graphs || [];
  ok(!list1.some((g) => g.id === g2.id), "图 2 已从下拉列表消失");

  // ---- 3. 删图但保留会话（trash 省略）----
  const g3 = (await api("/api/graph?file=" + encodeURIComponent(FILE[5]))).json;
  const dk = await api("/api/graph/delete", { id: g3.id });
  ok(dk.status === 200 && dk.json.trashed === 0, "只删图记录时 trashed=0");
  ok(sessionExists(5), "会话文件原地保留（旧行为不回退）");
  const idx = JSON.parse(await readFile(path.join(GRAPHS, "index.json"), "utf8").catch(() => '{"children":{}}'));
  ok(!idx.children?.[SID(2)] && !idx.children?.[SID(4)] && !idx.children?.[SID(5)], "子会话索引已清理");
} catch (err) {
  ok(false, "异常：" + (err?.message || err));
} finally {
  child.kill();
  await sleep(200);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

console.log(fails ? `\n${fails} 项未通过` : "\n全部通过");
process.exit(fails ? 1 : 0);
