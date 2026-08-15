[CmdletBinding()]
param(
    [int]$Port = 3000,
    [int]$PollSeconds = 15,
    [int]$StartupGraceSeconds = 300,
    [int]$ReadinessAttempts = 8,
    [int]$MaxConsecutiveFailures = 3,
    [string]$ExpectedVersion = '',
    [int]$ExpectedApiContractVersion = 1,
    [string]$TokenPath = '',
    [string]$NodePath = '',
    [string]$ServerPath = '',
    [string]$LogsPath = '',
    [switch]$Once,
    [switch]$SkipRestart
)

$ErrorActionPreference = 'Stop'
$vaultRoot = Split-Path -Parent $PSScriptRoot
$serverPath = if ($ServerPath) { $ServerPath } else { Join-Path $vaultRoot 'server.js' }
$logsPath = if ($LogsPath) { $LogsPath } else { Join-Path $vaultRoot 'logs' }
$pidPath = Join-Path $vaultRoot 'server.pid'
$ownerPath = Join-Path $logsPath 'watchdog-owner.json'
$watchdogLog = Join-Path $logsPath 'server-watchdog.log'
$stdoutLog = Join-Path $logsPath 'server-current.stdout.log'
$stderrLog = Join-Path $logsPath 'server-current.stderr.log'
$tokenPath = if ($TokenPath) { $TokenPath } else { Join-Path $vaultRoot '.vault-token' }

New-Item -ItemType Directory -Force -Path $logsPath | Out-Null

if (-not $ExpectedVersion) {
    try { $ExpectedVersion = ((& git -C $vaultRoot rev-parse --short HEAD 2>$null) | Select-Object -First 1).Trim() } catch { $ExpectedVersion = '' }
    if (-not $ExpectedVersion) {
        $ExpectedVersion = 'unknown'
        Add-Content -LiteralPath $watchdogLog -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] VERSION_CHECK_DEGRADED reason=git_unavailable" -Encoding UTF8
    }
}

if (-not $Once) {
    $createdNew = $false
    $watchdogMutex = New-Object System.Threading.Mutex($false, "Local\AI-Vault-Watchdog-$Port", [ref]$createdNew)
    $hasWatchdogMutex = $false
    try { $hasWatchdogMutex = $watchdogMutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $hasWatchdogMutex = $true }
    if (-not $hasWatchdogMutex) {
        Add-Content -LiteralPath $watchdogLog -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] WATCHDOG_ALREADY_RUNNING port=$Port" -Encoding UTF8
        exit 0
    }
}

function Write-WatchdogLog([string]$Message) {
    Add-Content -LiteralPath $watchdogLog -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message" -Encoding UTF8
}

function Test-NodeUsable([string]$FilePath) {
    try {
        $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
        $startInfo.FileName = $FilePath
        $startInfo.Arguments = '-e "process.exit(+process.versions.node.split(''.'')[0]>=18?0:1)"'
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $probe = [System.Diagnostics.Process]::Start($startInfo)
        if (-not $probe.WaitForExit(5000)) {
            try { $probe.Kill() } catch {}
            return $false
        }
        return $probe.ExitCode -eq 0
    } catch { return $false }
}

function Resolve-NodePath {
    if ($NodePath) {
        if ((Test-Path -LiteralPath $NodePath) -and (Test-NodeUsable $NodePath)) { return $NodePath }
        Write-WatchdogLog "NODE_REJECTED candidate=$NodePath reason=explicit_override_unusable"
        return $null
    }
    $candidates = @()
    if ($env:AI_VAULT_NODE) { $candidates += $env:AI_VAULT_NODE }
    $candidates += 'C:\Users\a2515\AppData\Local\hermes\node\node.exe'
    $pathNode = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if ($pathNode) { $candidates += $pathNode }
    foreach ($candidate in $candidates) {
        if (-not (Test-Path -LiteralPath $candidate)) { continue }
        if (Test-NodeUsable $candidate) { return $candidate }
        Write-WatchdogLog "NODE_REJECTED candidate=$candidate reason=probe_failed"
    }
    return $null
}

