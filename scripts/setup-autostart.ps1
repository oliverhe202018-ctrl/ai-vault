# AI Vault auto-start setup script (Windows Task Scheduler)
# Run as Administrator

$taskName = "AI Vault Server"
$nodePath = "C:\Program Files\nodejs\node.exe"
$scriptPath = "D:\project\ai-vault\server.js"
$workingDir = "D:\project\ai-vault"
$logFile = "D:\project\ai-vault\logs\server.log"

# Ensure log directory exists
$logDir = Split-Path $logFile
if (-not (Test-Path $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

Write-Host "=== AI Vault Auto-Start Setup ===" -ForegroundColor Cyan
Write-Host ""

# Check if task already exists
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask) {
    Write-Host "[INFO] Existing task found, updating..." -ForegroundColor Yellow
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

# Validate Node.js path
if (-not (Test-Path $nodePath)) {
    Write-Host "[ERROR] Node.js not found: $nodePath" -ForegroundColor Red
    exit 1
}

# Validate server.js path
if (-not (Test-Path $scriptPath)) {
    Write-Host "[ERROR] server.js not found: $scriptPath" -ForegroundColor Red
    exit 1
}

# Create task action
$action = New-ScheduledTaskAction `
    -Execute $nodePath `
    -Argument $scriptPath `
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
Write-Host "Script Path: $scriptPath"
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