#!/usr/bin/env node
/**
 * 桌面 Pi.lnk 的落点：只打开 pi 前端（历史会话视图窗口），不启动 pi 会话。
 *
 * 行为（幂等，重复点快捷方式不会开第二个窗口 / 第二个服务）：
 *   1) 服务没在跑 -> 后台拉起 viewer.mjs（独立进程、无窗口）
 *   2) 历史视图窗口已开 -> 让它聚焦（/api/viewer/show），不重复开窗
 *   3) 没开 -> 抢开窗租约，用 Edge/Chrome 的 --app 开独立视图窗口
 *
 * 想启动 pi 会话：前端左上「＋ 新建会话」，或终端里直接 pi。
 * 环境变量：PI_VIEWER_PORT（默认 7788）、PI_VIEWER_WINDOW=0（用普通浏览器标签页）。
 */
import { spawn } from "node:child_process";
import { existsSync, appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PI_VIEWER_PORT || process.env.PORT || 7788);
const BASE = `http://127.0.0.1:${PORT}`;
const VIEWER_URL = `${BASE}/?win=1`;
const WINDOW = process.env.PI_VIEWER_WINDOW !== "0";
const LOG = path.join(os.homedir(), ".pi", "agent", "session-viewer-front.log");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const log = (msg) => {
  try {
    mkdirSync(path.dirname(LOG), { recursive: true });
    appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
};

async function api(pathname, body, timeoutMs = 1500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(BASE + pathname, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const alive = async () => !!(await api("/api/ping", undefined, 800))?.ok;

function startServer() {
  const main = path.join(HERE, "viewer.mjs");
  if (!existsSync(main)) { log(`找不到 ${main}`); return false; }
  try {
    const child = spawn(process.execPath || "node", [main], {
      cwd: HERE,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, PORT: String(PORT) },
    });
    child.on("error", (e) => log("spawn error: " + e.message));
    child.unref();
    return true;
  } catch (e) {
    log("startServer failed: " + e.message);
    return false;
  }
}

/** 独立视图窗口：优先 Edge/Chrome 的 --app（无地址栏/标签页），失败退回默认浏览器 */
function openAppWindow(url) {
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || "";
  const candidates = process.platform === "win32"
    ? [
        path.join(pf86, "Microsoft/Edge/Application/msedge.exe"),
        path.join(pf, "Microsoft/Edge/Application/msedge.exe"),
        path.join(pf, "Google/Chrome/Application/chrome.exe"),
        path.join(pf86, "Google/Chrome/Application/chrome.exe"),
        path.join(local, "Google/Chrome/Application/chrome.exe"),
      ]
    : [];
  for (const exe of candidates) {
    if (!exe || !existsSync(exe)) continue;
    try {
      const child = spawn(exe, [`--app=${url}`], { detached: true, stdio: "ignore", windowsHide: true });
      child.on("error", () => {});
      child.unref();
      log("open app window: " + exe);
      return true;
    } catch { /* 试下一个 */ }
  }
  openBrowser(url);
  return false;
}

function openBrowser(url) {
  try {
    const child = spawn(process.platform === "win32" ? "cmd" : "xdg-open",
      process.platform === "win32" ? ["/c", "start", "", url] : [url],
      { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
    log("open browser: " + url);
  } catch (e) {
    log("openBrowser failed: " + e.message);
  }
}

async function ensureWindow() {
  if (!WINDOW) { openBrowser(BASE); return; }
  for (let i = 0; i < 25; i++) {
    const st = await api("/api/viewer/window");
    if (st?.alive) {
      const r = await api("/api/viewer/show", { focus: true });
      // 页面连着 SSE ≠ 窗口看得见：Edge 的 --app 窗口可能是隐藏态（IsWindowVisible=false），
      // 这时 focus 会返回 not-found。聚焦没成功就补开一扇窗，否则点快捷方式等于什么都没发生。
      const f = r?.focus || null;
      if (r?.delivered > 0 && (!f || f.ok !== false || f.reason === "debounced")) return "focus";
      log(`focus 未生效（${f?.reason || (r ? "no-focus" : "no-response")}），改为新开窗口`);
      openAppWindow(VIEWER_URL);
      return "open-hidden";
    }
    const lease = await api("/api/viewer/window/lease", {});
    if (lease?.alive) { await api("/api/viewer/show", { focus: true }); return "focus"; }
    if (lease?.open) { openAppWindow(VIEWER_URL); return "open"; }
    await sleep(300);
  }
  openAppWindow(VIEWER_URL);
  return "open-fallback";
}

const up = (await alive()) || (startServer() && await (async () => {
  for (let i = 0; i < 40; i++) { if (await alive()) return true; await sleep(200); }
  return false;
})());

if (!up) {
  log("服务启动失败：node viewer.mjs 没在 8 秒内就绪");
  process.exit(1);
}
const how = await ensureWindow();
log("ok: " + how);
