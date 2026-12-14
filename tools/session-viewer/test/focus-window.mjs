/**
 * 回归：窗口「被遮挡 / 最小化」→「完全显示 + 前台」（Windows）。
 *
 * 验证对象是真正被复用的那一层：
 *   focus-window.mjs 的 activateWindow() → focus-window.ps1（ShowWindow/SW_RESTORE +
 *   SetWindowPos(HWND_TOP) + AttachThreadInput+ALT → SetForegroundWindow）。
 * 逻辑视图切图、新建 pi 会话、双击打开 pi 会话三个入口都调它。
 *
 * 做法：拉一个带标题的探测终端窗口（`wt --title`），最小化它，再调 activateWindow，
 * 断言它从 iconic=true 变回 false；最后 WM_CLOSE 关掉。找不到窗口时必须返回 not-found。
 *
 * 用法：node test/focus-window.mjs
 * 依赖：Windows + Windows Terminal（wt.exe）+ Edge 不需要。会在屏幕上闪一个测试窗口，几秒后自动关。
 * 注意：前台是否真的切过去会被“你正在用的窗口”影响，所以断言以 iconic（是否还原）为准。
 */
import { spawn, spawnSync } from "node:child_process";
import { activateWindow } from "../focus-window.mjs";

const TITLE = "pi · focus-test " + Math.random().toString(36).slice(2, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PS = "powershell";
const PS_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];

const NATIVE = `
Add-Type -Namespace W -Name U -MemberDefinition @'
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
'@
function Find-Win([string] $m) {
  $hit = [IntPtr]::Zero
  $cb = [W.U+EnumProc] {
    param([IntPtr] $h, [IntPtr] $l)
    $len = [W.U]::GetWindowTextLengthW($h)
    if ($len -le 0) { return $true }
    $sb = New-Object System.Text.StringBuilder ($len + 2)
    [void][W.U]::GetWindowTextW($h, $sb, $sb.Capacity)
    if ($sb.ToString().IndexOf($m, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $script:found = $h; return $false }
    return $true
  }
  $script:found = [IntPtr]::Zero
  [void][W.U]::EnumWindows($cb, [IntPtr]::Zero)
  return $script:found
}
`;

/** 在 PowerShell 里跑一段脚本，返回 stdout（JSON 或纯文本） */
function ps(script) {
  const r = spawnSync(PS, [...PS_ARGS, script], { encoding: "utf8", timeout: 20000 });
  return { out: String(r.stdout || "").trim(), err: String(r.stderr || "").trim() };
}

/** 找到（含最小化的）标题匹配窗口的 hwnd */
function hwndOf(title) {
  const r = ps(`${NATIVE}
$h = Find-Win ${JSON.stringify(title)}
if ($h -eq [IntPtr]::Zero) { "0" } else { $h.ToInt64() }`);
  return Number(r.out || 0) || 0;
}

function stateOf(hwnd) {
  const r = ps(`${NATIVE}
$h = [IntPtr] ${hwnd}
$fg = [W.U]::GetForegroundWindow()
"iconic=$([W.U]::IsIconic($h)) foreground=$($fg.ToInt64() -eq ${hwnd})"`);
  return r.out;
}

function minimize(hwnd) {
  ps(`${NATIVE}
[void][W.U]::ShowWindowAsync([IntPtr] ${hwnd}, 6)`);
}

function close(hwnd) {
  ps(`${NATIVE}
[void][W.U]::PostMessageW([IntPtr] ${hwnd}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)`);
}

let child = null;
let failed = true;
const checks = {};
try {
  if (process.platform !== "win32") { console.error("非 Windows，跳过"); process.exit(0); }

  // 1) 起一个带标题的探测窗口（cmd /k 会一直挂着，等我们来关）
  child = spawn("wt.exe", ["-w", "new", "-d", process.env.TEMP || ".", "--title", TITLE, "cmd", "/k", "echo focus probe"], {
    detached: true, stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();

  let hwnd = 0;
  for (let i = 0; i < 30 && !hwnd; i++) { await sleep(300); hwnd = hwndOf(TITLE); }
  checks.windowOpened = hwnd !== 0;
  if (!hwnd) throw new Error("探测窗口没出现（wt.exe 不可用？）");

  // 2) 最小化 → 必须真是 iconic
  minimize(hwnd);
  await sleep(600);
  checks.minimized = /iconic=True/.test(stateOf(hwnd));

  // 3) 复用点：activateWindow 按标题激活
  const res = await activateWindow({ title: TITLE, waitMs: 3000 });
  await sleep(300);
  const after = stateOf(hwnd);
  checks.activated = !!res.ok && res.via === "title";
  checks.restored = /iconic=False/.test(after);

  // 4) 找不到窗口时如实返回 not-found（调用方据此退回“最新终端窗口”兜底）
  const miss = await activateWindow({ title: "pi · no-such-window-" + Date.now(), waitMs: 300 });
  checks.notFound = miss.ok === false && miss.reason === "not-found";

  const ok = Object.values(checks).every(Boolean);
  console.log("RESULT", JSON.stringify({ title: TITLE, hwnd, res, after, miss, checks }));
  console.log(ok ? "✅ 被遮挡/最小化 → 完全显示；找不到窗口时返回 not-found" : "❌ 窗口激活不符合预期");
  failed = !ok;
} catch (err) {
  console.error("ERR", err.message);
} finally {
  try { const h = hwndOf(TITLE); if (h) close(h); } catch {}
  await sleep(200);
  process.exit(failed ? 1 : 0);
}
