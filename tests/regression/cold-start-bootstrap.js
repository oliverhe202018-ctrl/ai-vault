// 回归测试：全新数据目录首次启动（冷启动）引导 token 可用性
// 覆盖场景：空库冷启动 → 引导 token 通过鉴权（read+admin）→ 重启后 token 仍有效且 tokens 表无重复累积
// 运行：node tests/regression/cold-start-bootstrap.js
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
// 前置守卫：本测试拉起真实 server，依赖 better-sqlite3 原生模块；ABI 不匹配时提前终止，避免误导性失败
try {
  new (require('better-sqlite3'))(':memory:').close();
} catch (err) {
  console.error(`[ABORT] better-sqlite3 无法在 node ${process.version} 下加载：${err.message}`);
  console.error('请改用与编译目标匹配的 node v22.x 运行本测试（详见 docs/deployment-notes.md）。');
  process.exit(2);
}
const BASE = 'http://127.0.0.1:3998';
const DATA_DIR = path.join(__dirname, '.coldstart-data');
const PORT = 3998;

let pass = 0, fail = 0;
function report(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS ${name}${detail ? ' :: ' + detail : ''}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? ' :: ' + detail : ''}`); }
}

async function api(method, p, body, token) {
  const headers = {};
  if (token) headers['x-vault-token'] = token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(BASE + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  return { status: response.status, payload };
}

function startServer() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, PORT: String(PORT), AI_VAULT_HOST: '127.0.0.1', AI_VAULT_DATA_DIR: DATA_DIR },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.log = '';
  child.stdout.on('data', d => { child.log += d; });
  child.stderr.on('data', d => { child.log += d; });
  return child;
}

async function waitHealthy(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await api('GET', '/api/health'); if (r.status === 200) return true; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

function stopServer(child) {
  return new Promise(resolve => {
    child.on('exit', () => resolve());
    child.kill();
    setTimeout(resolve, 3000);
  });
}

async function main() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  report('前置：数据目录为全新空目录', !fs.existsSync(path.join(DATA_DIR, 'vault.db')), DATA_DIR);

  // 第一次冷启动
  let child = startServer();
  try {
    if (!(await waitHealthy())) { console.log('FIRST BOOT FAILED:\n' + child.log.slice(-2000)); process.exit(1); }
    report('冷启动：服务健康', true);

    const tokenFile = path.join(DATA_DIR, '.vault-token');
    const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : null;
    report('冷启动：.vault-token 文件生成并包含引导 token', !!token, `len=${token?.length || 0}`);
    const tokenBlocked = await api('GET', '/api/vault-token');
    report('冷启动安全：GET /api/vault-token 严格被拦截 (401)', tokenBlocked.status === 401, `status=${tokenBlocked.status}`);

    let r = await api('GET', '/api/projects', undefined, token);
    report('冷启动：引导 token 通过鉴权（GET /api/projects 200）', r.status === 200, `status=${r.status}`);

    r = await api('GET', '/api/tokens', undefined, token);
    report('冷启动：引导 token 具备 admin scope（GET /api/tokens 200）', r.status === 200, `status=${r.status}`);
    const hasBootstrap = (r.payload || []).some?.(t => t.id === 'tok-bootstrap-admin') || JSON.stringify(r.payload || {}).includes('tok-bootstrap-admin');
    report('冷启动：tokens 表含 bootstrap-admin 行', !!hasBootstrap, JSON.stringify(r.payload || '').slice(0, 120));
  } finally {
    await stopServer(child);
  }

  // 第二次启动：幂等性与 token 持续有效
  child = startServer();
  try {
    if (!(await waitHealthy())) { console.log('SECOND BOOT FAILED:\n' + child.log.slice(-2000)); process.exit(1); }
    report('重启：服务健康', true);
    const token = fs.readFileSync(path.join(DATA_DIR, '.vault-token'), 'utf8').trim();
    const r = await api('GET', '/api/projects', undefined, token);
    report('重启：引导 token 仍通过鉴权', r.status === 200, `status=${r.status}`);

    const Database = require(path.join(PROJECT_ROOT, 'node_modules', 'better-sqlite3'));
    const db = new Database(path.join(DATA_DIR, 'vault.db'), { readonly: true });
    const bootstrapCount = db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE id='tok-bootstrap-admin'").get().n;
    const total = db.prepare('SELECT COUNT(*) AS n FROM tokens').get().n;
    db.close();
    report('重启：bootstrap 行无重复累积（直查 SQLite）', bootstrapCount === 1, `bootstrap=${bootstrapCount} total=${total}`);
  } finally {
    await stopServer(child);
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  }

  console.log(`\nSUMMARY pass=${pass} fail=${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(e => { console.error('CRASH:', e); process.exit(1); });
