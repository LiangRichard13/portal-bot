' 无窗口启动守护进程（daemon.js），依赖 Node 已在 PATH 中
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.Run "node " & Chr(34) & base & "\daemon.js" & Chr(34), 0, False
