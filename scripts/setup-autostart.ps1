# AI Vault auto-start setup script (Windows Task Scheduler)
# Run as Administrator
# Node 解析委托 watchdog-core.js resolve-node --probe-module better-sqlite3
# （与 install-systemd.sh / setup-mcp.js 同一权威源，候选优先级与任务B一致）

$vaultRoot = Split-Path -Parent $PSScriptRoot
$taskName = "AI Vault Server"
$serverPath = Join-Path $vaultRoot 'server.js'
$workingDir = $vaultRoot
$logFile = Join-Path $vaultRoot 'logs\server.log'
$corePath = Join-Path $PSScriptRoot 'watchdog-core.js'

# Ensure log directory exists
$logDir = Split-Path $logFile
if (-not (Test-Path $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

Write-Host "=== AI Vault Auto-Start Setup ===" -ForegroundColor Cyan
Write-Host ""

# Bootstrap node: 找任一可用 node 来运行 resolve-node
# （优先级: AI_VAULT_NODE > PATH > C:\Program Files\nodejs\node.exe）
$bootNode = $null
if ($env:AI_VAULT_NODE -and (Test-Path -LiteralPath $env:AI_VAULT_NODE)) {
    $bootNode = $env:AI_VAULT_NODE
}
if (-not $bootNode) {
    $pathNode = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if ($pathNode) { $bootNode = $pathNode }
}
if (-not $bootNode -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
    $bootNode = 'C:\Program Files\nodejs\node.exe'
}
if (-not $bootNode) {
    Write-Host "[ERROR] 未找到可用 node 解释器（用于运行 resolve-node）" -ForegroundColor Red
    exit 1
}

# 权威解析：resolve-node --probe-module better-sqlite3
$resolveOut = & $bootNode $corePath 'resolve-node' '--vault-root' $vaultRoot '--probe-module' 'better-sqlite3' 2>&1 | Out-String
try {
    $resolved = $resolveOut.Trim() | ConvertFrom-Json
} catch {
    Write-Host "[ERROR] resolve-node 输出无法解析: $resolveOut" -ForegroundColor Red
    exit 1
}
if (-not $resolved.ok) {
    Write-Host "[ERROR] 未找到满足条件的 node（要求 >=18 且 better-sqlite3 可加载）：" -ForegroundColor Red
    foreach ($t in $resolved.attempts) {
        $tag = if ($t.ok) { 'PASS' } else { 'FAIL' }
        Write-Host "  $tag [$($t.source)] $($t.node)"
    }
    exit 1
}
$nodePath = $resolved.node
Write-Host "[INFO] node: $nodePath (来源: $($resolved.source), better-sqlite3 探针通过)" -ForegroundColor Green

# Check if task already exists
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask) {
    Write-Host "[INFO] Existing task found, updating..." -ForegroundColor Yellow
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

# Create task action
$action = New-ScheduledTaskAction `
    -Execute $nodePath `
    -Argument $serverPath `
    -WorkingDirectory $workingDir

# Create triggers (at startup + at logon)
$triggerBoot = New-ScheduledTaskTrigger -AtStartup
$triggerLogin = New-ScheduledTaskTrigger -AtLogOn

# Create task settings
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit 0 `
    -MultipleInstances IgnoreNew

# Run as current user
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest

# Register task
Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $triggerBoot, $triggerLogin `
    -Settings $settings `
    -Principal $principal `
    -Description "AI Vault memory layer service - auto-start on boot" `
    | Out-Null

Write-Host "[DONE] Task created successfully" -ForegroundColor Green
Write-Host ""

# Start task immediately
Start-ScheduledTask -TaskName $taskName
Write-Host "[DONE] Service started" -ForegroundColor Green
Write-Host ""

# Verify task status
$task = Get-ScheduledTask -TaskName $taskName
$taskInfo = Get-ScheduledTaskInfo -TaskName $taskName

Write-Host "=== Configuration Summary ===" -ForegroundColor Cyan
Write-Host "Task Name: $taskName"
Write-Host "Node Path: $nodePath"
Write-Host "Script Path: $serverPath"
Write-Host "Working Dir: $workingDir"
Write-Host "Task State: $($task.State)"
Write-Host "Last Run: $($taskInfo.LastRunTime)"
Write-Host "Last Result: $($taskInfo.LastTaskResult)"
Write-Host ""

Write-Host "=== Management Commands ===" -ForegroundColor Cyan
Write-Host "Check status:  Get-ScheduledTask -TaskName '$taskName'"
Write-Host "Start manually:  Start-ScheduledTask -TaskName '$taskName'"
Write-Host "Stop manually:  Stop-ScheduledTask -TaskName '$taskName'"
Write-Host "Delete task:  Unregister-ScheduledTask -TaskName '$taskName' -Confirm:`$false"
Write-Host ""

Write-Host "Service URL: http://127.0.0.1:3000" -ForegroundColor Yellow
