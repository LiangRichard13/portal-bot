# Find DingTalk WebDialogView window and click the blue login button.
# Modes:
#   (none)      : find + click; prints a single token on the last line
#   -QueryOnly  : only report window presence (WINDOW=WxH / NO_WINDOW / LOCKED / AMBIGUOUS)
#   -DryRun     : find + report target, do not click
# Tokens: NO_WINDOW / LOCKED / AMBIGUOUS / WINDOW=WxH / CLICKED_PIXEL / CLICKED_FIXED / FAILED_*
# Keep this file pure ASCII.
param([switch]$QueryOnly, [switch]$DryRun)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class DD {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
[void][DD]::SetProcessDPIAware()

# Locked screen check: cannot open the input desktop when Winlogon owns it.
$desk = [DD]::OpenInputDesktop(0, $false, 0x0100)
if ($desk -eq [IntPtr]::Zero) { Write-Output 'LOCKED'; exit 2 }
[void][DD]::CloseDesktop($desk)

function Get-DialogWindows {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $children = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $dtPids = @(Get-Process DingTalk -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  $list = @()
  foreach ($w in $children) {
    if ($w.Current.ClassName -ne 'WebDialogView') { continue }
    if ($dtPids -notcontains $w.Current.ProcessId) { continue }
    $hwnd = [IntPtr]$w.Current.NativeWindowHandle
    if (-not [DD]::IsWindowVisible($hwnd)) { continue }
    $r = New-Object DD+RECT
    if (-not [DD]::GetWindowRect($hwnd, [ref]$r)) { continue }
    $wd = $r.Right - $r.Left
    $ht = $r.Bottom - $r.Top
    if ($wd -lt 200 -or $ht -lt 200) { continue }
    $list += [pscustomobject]@{ Hwnd = $hwnd; Left = $r.Left; Top = $r.Top; Wd = $wd; Ht = $ht; Iconic = [DD]::IsIconic($hwnd) }
  }
  return $list
}

$wins = @(Get-DialogWindows)
if ($wins.Count -eq 0) { Write-Output 'NO_WINDOW'; exit 1 }
if ($wins.Count -gt 1) { Write-Output 'AMBIGUOUS'; exit 3 }

$w = $wins[0]
if ($QueryOnly) { Write-Output ("WINDOW={0}x{1}" -f $w.Wd, $w.Ht); exit 0 }

if ($w.Iconic) {
  [void][DD]::ShowWindow($w.Hwnd, 9)
  Start-Sleep -Milliseconds 800
  $wins = @(Get-DialogWindows)
  if ($wins.Count -lt 1) { Write-Output 'NO_WINDOW'; exit 1 }
  $w = $wins[0]
}

# Bring to foreground; if it refuses, do not blind-click.
[void][DD]::SetForegroundWindow($w.Hwnd)
Start-Sleep -Milliseconds 700
if ([DD]::GetForegroundWindow() -ne $w.Hwnd) {
  [void][DD]::SetForegroundWindow($w.Hwnd)
  Start-Sleep -Milliseconds 500
  if ([DD]::GetForegroundWindow() -ne $w.Hwnd) { Write-Output 'FAILED_FG'; exit 4 }
}
Start-Sleep -Milliseconds 1500

function Click-At([int]$x, [int]$y) {
  if (-not [DD]::SetCursorPos($x, $y)) { return $false }
  Start-Sleep -Milliseconds 250
  [DD]::mouse_event(0x0002, 0, 0, 0, 0)
  [DD]::mouse_event(0x0004, 0, 0, 0, 0)
  return $true
}

# Prefer pixel scan (accurate); fall back to fixed relative position if the screen is not capturable.
$target = $null
$mode = 'pixel'
$bmp = New-Object System.Drawing.Bitmap($w.Wd, $w.Ht)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$captured = $true
try { $g.CopyFromScreen($w.Left, $w.Top, 0, 0, $bmp.Size) } catch { $captured = $false }
$bestRow = -1; $bestCount = 0; $bestMinX = 0; $bestMaxX = 0
if ($captured) {
  for ($y = [int]($w.Ht * 0.45); $y -lt [int]($w.Ht * 0.9); $y++) {
    $minX = 99999; $maxX = -1; $cnt = 0
    for ($x = 0; $x -lt $w.Wd; $x++) {
      $c = $bmp.GetPixel($x, $y)
      if ($c.B -gt 180 -and $c.R -lt 120 -and $c.G -gt 80 -and $c.G -lt 190) {
        if ($x -lt $minX) { $minX = $x }
        if ($x -gt $maxX) { $maxX = $x }
        $cnt++
      }
    }
    if ($cnt -gt $bestCount) { $bestCount = $cnt; $bestRow = $y; $bestMinX = $minX; $bestMaxX = $maxX }
  }
}
$bmp.Dispose(); $g.Dispose()

if ($bestRow -ge 0 -and $bestCount -ge 50) {
  $target = @{ X = $w.Left + [int](($bestMinX + $bestMaxX) / 2); Y = $w.Top + $bestRow }
} elseif (-not $captured) {
  # Only blind-click when the screen truly cannot be captured (locked / occluded capture failure).
  # If capture worked but no blue button was found (still loading / theme changed), do NOT click.
  $mode = 'fixed'
  $target = @{ X = $w.Left + [int]($w.Wd / 2); Y = $w.Top + [int]($w.Ht * 0.71) }
} else {
  Write-Output ("FAILED_NO_TARGET COUNT={0}" -f $bestCount)
  exit 7
}

Write-Output ("TARGET={0},{1} MODE={2} COUNT={3}" -f $target.X, $target.Y, $mode, $bestCount)
if ($DryRun) { exit 0 }

if (-not (Click-At $target.X $target.Y)) { Write-Output 'FAILED_CURSOR'; exit 5 }
Start-Sleep -Milliseconds 2000

$still = @(Get-DialogWindows)
if ($still.Count -eq 0) {
  if ($mode -eq 'pixel') { Write-Output 'CLICKED_PIXEL'; exit 0 }
  Write-Output 'CLICKED_FIXED'; exit 0
}

# Still open: one retry at the same target, then report.
if (-not (Click-At $target.X $target.Y)) { Write-Output 'FAILED_CURSOR'; exit 5 }
Start-Sleep -Milliseconds 2500
$still2 = @(Get-DialogWindows)
if ($still2.Count -eq 0) {
  if ($mode -eq 'pixel') { Write-Output 'CLICKED_PIXEL'; exit 0 }
  Write-Output 'CLICKED_FIXED'; exit 0
}
Write-Output 'FAILED_STILL_OPEN'
exit 6
