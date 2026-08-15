/**
 * 新旧看门狗判定一致性（parity）回归。
 * fixtures/vault-watchdog-legacy.ps1 是 watchdog-core 抽取前（任务B收尾时）的实现快照；
 * 本测试在同一组模拟场景下对比 legacy 与现行薄壳（scripts/vault-watchdog.ps1 委托
 * scripts/watchdog-core.js）的判定结论：
 *   - 路由/版本契约（-Once）：healthy / contract 不符 / 路由缺失 / 端口无监听 / token 缺失
 *   - 四态分流（循环模式）：启动、跳过、startup_grace、listener_missing 重启（正/反）、owner 清理
 *   - 外来进程判定：FOREIGN_LISTENER 只记一次、永不启动/杀进程
 * 两套实现各自运行在独立临时 vaultRoot 沙箱，不触碰真实 vault.db / logs / server.pid。
 */
const assert = require('assert');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
// 前置守卫：current 分支的 watchdog-core.js 依赖 better-sqlite3 原生模块；
// 用 ABI 不匹配的 node 运行会让 current 整体失败（如 missing CONTRACT_ONCE 假回归）而 legacy（纯 PowerShell）通过
try {
  new (require('better-sqlite3'))(':memory:').close();
} catch (err) {
  console.error(`[ABORT] better-sqlite3 无法在 node ${process.version} 下加载：${err.message}`);
  console.error('请改用与编译目标匹配的 node v22.x 运行本测试（详见 docs/deployment-notes.md）。');
  process.exit(2);
}
const LEGACY_PS1 = path.join(ROOT, 'tests', 'regression', 'fixtures', 'vault-watchdog-legacy.ps1');
const CURRENT_PS1 = path.join(ROOT, 'scripts', 'vault-watchdog.ps1');
const CURRENT_CORE = path.join(ROOT, 'scripts', 'watchdog-core.js');
const POWERSHELL = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';
const PS_PREFIX = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'];
const NODE = process.execPath;
const TOKEN = 'parity-token-0123456789abcdef0123456789';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const children = [];
const sandboxes = [];

const FIXTURE_SRC = [
  "const http = require('http');",
  "const port = Number(process.env.PORT) || 3000;",
  "const version = process.env.FIXTURE_VERSION || 'parity-build';",
  "const contract = Number(process.env.FIXTURE_CONTRACT || '1');",
  "const routes = process.env.FIXTURE_ROUTES || 'full';",
  "http.createServer((req, res) => {",
  "  const j = (s, b) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };",
  "  if (req.url === '/api/health') return j(200, { ok: true, service: 'ai-vault', version, apiContractVersion: contract, db: { ok: true } });",
  "  if (routes === 'missing') return j(404, { error: 'API route not found', path: req.url });",
  "  if (req.url === '/api/projects') return j(200, { projects: [] });",
  "  if (req.url.startsWith('/api/system/overview')) return j(200, { stats: { totalNotes: 0 }, proposals: { proposals: [] }, model: { connections: [] }, index: {}, usage: { totals: { imports: 0 }, rates: { modelSuccessRate: null }, recent: [] } });",
  "  return j(404, { error: 'not found' });",
  "}).listen(port, '127.0.0.1');",
  ""
].join('\n');

