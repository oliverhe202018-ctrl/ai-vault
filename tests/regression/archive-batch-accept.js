/**
 * Stage 3 retirement check: archive proposal write/accept/dedupe endpoints must return 410 Gone,
 * while HTML responses keep Cache-Control: no-store.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('events');

const tmpDbPath = path.join(os.tmpdir(), `ai-vault-batch-accept-${process.pid}-${Date.now()}.db`);
const port = 35000 + (process.pid % 1000);
process.env.AI_VAULT_DB = tmpDbPath;
process.env.PORT = String(port);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

async function request(pathname, token, body) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'x-vault-token': token },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json() };
}

async function main() {
  const store = require('../../store');
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /id="archiveInboxDialog"/, 'retired archiveInboxDialog must be removed');
  store.saveData({
    projects: [{ id: 'batch-project', name: 'Batch project', description: '', color: '#000', createdAt: new Date().toISOString() }],
    notes: [], categories: []
  });
  const token = store.createToken('archive-batch-test', 'admin').plaintext;
  const app = require('../../server');
  if (!app.server.listening) await once(app.server, 'listening');

  try {
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.match(page.headers.get('cache-control') || '', /no-store/, 'HTML must not be cached after a frontend hotfix');
    const legacy = await request('/api/archive/proposals/accept', token, { proposalId: 'stale-item', projectId: 'batch-project' });
    assert.strictEqual(legacy.status, 410, 'retired single accept must return 410 Gone');
    assert.strictEqual(legacy.body.retired, true);

    const batch = await request('/api/archive/proposals/accept-batch', token, { proposalIds: ['stale-item', 'pending-item'], projectId: 'batch-project' });
    assert.strictEqual(batch.status, 410, 'retired batch accept must return 410 Gone');
    assert.strictEqual(batch.body.retired, true);

    const dedupe = await request('/api/archive/proposals/review-candidates/resolve-batch', token, { projectId: 'batch-project', candidateIds: [] });
    assert.strictEqual(dedupe.status, 410, 'retired batch dedupe endpoint must return 410 Gone');
    assert.strictEqual(dedupe.body.retired, true);
    console.log('✅ archive proposal retirement regression passed');
  } finally {
    await new Promise(resolve => app.server.close(resolve));
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tmpDbPath + suffix); } catch {}
    }
  }
}

main().catch(error => {
  console.error('❌ archive batch accept regression failed:', error);
  process.exitCode = 1;
});
