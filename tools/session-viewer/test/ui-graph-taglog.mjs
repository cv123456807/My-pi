/**
 * UI 回归：逻辑视图右栏「标签日志」必须完整显示，不能卡在「加载中 / 读取日志失败」。
 *
 * 这个缺陷只在「侧栏每 4 秒重渲染一次」的时序下复现：
 *   旧实现把 `state.logKey = key` 写在请求之前，重渲染时 key 没变就直接 return，
 *   于是刚被重新插进 DOM 的 `<pre>加载中…</pre>` 再也没人填 → 一直停在加载中；
 *   请求失败时同理卡在「读取日志失败」，而且 4 秒一次的轮询还会把滚动位置顶回顶部。
 *
 * 断言（隔离实例 + 真 Edge，不碰真实数据）：
 *   1) 选中方块后标签日志是内置可滚动的文本框，以 markdown 完整显示；
 *   1b) 结论 / 意图 / 产出 / 当前状态的关键行用显眼颜色标出；
 *   1c) 「展开 / 收起」能切全文与固定高度；
 *   2) 等过 2 个轮询周期（>8s）仍是完整内容，不出现「加载中 / 读取日志失败」，框内滚动位置也不被顶回；
 *   4) 接口失败时给出原因（不是空占位），接口恢复后自动换成完整内容；
 *   5) 切到别的方块再切回来，立刻就有内容（缓存/上一份内容顶上，不闪白）。
 *
 * 用法：node test/ui-graph-taglog.mjs
 * 依赖：Windows 上的 Edge（或 Chrome），不需要 npm 包。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PI_TEST_PORT || 7794);
const DBG = Number(process.env.PI_CDP_PORT || 9339);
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

async function api(pathname) {
  const res = await fetch(BASE + pathname);
  return res.json().catch(() => ({}));
}

/** 侧栏日志当前长什么样（domId 区分标签日志 / 汇总日志） */
const PROBE = `(() => {
  const el = document.querySelector('#side .logbox');
  const t = el ? el.innerText : '';
  const wrap = el ? el.closest('.logwrap') : null;
  return JSON.stringify({
    domId: el ? el.id : '',
    len: t.length,
    md: !!(el && el.querySelector('.logmd')),
    loading: /正在读取日志/.test(t),
    fail: /读取日志失败/.test(t),
    warn: /刷新失败/.test(t),
    boxH: el ? el.clientHeight : 0,
    boxScrollH: el ? el.scrollHeight : 0,
    canScroll: !!(el && el.scrollHeight > el.clientHeight + 8),
    boxScroll: el ? el.scrollTop : 0,
    full: !!(wrap && wrap.classList.contains('full')),
    scroll: document.getElementById('side').scrollTop,
    head: t.slice(0, 30).replace(/\\n/g, ' '),
  });
})()`;

const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-ui-taglog-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJ = path.join(SESSIONS, "proj");
const TRASH = path.join(tmp, "session-trash");
const GRAPHS = path.join(tmp, "session-graph");
const TAGS = path.join(tmp, "session-tags");
await mkdir(PROJ, { recursive: true });
await mkdir(TAGS, { recursive: true });

