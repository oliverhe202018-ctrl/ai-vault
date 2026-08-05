const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-workspace-state-'));
const dbFile = path.join(root, 'fixture.db');
const projectsRoot = path.join(root, 'projects');
const projectRoot = path.join(projectsRoot, 'sample-project');
const port = 3713;
process.env.AI_VAULT_DB = dbFile;
process.env.AI_VAULT_PROJECTS_ROOT = projectsRoot;
process.env.PORT = String(port);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

fs.mkdirSync(projectRoot, { recursive: true });
const readmePath = path.join(projectRoot, 'README.md');
const originalContent = '# Sample\n\nInitial content.\n';
fs.writeFileSync(readmePath, originalContent, 'utf8');

const store = require('../../store');
store.saveData({
  projects: [{ id: 'personal-vault', name: 'Personal Vault', description: '', settings: {}, createdAt: '2026-01-01T00:00:00.000Z' }],
  notes: [],
  categories: []
});
const token = store.createToken('workspace-state-test', 'admin').plaintext;
const app = require('../../server');
let failures = 0;
let checks = 0;

function check(label, condition) {
  checks += 1;
  if (condition) console.log(`PASS ${label}`);
  else { failures += 1; console.error(`FAIL ${label}`); }
}

function request(method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: route, headers: { 'x-vault-token': token, 'content-type': 'application/json' } }, response => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: raw ? JSON.parse(raw) : {} }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function scan() {
  const result = await request('GET', '/api/workspace-projects');
  return result.body.projects.find(project => project.folderName === 'sample-project');
}

async function main() {
  await new Promise(resolve => app.server.listening ? resolve() : app.server.once('listening', resolve));
  check('new project starts pending', (await scan())?.archiveState === 'pending');

  const archived = await request('POST', '/api/workspace-projects/archive', { folderNames: ['sample-project'] });
  check('archive request succeeds', archived.status === 201 && archived.body.success === true);
  check('archive fingerprint persists after a fresh request', (await scan())?.archiveState === 'archived');
  check('persisted project root prevents duplicate project rows', store.loadData().projects.filter(project => project.id === archived.body.results[0].project.id).length === 1);

  fs.writeFileSync(readmePath, originalContent, 'utf8');
  check('rewriting identical content stays archived', (await scan())?.archiveState === 'archived');

  fs.writeFileSync(readmePath, `${originalContent}\nChanged.\n`, 'utf8');
  const changed = await scan();
  check('real content change becomes pending update', changed?.archived === false && changed?.archiveState === 'changed');

  const refreshed = await request('POST', '/api/workspace-projects/archive', { folderNames: ['sample-project'] });
  check('changed project can be re-archived', refreshed.status === 201 && (await scan())?.archiveState === 'archived');
}

main().catch(error => { failures += 1; console.error(error.stack || error); }).finally(() => {
  app.server.close(() => {
    for (const file of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) { try { fs.rmSync(file, { force: true }); } catch {} }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    console.log(`\n${failures ? `${failures} TEST(S) FAILED` : `ALL WORKSPACE ARCHIVE STATE TESTS PASSED (${checks} checks)`}`);
    process.exitCode = failures ? 1 : 0;
  });
});
