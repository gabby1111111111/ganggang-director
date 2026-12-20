# 安装「杠杠の导演台 5500 本地服务」开机无黑框静默常驻（仅当前用户 Startup，无需管理员权限）
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$svcMjs = (Get-ChildItem $PSScriptRoot -Filter '*.mjs' | Select-Object -First 1).FullName
if (-not $svcMjs) { throw "未找到本地服务 .mjs 文件" }
$nodeExe = (Get-Command node -ErrorAction Stop).Source
$startupDir = [Environment]::GetFolderPath('Startup')
$vbsPath = Join-Path $startupDir 'ganggang-director-5500.vbs'

$envFile = Join-Path $PSScriptRoot '.env.local'
$envLines = @('sh.Environment("PROCESS")("HOST") = "0.0.0.0"')
if (Test-Path $envFile) {
  $seenHost = $false
  foreach ($raw in [System.IO.File]::ReadAllLines($envFile, [System.Text.Encoding]::UTF8)) {
    $line = $raw.Trim()
    if (-not $line -or $line.StartsWith('#')) { continue }
    $idx = $line.IndexOf('=')
    if ($idx -le 0) { continue }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1)
    if ($k -eq 'HOST') { $seenHost = $true }
    $kEsc = $k.Replace('"', '""')
    $vEsc = $v.Replace('"', '""')
    $envLines += "sh.Environment(""PROCESS"")(""$kEsc"") = ""$vEsc"""
  }
  if ($seenHost) { $envLines = $envLines[1..($envLines.Length - 1)] }
} else {
  Write-Host "[WARN] 未找到 $envFile，仅设置 HOST=0.0.0.0；请参考 工具\本地服务配置.md"
}
$envBlock = $envLines -join "`r`n"

$vbs = @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$repoRoot"
$envBlock
sh.Run """$nodeExe"" ""$svcMjs""", 0, False
"@
# WScript 识别含中文路径的 .vbs 需用 UTF-16LE (Unicode) 编码，避免 UTF-8 无 BOM 乱码
[System.IO.File]::WriteAllText($vbsPath, $vbs, [System.Text.Encoding]::Unicode)
Write-Host "[OK] 已写入开机无黑框静默自启: $vbsPath"
Write-Host "     下次开机自动在后台静默启动 0.0.0.0:5500（重复启动会自动跳过，不占多进程）。"
