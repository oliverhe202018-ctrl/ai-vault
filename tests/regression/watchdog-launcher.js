const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const watchdog = fs.readFileSync(path.join(root, 'scripts', 'vault-watchdog.ps1'), 'utf8');
const core = fs.readFileSync(path.join(root, 'scripts', 'watchdog-core.js'), 'utf8');
const installer = fs.readFileSync(path.join(root, 'scripts', 'setup-autostart.js'), 'utf8');
const checks = [
  ['global mutex prevents duplicate watchdogs (per-port)', watchdog.includes('Local\\AI-Vault-Watchdog-$Port')],
  ['health check requests /api/health', core.includes("'/api/health'") && watchdog.includes('Invoke-Core')],
  ['missing server is restarted', watchdog.includes('Start-VaultServer')],
  ['foreign listener is left running', watchdog.includes('action=leave_running')],
  ['foreign listener logging is throttled', watchdog.includes('FOREIGN_LISTENER_HEARTBEAT')],
  ['stale startup has a grace period', watchdog.includes('StartupGraceSeconds = 300')],
  ['stdout is captured', watchdog.includes('server-current.stdout.log')],
  ['stderr is captured', watchdog.includes('server-current.stderr.log')],
  ['node preflight exits when no usable interpreter', watchdog.includes('LAUNCH_IMPOSSIBLE reason=no_valid_node')],
  ['node candidates are probed before use', watchdog.includes('Test-NodeUsable') && watchdog.includes('NODE_SELECTED')],
  ['child exit is diagnosed with stderr tail', watchdog.includes('CHILD_EXITED') && watchdog.includes('Get-LogTail')],
  ['spawn failure is classified', watchdog.includes('START_SPAWN_ERROR')],
  ['git version resolution failure is visible', watchdog.includes('VERSION_CHECK_DEGRADED reason=git_unavailable')],
  ['installer launches watchdog', installer.includes('vault-watchdog.ps1') && installer.includes('ExecutionPolicy Bypass')]
];

let failures = 0;
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}: ${name}`);
  if (!pass) failures++;
}
if (failures) process.exit(1);
