# AI Vault 开机自启动配置脚本
# 使用 Windows 任务计划程序实现开机自动启动

$taskName = "AI Vault Server"
$nodePath = (Get-Command node).Source
$scriptPath = "d:\project\ai-vault\server.js"
$workingDir = "d:\project\ai-vault"
$logFile = "d:\project\ai-vault\logs\server.log"

# 确保日志目录存在
$logDir = Split-Path $logFile
if (-not (Test-Path $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

Write-Host "=== AI Vault 开机自启动配置 ===" -ForegroundColor Cyan
Write-Host ""

# 检查是否已存在任务
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask) {
    Write-Host "[信息] 检测到已有任务，正在更新..." -ForegroundColor Yellow
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

# 创建任务动作
$action = New-ScheduledTaskAction `
    -Execute $nodePath `
    -Argument $scriptPath `
    -WorkingDirectory $workingDir

# 创建任务触发器（开机启动 + 登录时启动）
$triggerBoot = New-ScheduledTaskTrigger -AtStartup
$triggerLogin = New-ScheduledTaskTrigger -AtLogOn

# 创建任务设置
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Days 0) `
    -MultipleInstances IgnoreNew

# 创建任务主体（以当前用户身份运行）
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest

# 注册任务
Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $triggerBoot, $triggerLogin `
    -Settings $settings `
    -Principal $principal `
    -Description "AI Vault 长期记忆层服务 - 开机自动启动" `
    | Out-Null

Write-Host "[完成] 任务计划已创建" -ForegroundColor Green
Write-Host ""

# 立即启动任务
Start-ScheduledTask -TaskName $taskName
Write-Host "[完成] 服务已启动" -ForegroundColor Green
Write-Host ""

# 验证任务状态
$task = Get-ScheduledTask -TaskName $taskName
$taskInfo = Get-ScheduledTaskInfo -TaskName $taskName

Write-Host "=== 配置摘要 ===" -ForegroundColor Cyan
Write-Host "任务名称: $taskName"
Write-Host "Node 路径: $nodePath"
Write-Host "脚本路径: $scriptPath"
Write-Host "工作目录: $workingDir"
Write-Host "任务状态: $($task.State)"
Write-Host "上次运行: $($taskInfo.LastRunTime)"
Write-Host "上次结果: $($taskInfo.LastTaskResult)"
Write-Host ""

Write-Host "=== 管理命令 ===" -ForegroundColor Cyan
Write-Host "查看状态:  Get-ScheduledTask -TaskName '$taskName'"
Write-Host "手动启动:  Start-ScheduledTask -TaskName '$taskName'"
Write-Host "手动停止:  Stop-ScheduledTask -TaskName '$taskName'"
Write-Host "删除任务:  Unregister-ScheduledTask -TaskName '$taskName' -Confirm:`$false"
Write-Host ""

Write-Host "服务地址: http://127.0.0.1:3000" -ForegroundColor Yellow
Write-Host "API token: managed separately through client environment configuration." -ForegroundColor Yellow
