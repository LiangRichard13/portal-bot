' Watchdog: check daemon heartbeat every 2 min, restart daemon if stale (>5 min)
base = Replace(WScript.ScriptFullName, WScript.ScriptName, "")
hb = base & "heartbeat.txt"
daemon = base & "daemon.js"
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

Do
  need = True
  If fso.FileExists(hb) Then
    ageMin = DateDiff("n", fso.GetFile(hb).DateLastModified, Now)
    If ageMin < 5 Then need = False
  End If
  If need Then
    On Error Resume Next
    sh.Run "node """ & daemon & """", 0, False
    On Error GoTo 0
  End If
  WScript.Sleep 120000
Loop
