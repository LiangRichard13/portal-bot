' Start daemon.js in a hidden window (no admin required)
base = Replace(WScript.ScriptFullName, WScript.ScriptName, "")
Set sh = CreateObject("WScript.Shell")
sh.Run "node """ & base & "daemon.js""", 0, False
