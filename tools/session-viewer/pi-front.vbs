' pi 前端启动器（桌面 Pi.lnk 用）：无窗口运行 node pi-front.mjs
' 打开的是 pi 前端「历史会话」独立视图窗口，不是 pi 会话；要开会话用前端里的「＋ 新建会话」。
Option Explicit
Dim sh, fso, dir, node, cmd
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
node = "node"
Dim p
p = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If fso.FileExists(p) Then node = p

cmd = """" & node & """ """ & dir & "\pi-front.mjs"""
sh.CurrentDirectory = dir
sh.Run cmd, 0, False