function makeSandbox(kind) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ai-vault-parity-${kind}-`));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'logs'));
  fs.copyFileSync(kind === 'legacy' ? LEGACY_PS1 : CURRENT_PS1, path.join(root, 'scripts', 'vault-watchdog.ps1'));
  if (kind === 'current') fs.copyFileSync(CURRENT_CORE, path.join(root, 'scripts', 'watchdog-core.js'));
  fs.writeFileSync(path.join(root, 'fixture-server.js'), FIXTURE_SRC);
  fs.writeFileSync(path.join(root, 'token.txt'), TOKEN);
  sandboxes.push(root);
  return root;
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

// 取空闲端口后复核仍可绑定，尽量排除临时占用者（系统瞬态进程）对 no_listener 场景的干扰
async function getVerifiedFreePort() {
  for (;;) {
    const port = await getFreePort();
    const ok = await new Promise(resolve => {
      const s = http.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return port;
  }
}

function readLog(root) {
  const f = path.join(root, 'logs', 'server-watchdog.log');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
}

function writeOwner(root, port, pid) {
  fs.writeFileSync(path.join(root, 'logs', 'watchdog-owner.json'), JSON.stringify({
    managedBy: 'ai-vault-watchdog', serverPid: pid, port,
    version: 'parity-build', apiContractVersion: 1, acquiredAt: new Date().toISOString()
  }));
}

function ping(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1500 }, res => resolve(res.statusCode === 200));
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(250);
  }
  return false;
}

function spawnFixture(root, port, extraEnv = {}) {
  const child = spawn(NODE, [path.join(root, 'fixture-server.js')],
    { env: { ...process.env, PORT: String(port), ...extraEnv }, stdio: 'ignore' });
  children.push(child);
  return child;
}

function spawnSleeper(cmdlineTag) {
  const script = cmdlineTag ? `// ${cmdlineTag}\nsetTimeout(() => {}, 60000)` : 'setTimeout(() => {}, 60000)';
  const child = spawn(NODE, ['-e', script], { stdio: 'ignore' });
  children.push(child);
  return child;
}

// 只清理看门狗实际拉起的进程（START 行）；owner 文件里的 pid 可能是场景故意保留的存活进程。
function killStartedPids(root) {
  const log = readLog(root);
  const pids = new Set();
  for (const m of log.matchAll(/START pid=(\d+)/g)) pids.add(Number(m[1]));
  for (const pid of pids) { try { process.kill(pid); } catch {} }
}

function tokensOf(log) {
  return log.split(/\r?\n/).filter(Boolean)
    // 瞬态就绪竞态不算判定分歧：START 后 fixture 绑定端口有几百毫秒窗口，首次契约探测
    // 可能 connection refused。legacy 用 Invoke-WebRequest 直查，current 每次 spawn node core，
    // 两侧首次探测的绝对时延不同，谁撞上该窗口是时序运气；最终判定由 READY/START_FAILED 行保证。
    .filter(line => !/NOT_READY .*reason=request_failed:/.test(line))
    .map(line => line
    .replace(/^﻿?\[[^\]]+\]\s*/, '')
    .replace(/pid=\d+/g, 'pid=N')
    .replace(/port=\d+/g, 'port=N')
    .replace(/age_seconds=\d+/g, 'age_seconds=N')
    .replace(/cycles=\d+/g, 'cycles=N')
    .replace(/attempt=\d+\/\d+/g, 'attempt=A')
    .replace(/node=\S+/g, 'node=X')
    .replace(/candidate=\S+/g, 'candidate=X')
    .replace(/reason=request_failed:.+$/, 'reason=request_failed:*')
    .replace(/stderr_tail=.+$/, 'stderr_tail=X')
  );
}

function tokenSet(log) { return [...new Set(tokensOf(log))].sort(); }

function compareLogs(name, legacyLog, currentLog, cfg = {}) {
  const ls = tokenSet(legacyLog), cs = tokenSet(currentLog);
  const problems = [];
  for (const t of cfg.required || []) {
    if (!ls.some(l => l.includes(t))) problems.push(`legacy missing "${t}"`);
    if (!cs.some(l => l.includes(t))) problems.push(`current missing "${t}"`);
  }
  for (const t of cfg.forbidden || []) {
    if (ls.some(l => l.includes(t))) problems.push(`legacy forbidden "${t}"`);
    if (cs.some(l => l.includes(t))) problems.push(`current forbidden "${t}"`);
  }
  for (const t of cfg.countOnce || []) {
    const lc = tokensOf(legacyLog).filter(l => l.includes(t)).length;
    const cc = tokensOf(currentLog).filter(l => l.includes(t)).length;
    if (lc !== 1 || cc !== 1) problems.push(`"${t}" count legacy=${lc} current=${cc}, expected 1`);
  }
  if (JSON.stringify(ls) !== JSON.stringify(cs)) {
    problems.push(`token sets diverge:\n  legacy =${JSON.stringify(ls, null, 1)}\n  current=${JSON.stringify(cs, null, 1)}`);
  }
  assert.ok(problems.length === 0, `${name} parity failed:\n${problems.join('\n')}`);
  console.log(`PASS ${name} (legacy == current, tokens=${cs.length})`);
}

