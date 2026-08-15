/**
 * Live launch-failure regression for vault-watchdog.ps1:
 *   1. foreign listener is never killed/replaced and its logging is throttled
 *   2. no usable node interpreter -> clean exit with LAUNCH_IMPOSSIBLE
 *   3. child process dying at spawn -> child_exited with stderr tail
 * Uses temp log dirs and random ports; never touches vault.db or real logs.
 */
const assert = require('assert');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const WATCHDOG = path.join(ROOT, 'scripts', 'vault-watchdog.ps1');
const POWERSHELL = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readLog(logsDir) {
  const file = path.join(logsDir, 'server-watchdog.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(250);
  }
  return false;
}

function strippedPathEnv() {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path');
  if (pathKey) env[pathKey] = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32';
  return env;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function spawnWatchdog(args, env) {
  return spawn(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WATCHDOG, ...args], { stdio: 'ignore', env });
}

async function testForeignListener() {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-wd-foreign-'));
  const foreign = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const port = foreign.address().port;
  // No -ExpectedVersion + stripped PATH: git resolution must fail visibly.
  const child = spawnWatchdog([
    '-Port', String(port), '-LogsPath', logsDir, '-PollSeconds', '2',
    '-NodePath', process.execPath, '-TokenPath', path.join(logsDir, 'missing-token.txt')
  ], strippedPathEnv());
  try {
    const seen = await waitFor(() => readLog(logsDir).includes('FOREIGN_LISTENER'), 15000);
    assert.ok(seen, `watchdog must log FOREIGN_LISTENER:\n${readLog(logsDir)}`);
    await sleep(6000); // ~3 more poll cycles; throttle must suppress repeats
    const log = readLog(logsDir);
    const foreignLines = log.split(/\r?\n/).filter(line => line.includes('FOREIGN_LISTENER '));
    assert.strictEqual(foreignLines.length, 1, `FOREIGN_LISTENER must be logged once per state change, got ${foreignLines.length}:\n${log}`);
    assert.ok(log.includes('VERSION_CHECK_DEGRADED reason=git_unavailable'), `git failure must be visible:\n${log}`);
    assert.ok(!log.includes(' START '), `watchdog must never start over a foreign listener:\n${log}`);
    const status = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/' }, res => resolve(res.statusCode));
      req.on('error', reject);
      req.setTimeout(3000, () => req.destroy(new Error('timeout')));
    });
    assert.strictEqual(status, 200, 'foreign listener must be left running');
  } finally {
    child.kill();
    await new Promise(resolve => foreign.close(resolve));
  }
  console.log('PASS foreign listener left running, logging throttled, git degradation visible');
}

async function testNoValidNode() {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-wd-nonode-'));
  const result = await new Promise(resolve => {
    execFile(POWERSHELL, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WATCHDOG,
      '-Port', '1', '-LogsPath', logsDir, '-ExpectedVersion', 'test-build',
      '-NodePath', 'C:\\definitely-not-here\\node.exe'
    ], { encoding: 'utf8', timeout: 15000 }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        killedByTimeout: Boolean(error && error.killed),
        stdout, stderr
      });
    });
  });
  assert.strictEqual(result.code, 1, `must exit 1 on no_valid_node: ${result.stdout} ${result.stderr}`);
  assert.ok(!result.killedByTimeout, 'must exit by itself, not hang until timeout');
  const log = readLog(logsDir);
  assert.ok(log.includes('NODE_REJECTED'), `rejected candidate must be logged:\n${log}`);
  assert.ok(log.includes('LAUNCH_IMPOSSIBLE reason=no_valid_node'), `LAUNCH_IMPOSSIBLE missing:\n${log}`);
  console.log('PASS no valid node exits cleanly with LAUNCH_IMPOSSIBLE');
}

async function testChildExited() {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-wd-childexit-'));
  const fixture = path.join(logsDir, 'dying-server.js');
  fs.writeFileSync(fixture, 'console.error("boom-fixture-exit");\nprocess.exit(1);\n');
  const port = await getFreePort();
  const child = spawnWatchdog([
    '-Port', String(port), '-LogsPath', logsDir, '-PollSeconds', '60',
    '-NodePath', process.execPath, '-ServerPath', fixture,
    '-ExpectedVersion', 'test-build', '-TokenPath', path.join(logsDir, 'missing-token.txt')
  ]);
  try {
    const seen = await waitFor(() => readLog(logsDir).includes('START_FAILED'), 20000);
    assert.ok(seen, `must log START_FAILED:\n${readLog(logsDir)}`);
    const log = readLog(logsDir);
    assert.ok(log.includes('CHILD_EXITED'), `must classify child_exited:\n${log}`);
    assert.ok(log.includes('boom-fixture-exit'), `must capture stderr tail:\n${log}`);
    assert.ok(log.includes('START_FAILED') && log.includes('reason=child_exited'), `START_FAILED must carry child_exited reason:\n${log}`);
  } finally {
    child.kill();
  }
  console.log('PASS child exit at spawn is classified with stderr tail');
}

async function run() {
  const watchdog = fs.readFileSync(WATCHDOG, 'utf8');
  assert.ok(watchdog.includes('Resolve-NodePath'), 'watchdog must preflight node resolution');
  await testNoValidNode();
  await testChildExited();
  await testForeignListener();
  console.log('PASS watchdog launch-failure fixtures');
}

run().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
