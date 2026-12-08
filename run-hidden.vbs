' Run portal-login.js in a hidden window (called by scheduled task)
' Use absolute node path when available; propagate the node exit code so
' Task Scheduler/LastTaskResult reflects real failures.
On Error Resume Next
base = Replace(WScript.ScriptFullName, WScript.ScriptName, "")
Set fso = CreateObject("Scripting.FileSystemObject")
node = "node"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
  node = """C:\Program Files\nodejs\node.exe"""
End If
Set sh = CreateObject("WScript.Shell")
rc = sh.Run(node & " """ & base & "portal-login.js""", 0, True)
If Err.Number <> 0 Then
  WScript.Quit 1
End If
WScript.Quit rc
