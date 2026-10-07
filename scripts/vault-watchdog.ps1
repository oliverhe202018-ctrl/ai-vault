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
# Architecture: the authority for port-ownership / route-contract / cycle classification
# decisions is scripts/watchdog-core.js (platform-agnostic). This script only handles
# Windows process lifecycle (start/stop/mutex/logging). Decision parity with the pre-extraction
# implementation is enforced by tests/regression/watchdog-parity.js.
$vaultRoot = Split-Path -Parent $PSScriptRoot
$serverPath = if ($ServerPath) { $ServerPath } else { Join-Path $vaultRoot 'server.js' }
$logsPath = if ($LogsPath) { $LogsPath } else { Join-Path $vaultRoot 'logs' }
$pidPath = Join-Path $vaultRoot 'server.pid'
$ownerPath = Join-Path $logsPath 'watchdog-owner.json'
$watchdogLog = Join-Path $logsPath 'server-watchdog.log'
$stdoutLog = Join-Path $logsPath 'server-current.stdout.log'
$stderrLog = Join-Path $logsPath 'server-current.stderr.log'
$tokenPath = if ($TokenPath) { $TokenPath } else { Join-Path $vaultRoot '.vault-token' }
$corePath = Join-Path $PSScriptRoot 'watchdog-core.js'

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
    try {
        if ((Test-Path -LiteralPath $watchdogLog) -and ((Get-Item -LiteralPath $watchdogLog).Length -gt 10MB)) {
            $log2 = "$watchdogLog.2"
            $log1 = "$watchdogLog.1"
            if (Test-Path -LiteralPath $log1) { Move-Item -LiteralPath $log1 -Destination $log2 -Force -ErrorAction SilentlyContinue }
            Move-Item -LiteralPath $watchdogLog -Destination $log1 -Force -ErrorAction SilentlyContinue
        }
    } catch {}
    Add-Content -LiteralPath $watchdogLog -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message" -Encoding UTF8
}

