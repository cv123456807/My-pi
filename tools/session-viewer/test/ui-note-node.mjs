/**
 * UI 端到端回归：空节点 + 连接编辑（逻辑视图真页面，headless Edge + CDP）。
 *
 * 覆盖（全部走真实指针/真实接口，只把隔离实例跑在临时目录）：
 *   1. 顶栏「＋ 空节点」→ 弹窗 → 填标题、选“不连接” → 创建：方块出现、没有任何连线、角标「空」；
 *   2. 右栏「父节点」下拉 → 应用：把空节点挂到根节点下；
 *   3. 拖空节点右侧圆点到会话方块：建立「空节点 → 会话」的父 → 子关系（会话改父）；
 *   4. 子节点行的 ✕：断开这条连线（方块还在，只是独立）；
 *   5. 双击空节点：不拉 pi（0 次 /api/open），提示切到标题输入框；
 *   6. 「删除空节点」：卡片消失，且不动任何会话文件。
 *
 * 用法：node test/ui-note-node.mjs
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PI_TEST_PORT || 7796);
const DBG = Number(process.env.PI_CDP_PORT || 9341);
const BASE = `http://127.0.0.1:${PORT}`;
const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];
const EDGE = EDGE_CANDIDATES.find((p) => existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!EDGE) {
  console.error("未找到 Edge/Chrome，跳过 UI 回归");
  process.exit(0);
}

let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? "✓" : "✗"} ${msg}`); if (!cond) fails++; };

let id = 0;
async function attach(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => { ws.onopen = r; });
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id;
    pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evalJs = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result?.result?.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  return { send, evalJs, close: () => { try { ws.close(); } catch {} } };
}

async function api(pathname, body) {
  const res = await fetch(BASE + pathname, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return res.json().catch(() => ({}));
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-ui-note-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJ = path.join(SESSIONS, "proj");
await mkdir(PROJ, { recursive: true });
await mkdir(path.join(tmp, "session-tags"), { recursive: true });
const SID = `01930000-aaaa-7bbb-8ccc-000000000001`;
const FILE = path.join(PROJ, `2026-01-01T00-00-00Z_${SID}.jsonl`);
await writeFile(FILE, [
  JSON.stringify({ type: "session", id: SID, cwd: path.join(tmp, "work"), timestamp: new Date().toISOString() }),
  JSON.stringify({ type: "message", id: `${SID}-e1`, message: { role: "user", content: [{ type: "text", text: "空节点与连接编辑" }] }, timestamp: new Date().toISOString() }),
  "",
].join("\n"), "utf8");
const TRASH = path.join(tmp, "session-trash");

const child = spawn(process.execPath, [path.join(ROOT, "viewer.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env, PORT: String(PORT), PI_SESSIONS_DIR: SESSIONS,
    PI_GRAPH_DIR: path.join(tmp, "session-graph"), PI_AGENT_DIR: tmp,
    PI_TRASH_DIR: TRASH, PI_TAG_STATE_DIR: path.join(tmp, "session-tags"),
    PI_GRAPH_DRY: "1", PI_GRAPH_AUTO: "0",
  },
  stdio: "ignore", windowsHide: true,
});
const edge = spawn(EDGE, [
  "--headless=new", `--remote-debugging-port=${DBG}`,
  `--user-data-dir=${process.env.TEMP || "."}\\pi-ui-note-${Date.now()}`,
  "--window-size=1500,950", "--no-first-run", "about:blank",
], { stdio: "ignore" });

let page = null;
const state = async (expr) => JSON.parse(await page.evalJs(`JSON.stringify(${expr})`) || "null");
const edgesOf = async (gid) => (await api("/api/graph?id=" + encodeURIComponent(gid))).edges || [];

try {
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + "/api/ping")).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  ok(up, "隔离实例已启动");
  const g0 = await api("/api/graph?file=" + encodeURIComponent(FILE));
  const gid = g0.id;
  const nodeA = Object.values(g0.nodes || {}).find((n) => n.kind === "session")?.id;
  ok(!!gid && !!nodeA, "图与会话方块已就绪");

  let targets = [];
  for (let i = 0; i < 60; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json(); if (targets?.some((t) => t.type === "page")) break; } catch {}
    await sleep(250);
  }
  const t = (targets || []).find((x) => x.type === "page");
  if (!t) throw new Error("没有可用的页面 target");
  page = await attach(t.webSocketDebuggerUrl);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
  await page.send("Page.navigate", { url: `${BASE}/graph#g=${encodeURIComponent(gid)}` });
  await sleep(1800);
  await page.evalJs("window.confirm = () => true; window.__open = 0; window.__toasts = []; const _ot = window.toast; window.toast = (m) => { window.__toasts.push(String(m)); return _ot(m); }; const of = window.fetch; window.fetch = (u, o) => { if (String(u).includes('/api/open')) { window.__open++; return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })); } return of(u, o); }; 'ok'");

  // ---- 1. 顶栏「＋ 空节点」→ 弹窗 → 不连接创建 ----
  const hasBtn = await page.evalJs("!!document.querySelector('#btnNote')");
  ok(hasBtn, "顶栏有「＋ 空节点」按钮");
  await page.evalJs("document.querySelector('#btnNote').click(); 'ok'");
  await sleep(300);
  const modal = await state(`{
    open: !document.querySelector('#noteModal').hidden,
    opts: [...document.querySelectorAll('#nmparent option')].map(o => o.value),
  }`);
  ok(modal.open, "空节点弹窗打开");
  ok(modal.opts.includes("") && modal.opts.includes("hub"), "父节点下拉含「不连接」与根节点");
  await page.evalJs(`
    document.querySelector('#nmtitle').value = '修改指令';
    document.querySelector('#nmbrief').value = '把两个方块挂到我下面';
    document.querySelector('#nmtags').value = '';
    document.querySelector('#nmparent').value = '';
    document.querySelector('#nmgo').click(); 'ok'
  `);
  await sleep(1200);
  const created = await state(`{
    sel: state.sel,
    kind: state.graph.nodes[state.sel] && state.graph.nodes[state.sel].kind,
    title: state.graph.nodes[state.sel] && state.graph.nodes[state.sel].title,
    edges: state.graph.edges.filter(e => e.to === state.sel || e.from === state.sel).length,
    badge: (document.querySelector('.node.note .nbadge') || {}).textContent,
  }`);
  const noteId = created.sel;
  ok(created.kind === "note", "创建出来的节点 kind=note");
  ok(created.title === "修改指令", "标题按输入生效");
  ok(created.edges === 0, "独立空节点：没有任何连线");
  ok(created.badge === "空", `方块角标显示「空」（实际 ${created.badge}）`);

  // ---- 2. 右栏父节点下拉 → 挂到根节点 ----
  await page.evalJs("document.querySelector('#parentSel').value = 'hub'; document.querySelector('[data-act=\"saveParent\"]').click(); 'ok'");
  await sleep(900);
  let es = await edgesOf(gid);
  ok(es.some((e) => e.from === "hub" && e.to === noteId), "应用父节点：hub → 空节点 已建立");

  // ---- 3. 拖圆点到会话方块 = 会话改挂到空节点下 ----
  const rects = await state(`(() => {
    const o = document.querySelector('.node[data-id="${noteId}"] .out').getBoundingClientRect();
    const n = document.querySelector('.node[data-id="${nodeA}"]').getBoundingClientRect();
    return { ox: Math.round(o.left + o.width / 2), oy: Math.round(o.top + o.height / 2),
             nx: Math.round(n.left + n.width / 2), ny: Math.round(n.top + n.height / 2) };
  })()`);
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rects.ox, y: rects.oy, button: "left", buttons: 1, clickCount: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rects.ox + 20, y: rects.oy, button: "left", buttons: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rects.nx, y: rects.ny, button: "left", buttons: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rects.nx, y: rects.ny, button: "left", buttons: 0, clickCount: 1 });
  await sleep(1200);
  es = await edgesOf(gid);
  ok(es.some((e) => e.from === noteId && e.to === nodeA), "拖圆点：空节点 → 会话方块 建立成功（会话改父）");
  ok(!es.some((e) => e.from === "hub" && e.to === nodeA), "会话方块原来的父边已被替换（一个子只有一个父）");

  // ---- 4. 子节点行尾 ✕ 断开 ----
  await page.evalJs(`select(${JSON.stringify(noteId)}); 'ok'`);
  await sleep(400);
  const hasUnlink = await page.evalJs(`!!document.querySelector('[data-unlink-child="${nodeA}"]')`);
  ok(hasUnlink, "空节点详情里子节点行有 ✕");
  await page.evalJs(`document.querySelector('[data-unlink-child="${nodeA}"]').click(); 'ok'`);
  await sleep(900);
  es = await edgesOf(gid);
  ok(!es.some((e) => e.from === noteId && e.to === nodeA), "✕ 断开后连线消失");
  ok(!!(await api("/api/graph?id=" + encodeURIComponent(gid))).nodes[nodeA], "方块本身还在（只是独立了）");

  // ---- 5. 双击空节点：不拉 pi ----
  const noteRect = await state(`(() => {
    const r = document.querySelector('.node[data-id="${noteId}"]').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 20) };
  })()`);
  const click = async (count) => {
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: noteRect.x, y: noteRect.y, button: "left", buttons: 1, clickCount: count });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: noteRect.x, y: noteRect.y, button: "left", buttons: 0, clickCount: count });
  };
  await click(1);
  await sleep(60);
  await click(2);
  for (let i = 0; i < 40; i++) { if ((await page.evalJs("state.opening")) === 0) break; await sleep(250); }
  await sleep(300);
  const dbl = await state(`{ open: window.__open, toast: document.querySelector('#toast').textContent, toasts: window.__toasts.slice(-4) }`);
  ok(dbl.open === 0, `双击空节点不走 /api/open（调用 ${dbl.open} 次）`);
  const upg = await api("/api/graph?id=" + encodeURIComponent(gid));
  ok(upg.nodes[noteId]?.kind === "note", `双击后仍是空节点（kind=${upg.nodes[noteId]?.kind}），和根节点同一套而不换类型`);
  ok(!!upg.nodes[noteId]?.sessionId, "节点有了自己的 session-id");
  ok(/自己的 pi 会话/.test(dbl.toast || ""), `toast 说明已建会话：${dbl.toast} · 历史=${JSON.stringify(dbl.toasts)}`);

  // ---- 6. 删除空节点：不动会话文件 ----
  await page.evalJs("document.querySelector('[data-act=\"deleteNode\"]').click(); 'ok'");
  await sleep(900);
  const gone = await api("/api/graph?id=" + encodeURIComponent(gid));
  ok(!gone.nodes[noteId], "空节点已从图里删除");
  ok(existsSync(FILE), "会话文件还在（空节点没有会话可动）");
  ok((await readdir(TRASH).catch(() => [])).length === 0, "回收站里没有任何文件");
} catch (err) {
  ok(false, "异常：" + (err?.message || err));
} finally {
  try { page?.close(); } catch {}
  child.kill(); edge.kill();
  await sleep(300);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

console.log(fails ? `\n${fails} 项未通过` : "\n全部通过");
process.exit(fails ? 1 : 0);