function Get-LogTail([string]$Path, [int]$MaxChars = 400) {
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    try {
        $text = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop
        if ($null -eq $text) { return '' }
        $text = $text.Trim()
        if ($text.Length -gt $MaxChars) { $text = $text.Substring($text.Length - $MaxChars) }
        return ($text -replace "\r?\n", ' | ')
    } catch { return '' }
}

function Get-VaultListener {
    @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in @('127.0.0.1', '::1', '0.0.0.0', '::') } |
        Select-Object -First 1)
}

function Get-OwnerRecord {
    if (-not (Test-Path -LiteralPath $ownerPath)) { return $null }
    try { return Get-Content -LiteralPath $ownerPath -Raw | ConvertFrom-Json } catch { return $null }
}

function Save-OwnerRecord([int]$ProcessId) {
    $record = [ordered]@{
        managedBy = 'ai-vault-watchdog'
        serverPid = $ProcessId
        port = $Port
        version = $ExpectedVersion
        apiContractVersion = $ExpectedApiContractVersion
        acquiredAt = (Get-Date).ToUniversalTime().ToString('o')
    }
    $temporaryPath = "$ownerPath.tmp"
    $record | ConvertTo-Json -Compress | Set-Content -LiteralPath $temporaryPath -Encoding UTF8
    Move-Item -LiteralPath $temporaryPath -Destination $ownerPath -Force
    Set-Content -LiteralPath $pidPath -Value $ProcessId -NoNewline -Encoding ASCII
}

function Remove-OwnerRecord {
    Remove-Item -LiteralPath $ownerPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
}

function Test-OwnedServer($Owner, [int]$ListenerPid) {
    if ($null -eq $Owner -or $Owner.managedBy -ne 'ai-vault-watchdog' -or [int]$Owner.serverPid -ne $ListenerPid -or [int]$Owner.port -ne $Port) {
        return $false
    }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$ListenerPid" -ErrorAction SilentlyContinue
    if ($null -eq $process -or -not $process.CommandLine) { return $false }
    return $process.CommandLine.IndexOf($serverPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
}

function Get-WatchdogToken {
    try {
        $token = (Get-Content -LiteralPath $tokenPath -Raw -ErrorAction Stop).Trim()
        if ($token.Length -ge 32) { return $token }
    } catch {}
    return $null
}

function Invoke-JsonGet([string]$Path, [hashtable]$Headers = @{}) {
    $uri = "http://127.0.0.1:$Port$Path"
    $response = Invoke-WebRequest -Uri $uri -Headers $Headers -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
    if ($response.StatusCode -lt 200 -or $response.StatusCode -ge 300) { throw "http_$($response.StatusCode):$Path" }
    $contentType = [string]$response.Headers['Content-Type']
    if (-not $contentType.Contains('application/json')) { throw "non_json:$Path" }
    try { return $response.Content | ConvertFrom-Json } catch { throw "invalid_json:$Path" }
}

function Test-VaultRouteContract {
    $result = [ordered]@{ ok = $false; reason = 'unknown' }
    try {
        $health = Invoke-JsonGet '/api/health'
        if ($health.ok -ne $true) { $result.reason = 'health_ok_false'; return [pscustomobject]$result }
        if ($health.service -ne 'ai-vault') { $result.reason = 'health_service_mismatch'; return [pscustomobject]$result }
        if ([int]$health.apiContractVersion -ne $ExpectedApiContractVersion) { $result.reason = 'health_contract_mismatch'; return [pscustomobject]$result }
        if (-not $health.db -or $health.db.ok -ne $true) { $result.reason = 'health_db_not_ready'; return [pscustomobject]$result }
        if ($ExpectedVersion -ne 'unknown' -and $health.version -ne $ExpectedVersion) { $result.reason = 'health_version_mismatch'; return [pscustomobject]$result }

        $token = Get-WatchdogToken
        if (-not $token) { $result.reason = 'watchdog_token_missing'; return [pscustomobject]$result }
        $headers = @{ 'x-vault-token' = $token }
        $projects = Invoke-JsonGet '/api/projects' $headers
        if ($null -eq $projects.projects -or -not ($projects.projects -is [System.Collections.IEnumerable])) { $result.reason = 'projects_contract_invalid'; return [pscustomobject]$result }
        $overview = Invoke-JsonGet '/api/system/overview?project=personal-vault' $headers
        if (-not $overview.stats -or -not $overview.proposals -or -not $overview.model -or -not $overview.index -or -not $overview.usage) { $result.reason = 'overview_contract_invalid'; return [pscustomobject]$result }
        if ($null -eq $overview.stats.totalNotes -or $null -eq $overview.usage.totals -or $null -eq $overview.usage.rates) { $result.reason = 'overview_fields_missing'; return [pscustomobject]$result }
        $result.ok = $true
        $result.reason = 'ready'
    } catch {
        $result.reason = "request_failed:$($_.Exception.Message)"
    }
    return [pscustomobject]$result
}

function Wait-VaultReadiness([int]$ProcessId) {
    $delaySeconds = 1
    for ($attempt = 1; $attempt -le $ReadinessAttempts; $attempt++) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) {
            Write-WatchdogLog "CHILD_EXITED pid=$ProcessId attempt=$attempt stderr_tail=$(Get-LogTail $stderrLog)"
            return 'child_exited'
        }
        $contract = Test-VaultRouteContract
        if ($contract.ok) {
            Save-OwnerRecord $ProcessId
            Write-WatchdogLog "READY pid=$ProcessId version=$ExpectedVersion contract=$ExpectedApiContractVersion"
            return 'ready'
        }
        Write-WatchdogLog "NOT_READY pid=$ProcessId attempt=$attempt/$ReadinessAttempts reason=$($contract.reason)"
        Start-Sleep -Seconds $delaySeconds
        $delaySeconds = [Math]::Min($delaySeconds * 2, 15)
    }
    return 'readiness_timeout'
}

