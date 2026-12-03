# 以【管理员身份】运行：创建系统级计划任务，每 2 分钟检查并登录
$base   = $PSScriptRoot
$node   = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$script = Join-Path $base 'portal-login.js'
$logFile = Join-Path $base 'install-task-result.log'

try {
    $ErrorActionPreference = 'Stop'
    if (-not (Test-Path $node))   { throw "找不到 node: $node" }
    if (-not (Test-Path $script)) { throw "找不到脚本: $script" }

    $vbs = Join-Path $base 'run-hidden.vbs'
    $action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument "`"$vbs`"" -WorkingDirectory $base
    $triggerAtLogon = New-ScheduledTaskTrigger -AtLogOn
    $triggerRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date) `
        -RepetitionInterval (New-TimeSpan -Minutes 2) `
        -RepetitionDuration (New-TimeSpan -Days 3650)

    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest

    Register-ScheduledTask -TaskName 'PortalAutoLogin' `
        -Action $action -Trigger $triggerAtLogon, $triggerRepeat `
        -Settings $settings -Principal $principal -Force | Out-Null

    "SUCCESS $(Get-Date -Format o) user=$env:USERDOMAIN\$env:USERNAME" | Out-File $logFile -Encoding utf8
    Write-Host "已创建计划任务 PortalAutoLogin"
} catch {
    "ERROR: $($_.Exception.Message)" | Out-File $logFile -Encoding utf8
    Write-Host "失败: $($_.Exception.Message)"
    exit 1
}
