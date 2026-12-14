<#
  把一个已经存在的窗口从「被遮挡 / 最小化 / 被隐藏」拉到「完全显示 + 前台」。

  注意「被隐藏」：Edge 的 --app 窗口有时是 ShowWindow(SW_HIDE) 状态（IsWindowVisible=false、
  进程还在、它的 SSE 还连着），这时页面的存活探测还以为窗口开着。按 -Title 匹配时不能把这类
  窗口滤掉，否则会误报 not-found，调用方静默无操作。

  为什么需要它：浏览器里的 window.focus() 是**页面级**的，跨窗口、且不是用户手势触发时
  （比如服务端 SSE 通知逻辑视图切图）浏览器会直接丢掉；os 级窗口还压在其他窗口下面。
  node 服务是后台进程，SetForegroundWindow 会被前台锁拦住，所以这里补两件事：
    1) ShowWindow(SW_RESTORE) + SetWindowPos(HWND_TOP) —— 保证「完全显示」并升到 z 序顶部；
    2) AttachThreadInput + 注入一次 ALT 解锁前台锁 + SetForegroundWindow —— 保证「到前台」。
  ALT 只按下并立即抬起，不会在目标窗口里留下菜单状态。

  输出：一行 JSON（stdout）
    {"ok":true,"via":"title|process","hwnd":123,"pid":456,"title":"..."}
    {"ok":false,"reason":"not-found|platform|...","waited":1234}

  用法（由 focus-window.mjs 调用）：
    powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File focus-window.ps1 -Title "pi · 逻辑视图" -WaitMs 800
    powershell ... -File focus-window.ps1 -ProcessName WindowsTerminal,conhost -WaitMs 4000
#>
param(
  [string] $Title = "",
  [string] $ProcessName = "",   # 逗号分隔，如 "WindowsTerminal,conhost"
  [int] $WaitMs = 0,
  [int] $AdoptPid = 0,          # 把指定进程的“控制台标题”改成 $AdoptTitle
  [string] $AdoptTitle = "",
  [switch] $NoActivate,         # 只还原/置前，不抢键盘焦点（后台自动拉起窗口时用）
  [switch] $QueryForeground,    # 只输出当前前台窗口的 hwnd（拉起窗口前存一份）
  [switch] $Minimize,           # 把目标窗口改成“最小化但不激活”，可配合 PrevHwnd 把焦点还回去
  [int] $PrevHwnd = 0
)

if ($QueryForeground) {
  Add-Type @'
using System;using System.Runtime.InteropServices;
public class PiFg { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }
'@
  $h = [PiFg]::GetForegroundWindow()
  [Console]::Out.Write('{"hwnd":' + $h.ToInt64() + '}')
  exit 0
}

# -ProcessName 传进来是单个字符串（-File 调用不会按逗号拆数组），这里显式拆开
$procs = @($ProcessName -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" })

$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}

Add-Type -Namespace PiFocus -Name Native -MemberDefinition @'
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool alt);
  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern bool SetConsoleTitleW(string title);
'@

# -AdoptPid：把正在跑的那个 pi 进程的控制台标题改回我们的规范标题。
# pi 自己会把标题覆盖成 `π - <cwd>`（node process.title），导致“同一个会话”的窗口没法按标题定位；
# 附到它的控制台重设标题后，Windows Terminal 会立刻把窗口标题改回我们认识的那个。
if ($AdoptPid -gt 0) {
  $ok = $false
  $err = ""
  try {
    [void][PiFocus.Native]::FreeConsole()
    if ([PiFocus.Native]::AttachConsole([uint32] $AdoptPid)) {
      $ok = [PiFocus.Native]::SetConsoleTitleW($AdoptTitle)
      [void][PiFocus.Native]::FreeConsole()
    } else {
      $err = "attach-failed"
    }
  } catch { $err = $_.Exception.Message }
  Write-Output (@{ ok = [bool] $ok; pid = $AdoptPid; title = $AdoptTitle; reason = $err } | ConvertTo-Json -Compress)
  exit 0
}

