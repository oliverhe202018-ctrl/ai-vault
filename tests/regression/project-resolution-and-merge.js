const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { resolveProject } = require('../../project-resolver');

const resolverFixture = { projects: [
  { id: 'workspace-abc', name: 'wangsheng-monorepo', location: { rootPath: 'D:/project/wangsheng-monorepo' } },
  { id: 'other', name: 'billing-api', sourceRoot: 'D:/project/billing-api' },
  { id: 'mobile', name: 'wangsheng-mobile' }
] };
assert.equal(resolveProject(resolverFixture, 'WORKSPACE-ABC').id, 'workspace-abc', 'exact ID is case-insensitive');
assert.equal(resolveProject(resolverFixture, 'BILLING-API').id, 'other', 'exact name is case-insensitive');
assert.equal(resolveProject(resolverFixture, 'billing-api').id, 'other', 'sourceRoot basename resolves');
assert.equal(resolveProject({ projects: [resolverFixture.projects[0]] }, 'wangsheng').id, 'workspace-abc', 'unique fuzzy name resolves');
const ambiguous = resolveProject(resolverFixture, 'wangsheng');
assert.equal(ambiguous.ambiguous, true, 'multiple fuzzy matches are marked ambiguous');
assert.equal(ambiguous.candidates.length, 2, 'ambiguous result lists candidates');
assert.equal(resolveProject(resolverFixture, 'does-not-exist'), null, 'unknown hint returns null');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-project-merge-'));
const port = 3742;
process.env.AI_VAULT_DB = path.join(root, 'vault.db');
process.env.PORT = String(port);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';
const store = require('../../store');
store.saveData({
  projects: [
    { id: 'keep', name: 'wangsheng-monorepo', location: { type: 'client-local', hostId: 'client-id', hostLabel: 'Laptop', rootPath: 'wangsheng-monorepo' }, createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'source', name: 'wangsheng', createdAt: '2026-01-02T00:00:00.000Z' }
  ],
  notes: [
    { id: 'keep-note', projectId: 'keep', title: 'keep', content: 'keep', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'source-note-1', projectId: 'source', title: 'source 1', content: 'source 1', createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
    { id: 'source-note-2', projectId: 'source', title: 'source 2', content: 'source 2', createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }
  ], categories: []
});
const token = store.createToken('project-merge-test', 'admin').plaintext;
const app = require('../../server');

function request(method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: route, headers: { 'x-vault-token': token, 'content-type': 'application/json' } }, response => {
      let raw = '';
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: raw ? JSON.parse(raw) : {} }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

(async () => {
  try {
    await new Promise(resolve => app.server.listening ? resolve() : app.server.once('listening', resolve));
    // Let server startup indexing complete before adding the scoped fixture chunk.
    await new Promise(resolve => setTimeout(resolve, 300));
    store.getDb().prepare('INSERT INTO chunks (id,note_id,project_id,heading,text,hash,seq) VALUES (?,?,?,?,?,?,?)').run('source-chunk', 'source-note-1', 'source', '', 'chunk', 'hash', 0);
    const unknown = await request('POST', '/api/notes', { projectId: 'missing-project', title: 'must fail', content: 'must not write' });
    assert.equal(unknown.status, 400, 'unmatched note project is rejected instead of defaulting');
    assert.match(unknown.body.error, /无法匹配到项目/, 'unmatched note error is actionable');

    const merge = await request('POST', '/api/projects/merge', { keepProjectId: 'keep', mergeFromProjectId: 'source' });
    assert.equal(merge.status, 200, JSON.stringify(merge.body));
    assert.equal(merge.body.migratedNoteCount, 2, 'all source notes migrate');
    assert.equal(merge.body.location.type, 'client-local', 'more complete location survives merge');
    const data = store.loadData();
    assert.equal(data.notes.filter(note => note.projectId === 'keep').length, 3, 'notes now belong to retained project');
    assert.equal(data.projects.find(project => project.id === 'source').mergedInto, 'keep', 'source project is retained as a merged tombstone');
    assert.equal(store.getDb().prepare('SELECT project_id FROM chunks WHERE id=?').get('source-chunk').project_id, 'keep', 'chunk scope moves with its note');
    const audit = store.listAudit(20).find(entry => entry.action === 'project_merge');
    assert.ok(audit, 'project merge is audited');
    assert.deepEqual(JSON.parse(audit.detail), { keepProjectId: 'keep', mergeFromProjectId: 'source', migratedNoteCount: 2, locationTakenFrom: 'keep' }, 'audit identifies both projects and note count');
    const projects = await request('GET', '/api/projects');
    assert.deepEqual(projects.body.projects.map(project => project.id), ['keep'], 'merged project is hidden from normal project list');
    console.log('PASS project resolution and auditable project merge');
  } finally {
    app.server.close(() => {
      for (const file of [path.join(root, 'vault.db'), path.join(root, 'vault.db-wal'), path.join(root, 'vault.db-shm')]) { try { fs.rmSync(file, { force: true }); } catch {} }
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    });
  }
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
