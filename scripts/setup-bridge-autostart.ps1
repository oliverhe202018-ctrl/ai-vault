# AI Vault Local Bridge Daemon auto-start setup (Windows Task Scheduler)
# Registers "AI Vault Bridge Daemon" to run hidden in background on user logon,
# using absolute node.exe path resolved via watchdog-core.js (better-sqlite3 ABI verified).

param(
    [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
$vaultRoot = Split-Path -Parent $PSScriptRoot
$taskName = "AI Vault Bridge Daemon"
$bridgeScript = Join-Path $vaultRoot 'bin\ai-vault-bridge.js'
$corePath = Join-Path $PSScriptRoot 'watchdog-core.js'

if (-not (Test-Path -LiteralPath $bridgeScript)) {
    Write-Host "[ERROR] Bridge script not found: $bridgeScript" -ForegroundColor Red
    exit 1
}

# Bootstrap node to invoke watchdog-core.js resolve-node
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
    Write-Host "[ERROR] No bootstrap node.exe found." -ForegroundColor Red
    exit 1
}

$resolveOut = & $bootNode $corePath 'resolve-node' '--vault-root' $vaultRoot '--probe-module' 'better-sqlite3' 2>&1 | Out-String
try {
    $resolved = $resolveOut.Trim() | ConvertFrom-Json
} catch {
    Write-Host "[ERROR] Failed to parse resolve-node output: $resolveOut" -ForegroundColor Red
    exit 1
}
if (-not $resolved.ok) {
    Write-Host "[ERROR] No compatible node.exe (>=18 + better-sqlite3) found." -ForegroundColor Red
    exit 1
}
$nodePath = $resolved.node
Write-Host "[INFO] Resolved node: $nodePath (source: $($resolved.source))" -ForegroundColor Green

# Remove existing task if present
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask) {
    try {
        if ($existingTask.State -eq 'Running') {
            Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 500
        }
    } catch {}
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$psCmd = "& '$nodePath' '$bridgeScript' --daemon --quiet; exit `$LASTEXITCODE"
$action = New-ScheduledTaskAction `
    -Execute $psExe `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"$psCmd`"" `
    -WorkingDirectory $vaultRoot

$currentUser = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }
$triggerLogin = New-ScheduledTaskTrigger -AtLogOn -User $currentUser

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -Hidden `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Days 0) `
    -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $triggerLogin `
    -Settings $settings `
    -Principal $principal `
    -Description "AI Vault Local Bridge Daemon - incremental 4-tool session sync (Codex, Trae, Hermes, Antigravity)" `
    | Out-Null

Write-Host "[DONE] Scheduled Task registered: $taskName" -ForegroundColor Green

if (-not $NoStart) {
    Start-ScheduledTask -TaskName $taskName
    Start-Sleep -Seconds 2
    Write-Host "[DONE] Scheduled Task started" -ForegroundColor Green
}

$task = Get-ScheduledTask -TaskName $taskName
$taskInfo = Get-ScheduledTaskInfo -TaskName $taskName
Write-Host "Task Name:   $taskName"
Write-Host "Task State:  $($task.State)"
Write-Host "Node Path:   $nodePath"
Write-Host "Last Run:    $($taskInfo.LastRunTime)"
Write-Host "Last Result: $($taskInfo.LastTaskResult)"
