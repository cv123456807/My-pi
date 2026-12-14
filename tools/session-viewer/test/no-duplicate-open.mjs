/**
 * 回归：双击任务卡不重复开 pi 会话（同一个会话只允许一个终端窗口）。
 *
 * 真实世界的坑（这次修的就是它）：pi 启动时会把控制台标题改成 `π - <cwd>`（node 的 process.title），
 * 只按“窗口标题”认会话根本认不出来 → 双击就只会又开一个 pi（两个 pi 还会抢写同一个 JSONL）。
 * 所以这里用一个「会抢标题的假 pi」来回归三件事：
 *
 *   A. 拉起时带 --suppressApplicationTitle：假 pi 抢标题也抢不走，窗口仍叫 `pi · 会话 <sid8>`；
 *   B. 再双击 → alreadyOpen:true，窗口数仍为 1；最小化后再双击 → 还原（完全显示）；
 *   C. 老窗口（标题已被抢成 `π - ...`）→ 服务端认出“这个会话有 pi 在跑”，
 *      AttachConsole 把标题改回规范值再聚焦；不重复拉起。
 *
 * 做法：隔离实例（临时 sessions/graph/terms 目录）+ `PI_VIEWER_PI=<tmp>/fake-pi.cmd`，
 * 窗口存在性/最小化状态用 user32 枚举判定（同 test/focus-window.mjs）。
 *
 * 用法：node test/no-duplicate-open.mjs
 * 依赖：Windows + Windows Terminal（会闪几个测试窗口，结束自动关）。
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PORT = Number(process.env.PI_TEST_PORT || 7794);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? "✓" : "✗"} ${msg}`); if (!cond) fails++; };

if (process.platform !== "win32") {
  console.log("非 Windows，跳过");
  process.exit(0);
}

const NATIVE = `
Add-Type -Namespace W -Name U -MemberDefinition @'
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
'@
function Get-Match([string] $m) {
  $out = New-Object System.Collections.ArrayList
  $cb = [W.U+EnumProc] {
    param([IntPtr] $h, [IntPtr] $l)
    try {
      if (-not [W.U]::IsWindowVisible($h)) { return $true }
      $len = [W.U]::GetWindowTextLengthW($h)
      if ($len -le 0) { return $true }
      $sb = New-Object System.Text.StringBuilder ($len + 2)
      [void][W.U]::GetWindowTextW($h, $sb, $sb.Capacity)
      if ($sb.ToString().IndexOf($m, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        [void]$out.Add([pscustomobject]@{ hwnd = $h.ToInt64(); iconic = [bool] [W.U]::IsIconic($h); text = $sb.ToString() })
      }
    } catch {}
    return $true
  }
  [void][W.U]::EnumWindows($cb, [IntPtr]::Zero)
  return $out
}
`;

function ps(script) {
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8", timeout: 25000,
  });
  return String(r.stdout || "").trim();
}

/** 标题匹配的窗口列表（含最小化的） */
const windowsOf = (title) => {
  const out = ps(`${NATIVE}
$w = @(Get-Match ${JSON.stringify(title)})
ConvertTo-Json -Compress -InputObject @($w | ForEach-Object { @{ hwnd = $_.hwnd; iconic = $_.iconic; text = $_.text } })`);
  try {
    const v = JSON.parse(out || "[]");
    return Array.isArray(v) ? v : [v];
  } catch { return []; }
};
const minimize = (hwnd) => ps(`${NATIVE}\n[void][W.U]::ShowWindowAsync([IntPtr] ${hwnd}, 6)`);
const closeAll = (title) => ps(`${NATIVE}
foreach ($w in @(Get-Match ${JSON.stringify(title)})) { [void][W.U]::PostMessageW([IntPtr] $w.hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }`);

