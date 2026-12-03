' 看门狗：每 2 分钟检查 daemon 心跳，超过 5 分钟没更新就重新拉起 daemon
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
hb = base & "\heartbeat.txt"
daemon = base & "\daemon.js"

Do
  need = True
  If fso.FileExists(hb) Then
    ageMin = DateDiff("n", fso.GetFile(hb).DateLastModified, Now)
    If ageMin < 5 Then need = False
  End If
  If need Then
    On Error Resume Next
    sh.Run "node " & Chr(34) & daemon & Chr(34), 0, False
    On Error GoTo 0
  End If
  WScript.Sleep 120000
Loop
