/**
 * Exercises watchdog route-contract checks against disposable HTTP fixtures.
 * It never starts the real watchdog and never opens vault.db.
 */
const assert = require('assert');
const { execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const WATCHDOG = path.join(ROOT, 'scripts', 'vault-watchdog.ps1');
const POWERSHELL = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';
const TOKEN_PATH = path.join(os.tmpdir(), `ai-vault-watchdog-token-${process.pid}-${Date.now()}.txt`);
fs.writeFileSync(TOKEN_PATH, 'watchdog-test-token-0123456789abcdef');

function startFixture(mode) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/api/health') {
        return json(200, mode === 'old-health'
          ? { ok: true, service: 'ai-vault', version: 'old-build', apiContractVersion: 0, db: { ok: true } }
          : { ok: true, service: 'ai-vault', version: 'test-build', apiContractVersion: 1, db: { ok: true } });
      }
      if (mode === 'missing-routes') return json(404, { error: 'API route not found', path: req.url });
      if (req.url === '/api/projects') return json(200, { projects: [] });
      if (req.url === '/api/system/overview?project=personal-vault') {
        return json(200, { stats: { totalNotes: 0 }, proposals: { proposals: [] }, model: { connections: [] }, index: {}, usage: { totals: { imports: 0 }, rates: { modelSuccessRate: null }, recent: [] } });
      }
      return json(404, { error: 'not found' });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function runOnce(port) {
  return new Promise(resolve => {
    execFile(POWERSHELL, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WATCHDOG,
      '-Once', '-Port', String(port), '-TokenPath', TOKEN_PATH,
      '-ExpectedVersion', 'test-build', '-ExpectedApiContractVersion', '1'
    ], { cwd: ROOT, encoding: 'utf8', timeout: 12000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

async function run() {
  const watchdog = fs.readFileSync(WATCHDOG, 'utf8');
  const core = fs.readFileSync(path.join(ROOT, 'scripts', 'watchdog-core.js'), 'utf8');
  assert.ok(watchdog.includes('Test-VaultRouteContract'), 'watchdog must validate API routes');
  assert.ok(core.includes('/api/health'), 'core must request health');
  assert.ok(core.includes('/api/projects'), 'core must request projects');
  assert.ok(core.includes('/api/system/overview?project=personal-vault'), 'core must request overview');
  assert.ok(watchdog.includes('watchdog-owner.json'), 'watchdog must persist PID ownership');
  assert.ok(watchdog.includes('FOREIGN_LISTENER'), 'watchdog must reject foreign listeners');

  for (const [mode, expectedExit] of [['healthy', 0], ['old-health', 1], ['missing-routes', 1]]) {
    const server = await startFixture(mode);
    try {
      const port = server.address().port;
      const result = await runOnce(port);
      assert.strictEqual(result.code, expectedExit, `${mode} fixture should produce expected watchdog result: ${result.stdout} ${result.stderr}`);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
  const wrongPort = await runOnce(1);
  assert.strictEqual(wrongPort.code, 1, `wrong port must fail route-contract validation: ${wrongPort.stdout} ${wrongPort.stderr}`);
  console.log('PASS watchdog route-contract fixtures');
}

run()
  .catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
  })
  .finally(() => { try { fs.unlinkSync(TOKEN_PATH); } catch {} });
