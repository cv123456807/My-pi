/**
 * UI 回归：历史列表 → 根节点卡片 →「历史会话」子节点行
 *
 * 用户口径：
 *   - 子节点行**双击**才在右侧文本框里打开它的历史对话（复用左侧卡片的 open() 渲染），不是弹 pi；
 *   - 子节点行右下角有和左侧卡片一样的 ⋮（同一个 openMenu：逻辑视图 / 标签日志 / 更新标签）；
 *   - 返回键回到「选中的卡片的默认展示面」= 上一级（根节点概览），
 *     点别的卡片是直接替换内容页，不会把上一张看过的卡压进返回栈。
 *
 * 用法：node test/ui-root-child-row.mjs [port]
 * 依赖：Windows 上的 Edge（或 Chrome），不需要 npm 包。需要一个正在跑的 viewer（默认 7788）。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const PORT = Number(process.argv[2] || 7788);
const BASE = `http://127.0.0.1:${PORT}`;
const DBG = Number(process.env.PI_CDP_PORT || 9336);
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

const proc = spawn(EDGE, [
  "--headless=new",
  `--remote-debugging-port=${DBG}`,
  `--user-data-dir=${process.env.TEMP || "."}\\pi-ui-rootrow-${Date.now()}`,
  "--window-size=1400,900",
  "--no-first-run",
  "about:blank",
], { stdio: "ignore" });

let ws;
let id = 0;
const pending = new Map();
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
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result?.result?.value;
  };
  const clickAt = async (x, y, clickCount = 1) => {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount });
  };
  const rectOf = async (sel) => {
    for (let i = 0; i < 40; i++) {
      const r = await evalJs(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return null;
        const b = el.getBoundingClientRect();
        if (!b.width || !b.height) return null;
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2),
                 left: Math.round(b.left), top: Math.round(b.top),
                 right: Math.round(b.right), bottom: Math.round(b.bottom) };
      })()`);
      if (r) return r;
      await sleep(250);
    }
    return null;
  };

  // 期望：用服务端数据挑一张「根节点卡片」（有 ≥2 个根子节点）
  const sessions = await (await fetch(`${BASE}/api/sessions`)).json();
  const card = sessions.find((s) => !s.child && s.graph && s.graph.mode === "root" && (s.graph.children || []).some((c) => c.file));
  if (!card) throw new Error("没有可测的根节点卡片（先跑出多子节点的逻辑视图）");
  const cardTitle = (card.graph.title || "").trim();

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${BASE}/?win=1` });
  await sleep(2000);

  // 点中含这张卡的左侧卡片（列表顺序 ≠ /api/sessions 顺序，按 data-f 找）
  const cardRect = await rectOf(`#list .item[data-f=${JSON.stringify(card.file)}]`);
  ok(!!cardRect, `左侧找到根节点卡片：${cardTitle}`);
  if (!cardRect) throw new Error("没找到卡片");
  await clickAt(cardRect.x, Math.round(cardRect.top + (cardRect.bottom - cardRect.top) / 3));
  await sleep(900);

  let st = JSON.parse(await evalJs(`JSON.stringify({
    rows: document.querySelectorAll('#view .rootrow').length,
    rowsWithFile: document.querySelectorAll('#view .rootrow[data-open-file]').length,
    mores: document.querySelectorAll('#view .rootrow .more').length,
    backDisabled: document.querySelector('#back').disabled,
    ttl: document.querySelector('#ttl').textContent,
    hasRootlist: !!document.querySelector('#view .rootlist'),
  })`));
  ok(st.hasRootlist && st.rows > 0, `根节点概览渲染出 ${st.rows} 个历史会话行`);
  ok(st.mores === st.rowsWithFile, `每个有会话文件的子节点行右下角都有 ⋮（${st.mores}/${st.rowsWithFile}）`);
  ok(st.backDisabled, "卡片默认展示面上返回键禁用（没有上一级）");

  // 单击：只选中，不换页
  const rowRect = await rectOf("#view .rootrow:not(.disabled)");
  ok(!!rowRect, "找到可点的子节点行");
  await clickAt(rowRect.x, rowRect.y);
  await sleep(400);
  st = JSON.parse(await evalJs(`JSON.stringify({
    hasRootlist: !!document.querySelector('#view .rootlist'),
    sel: document.querySelectorAll('#view .rootrow.sel').length,
    backDisabled: document.querySelector('#back').disabled,
  })`));
  ok(st.hasRootlist && st.backDisabled, "单击子节点行不换页（仍在卡片默认展示面）");
  ok(st.sel === 1, "单击子节点行把它标记为选中");

  // 双击：在右侧打开历史对话（复用左侧卡片 open()）
  const rowY = Number(await evalJs(`(() => {
    const el = document.querySelector('#view .rootrow:not(.disabled)');
    const b = el.getBoundingClientRect(); return Math.round(b.top + b.height / 2);
  })()`));
  await clickAt(rowRect.x, rowY, 1);
  await sleep(90);
  await clickAt(rowRect.x, rowY, 2);
  await sleep(1200);
  st = JSON.parse(await evalJs(`JSON.stringify({
    turns: document.querySelectorAll('#view .turn .u').length,
    piBlocks: document.querySelectorAll('#view .turn .a').length,
    textLen: (document.querySelector('#view').textContent || '').trim().length,
    backDisabled: document.querySelector('#back').disabled,
    hasRootlist: !!document.querySelector('#view .rootlist'),
    backTitle: document.querySelector('#back').title,
  })`));
  ok(st.turns > 0 && st.textLen > 200, `双击后右侧显示历史对话（${st.turns} 轮，${st.textLen} 字）`);
  ok(!st.hasRootlist, "内容页替换了根节点概览（不是新开一页）");
  ok(!st.backDisabled, "内容页返回键可用");
  ok(await evalJs(`document.querySelector('#list .item.sel')?.dataset.f === ${JSON.stringify(card.file)}`),
     "看子会话时左侧那张卡片保持选中");

  // 返回键 → 回到卡片默认展示面
  const backRect = await rectOf("#back");
  await clickAt(backRect.x, backRect.y);
  await sleep(900);
  st = JSON.parse(await evalJs(`JSON.stringify({
    hasRootlist: !!document.querySelector('#view .rootlist'),
    backDisabled: document.querySelector('#back').disabled,
    ttl: document.querySelector('#ttl').textContent,
  })`));
  ok(st.hasRootlist, "返回键回到上一级（根节点概览）");
  ok(st.backDisabled, "回到默认展示面后返回键再次禁用");

  // 子节点行的 ⋮：与左侧卡片同一个菜单 → 标签日志
  const moreRect = await rectOf("#view .rootrow .more");
  await clickAt(moreRect.x, moreRect.y);
  await sleep(300);
  const menu = JSON.parse(await evalJs(`JSON.stringify({
    hidden: document.querySelector('#menu').hidden,
    items: [...document.querySelectorAll('#menu .mi')].map(x => x.textContent.trim()),
  })`));
  ok(!menu.hidden && menu.items.length === 3, `子节点行 ⋮ 弹出同一套菜单：${menu.items.join(" / ")}`);
  const logItem = await rectOf("#menu .mi[data-act=log]");
  await clickAt(logItem.x, logItem.y);
  await sleep(1600);
  st = JSON.parse(await evalJs(`JSON.stringify({
    ttl: document.querySelector('#ttl').textContent,
    backDisabled: document.querySelector('#back').disabled,
    hasRootlist: !!document.querySelector('#view .rootlist'),
    textLen: (document.querySelector('#view').textContent || '').trim().length,
  })`));
  ok(/标签日志/.test(st.ttl) && st.textLen > 20, `⋮ → 标签日志在右侧打开（${st.ttl}）`);
  ok(!st.backDisabled, "标签日志页返回键可用");
  await clickAt(backRect.x, backRect.y);
  await sleep(900);
  st = JSON.parse(await evalJs(`JSON.stringify({ hasRootlist: !!document.querySelector('#view .rootlist') })`));
  ok(st.hasRootlist, "标签日志页返回键也回到卡片默认展示面");

  // 内容页里点别的卡片 = 替换，不压返回栈
  const otherRect = await evalJs(`(() => {
    const els = [...document.querySelectorAll('#list .item')];
    const cur = ${JSON.stringify(card.file)};
    const el = els.find(e => e.dataset.f !== cur);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 3) };
  })()`);
  if (otherRect) {
    await clickAt(otherRect.x, otherRect.y);
    await sleep(1100);
    st = JSON.parse(await evalJs(`JSON.stringify({
      backDisabled: document.querySelector('#back').disabled,
      ttl: document.querySelector('#ttl').textContent,
      rows: document.querySelectorAll('#view .rootrow').length,
    })`));
    ok(st.backDisabled, `点别的卡片直接替换成它的默认展示面（返回键禁用，标题=${st.ttl.slice(0, 18)}）`);
  } else {
    ok(true, "只有一张卡片，跳过“点别的卡片替换”用例");
  }
} catch (err) {
  console.error("ERR", err.message);
  fails++;
} finally {
  try { ws?.close(); } catch {}
  try { proc.kill(); } catch {}
  await sleep(200);
  console.log(fails ? `❌ ${fails} 项失败` : "✅ 子节点行双击 / ⋮ / 返回键口径全部符合");
  process.exit(fails ? 1 : 0);
}
