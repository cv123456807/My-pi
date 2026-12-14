/**
 * 把已经开着的窗口从「被遮挡 / 最小化」拉到「完全显示 + 前台」（Windows）。
 *
 * 为什么要在服务端做：页面里的 `window.focus()` 只是页面级操作，跨窗口、且不是用户手势触发时
 * （例如服务端 SSE 通知逻辑视图切图）浏览器会直接忽略；而 node 服务是后台进程，
 * `SetForegroundWindow` 又会被前台锁拦住。所以统一走 `focus-window.ps1`：
 *   ShowWindow(SW_RESTORE) → SetWindowPos(HWND_TOP) → AttachThreadInput + ALT 解锁 → SetForegroundWindow
 *
 * 复用点（同一个函数，三个入口）：逻辑视图切图/开窗、创建 pi 会话、双击打开 pi 会话。
 *
 * 用法：
 *   await activateWindow({ title: "pi · 逻辑视图", waitMs: 600 })
 *   await activateWindow({ title: "pi · 新会话", waitMs: 5000 })        // 等新终端窗口出现
 *   await activateWindow({ processNames: ["WindowsTerminal"], waitMs: 4000 })  // 标题拿不到时兜底
 *
 * 永不 reject：拿不到窗口就返回 { ok:false, reason }（调用方通常是 fire-and-forget）。
 */
import { spawn } from "node:child_process";
import { existsSync, appendFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "focus-window.ps1");
const LOG = path.join(os.homedir(), ".pi", "agent", "session-viewer-focus.log");

/** 诊断日志：PI_FOCUS_LOG=1 时把每次激活结果写进 ~/.pi/agent/session-viewer-focus.log（默认关） */
function trace(tag, res) {  if (process.env.PI_FOCUS_LOG !== "1") return;
  try { appendFileSync(LOG, `[${new Date().toISOString()}] ${tag} ${JSON.stringify(res)}\n`); } catch {}
}

// 同一个目标 900ms 内只激活一次：连续双击、SSE 重连、多次 show 不必叠一堆 powershell
const inFlight = new Map();

/** 当前前台窗口的 hwnd（拉起后台窗口前存一份，之后把焦点还回去） */
export function foregroundWindow() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve(0);
    if (!existsSync(SCRIPT)) return resolve(0);
    let out = "";
    let child;
    try {
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-QueryForeground"], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch { return resolve(0); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(0); }, 5000);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve(0); });
    child.on("close", () => {
      clearTimeout(timer);
      try { resolve(Number(JSON.parse(out).hwnd) || 0); } catch { resolve(0); }
    });
  });
}

export function activateWindow({
  title = "",
  processNames = [],
  waitMs = 0,
  timeoutMs = 12000,
  key = "",
  noActivate = false,
  minimize = false,
  prevHwnd = 0,
} = {}) {
  if (process.platform !== "win32") return Promise.resolve({ ok: false, reason: "platform" });
  if (!title && !processNames.length) return Promise.resolve({ ok: false, reason: "no-target" });
  if (!existsSync(SCRIPT)) return Promise.resolve({ ok: false, reason: "no-script" });

  const k = key || title || processNames.join(",");
  const dedupeKey = noActivate ? k + ":nofocus" : k;
  const now = Date.now();
  const prev = inFlight.get(dedupeKey);
  if (prev && now - prev.at < 900) return Promise.resolve({ ok: false, reason: "debounced" });

  const token = { at: now };
  inFlight.set(dedupeKey, token);

  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT];
  if (title) args.push("-Title", title);
  if (processNames.length) args.push("-ProcessName", processNames.join(","));
  args.push("-WaitMs", String(Math.max(0, waitMs)));
  if (noActivate) args.push("-NoActivate");
  if (minimize) args.push("-Minimize", "-PrevHwnd", String(prevHwnd || 0));

  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let child;
    try {
      child = spawn("powershell.exe", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ ok: false, reason: "spawn:" + e.message });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, reason: "spawn:" + e.message }); });
    child.on("close", () => {
      clearTimeout(timer);
      let res = { ok: false, reason: "no-output" };
      for (const line of String(out).trim().split(/\r?\n/).reverse()) {
        const t = line.trim();
        if (!t.startsWith("{")) continue;
        try { res = JSON.parse(t); break; } catch {}
      }
      if (!res.ok && err) res.stderr = String(err).trim().split(/\r?\n/)[0];
      trace(k, res);
      resolve(res);
    });
  }).finally(() => { if (inFlight.get(k) === token) inFlight.delete(k); });
}

/**
 * 把「正在跑的那个 pi 进程」的控制台标题改回我们的规范标题（`pi · 会话 <sid8>`）。
 *
 * 为什么要这一步：pi 启动时会把控制台标题设成 `π - <cwd>`（node 的 process.title），
 * Windows Terminal 会跟着改窗口标题 —— 于是同一个会话的窗口就没法用标题定位了，
 * 双击只能干看着又开一个。AttachConsole + SetConsoleTitleW 能把它改回来，之后标题定位就准了。
 *
 * 永不 reject：失败返回 false（调用方至少还会因为“有进程在跑”而不重复拉起）。
 */
export function adoptConsoleTitle(pid, title) {
  if (process.platform !== "win32") return Promise.resolve(false);
  if (!pid || !title || !existsSync(SCRIPT)) return Promise.resolve(false);
  const args = [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT,
    "-AdoptPid", String(pid), "-AdoptTitle", title,
  ];
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn("powershell.exe", args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch { return resolve(false); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 8000);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve(false); });
    child.on("close", () => {
      clearTimeout(timer);
      let ok = false;
      for (const line of String(out).trim().split(/\r?\n/).reverse()) {
        const t = line.trim();
        if (!t.startsWith("{")) continue;
        try { ok = !!JSON.parse(t).ok; } catch {}
        break;
      }
      trace("adopt:" + pid, { ok, title });
      resolve(ok);
    });
  });
}