function Get-Windows {
  $list = New-Object System.Collections.ArrayList
  $cb = [PiFocus.Native+EnumProc] {
    param([IntPtr] $h, [IntPtr] $l)
    try {
      # 故意不筛 IsWindowVisible：隐藏窗口也要能按标题认出来（见文件头注释），可见性记为 Vis
      $len = [PiFocus.Native]::GetWindowTextLengthW($h)
      if ($len -le 0) { return $true }
      $sb = New-Object System.Text.StringBuilder ($len + 2)
      [void][PiFocus.Native]::GetWindowTextW($h, $sb, $sb.Capacity)
      $procId = [uint32] 0
      [void][PiFocus.Native]::GetWindowThreadProcessId($h, [ref] $procId)
      [void]$list.Add([pscustomobject]@{
          H = $h; Pid = [int] $procId; Title = $sb.ToString()
          Vis = [bool] [PiFocus.Native]::IsWindowVisible($h)
        })
    } catch {}
    return $true
  }
  [void][PiFocus.Native]::EnumWindows($cb, [IntPtr]::Zero)
  return $list
}

function Start-Time($procId) {
  try {
    $p = Get-Process -Id $procId -ErrorAction Stop
    if ($p.StartTime) { return $p.StartTime }
  } catch {}
  return [datetime]::MinValue
}

function Activate($h) {
  if (-not [PiFocus.Native]::IsWindowVisible($h)) {
    # 隐藏窗口：SW_RESTORE 对它无效，必须先 SW_SHOW
    [void][PiFocus.Native]::ShowWindowAsync($h, 5)
    Start-Sleep -Milliseconds 60
  }
  if ([PiFocus.Native]::IsIconic($h)) {
    [void][PiFocus.Native]::ShowWindowAsync($h, 9)   # SW_RESTORE：最小化 -> 正常显示
    Start-Sleep -Milliseconds 80
  }
  if ($Minimize) {
    # 新拉起的终端窗口默认会把人正在打字的焦点抢走：改成 SW_SHOWMINNOACTIVE，
    # 再把焦点还给拉起之前的前台窗口（$PrevHwnd）
    [void][PiFocus.Native]::ShowWindowAsync($h, 7)   # SW_SHOWMINNOACTIVE
    if ($PrevHwnd -ne 0) { [void][PiFocus.Native]::SetForegroundWindow([IntPtr]::new($PrevHwnd)) }
    return "min-noactivate"
  }
  if ($NoActivate) {
    # 只提升 z 序 / 显示，但不激活（SWP_NOACTIVATE）——用户正在另一个窗口打字时不会被打断
    [void][PiFocus.Native]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x53)   # NOSIZE|NOMOVE|NOACTIVATE|SHOWWINDOW
    return "raised-noactivate"
  }
  # SWP_NOSIZE(1) | SWP_NOMOVE(2) | SWP_SHOWWINDOW(0x40)：只升 z 序，不改大小/位置
  [void][PiFocus.Native]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x43)
  [void][PiFocus.Native]::BringWindowToTop($h)
  if ([PiFocus.Native]::SetForegroundWindow($h)) { return "foreground" }

  # 前台锁：先 AttachThreadInput 到当前前台窗口的线程，注入一次 ALT 解锁，再抢前台
  $fg = [PiFocus.Native]::GetForegroundWindow()
  $fgPid = [uint32] 0
  $fgTid = 0
  try { if ($fg -and $fg.ToInt64() -ne 0) { $fgTid = [PiFocus.Native]::GetWindowThreadProcessId($fg, [ref] $fgPid) } } catch {}
  $me = [PiFocus.Native]::GetCurrentThreadId()
  $attached = $false
  try {
    if ($fgTid -ne 0 -and $fgTid -ne $me) { $attached = [PiFocus.Native]::AttachThreadInput($me, $fgTid, $true) }
    [PiFocus.Native]::keybd_event(0x12, 0, 0, [IntPtr]::Zero)   # ALT down
    [PiFocus.Native]::keybd_event(0x12, 0, 2, [IntPtr]::Zero)   # ALT up
    if ([PiFocus.Native]::SetForegroundWindow($h)) { return "attach-alt" }
    [PiFocus.Native]::SwitchToThisWindow($h, $true)
    Start-Sleep -Milliseconds 60
    if ([PiFocus.Native]::GetForegroundWindow() -eq $h) { return "switch" }
  } finally {
    if ($attached -and $fgTid -ne 0) { [void][PiFocus.Native]::AttachThreadInput($me, $fgTid, $false) }
  }
  return "raised"
}

