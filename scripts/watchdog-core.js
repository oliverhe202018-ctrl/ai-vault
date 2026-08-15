// [任务C] watchdog-core.js — AI Vault 守护判定核心（平台无关权威实现）
// 架构：判定逻辑（端口归属 / 路由契约 / 四态分流 / node 解析）只此一份；
// Windows 由 scripts/vault-watchdog.ps1 薄壳调用，Linux 由 systemd ExecStartPre/ExecStartPost 调用。
//
// 用法：node scripts/watchdog-core.js <mode> [options]
//   mode:
//     cycle        一个完整巡检周期的判定（不含生命周期动作，由调用方执行）
//     classify     仅端口归属判定（no_listener / foreign_listener / owned）
//     contract     仅路由契约检查（与任务B Test-VaultRouteContract 逐条对齐）
//     resolve-node node 可执行文件解析（显式参数 > AI_VAULT_NODE > 内置路径 > PATH > process.execPath；
//              --probe-module <name> 时追加验证 <vault-root>/node_modules/<name> 可加载，防原生模块 ABI 错配）
//     owner-check  复核 --pid 是否为受管 server（owner 记录 + 命令行双匹配；PS 重启防误杀用）
//     prestart     systemd ExecStartPre：端口被占用即失败退出（不杀任何进程）
//     verify       systemd ExecStartPost：就绪探测（指数退避，与 Wait-VaultReadiness 节奏一致）
// 公共 options: --port N --vault-root DIR --expected-version V（'git' = 运行时解析 git HEAD）--expected-contract N
//              --owner-file F --token-file F --server-path F --grace-seconds N
//              --skip-restart --attempts N --explicit-node P --pid N
// 输出：stdout 单行 JSON；退出码 0=ok/通过，1=失败/阻断。
//
// 与 PowerShell 版的已知差异（仅文案，判定类别一致）：HTTP 非 2xx 时 reason 为
// request_failed:http_<status>:<path>，PS 版为 request_failed:<PS 异常文案>。

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '0.0.0.0', '::', '*']);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { args[key] = argv[++i]; }
      else { args[key] = true; }
    } else args._.push(a);
  }
  return args;
}

// 自然退出（exitCode + 事件循环排空）：process.exit 在 PS 管道重导向下可能触发
// libuv UV_HANDLE_CLOSING 断言崩溃；全部句柄均为短生命周期，排空即退。
function emit(payload, code) {
  process.exitCode = code;
  process.stdout.write(JSON.stringify(payload) + '\n');
}

// ── 平台探针原语（唯一允许的平台分支点） ──

function getListenerPid(port) {
  try {
    if (process.platform === 'win32') {
      // 绝对路径：调用方环境 PATH 可能受限（任务计划程序/精简 shell），netstat 与 powershell 同策略
      const netstat = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
      const out = execFileSync(netstat, ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 8000 });
      for (const line of out.split('\n')) {
        const m = line.trim().match(/^TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/);
        if (!m || Number(m[2]) !== port) continue;
        const addr = m[1].replace(/^\[|\]$/g, '');
        if (LOOPBACK_ADDRS.has(addr)) return { pid: Number(m[3]), address: addr };
      }
      return null;
    }
    if (process.platform === 'linux') {
      const out = execFileSync('ss', ['-ltnp', '-H'], { encoding: 'utf8', timeout: 8000 });
      for (const line of out.split('\n')) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 5 || cols[0] !== 'LISTEN') continue;
        const local = cols[3];
        const m = local.match(/^(.+):(\d+)$/);
        if (!m || Number(m[2]) !== port) continue;
        const addr = m[1].replace(/^\[|\]$/g, '');
        if (!LOOPBACK_ADDRS.has(addr)) continue;
        const pidMatch = line.match(/pid=(\d+)/);
        if (pidMatch) return { pid: Number(pidMatch[1]), address: addr };
      }
      return null;
    }
    // darwin 等：lsof
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 8000 });
    const lines = out.trim().split('\n').slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 2) return { pid: Number(cols[1]), address: cols[cols.length - 2] || '' };
    }
    return null;
  } catch { return null; }
}

