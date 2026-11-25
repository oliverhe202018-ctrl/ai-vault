const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-onboarding-api-'));
const dbFile = path.join(root, 'fixture.db');
const projectsRoot = path.join(root, 'projects');
const port = 3711;
process.env.AI_VAULT_DB = dbFile;
process.env.AI_VAULT_PROJECTS_ROOT = projectsRoot;
process.env.PORT = String(port);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const onboarding = require('../../onboarding');
const projectMissing = { id: 'api-missing', name: 'api-missing', description: '', createdAt: '2026-01-01T00:00:00.000Z' };
const projectComplete = { id: 'api-complete', name: 'api-complete', description: '', createdAt: '2026-01-01T00:00:01.000Z' };
fs.mkdirSync(path.join(projectsRoot, projectComplete.name, '.trae', 'rules'), { recursive: true });
fs.writeFileSync(path.join(projectsRoot, projectComplete.name, '.trae', 'rules', 'project_rules.md'), onboarding.buildRuleDraft(projectComplete), 'utf8');
store.saveData({
  projects: [projectMissing, projectComplete],
  notes: [{
    id: 'api-core', projectId: projectComplete.id, title: '[项目背景-核心] api-complete 项目架构与决策全景',
    kind: '项目背景', category: '项目 Onboarding', content: 'API fixture', tags: ['Onboarding'], pin: true,
    createdAt: '2026-01-01T00:00:02.000Z', updatedAt: '2026-01-01T00:00:02.000Z'
  }],
  categories: ['项目 Onboarding']
});
const token = store.createToken('onboarding-api-test', 'admin').plaintext;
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

async function main() {
  await new Promise(resolve => app.server.listening ? resolve() : app.server.once('listening', resolve));
  const overview = await request('GET', '/api/onboarding');
  check('GET onboarding returns all registered project statuses', overview.status === 200 && overview.body.projects.length === 2);
  check('GET onboarding marks complete project complete', overview.body.projects.find(item => item.projectId === projectComplete.id)?.complete === true);
  const missing = await request('POST', '/api/onboarding/check', { projectId: projectMissing.id });
  check('POST onboarding check skips proposal creation after retirement', missing.status === 200 && missing.body.created === false && missing.body.proposal === null && missing.body.retired === true);
  check('API check does not write missing rules file', !fs.existsSync(path.join(projectsRoot, projectMissing.name, '.trae', 'rules', 'project_rules.md')));
  const complete = await request('POST', '/api/onboarding/check', { projectId: projectComplete.id });
  check('POST onboarding check creates no complete-project proposal', complete.status === 200 && complete.body.status.complete === true && complete.body.proposal === null);
  const beforeNotes = store.loadData().notes.length;
  const confirmed = await request('POST', '/api/onboarding/proposals/confirm', { proposalId: 'retired-id' });
  check('retired proposal confirmation endpoint returns 410 without creating a note', confirmed.status === 410 && confirmed.body.retired === true && store.loadData().notes.length === beforeNotes);
}

main().catch(error => { failures += 1; console.error(error.stack || error); }).finally(() => {
  app.server.close(() => {
    for (const file of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) { try { fs.rmSync(file, { force: true }); } catch {} }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    console.log(`\n${failures ? `${failures} TEST(S) FAILED` : `ALL ONBOARDING API TESTS PASSED (${checks} checks)`}`);
    process.exitCode = failures ? 1 : 0;
  });
});
