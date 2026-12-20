# 安装「杠杠の导演台 5500 本地服务」开机无黑框静默常驻（仅当前用户 Startup，无需管理员权限）
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$svcMjs = (Get-ChildItem $PSScriptRoot -Filter '*.mjs' | Select-Object -First 1).FullName
if (-not $svcMjs) { throw "未找到本地服务 .mjs 文件" }
$nodeExe = (Get-Command node -ErrorAction Stop).Source
$startupDir = [Environment]::GetFolderPath('Startup')
$vbsPath = Join-Path $startupDir 'ganggang-director-5500.vbs'

$vbs = @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$repoRoot"
sh.Environment("PROCESS")("HOST") = "0.0.0.0"
sh.Run """$nodeExe"" ""$svcMjs""", 0, False
"@
# WScript 识别含中文路径的 .vbs 需用 UTF-16LE (Unicode) 编码，避免 UTF-8 无 BOM 乱码
[System.IO.File]::WriteAllText($vbsPath, $vbs, [System.Text.Encoding]::Unicode)
Write-Host "[OK] 已写入开机无黑框静默自启: $vbsPath"
Write-Host "     下次开机自动在后台静默启动 0.0.0.0:5500（重复启动会自动跳过，不占多进程）。"
