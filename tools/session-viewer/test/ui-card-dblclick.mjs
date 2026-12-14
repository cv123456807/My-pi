/**
 * UI 回归：历史列表卡片 = 逻辑视图根节点，双击卡片只开「对应根节点」的逻辑视图。
 *
 * 断言（真浏览器 + 真指针事件，不用原生 dblclick）：
 *   1) 首张卡片的标题/标签取自 /api/sessions 里的 graph 根节点字段；
 *   2) 双击卡片 → 只发 /api/graph/show 或 window.open 到 /graph#s=<rootFile>；
 *   3) 全程 0 次 /api/open（不再直接打开卡片自己的 pi 会话）。
 *
 * 用法：node test/ui-card-dblclick.mjs [port]
 * 依赖：Windows 上的 Edge（或 Chrome），不需要 npm 包。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const PORT = Number(process.argv[2] || 7788);
const DBG = Number(process.env.PI_CDP_PORT || 9334);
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
  `--user-data-dir=${process.env.TEMP || "."}\\pi-ui-card-${Date.now()}`,
  "--window-size=1400,900",
  "--no-first-run",
  "about:blank",
], { stdio: "ignore" });

let ws;
let id = 0;
const pending = new Map();
const createdTargets = [];   // 双击若退化成 window.open，也会在这里出现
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
    else if (msg.method === "Target.targetCreated" && msg.params?.targetInfo?.type === "page") {
      createdTargets.push(msg.params.targetInfo.url);
    }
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

  // 期望值：直接问服务端，取第一张卡片所属图的根节点
  const sessions = await (await fetch(`http://127.0.0.1:${PORT}/api/sessions`)).json();
  const first = sessions.find((s) => !s.child) || sessions[0];
  if (!first) throw new Error("没有会话数据");
  const rootMode = !!(first.graph && first.graph.mode === "root");
  const expectTarget = first.graph ? first.graph.graphId : first.file;
  const legacyTarget = rootMode ? null : ((first.graph && first.graph.rootFile) || first.file);
  const expectTitle = ((first.graph && first.graph.title) || first.name || first.title || "").trim();

  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/?win=1` });
  await sleep(1800);

  // 拦截：不能真的开终端；记录 show 与 open。
  // 注意：不能覆盖 window.open —— 页面把 open() 定义成全局函数，覆盖 window.open 会连页面的
  // open() 一起换掉（踩过的坑），所以“有没有弹新窗口”改用 CDP 的 targetCreated 事件统计。
  await send("Target.setDiscoverTargets", { discover: true });
  await evalJs(`
    window.__show = [];
    window.__open = [];
    const of = window.fetch;
    window.fetch = (u, o) => {
      const s = String(u);
      const body = (o && o.body) ? JSON.parse(o.body) : null;
      if (s.includes("/api/open")) {
        window.__open.push({ url: s, body });
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (s.includes("/api/graph/show")) window.__show.push(body);
      return of(u, o);
    };
    "ok"
  `);

  let rect = null;
  for (let i = 0; i < 40; i++) {
    rect = await evalJs(`(() => {
      const el = document.querySelector('#list .item');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 3), file: el.dataset.f,
               title: (el.querySelector('.t .txt')||{}).textContent || "",
               tags: [...el.querySelectorAll('.tag')].map(t => t.textContent),
               gdot: (el.querySelector('.gdot')||{}).textContent || "" };
    })()`);
    if (rect) break;
    await sleep(250);
  }
  if (!rect) throw new Error("列表没有渲染出卡片");

  const click = async (count) => {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: count });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: count });
  };
  await click(1);
  await sleep(300);   // 人正常双击间隔（>240ms）：旧的 240ms 判定窗口会把它当成两次单击
  await click(2);
  await sleep(700);

  const out = JSON.parse(await evalJs(`JSON.stringify({ show: window.__show, open: window.__open })`));
  // 冷启动（逻辑视图还没开过）时走 window.open，新 target 在 targetCreated 里 url 还是空的：
  // 再问一次 /json/list 要真实地址，否则“双击真开出了图”会被判成没开。
  let openUrl = createdTargets.find((u) => u.includes("/graph")) || "";
  for (let i = 0; i < 20 && !openUrl; i++) {
    const ls = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json();
    openUrl = (ls || []).map((t) => t.url).find((u) => u && u.includes("/graph")) || "";
    if (!openUrl) await sleep(200);
  }
  const shownTarget = out.show[0]?.id
    || out.show[0]?.file
    || decodeURIComponent(openUrl.split("#g=")[1] || openUrl.split("#s=")[1] || "");
  const checks = {
    cardTitleIsRoot: !!first.graph && (rect.title === expectTitle || (rootMode && rect.title === "根节点（未命名）")),
    cardHasRootDot: !!first.graph && (rootMode ? rect.gdot.startsWith("根") : rect.gdot.startsWith("Σ")),
    openedRootGraph: shownTarget === expectTarget || (!!legacyTarget && shownTarget === legacyTarget),
    noPiLaunch: out.open.length === 0,
  };
  const ok = Object.values(checks).every(Boolean);
  console.log("RESULT", JSON.stringify({ card: rect, expectTarget, expectTitle, rootMode, out, openUrl, checks }));
  console.log(ok ? "✅ 卡片=根节点，双击只开根节点逻辑视图，没有拉 pi" : "❌ 卡片/双击行为不符");
  failed = !ok;
} catch (err) {
  console.error("ERR", err.message);
} finally {
  try { ws?.close(); } catch {}
  try { proc.kill(); } catch {}
  await sleep(200);
  process.exit(failed ? 1 : 0);
}
