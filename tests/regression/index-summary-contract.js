/**
 * The Index screen must use a lightweight route contract.  This fixture uses
 * an isolated SQLite file so it never opens the user's vault.db.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const PORT = 39800 + Math.floor(Math.random() * 100);
const TEST_DB = path.join(os.tmpdir(), `ai-vault-index-summary-${process.pid}-${Date.now()}.db`);
process.env.PORT = String(PORT);
process.env.AI_VAULT_DB = TEST_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const token = store.createToken('index-summary-contract', 'admin').plaintext;
const { server } = require('../../server');

function request(pathname) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port: PORT, path: pathname, method: 'GET',
      headers: { 'x-vault-token': token }
    }, response => {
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
    await request('/api/projects'); // Seed the isolated vault exactly as a first page load does.

    const startedAt = Date.now();
    const summary = await request('/api/index?summary=1');
    assert.strictEqual(summary.status, 200);
    assert.strictEqual(typeof summary.body?.documentCount, 'number');
    assert.strictEqual(typeof summary.body?.chunkCount, 'number');
    assert.ok(Array.isArray(summary.body?.documents));
    assert.strictEqual(summary.body?.inverted, undefined, 'summary must not serialize the full inverted index');
    assert.strictEqual(summary.body?.documents?.[0]?.chunks, undefined, 'summary documents must not contain chunk text');
    assert.ok(Date.now() - startedAt < 3000, 'summary must stay within the UI timeout budget');

    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('Promise.allSettled'), 'optional inbox/source failures must not mark the service disconnected');
    assert.ok(html.includes('optionalApiJson') && html.includes('AbortController'), 'optional requests must have a bounded timeout');
    console.log('PASS index summary contract and frontend connection isolation');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();
