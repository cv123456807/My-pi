/**
 * UI 端到端回归：逻辑视图的两个删除入口
 *   1. 顶栏项目图下拉框里，每个根节点（会话组）后面的 ✕ → 删组 + 组内会话进回收站
 *   2. 右侧详情面板「删除任务卡」→ 方块消失 + 它的 pi 会话进回收站
 *
 * 隔离实例（临时 sessions/graph/trash 目录 + PI_GRAPH_DRY），不碰真实数据。
 * 用法：node test/ui-graph-delete.mjs
 * 依赖：Windows 上的 Edge（或 Chrome），不需要 npm 包。
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PI_TEST_PORT || 7792);
const DBG = Number(process.env.PI_CDP_PORT || 9337);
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

const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-ui-del-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJ = path.join(SESSIONS, "proj");
const TRASH = path.join(tmp, "session-trash");
const GRAPHS = path.join(tmp, "session-graph");
const TAGS = path.join(tmp, "session-tags");
await mkdir(PROJ, { recursive: true });
await mkdir(TAGS, { recursive: true });

const SID = (n) => `0192bbbb-cccc-7ddd-8eee-${String(n).padStart(12, "0")}`;
const FILE = {};
for (const i of [1, 2]) {
  FILE[i] = path.join(PROJ, `2026-01-01T00-00-0${i}Z_${SID(i)}.jsonl`);
  await writeFile(FILE[i], [
    JSON.stringify({ type: "session", id: SID(i), cwd: path.join(tmp, "work"), timestamp: new Date().toISOString() }),
    JSON.stringify({ type: "message", id: `${SID(i)}-e1`, message: { role: "user", content: [{ type: "text", text: `A 组会话 ${i}：删除入口回归` }] }, timestamp: new Date().toISOString() }),
    "",
  ].join("\n"), "utf8");
}

const child = spawn(process.execPath, [path.join(ROOT, "viewer.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env, PORT: String(PORT), PI_SESSIONS_DIR: SESSIONS, PI_GRAPH_DIR: GRAPHS,
    PI_AGENT_DIR: tmp, PI_TRASH_DIR: TRASH, PI_TAG_STATE_DIR: TAGS, PI_GRAPH_DRY: "1", PI_GRAPH_AUTO: "0",
  },
  stdio: "ignore", windowsHide: true,
});
const edge = spawn(EDGE, [
  "--headless=new", `--remote-debugging-port=${DBG}`,
  `--user-data-dir=${process.env.TEMP || "."}\\pi-ui-del-${Date.now()}`,
  "--window-size=1400,900", "--no-first-run", "about:blank",
], { stdio: "ignore" });

let page = null;
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + "/api/ping")).ok) break; } catch {}
    await sleep(150);
  }
  // 两张图：A（会话 1）/ B（会话 2）
  const A = await api("/api/graph?file=" + encodeURIComponent(FILE[1]));
  const B = await api("/api/graph?file=" + encodeURIComponent(FILE[2]));
  ok(!!A.id && !!B.id, "两张图已就绪");

  let targets = [];
  for (let i = 0; i < 60; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json(); if (targets?.some((t) => t.type === "page")) break; } catch {}
    await sleep(250);
  }
  const t = (targets || []).find((x) => x.type === "page");
  if (!t) throw new Error("没有可用的页面 target");
  page = await attach(t.webSocketDebuggerUrl);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.send("Page.navigate", { url: `${BASE}/graph#g=${encodeURIComponent(A.id)}` });
  await sleep(1800);
  // confirm 一律放行（CDP 里真弹 confirm 会阻塞 JS）
  await page.evalJs("window.confirm = () => true; window.__reload = 0; 'ok'");

  // ---- 1. 下拉框：每个会话组都能删 ----
  const label = await page.evalJs("document.querySelector('#gselName').textContent");
  ok(/·/.test(label || ""), `下拉框显示当前根节点：${label}`);
  await page.evalJs("document.querySelector('#gselBtn').click(); 'ok'");
  await sleep(400);
  const menu = JSON.parse(await page.evalJs(`JSON.stringify({
    open: !document.querySelector('#gselMenu').hidden,
    rows: document.querySelectorAll('#gselMenu .row').length,
    dels: [...document.querySelectorAll('#gselMenu [data-del-graph]')].map(b => b.dataset.delGraph),
    hit: (() => {   // 顶栏曾因 overflow:hidden 把下拉框裁掉：用命中测试真的看得见
      const r = document.querySelector('#gselMenu .row .nm')?.getBoundingClientRect();
      if (!r) return 'no-row';
      return !!document.elementFromPoint(Math.round(r.left + 4), Math.round(r.top + r.height / 2))?.closest('#gselMenu');
    })(),
  })`));
  ok(menu.open, "点顶栏按钮打开项目图下拉框");
  ok(menu.hit === true, "下拉框真的可见（没有被顶栏裁掉）");
  ok(menu.rows === 2, `下拉框列出 2 个根节点（实际 ${menu.rows}）`);
  ok(menu.dels.includes(B.id), "每个会话组都有 ✕ 删除按钮");

  await page.evalJs(`document.querySelector('[data-del-graph="${B.id}"]').click(); 'ok'`);
  await sleep(900);
  const afterB = JSON.parse(await page.evalJs(`JSON.stringify({
    closed: document.querySelector('#gselMenu').hidden,
    gid: state.graph && state.graph.id,
    toast: document.querySelector('#toast').textContent,
  })`));
  const listAfter = (await api("/api/graph/list")).graphs || [];
  const trashFiles = (await readdir(TRASH).catch(() => [])).filter((f) => f.endsWith(".jsonl"));
  ok(!listAfter.some((g) => g.id === B.id), "会话组 B 的图记录已删除");
  ok(trashFiles.some((f) => f.includes(SID(2))), "组 B 的 pi 会话已移入回收站");
  ok(existsSync(FILE[1]), "组 A 的会话没被误删");
  ok(afterB.closed && afterB.gid === A.id, "删除非当前组后仍停在原图");
  ok(/回收站/.test(afterB.toast || ""), `toast 提示回收站：${afterB.toast}`);

  // ---- 2. 删除当前组后自动切到剩下的图 ----
  await page.evalJs("document.querySelector('#gselBtn').click(); 'ok'");
  await sleep(300);
  await page.evalJs(`document.querySelector('[data-del-graph="${B.id}"]')?.click(); 'ok'`); // B 已没了，不应炸
  await page.evalJs(`document.querySelector('[data-del-graph="${A.id}"]').click(); 'ok'`);
  await sleep(1200);
  const afterA = JSON.parse(await page.evalJs(`JSON.stringify({
    gid: state.graph && state.graph.id,
    empty: !document.querySelector('#empty').hidden,
    side: document.querySelector('#side').textContent.slice(0, 40),
  })`));
  ok(afterA.gid === null && afterA.empty, "删掉最后一个组后显示“还没有逻辑视图”空态");
  ok(/还没有逻辑视图/.test(afterA.side || ""), "右栏同步清空");

  // ---- 3. 重新建图，测试「删除任务卡」按钮 ----
  const FILE3 = path.join(PROJ, `2026-01-01T00-00-03Z_${SID(3)}.jsonl`);
  await writeFile(FILE3, [
    JSON.stringify({ type: "session", id: SID(3), cwd: path.join(tmp, "work"), timestamp: new Date().toISOString() }),
    JSON.stringify({ type: "message", id: `${SID(3)}-e1`, message: { role: "user", content: [{ type: "text", text: "第三个会话：删任务卡" }] }, timestamp: new Date().toISOString() }),
    "",
  ].join("\n"), "utf8");
  await sleep(150);
  const A2 = await api("/api/graph?file=" + encodeURIComponent(FILE3));
  await page.evalJs(`location.hash = "g=${A2.id}"; location.reload(); 'ok'`);
  await sleep(1800);
  await page.evalJs("window.confirm = () => true; 'ok'");
  const nodeId = Object.values(A2.nodes || {}).find((n) => n.kind === "session")?.id;
  ok(!!nodeId, "新图里有会话方块");
  const rect = JSON.parse(await page.evalJs(`(() => {
    const el = document.querySelector('.node[data-id="${nodeId}"]');
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 14) });
  })()`));
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(500);
  const hasBtn = await page.evalJs(`!!document.querySelector('#side [data-act="deleteNode"]')`);
  ok(hasBtn, "右侧详情面板有「删除任务卡」按钮");
  await page.evalJs(`document.querySelector('#side [data-act="deleteNode"]').click(); 'ok'`);
  await sleep(1200);
  const afterNode = JSON.parse(await page.evalJs(`JSON.stringify({
    nodes: Object.keys(state.graph ? state.graph.nodes : {}).length,
    toast: document.querySelector('#toast').textContent,
  })`));
  const trash2 = (await readdir(TRASH).catch(() => [])).filter((f) => f.endsWith(".jsonl"));
  ok(afterNode.nodes === 1, `方块已从图里移除（剩 ${afterNode.nodes} 个 = 根节点）`);
  ok(trash2.some((f) => f.includes(SID(3))), "被删任务卡的 pi 会话已移入回收站");
  ok(/回收站/.test(afterNode.toast || ""), `toast 提示回收站：${afterNode.toast}`);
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
