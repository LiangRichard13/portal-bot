# Create nightly scheduled task (run as Administrator)
# Schedule is read from config.json: schedule.startTime / intervalMinutes / durationHours
# Defaults: 00:20 start, every 15 min, for 8 hours (avoids the 00:00 mass-logout storm
# and leaves the 00:00-00:20 offline window for the night experiment exp/install-night-test.ps1)
$base = $PSScriptRoot
if (-not $base) { $base = 'C:\Users\Administrator\Desktop\projects\portal-bot' }
$logFile = Join-Path $base 'install-task-result.log'
try { "STARTED $(Get-Date -Format o)" | Out-File $logFile -Encoding utf8 } catch {}
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$script = Join-Path $base 'portal-login.js'

# Read schedule from config.json (fallbacks if missing)
$cfgPath = Join-Path $base 'config.json'
$schedule = $null
try { $schedule = (Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json).schedule } catch {}
$startTime = if ($schedule -and $schedule.startTime) { [string]$schedule.startTime } else { '00:20' }
$intervalMin = if ($schedule -and $schedule.intervalMinutes) { [int]$schedule.intervalMinutes } else { 15 }
$durationH = if ($schedule -and $schedule.durationHours) { [double]$schedule.durationHours } else { 8 }

try {
    $ErrorActionPreference = 'Stop'
    if (-not (Test-Path $node))   { throw "node not found: $node" }
    if (-not (Test-Path $script)) { throw "script not found: $script" }

    $vbs = Join-Path $base 'run-hidden.vbs'
    $action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument "`"$vbs`"" -WorkingDirectory $base
    $triggerAtLogon = New-ScheduledTaskTrigger -AtLogOn
    $triggerNightly = New-ScheduledTaskTrigger -Daily -At $startTime
    $repTemplate = New-ScheduledTaskTrigger -Once -At $startTime `
        -RepetitionInterval (New-TimeSpan -Minutes $intervalMin) `
        -RepetitionDuration ([TimeSpan]::FromMinutes([int]($durationH * 60)))
    $triggerNightly.Repetition = $repTemplate.Repetition

    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -WakeToRun `
        -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15)

    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest

    Register-ScheduledTask -TaskName 'PortalAutoLogin' `
        -Action $action -Trigger $triggerAtLogon, $triggerNightly `
        -Settings $settings -Principal $principal -Force | Out-Null

    "SUCCESS $(Get-Date -Format o) user=$env:USERDOMAIN\$env:USERNAME start=$startTime interval=${intervalMin}m duration=${durationH}h" | Out-File $logFile -Encoding utf8
    Write-Host "Scheduled task PortalAutoLogin created: start $startTime, every $intervalMin min, for $durationH h"
} catch {
    "ERROR: $($_.Exception.Message)" | Out-File $logFile -Encoding utf8
    Write-Host "Failed: $($_.Exception.Message)"
    exit 1
}
