' Run portal-login.js in a hidden window (called by scheduled task)
' Use absolute node path when available: scheduled tasks may not inherit the user PATH.
' Wait=True: keep wscript alive until node exits, so Task Scheduler's
' ExecutionTimeLimit and IgnoreNew actually observe the real run.
base = Replace(WScript.ScriptFullName, WScript.ScriptName, "")
Set fso = CreateObject("Scripting.FileSystemObject")
node = "node"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
  node = """C:\Program Files\nodejs\node.exe"""
End If
Set sh = CreateObject("WScript.Shell")
sh.Run node & " """ & base & "portal-login.js""", 0, True
