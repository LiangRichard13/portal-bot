' Run portal-login.js in a hidden window (called by scheduled task)
base = Replace(WScript.ScriptFullName, WScript.ScriptName, "")
Set sh = CreateObject("WScript.Shell")
sh.Run "node """ & base & "portal-login.js""", 0, False