$started = Get-Date
$deadline = $started.AddMilliseconds([Math]::Max(0, $WaitMs))
$best = $null
$via = ""

while ($true) {
  $wins = Get-Windows
  if ($Title) { $wins = @($wins | Where-Object { $_.Title.IndexOf($Title, [StringComparison]::OrdinalIgnoreCase) -ge 0 }) }
  # 只按进程名找人（终端兜底）时不认隐藏窗口：conhost 之类会有一堆隐形壳窗口
  if (-not $Title) { $wins = @($wins | Where-Object { $_.Vis }) }
  if ($procs.Count -gt 0) {
    $wins = @($wins | Where-Object {
        $n = ""
        try { $n = (Get-Process -Id $_.Pid -ErrorAction Stop).ProcessName } catch {}
        ($procs -contains $n)
      })
  }
  if ($wins.Count -gt 0) {
    # 同标题多扇窗：先挑“看得见且没最小化”的（用户真正在用的那扇），再让进程启动时间最新的（刚拉起的）胜出
    $pool = @($wins | Where-Object { $_.Vis -and -not [PiFocus.Native]::IsIconic($_.H) })
    if ($pool.Count -eq 0) { $pool = @($wins | Where-Object { -not [PiFocus.Native]::IsIconic($_.H) }) }
    if ($pool.Count -eq 0) { $pool = @($wins) }
    $best = $null
    $bestStart = [datetime]::MinValue
    foreach ($w in $pool) {
      $st = Start-Time $w.Pid
      if ((-not $best) -or ($st -gt $bestStart)) { $best = $w; $bestStart = $st }
    }
    $via = if ($Title) { "title" } else { "process" }
    break
  }
  if ((Get-Date) -ge $deadline) { break }
  Start-Sleep -Milliseconds 150
}

$waited = [int]((Get-Date) - $started).TotalMilliseconds
if (-not $best) {
  Write-Output (@{ ok = $false; reason = "not-found"; waited = $waited } | ConvertTo-Json -Compress)
  exit 0
}

$how = "none"
for ($i = 0; $i -lt 3; $i++) {
  if ($i -gt 0) { Start-Sleep -Milliseconds 200 }
  try { $how = Activate $best.H } catch { $how = "error: " + $_.Exception.Message }
  if ($how -ne "raised") { break }
}

# 前台切换是异步的：SetForegroundWindow 返回成功时 GetForegroundWindow 还可能报旧窗口，
# 所以轮询最多 400ms 再判定（不轮询会导致误报 ok=false，调用方又去抢别的窗口）。
$isFg = $false
for ($i = 0; $i -lt 8; $i++) {
  if ([PiFocus.Native]::GetForegroundWindow() -eq $best.H) { $isFg = $true; break }
  Start-Sleep -Milliseconds 50
}
$iconic = [bool] [PiFocus.Native]::IsIconic($best.H)
# 成功口径：窗口找到了、且已经不是“最小化”状态（“被遮挡 -> 完全显示”）；foreground 只作诊断字段
$ok = (-not $iconic) -and ($how -ne "none") -and ($how -notlike "error:*")
$result = @{
  ok = [bool] $ok; via = $via; how = $how; foreground = [bool] $isFg;
  iconic = $iconic;
  hwnd = $best.H.ToInt64(); pid = $best.Pid; title = $best.Title; waited = $waited
}
Write-Output ($result | ConvertTo-Json -Compress)
exit 0
