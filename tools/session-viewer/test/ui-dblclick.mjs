/**
 * UI 回归：逻辑视图「双击方块 → POST /api/open」是否真的触发。
 *
 * 为什么不用普通单测：这个缺陷只在真浏览器的指针/捕获语义下复现
 * （setPointerCapture 会把 click/dblclick 重定向到 canvas，原生 dblclick 丢失）。
 *
 * 用法：
 *   node test/ui-dblclick.mjs [port] [graphId] [dbl|drag|hub|nodup]
 *   默认 port=7788、graphId=空（用当前图）、模式=dbl
 *   nodup：服务端回 alreadyOpen:true 时，只提示“已把窗口调到最前”，不再当成新开一个
 *
 * 依赖：Windows 上的 Edge（或改 EDGE 常量指向 Chrome）；不需要装任何 npm 包。
 * 输出：RESULT 一行 JSON，含 calls（被拦截的 /api/open 调用）、ev（事件落点）、toasts。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const PORT = Number(process.argv[2] || 7788);
const GRAPH = process.argv[3] || "";
const MODE = process.argv[4] || "dbl";
const DBG = Number(process.env.PI_CDP_PORT || 9333);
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

const proc = spawn(EDGE, [
  "--headless=new",
  `--remote-debugging-port=${DBG}`,
  `--user-data-dir=${process.env.TEMP || "."}\\pi-ui-test-${Date.now()}`,
  "--window-size=1400,900",
  "--no-first-run",
  "about:blank",
], { stdio: "ignore" });

let ws;
let id = 0;
const pending = new Map();
let failed = true;
try {
  let list;
  for (let i = 0; i < 40; i++) {
    try { list = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json(); if (list?.length) break; } catch {}
    await sleep(250);
  }
  const page = (list || []).find((t) => t.type === "page");
  if (!page) throw new Error("没有可用的页面 target");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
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
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/graph` + (GRAPH ? `#g=${encodeURIComponent(GRAPH)}` : "") });
  await sleep(1500);

  // 拦截 /api/open：不能真的去开终端；/api/focus：只把已开着的 pi 窗口暴露出来（不拉新 pi）
  await evalJs(`
    window.__calls = [];
    window.__show = [];
    window.__ev = [];
    const of = window.fetch;
    window.fetch = (u, o) => {
      const s = String(u);
      if (s.includes("/api/focus")) {
        window.__show.push({ url: s, body: JSON.parse((o && o.body) || "{}") });
        return Promise.resolve(new Response(JSON.stringify({ ok: true, running: true, focused: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (s.includes("/api/open") || s.includes("/api/graph/spawn")) {
        window.__calls.push({ url: s, body: JSON.parse((o && o.body) || "{}") });
        const reply = ${JSON.stringify(MODE)} === "nodup" ? { ok: true, alreadyOpen: true, focused: true } : { ok: true };
        return Promise.resolve(new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      return of(u, o);
    };
    for (const n of ["pointerdown", "pointerup", "click", "dblclick"]) {
      document.addEventListener(n, (e) => {
        const t = e.target;
        window.__ev.push(n + " -> " + (t.id || t.className || t.tagName) + " detail=" + e.detail);
      }, true);
    }
    "ok"
  `);

  const selector = MODE === "hub" ? ".node.hub" : ".node:not(.hub)";
  let rect = null;
  for (let i = 0; i < 40; i++) {
    rect = await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), id: el.dataset.id };
    })()`);
    if (rect) break;
    await sleep(250);
  }
  if (!rect) throw new Error("页面上没有节点（图还没加载出来？）");

  const click = async (count) => {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: count });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: count });
  };
  if (MODE === "drag") {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x + 30, y: rect.y + 15, button: "left", buttons: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x + 30, y: rect.y + 15, button: "left", buttons: 0, clickCount: 1 });
    await sleep(200);
  }
  await click(1);
  await sleep(60);
  await click(2);
  await sleep(600);

  const out = JSON.parse(await evalJs(`JSON.stringify({
    calls: window.__calls,
    show: window.__show,
    ev: window.__ev,
    toasts: [...document.querySelectorAll("#toast")].map((e) => e.textContent),
  })`));
  // 拖拽模式下：拖完那一组双击仍然应只触发 1 次
  const norm = out.calls.length === 1 && !!(out.calls[0]?.body?.file || out.calls[0]?.body?.sessionId);
  const toastText = (out.toasts || []).join(" | ");
  // nodup 模式：服务端说“已经开着”，页面只能提示“调到最前”，不能还说“已在终端打开 pi”
  const ok = MODE === "nodup"
    ? norm && /已经开着|调到最前/.test(toastText) && !/已在终端打开 pi/.test(toastText)
    : out.calls.length === 0 && out.show.length === 1 && !!(out.show[0]?.body?.file || out.show[0]?.body?.sessionId);
  console.log("RESULT", JSON.stringify(out));
  console.log(ok
    ? (MODE === "nodup"
      ? "✅ 已经开着的会话：只把窗口调到最前，没有重复打开"
      : `✅ 双击${MODE === "hub" ? "根节点" : ""}方块只暴露已有 pi 窗口（0 次 /api/open）`)
    : (MODE === "nodup" ? "❌ alreadyOpen 时页面提示不对（或没有只发一次请求）" : "❌ 双击没有走 /api/focus（或仍拉了 pi）"));
  failed = !ok;
} catch (err) {
  console.error("ERR", err.message);
} finally {
  try { ws?.close(); } catch {}
  try { proc.kill(); } catch {}
  await sleep(200);
  process.exit(failed ? 1 : 0);
}