function psBaseArgs(root, port) {
  return ['-Port', String(port), '-LogsPath', path.join(root, 'logs'),
    '-NodePath', NODE, '-ServerPath', path.join(root, 'fixture-server.js'),
    '-ExpectedVersion', 'parity-build', '-TokenPath', path.join(root, 'token.txt')];
}

function runOnce(root, port, tokenPath) {
  const args = [...psBaseArgs(root, port)];
  if (tokenPath) { args.splice(args.indexOf('-TokenPath') + 1, 1, tokenPath); }
  return new Promise(resolve => {
    execFile(POWERSHELL, [...PS_PREFIX, path.join(root, 'scripts', 'vault-watchdog.ps1'), '-Once', ...args],
      { encoding: 'utf8', timeout: 30000 }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        const log = readLog(root);
        const m = log.match(/CONTRACT_ONCE .*reason=(\S+)/);
        const debug = `stderr=${String(stderr || '').slice(0, 300)} stdout=${String(stdout || '').slice(0, 200)} logtail=${log.slice(-400).replace(/\r?\n/g, ' | ')}`;
        resolve({ code, reason: m ? m[1] : `(missing CONTRACT_ONCE) ${debug}` });
      });
  });
}

async function runOncePair(name, fixtureEnv, expected, opts = {}) {
  const out = {};
  for (const kind of ['legacy', 'current']) {
    const root = makeSandbox(kind);
    const port = await getVerifiedFreePort();
    let fx = null;
    if (fixtureEnv) {
      fx = spawnFixture(root, port, fixtureEnv);
      assert.ok(await waitFor(() => ping(port), 8000), `${name}/${kind}: fixture must listen`);
    }
    const tokenPath = opts.missingToken ? path.join(root, 'missing-token.txt') : null;
    out[kind] = await runOnce(root, port, tokenPath);
    if (fx) fx.kill();
  }
  const norm = r => ({ code: r.code, reason: r.reason.replace(/^request_failed:.+$/, 'request_failed:*') });
  assert.deepStrictEqual(norm(out.current), norm(out.legacy), `${name}: current != legacy`);
  assert.deepStrictEqual(norm(out.current), expected, `${name}: unexpected decision`);
  console.log(`PASS ${name} (exit=${expected.code} reason=${expected.reason})`);
}

async function runLoopPair(name, cfg) {
  const logs = {};
  const state = {};
  for (const kind of ['legacy', 'current']) {
    const root = makeSandbox(kind);
    const port = await getVerifiedFreePort();
    const ctx = { root, port, kind, state };
    if (cfg.setup) await cfg.setup(ctx);
    const child = spawn(POWERSHELL, [...PS_PREFIX, path.join(root, 'scripts', 'vault-watchdog.ps1'),
      ...psBaseArgs(root, port), '-PollSeconds', '1', ...(cfg.extraArgs || [])],
      { env: { ...process.env, ...(cfg.env || {}) }, stdio: 'ignore' });
    children.push(child);
    await waitFor(() => cfg.until(readLog(root)), cfg.timeoutMs || 10000);
    if (cfg.settleMs) await sleep(cfg.settleMs);
    child.kill();
    await sleep(400);
    logs[kind] = readLog(root);
    // after() 可能需要观察看门狗拉起的进程仍在服务（start-and-ready），清理必须放在断言之后
    if (cfg.after) await cfg.after(ctx);
    killStartedPids(root);
  }
  compareLogs(name, logs.legacy, logs.current, cfg);
}

