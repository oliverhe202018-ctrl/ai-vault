/**
 * Concurrent read-only startup requests share one short-lived data snapshot;
 * a write request invalidates that cache before the next read.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const port = 38100 + (process.pid % 500);
const dbFile = path.join(os.tmpdir(), `ai-vault-request-burst-${process.pid}-${Date.now()}.db`);
process.env.PORT = String(port);
process.env.AI_VAULT_DB = dbFile;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const token = store.createToken('request-burst-cache', 'admin').plaintext;
const originalLoadData = store.loadData;
let loadDataCalls = 0;
store.loadData = (...args) => { loadDataCalls += 1; return originalLoadData(...args); };
const { server } = require('../../server');

function request(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method, headers: { 'Content-Type': 'application/json', 'x-vault-token': token } }, res => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw || '{}') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.end(JSON.stringify(body)); else req.end();
  });
}

(async () => {
  try {
    await new Promise(resolve => server.listening ? resolve() : server.once('listening', resolve));
    await request('GET', '/api/health');
    loadDataCalls = 0;

    const [sources, overview] = await Promise.all([
      request('GET', '/api/sources?project=personal-vault'),
      request('GET', '/api/system/overview?project=personal-vault')
    ]);
    assert.strictEqual(sources.status, 200);
    assert.strictEqual(overview.status, 200);
    assert.strictEqual(loadDataCalls, 1, 'parallel read-only refresh requests must share one 500ms snapshot');

    await request('POST', '/api/moc/generate', { projectId: 'personal-vault' });
    await request('GET', '/api/sources?project=personal-vault');
    assert.strictEqual(loadDataCalls, 3, 'a write request must invalidate the read cache before the next refresh');
    console.log('PASS request burst cache contract');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    server.close();
    try { store.getDb().close(); } catch {}
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbFile + suffix); } catch {}
    }
  }
})();
