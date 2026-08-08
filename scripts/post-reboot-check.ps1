# AI Vault 开机验证后检查脚本
# 在重启后手动运行此脚本收集所有证据
# 退出码: 0=PASS, 1=FAIL

[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = "SilentlyContinue"

$FAIL = $false
$PASS = $true
$BASE = "D:\project\ai-vault"
$LOGS = Join-Path $BASE "logs"

function Test-Exit {
    param($condition, $msg)
    if (-not $condition) {
        Write-Host "  [FAIL] $msg" -ForegroundColor Red
        $global:FAIL = $true
    }
}

function Test-Warn {
    param($msg)
    Write-Host "  [WARN] $msg" -ForegroundColor Yellow
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "AI Vault 开机验证后证据收集" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

$now = Get-Date
Write-Host "[1/8] 当前时间: $now" -ForegroundColor Yellow

# 2. 检查诊断日志
Write-Host "`n[2/8] server-diag.log 内容:" -ForegroundColor Yellow
$diagLog = Join-Path $LOGS "server-diag.log"
if (Test-Path $diagLog) {
    $content = Get-Content $diagLog -Raw
    Write-Host $content
    
    # 检查本次启动是否有 FAILED
    if ($content -match 'STARTED|ALREADY_RUNNING') {
        Test-Exit $true "server-diag.log 包含 STARTED 或 ALREADY_RUNNING"
    } elseif ($content -match 'FAILED') {
        Test-Exit $false "server-diag.log 包含 FAILED（本次启动失败）"
    }
    
    # 检查 SQLITE_BUSY/SQLITE_LOCKED/EADDRINUSE
    if ($content -match 'SQLITE_BUSY|SQLITE_LOCKED') {
        Test-Exit $false "server-diag.log 包含 SQLITE_BUSY 或 SQLITE_LOCKED"
    }
    if ($content -match 'EADDRINUSE') {
        Test-Exit $false "server-diag.log 包含 EADDRINUSE"
    }
    
    # 检查 cwd
    if ($content -match 'cwd=(.+)') {
        $cwd = $Matches[1]
        Test-Exit ($cwd -eq $BASE) "cwd=$cwd 应为 $BASE"
    }
} else {
    Test-Warn "诊断日志不存在（首次启动前无日志）"
}

# 3. 检查 server-boot.log
Write-Host "`n[3/8] server-boot.log 最后 10 行:" -ForegroundColor Yellow
$bootLog = Join-Path $LOGS "server-boot.log"
if (Test-Path $bootLog) {
    $lines = Get-Content $bootLog -Tail 10
    foreach ($line in $lines) {
        Write-Host "  $line"
    }
    
    $recent = ($lines | Out-String)
    if ($recent -match 'FAILED') {
        Test-Exit $false "server-boot.log 最近 10 行包含 FAILED"
    } else {
        Test-Exit $true "server-boot.log 无 FAILED"
    }
} else {
    Test-Warn "server-boot.log 不存在"
}

# 4. 检查 server.js 进程
Write-Host "`n[4/8] 当前 server.js 进程:" -ForegroundColor Yellow
$nodeProcs = Get-Process -Name node -ErrorAction SilentlyContinue | 
    Where-Object { $_.CommandLine -match 'server\.js' }
$serverCount = ($nodeProcs | Measure-Object).Count

if ($serverCount -eq 0) {
    Test-Exit $false "未找到 server.js 进程"
} elseif ($serverCount -gt 1) {
    Test-Exit $false "发现 $serverCount 个 server.js 进程（应为 1 个）"
} else {
    Test-Exit $true "找到 1 个 server.js 进程"
    foreach ($p in $nodeProcs) {
        Write-Host "  PID: $($p.Id)"
        Write-Host "  StartTime: $($p.StartTime)"
        Write-Host "  CommandLine: $($p.CommandLine)"
        Write-Host "  WorkingSet: $([math]::Round($p.WorkingSet/1MB, 2)) MB"
    }
}

# 5. 检查端口 3000
Write-Host "`n[5/8] 端口 3000 监听状态:" -ForegroundColor Yellow
$port3000 = netstat -ano | Where-Object { $_ -match '127\.0\.0\.1:3000|localhost:3000' -and $_ -match 'LISTENING' }
$port3000Count = ($port3000 | Measure-Object).Count

if ($port3000Count -eq 0) {
    Test-Exit $false "端口 3000 未监听"
} elseif ($port3000Count -gt 1) {
    Test-Exit $false "端口 3000 有多个监听者（应唯一）"
} else {
    Test-Exit $true "端口 3000 唯一监听"
    Write-Host $port3000
}

# 6. 检查端口 8501
Write-Host "`n[6/8] 端口 8501 监听状态:" -ForegroundColor Yellow
$port8501 = netstat -ano | Where-Object { $_ -match ':8501' -and $_ -match 'LISTENING' }
if ($port8501) {
    Test-Exit $true "端口 8501 正常监听（AI Trader）"
    Write-Host $port8501
} else {
    Test-Warn "端口 8501 未监听（AI Trader 未运行，可接受）"
}

# 7. 检查 Event ID 4688
Write-Host "`n[7/8] Event ID 4688 (进程创建事件):" -ForegroundColor Yellow
try {
    $events = Get-WinEvent -LogName Security -FilterXPath "*[System[EventID=4688]]" -ErrorAction Stop |
        Where-Object { $_.Message -match 'server\.js|node\.exe' } |
        Select-Object -First 10
    
    if ($events) {
        foreach ($e in $events) {
            Write-Host "`n--- Event $($e.TimeCreated) ---"
            Write-Host $e.Message
        }
    } else {
        Test-Warn "未找到 server.js 相关的 4688 事件（可能审计日志未启用）"
    }
} catch {
    Test-Warn "无法读取安全日志: $_（可能审计策略未启用，可接受）"
}

# 8. 测试 /api/ping（60 秒超时）
Write-Host "`n[8/8] /api/ping 健康检查:" -ForegroundColor Yellow
$pingOk = $false
$pingStart = Get-Date
$pingTimeout = 60  # 秒

while ((Get-Date) -lt $pingStart.AddSeconds($pingTimeout)) {
    try {
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/ping" -UseBasicParsing -TimeoutSec 5
        if ($response.StatusCode -eq 200) {
            $body = $response.Content | ConvertFrom-Json -ErrorAction SilentlyContinue
            if ($body -and $body.ok -eq $true) {
                Test-Exit $true "/api/ping 返回 200 + ok=true"
                $pingOk = $true
                Write-Host "  Status: $($response.StatusCode)"
                Write-Host "  Response: $($response.Content)"
                break
            }
        }
    } catch {}
    Start-Sleep -Seconds 2
}

if (-not $pingOk) {
    Test-Exit $false "/api/ping 在 ${pingTimeout}s 内未返回 200+ok=true"
}

# 汇总
Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
if ($FAIL) {
    Write-Host "结果: FAIL" -ForegroundColor Red
} else {
    Write-Host "结果: PASS" -ForegroundColor Green
}
Write-Host "============================================================" -ForegroundColor Cyan

if ($FAIL) {
    exit 1
}
exit 0
