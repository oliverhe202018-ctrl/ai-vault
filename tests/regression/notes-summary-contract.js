/**
 * First-page loading must not serialize every note body or graph edge.
 * This fixture is isolated from vault.db.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const PORT = 39900 + Math.floor(Math.random() * 80);
const TEST_DB = path.join(os.tmpdir(), `ai-vault-notes-summary-${process.pid}-${Date.now()}.db`);
process.env.PORT = String(PORT);
process.env.AI_VAULT_DB = TEST_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const token = store.createToken('notes-summary-contract', 'admin').plaintext;
const { server } = require('../../server');

function request(pathname) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: PORT, path: pathname, method: 'GET', headers: { 'x-vault-token': token } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => {
        let body = null;
        try { body = JSON.parse(text); } catch {}
        resolve({ status: response.statusCode, body, text });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

function cleanup() {
  server.close();
  try { store.getDb().close(); } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(`${TEST_DB}${suffix}`); } catch {}
  }
}

(async () => {
  try {
    await new Promise(resolve => server.listening ? resolve() : server.once('listening', resolve));
    await request('/api/projects');
    const summary = await request('/api/notes?summary=1&project=personal-vault');
    assert.strictEqual(summary.status, 200);
    assert.ok(Array.isArray(summary.body?.notes));
    assert.ok(summary.body.notes.every(note => note.content === undefined && note.contentOmitted === true));
    assert.deepStrictEqual(summary.body?.graph?.links, [], 'first-page summary must not generate a graph');
    assert.strictEqual(summary.body?.graph?.meta?.summary, true);
    assert.ok(summary.text.length < 100000, 'summary response must stay well below the full-note payload');
    const inbox = await request('/api/inbox?summary=1&project=personal-vault');
    assert.deepStrictEqual(inbox.body, { suggestions: [], deferred: true });
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes("vaultJson('/api/notes?summary=1&project='+encodeURIComponent(selectedProjectId))"), 'project switching must also use the lightweight notes summary');
    assert.ok(html.includes("optionalApiJson('/api/inbox?summary=1&project='+encodeURIComponent(state.project.id))"), 'project switching must defer inbox graph work');
    console.log('PASS notes first-page summary contract');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();