const SID = (n) => `0192cccc-dddd-7eee-8fff-${String(n).padStart(12, "0")}`;
const FILE = {}, MARK = {}, LONG = {};
const ISO = new Date().toISOString();
for (const i of [1, 2]) {
  FILE[i] = path.join(PROJ, `2026-01-02T00-00-0${i}Z_${SID(i)}.jsonl`);
  await writeFile(FILE[i], [
    JSON.stringify({ type: "session", id: SID(i), cwd: path.join(tmp, "work"), timestamp: ISO }),
    JSON.stringify({ type: "message", id: `${SID(i)}-e1`, message: { role: "user", content: [{ type: "text", text: `标签日志显示回归 ${i}` }] }, timestamp: ISO }),
    "",
  ].join("\n"), "utf8");

  // 标签状态（updates 让节点带上「标签更新 N 次」）+ 标签日志（markdown，含表格/列表/代码）
  MARK[i] = `标签日志内容-${i}-标记行`;
  LONG[i] = [
    `# 标签日志显示回归 ${i}`,
    "",
    `> ${MARK[i]}`,
    "> 阶段：**实施** · 模型更新 3 次",
    "",
    "## 当前状态",
    "",
    "| 项 | 内容 |",
    "| --- | --- |",
    "| 阶段 | 实施 |",
    "| 正在做 | 让侧栏的标签日志完整可读 |",
    "| 最近结论 | 日志框可滚动、重点上色，不再卡在加载中 |",
    "",
    "## 阶段时间线",
    "",
    ...Array.from({ length: 40 }, (_, k) => `- ${String(k + 1).padStart(2, "0")}:00 **意图** 第 ${k + 1} 条历史条目，用来把侧栏撑高以便验证滚动位置`),
    "",
    "```text",
    "code block in tag log",
    "```",
    "",
  ].join("\n");
  await writeFile(path.join(TAGS, `${SID(i)}.json`), JSON.stringify({
    tags: [{ n: "标签日志显示", w: 0.9 }, { n: "逻辑视图", w: 0.5 }],
    title: `标签日志显示回归 ${i}`,
    brief: "验证右栏标签日志完整显示",
    summary: "标签日志必须完整可读",
    stage: "实施",
    now: "修侧栏日志",
    updates: 4,
    updatedAt: ISO,
    slowUpdatedAt: ISO,
  }, null, 1), "utf8");
  await writeFile(path.join(TAGS, `${SID(i)}.log.md`), LONG[i], "utf8");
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
  `--user-data-dir=${process.env.TEMP || "."}\\pi-ui-taglog-${Date.now()}`,
  "--window-size=1400,900", "--no-first-run", "about:blank",
], { stdio: "ignore" });

