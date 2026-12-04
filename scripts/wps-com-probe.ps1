# Windows WPS COM 三路探活（B260 / B241 残留项）
#
# 只读探测，不写任何用户数据。回答三件事：
#   1. 装没装：常见安装目录与卸载注册表项；
#   2. 三路 ProgID（KET.Application / KWPS.Application / WPS.Application）哪一路可实例化；
#   3. 可选：用 KET.Application 真开一份 XLSX，逐格读 Formula/Value2，验证缓存值与错误码。
#
# 用法（Windows PowerShell 5.1+，普通权限即可）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\wps-com-probe.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\wps-com-probe.ps1 `
#       -XlsxPath data\tmp\wps-b241-sample.xlsx -OpenWorkbook
#
# 结论行以 [VERDICT] 开头；明细行以 [WPS-PROBE] / [WPS-CELL] 开头，便于人工或自动化判读。

param(
  [string]$XlsxPath = '',
  [switch]$OpenWorkbook
)

$ErrorActionPreference = 'Continue'

Write-Output '[WPS-PROBE] === install directories ==='
$roots = @(
  "$env:ProgramFiles\Kingsoft\WPS Office",
  "${env:ProgramFiles(x86)}\Kingsoft\WPS Office",
  "$env:LOCALAPPDATA\Kingsoft\WPS Office"
)
$dirHit = $false
foreach ($root in $roots) {
  if (-not (Test-Path -LiteralPath $root)) { continue }
  foreach ($exe in @('office6\et.exe', 'et.exe', 'office6\wps.exe', 'wps.exe')) {
    $full = Join-Path $root $exe
    if (Test-Path -LiteralPath $full) {
      $dirHit = $true
      Write-Output ("[WPS-PROBE] DIR HIT {0}" -f $full)
    }
  }
}
if (-not $dirHit) { Write-Output '[WPS-PROBE] DIR MISS (no known install directory)' }

Write-Output '[WPS-PROBE] === uninstall registry ==='
$uninstallKeys = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$regHit = $false
foreach ($key in $uninstallKeys) {
  Get-ItemProperty -Path $key -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -match 'WPS|Kingsoft|金山' } |
    ForEach-Object {
      $regHit = $true
      Write-Output ("[WPS-PROBE] REG HIT {0} | {1} | {2}" -f $_.DisplayName, $_.DisplayVersion, $_.InstallLocation)
    }
}
if (-not $regHit) { Write-Output '[WPS-PROBE] REG MISS (no WPS uninstall entry)' }

Write-Output '[WPS-PROBE] === three COM ProgIDs ==='
$hits = @()
foreach ($progid in @('KET.Application', 'KWPS.Application', 'WPS.Application')) {
  $app = $null
  try {
    $app = New-Object -ComObject $progid -ErrorAction Stop
    $ver = $null
    try { $ver = $app.Version } catch { }
    $hits += $progid
    Write-Output ("[WPS-PROBE] PROGID {0} = HIT version={1}" -f $progid, $ver)
  } catch {
    Write-Output ("[WPS-PROBE] PROGID {0} = MISS ({1})" -f $progid, $_.Exception.Message)
  } finally {
    if ($null -ne $app) {
      try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch { }
    }
  }
}

if ($OpenWorkbook) {
  Write-Output '[WPS-PROBE] === open workbook via KET.Application ==='
  if (-not (Test-Path -LiteralPath $XlsxPath)) {
    Write-Output ("[WPS-PROBE] OPEN = SKIP (path missing: {0})" -f $XlsxPath)
  } elseif ($hits -notcontains 'KET.Application') {
    Write-Output '[WPS-PROBE] OPEN = SKIP (KET.Application unavailable)'
  } else {
    $app = $null
    $wb = $null
    try {
      $app = New-Object -ComObject 'KET.Application' -ErrorAction Stop
      try { $app.Visible = $false } catch { }
      try { $app.DisplayAlerts = $false } catch { }
      $wb = $app.Workbooks.Open((Resolve-Path -LiteralPath $XlsxPath).Path)
      $ws = $wb.Worksheets.Item(1)
      foreach ($addr in @('B4', 'B5', 'B6', 'B7', 'B8', 'B11', 'B13', 'B14', 'B15')) {
        try {
          $cell = $ws.Range($addr)
          Write-Output ("[WPS-CELL] {0} formula={1} value={2}" -f $addr, $cell.Formula, $cell.Value2)
        } catch {
          Write-Output ("[WPS-CELL] {0} = READ FAIL ({1})" -f $addr, $_.Exception.Message)
        }
      }
      Write-Output '[WPS-PROBE] OPEN = OK'
    } catch {
      Write-Output ("[WPS-PROBE] OPEN = FAIL ({0})" -f $_.Exception.Message)
    } finally {
      if ($null -ne $wb) { try { $wb.Close($false) } catch { } }
      if ($null -ne $app) {
        try { $app.Quit() } catch { }
        try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch { }
      }
    }
  }
}

if ($hits.Count -gt 0) {
  Write-Output ("[VERDICT] WPS_COM_HIT={0}/3 ({1})" -f $hits.Count, ($hits -join ','))
} else {
  Write-Output '[VERDICT] WPS_COM_MISS=0/3 (三路均未命中，Windows WPS 半边如实未验)'
}