async function api(pathname, body) {
  const res = await fetch(BASE + pathname, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

// 每次跑都用新的 sid / 标题：上一次跑残留的窗口不会污染断言
const RUN = Math.random().toString(16).slice(2, 6);   // 4 hex：保证两个 sid 的前 8 位不同（窗口标题用它）
const SID = `0192${RUN}-eeee-7fff-8aaa-000000000001`;
const SID2 = `0193${RUN}-eeee-7fff-8aaa-000000000002`;
const TITLE = `pi · 会话 ${SID.slice(0, 8)}`;
const TITLE2 = `pi · 会话 ${SID2.slice(0, 8)}`;
const LEGACY_TITLE = "π - legacy-probe";
const FAKE_TITLE = `π - fake-pi-${RUN}`;   // 假 pi 抢到标题后，窗口就长这个样

const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-nodup-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJ = path.join(SESSIONS, "proj");
await mkdir(PROJ, { recursive: true });
await mkdir(path.join(tmp, "session-tags"), { recursive: true });
const WORK = path.join(tmp, "work");

const writeSession = async (sid, n) => {
  const file = path.join(PROJ, `2026-01-01T00-00-0${n}Z_${sid}.jsonl`);
  await writeFile(file, [
    JSON.stringify({ type: "session", id: sid, cwd: WORK, timestamp: new Date().toISOString() }),
    JSON.stringify({ type: "message", id: `${sid}-e1`, message: { role: "user", content: [{ type: "text", text: `第 ${n} 个会话：双击不要重复开 pi` }] }, timestamp: new Date().toISOString() }),
    "",
  ].join("\n"), "utf8");
  return file;
};
const FILE = await writeSession(SID, 1);
const FILE2 = await writeSession(SID2, 2);

// 假 pi：像真 pi 一样抢控制台标题（node process.title），然后长驻
await writeFile(path.join(tmp, "fake-pi-launcher.js"), [
  `process.title = "π - fake-pi-${RUN}";`,
  "setTimeout(() => {}, 180000);",
  "",
].join("\n"), "utf8");
await writeFile(path.join(tmp, "fake-pi.cmd"), [
  "@echo off",
  'node "%~dp0fake-pi-launcher.js" %*',
  "",
].join("\r\n"), "utf8");
const FAKE_PI = path.join(tmp, "fake-pi.cmd");

const child = spawn(process.execPath, [path.join(ROOT, "viewer.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env, PORT: String(PORT), PI_SESSIONS_DIR: SESSIONS,
    PI_GRAPH_DIR: path.join(tmp, "session-graph"), PI_AGENT_DIR: tmp,
    PI_TRASH_DIR: path.join(tmp, "session-trash"), PI_TAG_STATE_DIR: path.join(tmp, "session-tags"),
    PI_VIEWER_PI: FAKE_PI, PI_GRAPH_AUTO: "0",
  },
  stdio: "ignore", windowsHide: true,
});

const openSession = (file) => api("/api/open", { file, mode: "resume", cwd: WORK });

try {
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + "/api/ping")).ok) { up = true; break; } } catch {}
    await sleep(150);
  }
  ok(up, "隔离实例已启动");
  // focus-window.ps1 必须是 UTF-8 with BOM：PowerShell 5.1 会用 ANSI 读无 BOM 文件，
  // 中文注释被读成乱码后整个脚本会 ParseError（踩过：adoptConsoleTitle 静默失败）。
  const ps1 = await readFile(path.join(ROOT, "focus-window.ps1"));
  ok(ps1[0] === 0xEF && ps1[1] === 0xBB && ps1[2] === 0xBF, "focus-window.ps1 带 UTF-8 BOM（否则 PowerShell 5.1 解析失败）");
  if (up) {
    const g = (await api("/api/graph?file=" + encodeURIComponent(FILE))).json;
    ok(!!g.id, "会话已建图（模拟任务卡方块）");

    // ---- A. 第一次打开：假 pi 会抢标题，但 --suppressApplicationTitle 应该挡住
    const first = await openSession(FILE);
    ok(first.json.ok && !first.json.alreadyOpen, "第一次打开：正常拉起终端");
    let wins = [];
    for (let i = 0; i < 48; i++) {
      wins = windowsOf(TITLE);
      if (wins.length) break;
      await sleep(250);
    }
    ok(wins.length === 1, `窗口标题没被 pi 抢走，仍能按「${TITLE}」定位（实到 ${wins.length}）`);
    ok(windowsOf(FAKE_TITLE).length === 0, "假 pi 确实抢过标题，但窗口标题没被改掉");

    // ---- B. 再双击：不重复开，最小化也能还原
    const second = await openSession(FILE);
    ok(second.json.alreadyOpen === true && second.json.focused !== false, "第二次打开：alreadyOpen=true（没有再起 pi）");
    await sleep(900);
    ok(windowsOf(TITLE).length === 1, `窗口数量仍是 1（实到 ${windowsOf(TITLE).length}）`);

    const target = windowsOf(TITLE)[0];
    ok(!!target, "窗口仍可定位");
    if (target) {
      minimize(target.hwnd);
      await sleep(600);
      ok(windowsOf(TITLE)[0]?.iconic === true, "窗口已被最小化");
      const third = await openSession(FILE);
      ok(third.json.alreadyOpen === true, "第三次打开：仍然 alreadyOpen");
      await sleep(700);
      ok(windowsOf(TITLE)[0]?.iconic === false, "原窗口已从最小化还原（完全显示）");
      ok(windowsOf(TITLE).length === 1, "整个过程只有 1 个窗口");
    }

    // ---- C. 老窗口：标题已被 pi 抢成 `π - ...`，靠 pid + AttachConsole 认回来
    await api("/api/graph?file=" + encodeURIComponent(FILE2)); // 让 FILE2 也有图（不一定需要）
    const legacy = spawn("wt.exe", [
      "-w", "new", "-d", tmp, "--title", LEGACY_TITLE,
      "cmd", "/k", "node", path.join(tmp, "fake-pi-launcher.js"), "--session", FILE2,
    ], { detached: true, stdio: "ignore" });
    legacy.unref();
    // 假 pi 一启动就把标题抢成 π - fake-pi，所以“老窗口”只能按这个被抢后的标题找
    let legacyWins = [];
    for (let i = 0; i < 48; i++) {
      legacyWins = windowsOf(FAKE_TITLE);
      if (legacyWins.length) break;
      await sleep(250);
    }
    ok(legacyWins.length === 1, `已模拟出一个“老窗口”（标题被抢成了 ${FAKE_TITLE}，实到 ${legacyWins.length}）`);
    ok(windowsOf(LEGACY_TITLE).length === 0, "老窗口确实不叫规范标题（这就是要认回来的那种）");
    await api("/api/terms/scan", {});   // 逼服务端扫一次正在跑的 pi（平时是启动/定期/拉起后自动跑）

    const legacyOpen = await openSession(FILE2);
    ok(legacyOpen.json.alreadyOpen === true, "老窗口场景：认出了“这个会话已经有 pi 在跑”");
    ok(legacyOpen.json.focused === true, `老窗口场景：把原窗口调到了最前（focused=${legacyOpen.json.focused}）`);
    await sleep(600);
    ok(windowsOf(TITLE2).length === 1, `标题已被改回规范值「${TITLE2}」（实到 ${windowsOf(TITLE2).length}）`);
    ok(windowsOf(FAKE_TITLE).length === 0, "老窗口已经被改成规范标题（不再有无标题身份的窗口）");
  }
} catch (err) {
  ok(false, "异常：" + (err?.message || err));
} finally {
  closeAll(TITLE);
  closeAll(TITLE2);
  closeAll(LEGACY_TITLE);
  closeAll(FAKE_TITLE);
  ps(`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*fake-pi-launcher.js*' -and $_.CommandLine -like '*0192dddd*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
  child.kill();
  await sleep(400);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

console.log(fails ? `\n${fails} 项未通过` : "\n全部通过");
process.exit(fails ? 1 : 0);
