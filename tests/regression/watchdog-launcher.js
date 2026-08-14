const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const watchdog = fs.readFileSync(path.join(root, 'scripts', 'vault-watchdog.ps1'), 'utf8');
const installer = fs.readFileSync(path.join(root, 'scripts', 'setup-autostart.js'), 'utf8');
const checks = [
  ['global mutex prevents duplicate watchdogs', watchdog.includes('Local\\AI-Vault-Watchdog')],
  ['health check uses unauthenticated ping', watchdog.includes("/api/ping")],
  ['missing server is restarted', watchdog.includes('Start-VaultServer')],
  ['unresponsive listener is not killed', watchdog.includes('(left running)')],
  ['stale startup has a grace period', watchdog.includes('StartupGraceSeconds = 300')],
  ['stdout is captured', watchdog.includes('server-current.stdout.log')],
  ['stderr is captured', watchdog.includes('server-current.stderr.log')],
  ['installer launches watchdog', installer.includes('vault-watchdog.ps1') && installer.includes('ExecutionPolicy Bypass')]
];

let failures = 0;
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}: ${name}`);
  if (!pass) failures++;
}
if (failures) process.exit(1);
