# Install a one-off night test for the account/password fallback (T9).
# The main task PortalAutoLogin stays ENABLED as a safety net - it must start at
# 00:20 or later (config.json schedule.startTime), so the 00:00-00:20 offline
# window stays intact for the 00:10 experiment. T9 restores the network itself
# via portal-login.js if the account login fails.
# Run as Administrator. To revert manually:
#   powershell -ExecutionPolicy Bypass -File .\install-night-test.ps1 -Restore
param([switch]$Restore)

$ErrorActionPreference = 'Stop'
$base = $PSScriptRoot
if (-not $base) { $base = 'C:\Users\Administrator\Desktop\projects\portal-bot\exp' }
$root = Split-Path $base -Parent
$vbs = Join-Path $root 'run-script-hidden.vbs'
$target = Join-Path $base 't9-night-account.js'

if ($Restore) {
  Enable-ScheduledTask -TaskName 'PortalAutoLogin' -ErrorAction SilentlyContinue | Out-Null
  Unregister-ScheduledTask -TaskName 'PortalBotNightTest' -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output 'Restored: PortalAutoLogin enabled, PortalBotNightTest removed.'
  exit 0
}

if (-not (Test-Path $target)) { throw "Missing $target" }
if (-not (Test-Path $vbs)) { throw "Missing $vbs" }

# 0. safety check: the main task must not fire before the experiment window closes.
# Its first run at schedule.startTime would authenticate and kill the offline
# window before T9 even starts. Warn loudly if startTime is earlier than 00:20.
$cfgPath = Join-Path $root 'config.json'
$startTime = $null
try { $startTime = [string]((Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json).schedule.startTime) } catch {}
if ($startTime -and (([TimeSpan]::Parse($startTime)) -lt ([TimeSpan]::FromMinutes(20)))) {
  Write-Warning ("PortalAutoLogin starts at $startTime - earlier than 00:20. It will restore the network before/while the 00:10 experiment runs and the test will be void (step=not_offline). Fix config.json schedule.startTime and re-run install-admin-task.ps1 first.")
}

# PortalAutoLogin is intentionally left enabled (safety net if T9 crashes hard).

# 1. one-off test at the next 00:10
$start = (Get-Date).Date.AddMinutes(10)
if ($start -lt (Get-Date)) { $start = $start.AddDays(1) }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '" "' + $target + '"')
$trigger = New-ScheduledTaskTrigger -Once -At $start
$settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 20)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName 'PortalBotNightTest' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

Write-Output ('Night test scheduled at ' + $start.ToString('yyyy-MM-dd HH:mm') + ' (PortalBotNightTest).')
Write-Output 'Next morning: check exp\night-account-result.json, then run this script with -Restore.'