# Bootstrap node resolution: resolves runtime node and verifies native module ABI compatibility
function Test-NodeUsable([string]$FilePath) {
    try {
        $probeScript = Join-Path $vaultRoot 'scripts\watchdog-core.js'
        $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
        $startInfo.FileName = $FilePath
        if (Test-Path -LiteralPath $probeScript) {
            $startInfo.Arguments = "`"$probeScript`" probe-node `"$FilePath`" --probe-module better-sqlite3"
        } else {
            $startInfo.Arguments = '-e "const v=+process.versions.node.split(''.'')[0];if(v<18)process.exit(2);try{const M=require(''better-sqlite3'');new M('':memory:'').close()}catch(e){process.exit(1)}process.exit(0)"'
        }
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $probe = [System.Diagnostics.Process]::Start($startInfo)
        if (-not $probe.WaitForExit(8000)) {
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

# Core decision invocation: port ownership / route contract / cycle classification / owner recheck
# are all delegated to watchdog-core.js.
function Invoke-Core([string]$Mode, [int]$TargetPid = 0) {
    $coreArgs = @($corePath, $Mode,
        '--port', [string]$Port, '--vault-root', $vaultRoot,
        '--expected-version', $ExpectedVersion, '--expected-contract', [string]$ExpectedApiContractVersion,
        '--owner-file', $ownerPath, '--token-file', $tokenPath, '--server-path', $serverPath,
        '--grace-seconds', [string]$StartupGraceSeconds)
    if ($SkipRestart) { $coreArgs += '--skip-restart' }
    if ($TargetPid -gt 0) { $coreArgs += @('--pid', [string]$TargetPid) }
    $out = & $script:nodePath $coreArgs 2>$null
    if ($LASTEXITCODE -eq 2) { Write-WatchdogLog "CORE_ERROR mode=$Mode output=$out"; return $null }
    try { return ($out | ConvertFrom-Json) } catch { Write-WatchdogLog "CORE_ERROR mode=$Mode parse_failed output=$out"; return $null }
}

# Function name kept as thin-shell contract (regression tests and callers depend on it);
# the actual check runs in core.
function Test-VaultRouteContract {
    $r = Invoke-Core 'contract'
    if ($null -eq $r) { return [pscustomobject]@{ ok = $false; reason = 'core_error' } }
    return $r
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
        $process = Start-Process -FilePath $script:nodePath -ArgumentList @($serverPath) -WorkingDirectory $vaultRoot -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -PassThru -ErrorAction Stop
    } catch {
        Write-WatchdogLog "START_SPAWN_ERROR node=$($script:nodePath) error=$($_.Exception.Message)"
        return 'spawn_error'
    }
    Write-WatchdogLog "START pid=$($process.Id) node=$($script:nodePath) port=$Port version=$ExpectedVersion"
    $readiness = Wait-VaultReadiness $process.Id
    if ($readiness -ne 'ready') {
        Write-WatchdogLog "START_FAILED pid=$($process.Id) reason=$readiness"
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        Remove-OwnerRecord
        return $readiness
    }
    return 'ready'
}

function Restart-OwnedServer([int]$TargetPid, [string]$Reason) {
    # Ownership recheck before restart (core owner-check: owner record + cmdline match) so a
    # foreign process is never killed. Equivalent to the legacy Test-OwnedServer; does not
    # require a live listener (listener_missing restart path).
    $chk = Invoke-Core 'owner-check' -TargetPid $TargetPid
    if ($null -eq $chk -or $chk.owned -ne $true) {
        Write-WatchdogLog "RESTART_REFUSED pid=$TargetPid reason=ownership_lost"
        return $false
    }
    Write-WatchdogLog "RESTART pid=$TargetPid reason=$Reason"
    Stop-Process -Id $TargetPid -Force -ErrorAction SilentlyContinue
    Remove-OwnerRecord
    Start-Sleep -Seconds 1
    return Start-VaultServer
}

function Invoke-WatchdogCycle {
    $cycle = Invoke-Core 'cycle'
    if ($null -eq $cycle) { return [pscustomobject]@{ ok = $false; reason = 'core_error' } }

    switch ($cycle.action) {
        'wait' {
            $script:lastForeignListenerPid = $null
            Write-WatchdogLog "WAITING_NO_LISTENER pid=$($cycle.ownerPid) age_seconds=$($cycle.ageSeconds)"
            return [pscustomobject]@{ ok = $false; reason = 'startup_grace' }
        }
        'restart' {
            $script:lastForeignListenerPid = $null
            Restart-OwnedServer ([int]$cycle.ownerPid) 'listener_missing' | Out-Null
            return [pscustomobject]@{ ok = $false; reason = 'listener_missing_restart' }
        }
        'remove_owner' {
            $script:lastForeignListenerPid = $null
            Remove-OwnerRecord
            return [pscustomobject]@{ ok = $false; reason = 'listener_missing' }
        }
        'remove_owner_and_start' {
            $script:lastForeignListenerPid = $null
            Remove-OwnerRecord
            $startResult = Start-VaultServer
            if ($startResult -eq 'ready') { return [pscustomobject]@{ ok = $false; reason = 'server_started' } }
            return [pscustomobject]@{ ok = $false; reason = "start_failed_$startResult" }
        }
        'start' {
            $script:lastForeignListenerPid = $null
            $startResult = Start-VaultServer
            if ($startResult -eq 'ready') { return [pscustomobject]@{ ok = $false; reason = 'server_started' } }
            return [pscustomobject]@{ ok = $false; reason = "start_failed_$startResult" }
        }
        default {
            if ($cycle.reason -eq 'foreign_listener') {
                # A foreign process is never adopted, killed, or restarted by this watchdog.
                $listenerPid = [int]$cycle.listenerPid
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
            }
            return [pscustomobject]@{ ok = $cycle.ok; reason = $cycle.reason }
        }
    }
}

Write-WatchdogLog "WATCHDOG_START poll=${PollSeconds}s port=$Port version=$ExpectedVersion contract=$ExpectedApiContractVersion"

$script:nodePath = Resolve-NodePath
if (-not $script:nodePath) {
    Write-WatchdogLog "LAUNCH_IMPOSSIBLE reason=no_valid_node port=$Port"
    exit 1
}
Write-WatchdogLog "NODE_SELECTED node=$($script:nodePath)"

if ($Once) {
    # Once mode deliberately tests only the route contract (core decision); used by isolated regression fixtures.
    $contract = Test-VaultRouteContract
    Write-WatchdogLog "CONTRACT_ONCE port=$Port ok=$($contract.ok) reason=$($contract.reason)"
    if ($contract.ok -eq $true) { exit 0 }
    exit 1
}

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
                $consecutiveFailures = 0
            } elseif ($consecutiveFailures -ge $MaxConsecutiveFailures) {
                $cls = Invoke-Core 'classify'
                if ($null -ne $cls -and $cls.state -eq 'owned') {
                    Restart-OwnedServer ([int]$cls.listenerPid) $cycle.reason | Out-Null
                } else {
                    Write-WatchdogLog "CONTRACT_FAILURE reason=$($cycle.reason) action=no_foreign_restart"
                }
                if ($cycle.reason -eq 'start' -or $cycle.reason -eq 'listener_missing' -or $cycle.reason -like '*start_failed*') {
                    Write-WatchdogLog "CIRCUIT_BREAKER consecutive_failures=$consecutiveFailures entering_cooldown=300s"
                    Start-Sleep -Seconds 300
                }
                $consecutiveFailures = 0
            }
        }
    } catch {
        Write-WatchdogLog "WATCHDOG_ERROR $($_.Exception.Message)"
    }
    Start-Sleep -Seconds $PollSeconds
}
