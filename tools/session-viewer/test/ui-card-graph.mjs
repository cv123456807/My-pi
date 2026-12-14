/**
 * UI 端到端回归：双击历史卡片 → 已开着的逻辑视图窗口真的切到「对应的那张图」。
 *
 * 与 ui-card-dblclick.mjs 的区别（那个只拦截请求，判定“发了什么”）：
 *   - 同时开两个真实页面：历史页 /?win=1 + 逻辑视图页 /graph（真的连 /api/graph/events）；
 *   - 用真实指针事件，两次点击之间给 350ms（人正常双击的间隔，>240ms）；
 *   - 双击后去逻辑视图页里读 state.graph.id，必须是卡片的 graph.graphId；
 *   - 全程不允许调用 /api/open（双击不再拉 pi 会话）。
 *
 * 用法：
 *   node test/ui-card-graph.mjs [port] [gapMs] [mode]
 *     mode: child 只测单子节点卡片；root 只测根节点卡片；all 全测（默认）
 *
 * 依赖：Windows 上的 Edge（或 Chrome），不需要 npm 包。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const PORT = Number(process.argv[2] || 7788);
const GAP = Number(process.argv[3] || 350);
const MODE = process.argv[4] || "all";
const DBG = Number(process.env.PI_CDP_PORT || 9335);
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

let id = 0;

/** 连一个 CDP target，返回 {send, evalJs, onEvent, close} */
async function attach(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => { ws.onopen = r; });
  const pending = new Map();
  const listeners = [];
  const onEvent = (fn) => listeners.push(fn);
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method) for (const fn of listeners) fn(msg);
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
  return { send, evalJs, onEvent, close: () => { try { ws.close(); } catch {} } };
}

const proc = spawn(EDGE, [
  "--headless=new",
  `--remote-debugging-port=${DBG}`,
  `--user-data-dir=${process.env.TEMP || "."}\\pi-ui-cardgraph-${Date.now()}`,
  "--window-size=1400,900",
  "--no-first-run",
  "about:blank",
], { stdio: "ignore" });

let history = null, graph = null;
let failed = true;
try {
  let targets;
  for (let i = 0; i < 40; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json(); if (targets?.length) break; } catch {}
    await sleep(250);
  }
  let page = (targets || []).find((t) => t.type === "page");
  if (!page) throw new Error("没有可用的页面 target");

  // 期望值：直接问服务端
  const sessions = await (await fetch(`${BASE}/api/sessions`)).json();
  const pool = sessions.filter((s) => !s.child && s.graph && s.graph.graphId);
  const want = MODE === "all" ? ["child", "root"] : [MODE];
  const cards = [];
  for (const mode of want) {
    const hit = pool.find((s) => ((s.graph.mode === "root") ? "root" : "child") === mode);
    if (hit) cards.push(hit);
  }
  if (!cards.length) throw new Error("没有带 graph 的卡片可测");

  // 逻辑视图页先开在“另一张图”上，才能验证真的切了过去
  const otherGraph = (await (await fetch(`${BASE}/api/graph/list`)).json()).graphs
    .map((g) => g.id).find((gid) => cards.every((c) => c.graph.graphId !== gid)) || "";

  // 页面 1：历史页
  history = await attach(page.webSocketDebuggerUrl);
  await history.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  // 只拦 /api/open（双击不该拉 pi），其余走真网络。
  // 注意：不能覆盖 window.open —— 页面把 open() 定义成全局函数，覆盖 window.open 会连页面的
  // open() 一起换掉（踩过的坑），所以“有没有弹新窗口”改用 CDP 的 targetCreated 事件统计。
  const newTargets = [];
  history.onEvent((msg) => {
    if (msg.method === "Target.targetCreated" && msg.params?.targetInfo?.type === "page") {
      newTargets.push(msg.params.targetInfo.url);
    }
  });
  await history.send("Target.setDiscoverTargets", { discover: true });
  await history.send("Page.navigate", { url: `${BASE}/?win=1` });
  await sleep(1600);
  await history.evalJs(`
    window.__open = [];
    const of = window.fetch;
    window.fetch = (u, o) => {
      const s = String(u);
      if (s.includes("/api/open")) {
        window.__open.push({ url: s, body: (o && o.body) ? JSON.parse(o.body) : null });
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      return of(u, o);
    };
    "ok"
  `);

  // 页面 2：逻辑视图页（真实 SSE，不 mock）
  const created = await history.send("Target.createTarget", { url: `${BASE}/graph${otherGraph ? "#g=" + encodeURIComponent(otherGraph) : ""}` });
  const targetId = created.result?.targetId;
  let gws = null;
  for (let i = 0; i < 40 && !gws; i++) {
    const list = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json();
    const t = list.find((x) => x.id === targetId);
    if (t?.webSocketDebuggerUrl) gws = t.webSocketDebuggerUrl;
    else await sleep(200);
  }
  if (!gws) throw new Error("逻辑视图页没起来");
  graph = await attach(gws);
  newTargets.length = 0; // 自己开的逻辑视图页不算“双击弹窗”
  // 等 SSE 连上（服务端计数 > 0），否则 /api/graph/show 会 delivered=0
  let alive = 0;
  for (let i = 0; i < 40; i++) {
    alive = (await (await fetch(`${BASE}/api/graph/window`)).json()).clients || 0;
    if (alive > 0) break;
    await sleep(200);
  }

  const results = [];
  for (const card of cards) {
    const expectId = card.graph.graphId;
    const file = card.file;
    // 卡片坐标（每次重绘后重新取）
    let rect = null;
    for (let i = 0; i < 40; i++) {
      rect = await history.evalJs(`(() => {
        const el = [...document.querySelectorAll('#list .item')].find(e => e.dataset.f === ${JSON.stringify(file)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), visible: r.width > 0 && r.height > 0 };
      })()`);
      if (rect && rect.visible) break;
      await sleep(200);
    }
    if (!rect) { results.push({ file, ok: false, why: "卡片不可见（可能被折叠/置底）" }); continue; }

    const click = async (count) => {
      await history.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: count });
      await history.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: count });
    };
    await click(1);
    await sleep(GAP);
    await click(2);
    await sleep(900);

    const gstate = await graph.evalJs(`JSON.stringify({
      id: (typeof state !== 'undefined' && state.graph && state.graph.id) || null,
      hash: location.hash })`);
    const st = JSON.parse(gstate || "{}");
    const calls = JSON.parse(await history.evalJs(`JSON.stringify({ open: window.__open })`));
    results.push({
      file, mode: card.graph.mode, expectId,
      gotId: st.id, hash: st.hash,
      ok: st.id === expectId && calls.open.length === 0,
      piLaunch: calls.open.length,
      popups: newTargets.filter((u) => u.includes("/graph")),
    });
  }

  const ok = alive > 0 && results.every((r) => r.ok);
  console.log("RESULT", JSON.stringify({ gap: GAP, otherGraph, alive, results }, null, 0));
  console.log(ok ? `✅ 双击卡片 → 逻辑视图切到对应图（间隔 ${GAP}ms，未拉 pi）` : "❌ 双击没有把逻辑视图切到对应图");
  failed = !ok;
} catch (err) {
  console.error("ERR", err.message);
} finally {
  try { history?.close(); } catch {}
  try { graph?.close(); } catch {}
  try { proc.kill(); } catch {}
  await sleep(200);
  process.exit(failed ? 1 : 0);
}