function Start-VaultServer {
    $env:PORT = [string]$Port
    $env:NODE_ENV = 'production'
    Remove-Item -LiteralPath $stdoutLog,$stderrLog -Force -ErrorAction SilentlyContinue
    try {
        $process = Start-Process -FilePath $nodePath -ArgumentList @($serverPath) -WorkingDirectory $vaultRoot -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -PassThru -ErrorAction Stop
    } catch {
        Write-WatchdogLog "START_SPAWN_ERROR node=$nodePath error=$($_.Exception.Message)"
        return 'spawn_error'
    }
    Write-WatchdogLog "START pid=$($process.Id) node=$nodePath port=$Port version=$ExpectedVersion"
    $readiness = Wait-VaultReadiness $process.Id
    if ($readiness -ne 'ready') {
        Write-WatchdogLog "START_FAILED pid=$($process.Id) reason=$readiness"
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        Remove-OwnerRecord
        return $readiness
    }
    return 'ready'
}

function Restart-OwnedServer($Owner, [int]$ListenerPid, [string]$Reason) {
    if (-not (Test-OwnedServer $Owner $ListenerPid)) {
        Write-WatchdogLog "RESTART_REFUSED pid=$ListenerPid reason=ownership_lost"
        return $false
    }
    Write-WatchdogLog "RESTART pid=$ListenerPid reason=$Reason"
    Stop-Process -Id $ListenerPid -Force -ErrorAction SilentlyContinue
    Remove-OwnerRecord
    Start-Sleep -Seconds 1
    return Start-VaultServer
}