let page = null;
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + "/api/ping")).ok) break; } catch {}
    await sleep(150);
  }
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
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    if (await page.evalJs("state.graph ? state.graph.id : ''")) break;
  }
  const nodeId = await page.evalJs(`Object.values(state.graph.nodes).find((n) => n.kind === 'session' && n.file)?.id || ''`);
  ok(!!nodeId, "图里有带会话文件的方块");

  // ---- 1. 首次选中：完整显示 ----
  await page.evalJs(`select(${JSON.stringify(nodeId)}); 'ok'`);
  await sleep(1200);
  const first = JSON.parse(await page.evalJs(PROBE));
  ok(first.domId === "taglog", "右栏渲染出标签日志容器（#taglog）");
  ok(first.md && first.len > 200 && !first.loading && !first.fail, `标签日志完整显示（${first.len} 字，markdown）`);
  const hasMark = await page.evalJs(`document.querySelector('#taglog').innerText.includes(${JSON.stringify(MARK[1])})`);
  ok(hasMark, "内容里能看到日志正文（不是空占位）");
  ok(first.canScroll && first.boxH <= 340, `是内置可滚动的文本框（框高 ${first.boxH}px，内容 ${first.boxScrollH}px）`);

  // ---- 1b. 重点颜色：结论/意图/产出/关键行 ----
  const hl = JSON.parse(await page.evalJs(`JSON.stringify({
    kw: document.querySelectorAll('#taglog .kw-intent, #taglog .kw-out, #taglog .kw-conc, #taglog .kw-stage').length,
    rowDoing: document.querySelectorAll('#taglog tr.row-doing').length,
    rowConc: document.querySelectorAll('#taglog tr.row-conc').length,
    concColor: (() => { const e = document.querySelector('#taglog tr.row-conc td:last-child'); return e ? getComputedStyle(e).color : ''; })(),
    intentColor: (() => { const e = document.querySelector('#taglog .kw-intent'); return e ? getComputedStyle(e).color : ''; })(),
  })`));
  ok(hl.kw >= 3, `重点词已上色（意图/产出/阶段 共 ${hl.kw} 处）`);
  ok(hl.rowDoing >= 1 && hl.rowConc >= 1, "当前状态表的关键行（正在做 / 最近结论）整行上色");
  ok(hl.concColor === "rgb(255, 210, 87)", `结论行用显眼的黄色（${hl.concColor}）`);
  ok(hl.intentColor !== "rgb(182, 192, 199)", `意图用的是另一种颜色（${hl.intentColor}）`);

  // ---- 1c. 展开 / 收起 ----
  await page.evalJs("document.querySelector('[data-log-toggle]').click(); 'ok'");
  await sleep(500);
  const expanded = JSON.parse(await page.evalJs(PROBE));
  ok(expanded.full && expanded.boxH > 600, `点「展开」后可看全文（框高 ${expanded.boxH}px）`);
  await page.evalJs("document.querySelector('[data-log-toggle]').click(); 'ok'");
  await sleep(500);
  const collapsed = JSON.parse(await page.evalJs(PROBE));
  ok(!collapsed.full && collapsed.boxH <= 340, `点「收起」回到固定高度的滚动框（${collapsed.boxH}px）`);

  // ---- 2. 框内往下滚，等过 2 个轮询周期（每 4 秒一次重渲染） ----
  await page.evalJs("document.getElementById('taglog').scrollTop = 260; 'ok'");
  await sleep(9500);
  const later = JSON.parse(await page.evalJs(PROBE));
  ok(later.md && later.len > 200 && !later.loading, "轮询刷新后仍是完整内容（没有回到「加载中」）");
  ok(!later.fail, "轮询刷新后没有变成「读取日志失败」");
  ok(later.boxScroll >= 240, `框内阅读位置没有被顶回顶部（scrollTop=${later.boxScroll}，期望 ≥240）`);

  // ---- 3. 接口失败 → 有原因，不是空占位；恢复后自动换回完整内容 ----
  await page.evalJs(`(() => {
    window.__of = window.fetch;
    window.__fail = true;
    window.fetch = (u, o) => (window.__fail && String(u).includes('/api/tags'))
      ? Promise.resolve(new Response(JSON.stringify({ error: 'mock 500' }), { status: 500, headers: { 'Content-Type': 'application/json' } }))
      : window.__of(u, o);
    return 'ok';
  })()`);
  // 换到图 B：新图新节点 → 必然真的去拉一次 /api/tags（此时接口 500）
  await page.evalJs(`loadGraph(${JSON.stringify("/api/graph?id=" + B.id)}).catch(() => {}); 'ok'`);
  await sleep(1600);
  const nodeB = await page.evalJs(`Object.values(state.graph.nodes).find((n) => n.kind === 'session' && n.file)?.id || ''`);
  await page.evalJs(`select(${JSON.stringify(nodeB)}); 'ok'`);
  await sleep(1200);
  const faild = JSON.parse(await page.evalJs(PROBE));
  ok(faild.fail && /mock 500/.test(await page.evalJs("document.querySelector('#side .logbox').innerText")), "接口失败时给出原因（而不是空的加载中）");
  ok(!faild.loading, "失败时没有停在「加载中」");

  await page.evalJs("window.__fail = false; 'ok'");
  await sleep(9000);   // 失败后 LOG_RETRY(4s) 自动重试
  const recovered = JSON.parse(await page.evalJs(PROBE));
  ok(recovered.md && recovered.len > 200 && !recovered.fail, `接口恢复后自动换回完整内容（${recovered.len} 字）`);

  // ---- 4. 切走再切回：立刻就有内容，不闪白 ----
  await page.evalJs("select('hub'); 'ok'");
  await sleep(300);
  const hubLog = JSON.parse(await page.evalJs(PROBE));
  ok(hubLog.domId === "glog" && hubLog.md, "根节点看到的是汇总日志");
  await page.evalJs(`select(${JSON.stringify(nodeB)}); 'ok'`);
  await sleep(250);
  const back = JSON.parse(await page.evalJs(PROBE));
  ok(back.md && back.len > 200 && !back.loading, "切回方块后立刻显示内容（不闪「加载中」）");
} catch (err) {
  console.error("✗ 异常：" + (err && err.message));
  fails++;
} finally {
  try { page?.close(); } catch {}
  try { child.kill(); } catch {}
  try { edge.kill(); } catch {}
  await sleep(400);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  console.log(fails ? `\n${fails} 项未通过` : "\n全部通过");
  process.exit(fails ? 1 : 0);
}
