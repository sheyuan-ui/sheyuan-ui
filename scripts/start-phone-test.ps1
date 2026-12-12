#Requires -Version 5.1
<#
  独立手机链路试跑：新建专用数据库和临时管理员，启动真实服务端及非 mock 前端。
  已占用端口时退出，不终止用户已有服务。进程号和日志保存在本次试跑目录。
#>
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$nodePath = (Get-Command node -ErrorAction Stop).Source

foreach ($testPort in @(8080, 5174)) {
    $listeners = netstat -ano -p tcp | Select-String (':' + $testPort + '\s+.*LISTENING')
    if ($listeners) { throw "端口 $testPort 已占用；请先检查已有服务，本脚本不会终止它。" }
}

$runName = 'phone-test-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
$trialRoot = Join-Path $projectRoot ('server\data\' + $runName)
New-Item -ItemType Directory -Path $trialRoot | Out-Null
$env:HELMET_HUB_DB = Join-Path $trialRoot 'helmet-hub.db'
$env:HELMET_HUB_UPLOAD_DIR = Join-Path $trialRoot 'uploads'
$env:HELMET_HUB_AUTH = 'on'
Remove-Item Env:HELMET_HUB_TOKEN -ErrorAction SilentlyContinue
$env:HOST = '0.0.0.0'
$env:PORT = '8080'
$env:VITE_USE_MOCK = 'false'
# API_BASE 会移除末尾斜杠，因此 '/' 在运行时成为同源空前缀，避免手机请求自己的 localhost。
$env:VITE_API_BASE = '/'

Push-Location (Join-Path $projectRoot 'server')
try {
    & $nodePath src/cli/user.ts create phoneadmin admin
    if ($LASTEXITCODE -ne 0) { throw '创建测试管理员失败' }
} finally { Pop-Location }

$hubProcess = $null
$webProcess = $null
try {
    $hubProcess = Start-Process -FilePath $nodePath -ArgumentList 'src/cli/serve.ts' -WorkingDirectory (Join-Path $projectRoot 'server') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $trialRoot 'hub.stdout.log') -RedirectStandardError (Join-Path $trialRoot 'hub.stderr.log')
    $webProcess = Start-Process -FilePath $nodePath -ArgumentList 'node_modules/vite/bin/vite.js', '--host', '0.0.0.0', '--port', '5174', '--strictPort' -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $trialRoot 'web.stdout.log') -RedirectStandardError (Join-Path $trialRoot 'web.stderr.log')
    @{ hub = $hubProcess.Id; web = $webProcess.Id; run_directory = $trialRoot } | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $trialRoot 'processes.json')
    Write-Output ('测试目录：' + $trialRoot)
    Write-Output ('服务端 PID：' + $hubProcess.Id + '；网页 PID：' + $webProcess.Id)
    Write-Output '电脑管理页：http://127.0.0.1:5174'
    Write-Output '手机设备页：http://<电脑 Wi-Fi IP>:8080/device'
    Write-Output '电脑帧观察页：http://127.0.0.1:8080/'
} catch {
    # 仅停止本脚本刚创建的进程，不影响原有用户服务。
    if ($webProcess) { Stop-Process -Id $webProcess.Id -ErrorAction SilentlyContinue }
    if ($hubProcess) { Stop-Process -Id $hubProcess.Id -ErrorAction SilentlyContinue }
    throw
}