function Invoke-WatchdogCycle {
    $listener = Get-VaultListener
    if ($null -eq $listener) {
        $script:lastForeignListenerPid = $null
        $owner = Get-OwnerRecord
        if ($owner) {
            $ownedProcess = Get-Process -Id $owner.serverPid -ErrorAction SilentlyContinue
            if ($ownedProcess) {
                $ageSeconds = ((Get-Date) - $ownedProcess.StartTime).TotalSeconds
                if ($ageSeconds -lt $StartupGraceSeconds) {
                    Write-WatchdogLog "WAITING_NO_LISTENER pid=$($owner.serverPid) age_seconds=$([math]::Round($ageSeconds))"
                    return [pscustomobject]@{ ok = $false; reason = 'startup_grace' }
                }
                Restart-OwnedServer $owner ([int]$owner.serverPid) 'listener_missing' | Out-Null
                return [pscustomobject]@{ ok = $false; reason = 'listener_missing_restart' }
            }
            Remove-OwnerRecord
        }
        if ($SkipRestart) { return [pscustomobject]@{ ok = $false; reason = 'listener_missing' } }
        $startResult = Start-VaultServer
        if ($startResult -eq 'ready') {
            return [pscustomobject]@{ ok = $false; reason = 'server_started' }
        }
        return [pscustomobject]@{ ok = $false; reason = "start_failed_$startResult" }
    }

    $listenerPid = [int]$listener.OwningProcess
    $owner = Get-OwnerRecord
    if (-not (Test-OwnedServer $owner $listenerPid)) {
        if ($script:lastForeignListenerPid -ne $listenerPid) {
            Write-WatchdogLog "FOREIGN_LISTENER pid=$listenerPid port=$Port action=leave_running"
            $script:lastForeignListenerPid = $listenerPid
            $script:foreignListenerCycles = 0
        } else {
            $script:foreignListenerCycles++
            if (($script:foreignListenerCycles % 240) -eq 0) {
                Write-WatchdogLog "FOREIGN_LISTENER_HEARTBEAT pid=$listenerPid port=$Port cycles=$($script:foreignListenerCycles)"
            }
        }
        return [pscustomobject]@{ ok = $false; reason = 'foreign_listener' }
    }

    $contract = Test-VaultRouteContract
    if ($contract.ok) {
        return $contract
    }
    return $contract
}

Write-WatchdogLog "WATCHDOG_START poll=${PollSeconds}s port=$Port version=$ExpectedVersion contract=$ExpectedApiContractVersion"

if ($Once) {
    # Once mode deliberately tests only the route contract; it is used by isolated regression fixtures.
    $contract = Test-VaultRouteContract
    Write-WatchdogLog "CONTRACT_ONCE port=$Port ok=$($contract.ok) reason=$($contract.reason)"
    if ($contract.ok -eq $true) { exit 0 }
    exit 1
}

$nodePath = Resolve-NodePath
if (-not $nodePath) {
    Write-WatchdogLog "LAUNCH_IMPOSSIBLE reason=no_valid_node port=$Port"
    exit 1
}
Write-WatchdogLog "NODE_SELECTED node=$nodePath"

$script:lastForeignListenerPid = $null
$script:foreignListenerCycles = 0
$consecutiveFailures = 0
while ($true) {
    try {
        $cycle = Invoke-WatchdogCycle
        if ($cycle.ok) {
            $consecutiveFailures = 0
        } else {
            $consecutiveFailures++
            if ($cycle.reason -eq 'foreign_listener') {
                # A foreign process is never adopted, killed, or restarted by this watchdog.
                $consecutiveFailures = 0
            } elseif ($consecutiveFailures -ge $MaxConsecutiveFailures) {
                $listener = Get-VaultListener
                $owner = Get-OwnerRecord
                if ($listener -and (Test-OwnedServer $owner ([int]$listener.OwningProcess))) {
                    Restart-OwnedServer $owner ([int]$listener.OwningProcess) $cycle.reason | Out-Null
                } else {
                    Write-WatchdogLog "CONTRACT_FAILURE reason=$($cycle.reason) action=no_foreign_restart"
                }
                $consecutiveFailures = 0
            }
        }
    } catch {
        Write-WatchdogLog "WATCHDOG_ERROR $($_.Exception.Message)"
    }
    Start-Sleep -Seconds $PollSeconds
}