async function run() {
  // ── 契约判定（-Once）──
  await runOncePair('once/healthy', {}, { code: 0, reason: 'ready' });
  await runOncePair('once/contract-mismatch', { FIXTURE_CONTRACT: '0' }, { code: 1, reason: 'health_contract_mismatch' });
  await runOncePair('once/missing-routes', { FIXTURE_ROUTES: 'missing' }, { code: 1, reason: 'request_failed:*' });
  await runOncePair('once/dead-port', null, { code: 1, reason: 'request_failed:*' });
  await runOncePair('once/missing-token', {}, { code: 1, reason: 'watchdog_token_missing' }, { missingToken: true });

  // ── 外来进程判定 ──
  await runLoopPair('loop/foreign-listener', {
    setup: async ctx => {
      ctx.state.foreign = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
      await new Promise(r => ctx.state.foreign.listen(ctx.port, '127.0.0.1', r));
    },
    until: log => log.includes('FOREIGN_LISTENER'),
    settleMs: 3200,
    required: ['FOREIGN_LISTENER'],
    forbidden: [' START pid', ' RESTART '],
    countOnce: ['FOREIGN_LISTENER '],
    after: async ctx => {
      assert.ok(await ping(ctx.port), `foreign-listener/${ctx.kind}: foreign process must be left running`);
      await new Promise(r => ctx.state.foreign.close(r));
    }
  });

  // ── 四态分流：no_listener + SkipRestart ──
  await runLoopPair('loop/skip-no-listener', {
    extraArgs: ['-SkipRestart', '-MaxConsecutiveFailures', '99'],
    until: () => true,
    settleMs: 3500,
    forbidden: [' START pid', 'READY pid', 'FOREIGN_LISTENER', 'RESTART', 'WAITING', 'CONTRACT_FAILURE']
  });

  // ── 四态分流：owner 存活且年轻 → startup_grace 等待 ──
  await runLoopPair('loop/startup-grace', {
    setup: async ctx => {
      ctx.state.sleeper = spawnSleeper(null);
      writeOwner(ctx.root, ctx.port, ctx.state.sleeper.pid);
    },
    extraArgs: ['-MaxConsecutiveFailures', '99'],
    until: log => log.includes('WAITING_NO_LISTENER'),
    settleMs: 1200,
    required: ['WAITING_NO_LISTENER'],
    forbidden: [' START pid', 'RESTART'],
    after: async ctx => {
      try { process.kill(ctx.state.sleeper.pid, 0); } catch { assert.fail(`startup-grace/${ctx.kind}: grace sleeper must be left alive`); }
      ctx.state.sleeper.kill();
    }
  });

  // ── 四态分流：owner 存活但过期 + 命令行不含 serverPath → 拒杀 ──
  await runLoopPair('loop/restart-refused', {
    setup: async ctx => {
      ctx.state.sleeper = spawnSleeper(null);
      writeOwner(ctx.root, ctx.port, ctx.state.sleeper.pid);
      await sleep(2500);
    },
    extraArgs: ['-StartupGraceSeconds', '1', '-MaxConsecutiveFailures', '99'],
    until: log => log.includes('RESTART_REFUSED'),
    settleMs: 1500,
    required: ['RESTART_REFUSED pid=N reason=ownership_lost'],
    forbidden: [' RESTART pid', ' START pid'],
    after: async ctx => {
      try { process.kill(ctx.state.sleeper.pid, 0); } catch { assert.fail(`restart-refused/${ctx.kind}: non-owned process must never be killed`); }
      ctx.state.sleeper.kill();
    }
  });

  // ── 四态分流：owner 存活过期 + 命令行含 serverPath → 重启接管 ──
  await runLoopPair('loop/listener-missing-restart', {
    setup: async ctx => {
      ctx.state.sleeper = spawnSleeper(path.join(ctx.root, 'fixture-server.js'));
      writeOwner(ctx.root, ctx.port, ctx.state.sleeper.pid);
      await sleep(2500);
    },
    extraArgs: ['-StartupGraceSeconds', '1'],
    until: log => log.includes(' READY '),
    timeoutMs: 20000,
    required: ['RESTART pid=N reason=listener_missing', 'START pid', 'READY pid'],
    forbidden: ['RESTART_REFUSED', 'START_FAILED'],
    after: async ctx => {
      try { process.kill(ctx.state.sleeper.pid, 0); assert.fail(`listener-missing-restart/${ctx.kind}: stale owner must be restarted`); } catch {}
    }
  });

  // ── 四态分流：无监听无 owner → 启动并就绪（owned + 契约 ok 稳态） ──
  await runLoopPair('loop/start-and-ready', {
    until: log => log.includes(' READY '),
    timeoutMs: 20000,
    settleMs: 2500,
    required: ['START pid', 'READY pid'],
    forbidden: ['FOREIGN_LISTENER', 'RESTART', 'START_FAILED'],
    after: async ctx => {
      const owner = JSON.parse(fs.readFileSync(path.join(ctx.root, 'logs', 'watchdog-owner.json'), 'utf8').replace(/^﻿/, ''));
      assert.strictEqual(owner.managedBy, 'ai-vault-watchdog', `start-and-ready/${ctx.kind}: owner record`);
      assert.strictEqual(owner.port, ctx.port, `start-and-ready/${ctx.kind}: owner port`);
      assert.ok(await ping(ctx.port), `start-and-ready/${ctx.kind}: started fixture must serve`);
    }
  });

  // ── 版本契约：owned 但版本不符 → 连续失败后重启，新版本仍不符 → START_FAILED ──
  await runLoopPair('loop/contract-failure-restart', {
    setup: async ctx => {
      ctx.state.fixture = spawnFixture(ctx.root, ctx.port, { FIXTURE_VERSION: 'stale-build' });
      assert.ok(await waitFor(() => ping(ctx.port), 8000), `contract-failure-restart/${ctx.kind}: fixture must listen`);
      writeOwner(ctx.root, ctx.port, ctx.state.fixture.pid);
    },
    env: { FIXTURE_VERSION: 'stale-build' },
    extraArgs: ['-MaxConsecutiveFailures', '2', '-ReadinessAttempts', '2'],
    until: log => log.includes('START_FAILED'),
    timeoutMs: 25000,
    required: ['RESTART pid=N reason=health_version_mismatch', 'NOT_READY pid=N attempt=A reason=health_version_mismatch', 'START_FAILED pid=N reason=readiness_timeout'],
    forbidden: ['RESTART_REFUSED', 'CONTRACT_FAILURE', 'FOREIGN_LISTENER']
  });

  // ── 四态分流：owner 进程已死 + SkipRestart → 仅清理 owner 记录 ──
  await runLoopPair('loop/remove-dead-owner', {
    setup: async ctx => {
      const dead = spawnSleeper(null);
      const pid = dead.pid;
      dead.kill();
      await sleep(500);
      writeOwner(ctx.root, ctx.port, pid);
    },
    extraArgs: ['-SkipRestart', '-MaxConsecutiveFailures', '99'],
    until: () => true,
    settleMs: 3500,
    forbidden: [' START pid', 'RESTART', 'READY pid', 'FOREIGN_LISTENER', 'CONTRACT_FAILURE'],
    after: async ctx => {
      assert.ok(!fs.existsSync(path.join(ctx.root, 'logs', 'watchdog-owner.json')), `remove-dead-owner/${ctx.kind}: owner record must be removed`);
    }
  });

  console.log('PASS watchdog parity: legacy == current on all scenarios');
}

function dumpDiagnostics() {
  try {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const out = require('child_process').execFileSync(ps, ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'fixture-server|vault-watchdog' } | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine.Substring(0,[Math]::Min(140,$_.CommandLine.Length)))\" }"],
      { encoding: 'utf8', timeout: 15000 });
    console.error('--- live processes ---\n' + out);
  } catch (e) { console.error('diag failed: ' + e.message); }
  for (const root of sandboxes) {
    try {
      const f = path.join(root, 'logs', 'server-watchdog.log');
      if (fs.existsSync(f)) console.error(`--- ${root} ---\n` + fs.readFileSync(f, 'utf8').split(/\r?\n/).slice(-15).join('\n'));
    } catch {}
  }
}

let failed = false;
run().catch(error => {
  failed = true;
  console.error(error.stack || error);
  dumpDiagnostics();
  process.exitCode = 1;
}).finally(() => {
  for (const c of children) { try { c.kill(); } catch {} }
  setTimeout(() => {
    if (!failed) for (const dir of sandboxes) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
    process.exit(process.exitCode || 0);
  }, 800);
});
