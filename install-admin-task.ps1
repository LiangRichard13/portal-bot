# 以【管理员身份】运行：创建计划任务（登录时检查 + 每晚 00:01 起每 10 分钟检查，持续 2 小时）
$logFile = 'C:\Users\Administrator\Desktop\projects\portal-bot\install-task-result.log'
try { "STARTED $(Get-Date -Format o)" | Out-File $logFile -Encoding utf8 } catch {}
$base   = $PSScriptRoot
if (-not $base) { $base = 'C:\Users\Administrator\Desktop\projects\portal-bot' }
$node   = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$script = Join-Path $base 'portal-login.js'

try {
    $ErrorActionPreference = 'Stop'
    if (-not (Test-Path $node))   { throw "找不到 node: $node" }
    if (-not (Test-Path $script)) { throw "找不到脚本: $script" }

    $vbs = Join-Path $base 'run-hidden.vbs'
    $action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument "`"$vbs`"" -WorkingDirectory $base
    $triggerAtLogon = New-ScheduledTaskTrigger -AtLogOn
    # Nightly: start 00:01, retry every 10 min for 2 hours (zero activity during daytime)
    $triggerNightly = New-ScheduledTaskTrigger -Daily -At '00:01'
    $repTemplate = New-ScheduledTaskTrigger -Once -At '00:01' `
        -RepetitionInterval (New-TimeSpan -Minutes 10) `
        -RepetitionDuration (New-TimeSpan -Hours 2)
    $triggerNightly.Repetition = $repTemplate.Repetition

    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest

    Register-ScheduledTask -TaskName 'PortalAutoLogin' `
        -Action $action -Trigger $triggerAtLogon, $triggerNightly `
        -Settings $settings -Principal $principal -Force | Out-Null

    "SUCCESS $(Get-Date -Format o) user=$env:USERDOMAIN\$env:USERNAME" | Out-File $logFile -Encoding utf8
    Write-Host "已创建计划任务 PortalAutoLogin"
} catch {
    "ERROR: $($_.Exception.Message)" | Out-File $logFile -Encoding utf8
    Write-Host "失败: $($_.Exception.Message)"
    exit 1
}
