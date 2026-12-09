# Install a one-off night test for the account/password fallback (T9).
# Temporarily disables PortalAutoLogin; T9 restores the network itself via portal-login.js.
# Run as Administrator. To revert manually:
#   powershell -ExecutionPolicy Bypass -File .\install-night-test.ps1 -Restore
param([switch]$Restore)

$ErrorActionPreference = 'Stop'
$base = $PSScriptRoot
if (-not $base) { $base = 'C:\Users\Administrator\Desktop\projects\portal-bot' }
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

# 1. disable tonight's normal task
Disable-ScheduledTask -TaskName 'PortalAutoLogin' | Out-Null
Write-Output 'PortalAutoLogin disabled.'

# 2. one-off test at the next 00:10
$start = (Get-Date).Date.AddMinutes(10)
if ($start -lt (Get-Date)) { $start = $start.AddDays(1) }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '" "' + $target + '"')
$trigger = New-ScheduledTaskTrigger -Once -At $start
$settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 20)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName 'PortalBotNightTest' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

Write-Output ('Night test scheduled at ' + $start.ToString('yyyy-MM-dd HH:mm') + ' (PortalBotNightTest).')
Write-Output 'Next morning: check exp\night-account-result.json, then run this script with -Restore.'
