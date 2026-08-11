/**
 * Public HTTP contract for the system overview and readiness endpoints.
 * Uses an isolated temporary SQLite database and never opens vault.db.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const PORT = 39640 + Math.floor(Math.random() * 200);
const TEST_DB = path.join(os.tmpdir(), `ai-vault-system-overview-${process.pid}-${Date.now()}.db`);
process.env.PORT = String(PORT);
process.env.AI_VAULT_DB = TEST_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const token = store.createToken('system-overview-contract', 'admin').plaintext;
const { server } = require('../../server');

function request(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: pathname,
      method: 'GET',
      headers
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => {
        let body = null;
        try { body = JSON.parse(text); } catch {}
        resolve({ status: response.statusCode, headers: response.headers, body, text });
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

async function run() {
  await new Promise(resolve => server.listening ? resolve() : server.once('listening', resolve));
  const auth = { 'x-vault-token': token };

  const health = await request('/api/health');
  assert.strictEqual(health.status, 200, 'health must be available without a token');
  assert.deepStrictEqual(health.body?.ok, true);
  assert.strictEqual(health.body?.service, 'ai-vault');
  assert.strictEqual(typeof health.body?.version, 'string');
  assert.strictEqual(health.body?.pid, process.pid);
  assert.ok(Number.isFinite(Date.parse(health.body?.startedAt)), 'startedAt must be ISO-parseable');
  assert.strictEqual(health.body?.apiContractVersion, 1);
  assert.strictEqual(health.body?.db?.ok, true);

  const projects = await request('/api/projects', auth);
  assert.strictEqual(projects.status, 200);
  assert.ok(Array.isArray(projects.body?.projects));

  const overview = await request('/api/system/overview?project=personal-vault', auth);
  assert.strictEqual(overview.status, 200, 'overview must be a registered API route');
  assert.strictEqual(overview.headers['content-type'], 'application/json; charset=utf-8');
  assert.strictEqual(typeof overview.body?.stats?.totalNotes, 'number');
  assert.strictEqual(typeof overview.body?.stats?.totalProjects, 'number');
  assert.strictEqual(typeof overview.body?.stats?.totalTags, 'number');
  assert.strictEqual(typeof overview.body?.stats?.totalKinds, 'number');
  assert.ok(Array.isArray(overview.body?.stats?.projectStats));
  assert.strictEqual(typeof overview.body?.stats?.communityCounts, 'object');
  assert.ok(Array.isArray(overview.body?.proposals?.proposals));
  assert.ok(Array.isArray(overview.body?.model?.connections));
  assert.strictEqual(typeof overview.body?.index?.vectorStatus, 'string');
  assert.strictEqual(typeof overview.body?.usage?.totals, 'object');
  assert.strictEqual(typeof overview.body?.usage?.rates, 'object');
  assert.ok(Array.isArray(overview.body?.usage?.recent));

  const overviewSlash = await request('/api/system/overview/?project=personal-vault', auth);
  assert.strictEqual(overviewSlash.status, 200, 'overview trailing slash must normalize');
  assert.deepStrictEqual(overviewSlash.body?.stats, overview.body?.stats);

  console.log('PASS system overview + health HTTP contract');
}

(async () => {
  try {
    await run();
    // The server schedules its isolated startup index work after listen().
    // Let that work settle before closing the temporary SQLite connection.
    await new Promise(resolve => setTimeout(resolve, 500));
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();
