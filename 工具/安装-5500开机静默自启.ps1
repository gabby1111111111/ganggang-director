# 安装「杠杠の导演台 5500 本地服务」开机无黑框静默常驻（仅当前用户 Startup，无需管理员权限）
# 只改本文件与 工具\launch.cjs：生成的 .vbs 里不写任何密钥，变量名与原始值一律不进日志。
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot 'launch.cjs'
$svcMjs = Join-Path $PSScriptRoot '本地服务.mjs'
if (-not (Test-Path -LiteralPath $svcMjs)) { throw "未找到本地服务：$svcMjs" }
if (-not (Test-Path -LiteralPath $launcher)) { throw "未找到共享启动器：$launcher（本单新增，缺了就装不了）" }
$nodeExe = (Get-Command node -ErrorAction Stop).Source
$startupDir = [Environment]::GetFolderPath('Startup')
$vbsPath = Join-Path $startupDir 'ganggang-director-5500.vbs'
$envFile = Join-Path $PSScriptRoot '.env.local'

# 监听口径与缺省回环都交给 launch.cjs 判定，两个入口不会各说一套；只拿到 warn 文案，不含任何键值。
$listen = $null
try {
  $listenRaw = & $nodeExe $launcher 'env' '--json' 2>$null | Out-String
  $listen = $listenRaw | ConvertFrom-Json
} catch {
  $listen = $null
}
$listenHost = if ($listen -and $listen.host) { [string]$listen.host } else { '127.0.0.1' }
$listenPort = if ($listen -and $listen.port) { [string]$listen.port } else { '5500' }
$loopback = if ($listen -and $null -ne $listen.loopback) { [bool]$listen.loopback } else { $true }

if (Test-Path -LiteralPath $envFile) {
  Write-Host "[OK] 已找到 $envFile：开机时由 launch.cjs 在进程内重新解析（含 BOM、引号、= ! % 空格、注释、空值）。"
} else {
  Write-Host "[WARN] 未找到 $envFile，开机后按回环 $listenHost`:$listenPort 启动；需要外部路径或密钥时参考 工具\本地服务配置.md。"
}
foreach ($w in @($listen.warnings)) {
  if ($w) { Write-Host "[WARN] $w" }
}
if ($loopback) {
  Write-Host "[INFO] 只监听回环 $listenHost`:$listenPort（仅本机可访问，不需要令牌）。"
} else {
  Write-Host "[INFO] 监听 $listenHost`:$listenPort（局域网可访问）：.env.local 必须同时配置 DIRECTOR_TOKEN 与 DIRECTOR_ALLOWED_ORIGINS。"
}

# VBS 里只保留三件事：工作目录、静默拉起、以及「配置文件就是工具目录里那一份」的约定。
# launch.cjs 自己读 工具\.env.local，所以这里不读它的内容、也不写任何明文密钥进 Startup。
# 注意结尾处不要给 service 加引号：.vbs 里多一对引号会被当成参数里的一部分。
$vbs = @"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$repoRoot"
sh.Run """$nodeExe"" ""$launcher"" service", 0, False
"@
# WScript 识别含中文路径的 .vbs 需用 UTF-16LE (Unicode) 编码，避免 UTF-8 无 BOM 乱码
[System.IO.File]::WriteAllText($vbsPath, $vbs, [System.Text.Encoding]::Unicode)
Write-Host "[OK] 已写入开机无黑框静默自启: $vbsPath"
Write-Host "     下次开机自动在后台静默启动（重复启动会自动跳过，不占多进程）。"
Write-Host "     旧版 .vbs 里写死了明文环境变量：请重新运行本脚本覆盖安装，旧文件才会被替换。"
