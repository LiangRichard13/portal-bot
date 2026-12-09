' Run an arbitrary node script in a hidden window.
' Usage: wscript.exe run-script-hidden.vbs <script.js>
' Propagates the node exit code so Task Scheduler reflects real failures.
On Error Resume Next
base = Replace(WScript.ScriptFullName, WScript.ScriptName, "")
If WScript.Arguments.Count = 0 Then WScript.Quit 2
target = WScript.Arguments(0)
If InStr(target, "\") = 0 Then target = base & target
Set fso = CreateObject("Scripting.FileSystemObject")
node = "node"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
  node = """C:\Program Files\nodejs\node.exe"""
End If
Set sh = CreateObject("WScript.Shell")
rc = sh.Run(node & " """ & target & """", 0, True)
If Err.Number <> 0 Then WScript.Quit 1
WScript.Quit rc
