// 冒烟测试：任务一（本地项目库扫描/入库/边界/错误提示）+ 任务二（GitHub 公开仓库导入）
// 运行：node tests/regression/github-workspace-smoke.js（cwd 任意，自动定位项目根）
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
const BASE = 'http://127.0.0.1:3999';
const DATA_DIR = path.join(__dirname, '.smoke-data');
const PROJECTS_ROOT = path.join(__dirname, '.smoke-projects');
const PORT = 3999;

let pass = 0, fail = 0, blocked = 0;
function report(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS ${name}${detail ? ' :: ' + detail : ''}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? ' :: ' + detail : ''}`); }
}
function blockedReport(name, detail) { blocked++; console.log(`BLOCKED ${name} :: ${detail}`); }

async function api(method, p, body, token) {
  const headers = {};
  if (token) headers['x-vault-token'] = token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(BASE + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  return { status: response.status, payload };
}

function mkTestProject() {
  const dir = path.join(PROJECTS_ROOT, 'demo-proj');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo Project\n用于 Linux 扫描适配冒烟测试的示例项目。\n');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo-proj', version: '1.0.0', description: 'smoke test' }, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'), "console.log('demo');\n");
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'junk.js'), 'junk');
}

async function waitHealthy(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await api('GET', '/api/health'); if (r.status === 200) return true; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(PROJECTS_ROOT, { recursive: true, force: true });
  mkTestProject();

  const env = {
    ...process.env,
    PORT: String(PORT),
    AI_VAULT_HOST: '127.0.0.1',
    AI_VAULT_DATA_DIR: DATA_DIR,
    AI_VAULT_PROJECTS_ROOT: PROJECTS_ROOT,
    PATH: 'C:\\Program Files\\Git\\cmd;' + (process.env.PATH || ''),
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: PROJECT_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  child.stdout.on('data', d => { serverLog += d; });
  child.stderr.on('data', d => { serverLog += d; });

  try {
    if (!(await waitHealthy())) { console.log('SERVER FAILED TO START:\n' + serverLog.slice(-3000)); process.exit(1); }
    report('服务器启动 /api/health', true);
    await new Promise(r => setTimeout(r, 1000));
    const token = fs.readFileSync(path.join(DATA_DIR, '.vault-token'), 'utf8').trim();
    if (!token) { console.log('NO BOOTSTRAP TOKEN AVAILABLE'); process.exit(1); }

    let r = await api('GET', '/api/workspace-projects', undefined, token);
    report('任务一 列出项目 200', r.status === 200, `status=${r.status}`);
    report('任务一 root 指向 AI_VAULT_PROJECTS_ROOT', r.payload?.root === PROJECTS_ROOT, `root=${r.payload?.root}`);
    const demo = (r.payload?.projects || []).find(p => p.folderName === 'demo-proj');
    report('任务一 demo-proj 被列出且 node_modules 被排除', !!demo && demo.fileCount === 3, `fileCount=${demo?.fileCount}`);

    r = await api('POST', '/api/workspace-projects/archive', { folderNames: ['../outside'] }, token);
    report('任务一 越界目录被拒绝', r.status >= 400 && /不在项目根目录|无法访问/.test(r.payload?.error || ''), `status=${r.status} err=${(r.payload?.error || '').slice(0, 80)}`);

    r = await api('POST', '/api/workspace-projects/archive', { folderNames: ['demo-proj'] }, token);
    report('任务一 本地项目入库 201', r.status === 201, `status=${r.status} err=${r.payload?.error}`);
    report('任务一 入库返回 project 与 imported', r.payload?.results?.[0]?.project?.id && r.payload?.results?.[0]?.imported > 0, `imported=${r.payload?.results?.[0]?.imported}`);

    for (const bad of ['file:///etc/passwd', 'git@github.com:octocat/Hello-World.git', 'http://github.com/octocat/Hello-World', '../../etc', 'https://github.com/octocat/Hello-World/extra/path']) {
      r = await api('POST', '/api/github/scan', { repoUrl: bad }, token);
      report(`任务二 拒绝非法 URL ${bad}`, r.status === 400, `status=${r.status}`);
    }

    try {
      r = await api('POST', '/api/github/scan', { repoUrl: 'https://github.com/octocat/no-such-repo-xyz-9182' }, token);
      report('任务二 不存在仓库返回 404+明确提示', r.status === 404 && /不存在|私有/.test(r.payload?.error || ''), `status=${r.status} err=${(r.payload?.error || '').slice(0, 60)}`);
    } catch (e) { blockedReport('任务二 不存在仓库 404', '网络不可用: ' + e.message); }

    try {
      r = await api('POST', '/api/github/scan', { repoUrl: 'https://github.com/octocat/Hello-World' }, token);
      report('任务二 /api/github/scan 200', r.status === 200, `status=${r.status} err=${r.payload?.error}`);
      report('任务二 scan 返回 repoUrl/projectName/fileCount', r.payload?.repoUrl === 'https://github.com/octocat/Hello-World' && r.payload?.projectName === 'Hello-World' && typeof r.payload?.fileCount === 'number', `fileCount=${r.payload?.fileCount}`);
    } catch (e) { blockedReport('任务二 /api/github/scan', '网络不可用: ' + e.message); }

    try {
      r = await api('POST', '/api/github/archive', { repoUrl: 'https://github.com/octocat/Hello-World' }, token);
      report('任务二 /api/github/archive 201', r.status === 201, `status=${r.status} err=${r.payload?.error}`);
      report('任务二 入库返回项目', !!r.payload?.results?.[0]?.project?.id, `projectId=${r.payload?.results?.[0]?.project?.id}`);
    } catch (e) { blockedReport('任务二 /api/github/archive', '网络不可用: ' + e.message); }

    const clonesDir = path.join(DATA_DIR, 'temp', 'github-clones');
    const leftovers = fs.existsSync(clonesDir) ? fs.readdirSync(clonesDir) : [];
    report('任务二 临时克隆目录已清理', leftovers.length === 0, `leftovers=${JSON.stringify(leftovers)}`);

    const Database = require(path.join(PROJECT_ROOT, 'node_modules', 'better-sqlite3'));
    const db = new Database(path.join(DATA_DIR, 'vault.db'), { readonly: true });
    const rows = db.prepare("SELECT * FROM projects WHERE id LIKE 'github-%'").all();
    db.close();
    const rowJson = JSON.stringify(rows);
    report('任务二 GitHub 项目已写入 SQLite（直查）', rows.length > 0, `rows=${rows.map(x => x.id).join(',')}`);
    report('任务二 sourceRoot 记录 GitHub URL', rowJson.includes('https://github.com/octocat/Hello-World'), `jsonLen=${rowJson.length}`);

    console.log(`\nSUMMARY pass=${pass} fail=${fail} blocked=${blocked}`);
  } finally {
    child.kill();
    await new Promise(r => setTimeout(r, 1200));
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(PROJECTS_ROOT, { recursive: true, force: true }); } catch {}
    setTimeout(() => process.exit(fail > 0 ? 1 : 0), 300);
  }
}

main().catch(e => { console.error('SMOKE CRASH:', e); process.exit(1); });