function getCommandLine(pid) {
  try {
    if (process.platform === 'win32') {
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const out = execFileSync(ps, ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', timeout: 8000 });
      return out.trim() || null;
    }
    if (process.platform === 'linux') {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() || null;
    }
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).trim() || null;
  } catch { return null; }
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function getProcessAgeSeconds(pid) {
  try {
    if (process.platform === 'win32') {
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const out = execFileSync(ps, ['-NoProfile', '-Command', `[int]((Get-Date) - (Get-Process -Id ${pid}).StartTime).TotalSeconds`], { encoding: 'utf8', timeout: 8000 });
      const n = Number(out.trim());
      return Number.isFinite(n) ? n : null;
    }
    const out = execFileSync('ps', ['-o', 'etimes=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    const n = Number(out.trim());
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

// ── 归属判定（与 PS Test-OwnedServer 对齐） ──

function readOwner(ownerFile) {
  // PS 5.1 Set-Content -Encoding UTF8 会写 BOM；JSON.parse 不容忍，必须剥掉
  try { return JSON.parse(fs.readFileSync(ownerFile, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function testOwnedServer(owner, listenerPid, port, serverPath) {
  if (!owner || owner.managedBy !== 'ai-vault-watchdog' || Number(owner.serverPid) !== listenerPid || Number(owner.port) !== port) return false;
  const cmdline = getCommandLine(listenerPid);
  if (!cmdline) return false;
  return process.platform === 'win32'
    ? cmdline.toLowerCase().includes(String(serverPath).toLowerCase())
    : cmdline.includes(String(serverPath));
}

function classify(opts) {
  const listener = getListenerPid(opts.port);
  if (!listener) return { state: 'no_listener' };
  const owner = readOwner(opts.ownerFile);
  if (!testOwnedServer(owner, listener.pid, opts.port, opts.serverPath)) {
    return { state: 'foreign_listener', listenerPid: listener.pid };
  }
  return { state: 'owned', listenerPid: listener.pid };
}

// ── 路由契约（与 PS Test-VaultRouteContract 逐条对齐） ──

// 用 http 模块而非 fetch：undici keep-alive 套接字会拖住事件循环，妨碍自然退出。
function httpJson(port, path_, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: path_, headers, timeout: 3000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`http_${res.statusCode}:${path_}`));
        const ct = String(res.headers['content-type'] || '');
        if (!ct.includes('application/json')) return reject(new Error(`non_json:${path_}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error(`invalid_json:${path_}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function readWatchdogToken(tokenFile) {
  try {
    const t = fs.readFileSync(tokenFile, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch {}
  return null;
}

async function checkContract(opts) {
  const result = { ok: false, reason: 'unknown' };
  try {
    const health = await httpJson(opts.port, '/api/health');
    if (health.ok !== true) { result.reason = 'health_ok_false'; return result; }
    if (health.service !== 'ai-vault') { result.reason = 'health_service_mismatch'; return result; }
    if (Number(health.apiContractVersion) !== opts.expectedContract) { result.reason = 'health_contract_mismatch'; return result; }
    if (!health.db || health.db.ok !== true) { result.reason = 'health_db_not_ready'; return result; }
    if (opts.expectedVersion !== 'unknown' && health.version !== opts.expectedVersion) { result.reason = 'health_version_mismatch'; return result; }
    const token = readWatchdogToken(opts.tokenFile);
    if (!token) { result.reason = 'watchdog_token_missing'; return result; }
    const headers = { 'x-vault-token': token };
    const projects = await httpJson(opts.port, '/api/projects', headers);
    if (!Array.isArray(projects.projects)) { result.reason = 'projects_contract_invalid'; return result; }
    const overview = await httpJson(opts.port, '/api/system/overview?project=personal-vault', headers);
    if (!overview.stats || !overview.proposals || !overview.model || !overview.index || !overview.usage) { result.reason = 'overview_contract_invalid'; return result; }
    if (overview.stats.totalNotes == null || overview.usage.totals == null || overview.usage.rates == null) { result.reason = 'overview_fields_missing'; return result; }
    result.ok = true;
    result.reason = 'ready';
  } catch (e) {
    result.reason = `request_failed:${e && e.message ? e.message : String(e)}`;
  }
  return result;
}

// ── cycle：完整周期判定（生命周期动作留给调用方） ──

async function cycle(opts) {
  const listener = getListenerPid(opts.port);
  if (!listener) {
    const owner = readOwner(opts.ownerFile);
    if (owner && owner.serverPid) {
      const ownerPid = Number(owner.serverPid);
      if (processAlive(ownerPid)) {
        const age = getProcessAgeSeconds(ownerPid);
        if (age !== null && age < opts.graceSeconds) {
          return { ok: false, action: 'wait', reason: 'startup_grace', ownerPid, ageSeconds: Math.round(age) };
        }
        return { ok: false, action: 'restart', reason: 'listener_missing_restart', ownerPid };
      }
      // owner 进程已死：调用方先 Remove-OwnerRecord 再走 start 判定
      if (opts.skipRestart) return { ok: false, action: 'remove_owner', reason: 'listener_missing' };
      return { ok: false, action: 'remove_owner_and_start', reason: 'start' };
    }
    if (opts.skipRestart) return { ok: false, action: 'none', reason: 'listener_missing' };
    return { ok: false, action: 'start', reason: 'start' };
  }
  const cls = classify(opts);
  if (cls.state === 'foreign_listener') {
    return { ok: false, action: 'none', reason: 'foreign_listener', listenerPid: cls.listenerPid };
  }
  const contract = await checkContract(opts);
  return { ok: contract.ok, action: 'none', reason: contract.reason, listenerPid: cls.listenerPid };
}

// ── node 解析（任务B 候选顺序 + process.execPath 兜底） ──

// 探针：node 主版本 ≥18；指定 --probe-module 时还要求该模块实际可加载（捕获原生模块
// ABI 不匹配等加载错误即判失败，换下一个候选——与任务B 候选降级同一模式，不做 ABI 对照表）。
function probeNode(candidate, probeModuleDir) {
  try {
    // 注意：better-sqlite3 的原生绑定在 new Database() 时才加载（require 仅返回构造函数），
    // 探针必须用 :memory: 实例化一次才能真正触发 ABI 加载错误。
    const script = probeModuleDir
      ? "const v=+process.versions.node.split('.')[0];if(v<18)process.exit(2);try{const M=require(process.argv[1]);new M(':memory:').close()}catch(e){process.exit(1)}process.exit(0)"
      : "process.exit(+process.versions.node.split('.')[0]>=18?0:1)";
    const args = probeModuleDir ? ['-e', script, probeModuleDir] : ['-e', script];
    execFileSync(candidate, args, { encoding: 'utf8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'] });
    return true;
  } catch { return false; }
}

function resolveNode(opts) {
  const attempts = [];
  const candidates = [];
  if (opts.explicitNode) candidates.push({ node: opts.explicitNode, source: 'explicit', strict: true });
  if (process.env.AI_VAULT_NODE) candidates.push({ node: process.env.AI_VAULT_NODE, source: 'env' });
  if (process.platform === 'win32') {
    const lad = process.env.LOCALAPPDATA || '';
    if (lad) candidates.push({ node: path.join(lad, 'hermes', 'node', 'node.exe'), source: 'builtin' });
    candidates.push({ node: 'C:\\Program Files\\nodejs\\node.exe', source: 'builtin' });
  } else {
    candidates.push({ node: '/usr/bin/node', source: 'builtin' }, { node: '/usr/local/bin/node', source: 'builtin' });
  }
  candidates.push({ node: 'node', source: 'path' });
  candidates.push({ node: process.execPath, source: 'self' });
  const probeModuleDir = opts.probeModule ? path.join(opts.vaultRoot, 'node_modules', opts.probeModule) : '';
  const strictOnly = candidates.some(c => c.strict);
  for (const c of candidates) {
    if (strictOnly && !c.strict) break;
    const ok = probeNode(c.node, probeModuleDir);
    attempts.push({ node: c.node, source: c.source, ok });
    if (ok) return { ok: true, node: c.node, source: c.source, attempts };
  }
  return { ok: false, reason: 'no_valid_node', attempts };
}

// ── systemd 钩子 ──

function prestart(opts) {
  const listener = getListenerPid(opts.port);
  if (!listener) return { ok: true, reason: 'port_free' };
  const cmdline = getCommandLine(listener.pid) || '';
  const ours = process.platform === 'win32'
    ? cmdline.toLowerCase().includes(String(opts.serverPath).toLowerCase())
    : cmdline.includes(String(opts.serverPath));
  // 不杀任何进程：占用即阻断，由 systemd 标记 unit 失败并在 journal 留痕
  return { ok: false, reason: ours ? 'stale_listener' : 'foreign_listener', listenerPid: listener.pid, detail: cmdline.slice(0, 200) };
}

async function verify(opts) {
  const delays = [1, 2, 4, 8, 15, 15, 15, 15].slice(0, opts.attempts);
  for (let i = 0; i < delays.length; i++) {
    const contract = await checkContract(opts);
    if (contract.ok) return { ok: true, reason: 'ready', attempts: i + 1 };
    if (i < delays.length - 1) await new Promise(r => setTimeout(r, delays[i] * 1000));
  }
  return { ok: false, reason: 'readiness_timeout', attempts: delays.length };
}

// ── 入口 ──

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args._[0];
  const vaultRoot = path.resolve(args['vault-root'] || path.join(__dirname, '..'));
  const opts = {
    port: Number(args.port) || 3000,
    vaultRoot,
    expectedVersion: String(args['expected-version'] || 'unknown'),
    expectedContract: Number(args['expected-contract']) || 1,
    ownerFile: args['owner-file'] || path.join(vaultRoot, 'logs', 'watchdog-owner.json'),
    tokenFile: args['token-file'] || path.join(vaultRoot, '.vault-token'),
    serverPath: args['server-path'] || path.join(vaultRoot, 'server.js'),
    graceSeconds: Number(args['grace-seconds']) || 300,
    skipRestart: Boolean(args['skip-restart']),
    attempts: Math.max(1, Number(args.attempts) || 8),
    explicitNode: args['explicit-node'] || '',
    probeModule: args['probe-module'] || ''
  };
  // systemd 场景每次 verify 运行时解析版本钉（与 PS 启动时 git rev-parse 等价）
  if (opts.expectedVersion === 'git') {
    try {
      opts.expectedVersion = execFileSync('git', ['-C', vaultRoot, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim().split('\n')[0] || 'unknown';
    } catch { opts.expectedVersion = 'unknown'; }
  }
  if (mode === 'owner-check') {
    const pid = Number(args.pid) || 0;
    const ok = pid > 0 && testOwnedServer(readOwner(opts.ownerFile), pid, opts.port, opts.serverPath);
    return emit({ ok, owned: ok }, 0);
  }
  if (mode === 'classify') return emit(classify(opts), 0);
  if (mode === 'cycle') return emit(await cycle(opts), 0);
  if (mode === 'contract') { const r = await checkContract(opts); return emit(r, r.ok ? 0 : 1); }
  if (mode === 'resolve-node') { const r = resolveNode(opts); return emit(r, r.ok ? 0 : 1); }
  if (mode === 'prestart') { const r = prestart(opts); return emit(r, r.ok ? 0 : 1); }
  if (mode === 'verify') { const r = await verify(opts); return emit(r, r.ok ? 0 : 1); }
  emit({ ok: false, reason: `unknown_mode:${mode || ''}` }, 2);
}

main().catch(e => emit({ ok: false, reason: `core_error:${e && e.message ? e.message : String(e)}` }, 1));
