' 以隐藏窗口方式运行 portal-login.js（供计划任务调用，避免弹出控制台窗口）
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.Run "node """ & base & "\portal-login.js""", 0, False
