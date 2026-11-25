/**
 * tests/regression/api-route-normalization.js
 * 
 * 校验 /api/ 路径规范化逻辑：
 * 验证 API 路径末尾斜杠（包含多重斜杠 ///）均能规范归一到主路由，
 * query 参数解析正常，非 API 静态路径不受影响，未知 /api/ 路径仍正常返回 404。
 */

const assert = require('assert');
const http = require('http');

const PORT = 3396; // 独立测试端口
process.env.PORT = String(PORT);
process.env.AI_VAULT_DB = ':memory:';

const store = require('../../store');
store.migrateSchema();

const app = require('../../server');

function makeRequest(path, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path,
      method,
      headers
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: json, text: data });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function stableApiBody(body) {
  const copy = JSON.parse(JSON.stringify(body));
  if (copy?.graph?.meta) delete copy.graph.meta.generatedIn;
  return copy;
}

async function runTests() {
  console.log(`[Test API Route Normalization] Starting server test on port ${PORT}...`);

  const token = store.createToken('api-normalization-test', 'admin').plaintext;
  const authHeaders = { 'x-vault-token': token, 'Content-Type': 'application/json' };

  // 1. GET /api/archive/proposals
  console.log('\n[Unit 1] GET /api/archive/proposals (no trailing slash)');
  const res1 = await makeRequest('/api/archive/proposals', 'GET', authHeaders);
  assert.strictEqual(res1.status, 200, 'GET /api/archive/proposals should return 200');
  assert.strictEqual(Array.isArray(res1.body?.proposals), true, 'Response body should include proposals array');

  // 2. GET /api/archive/proposals/
  console.log('\n[Unit 2] GET /api/archive/proposals/ (with trailing slash)');
  const res2 = await makeRequest('/api/archive/proposals/', 'GET', authHeaders);
  assert.strictEqual(res2.status, 200, 'GET /api/archive/proposals/ should return 200 (not 404)');
  assert.deepStrictEqual(res2.body, res1.body, 'Response body should match the non-trailing-slash endpoint');

  // 3. POST /api/archive/proposals/
  console.log('\n[Unit 3] POST /api/archive/proposals/ (with trailing slash)');
  const res3 = await makeRequest('/api/archive/proposals/', 'POST', authHeaders);
  assert.notStrictEqual(res3.status, 404, 'POST /api/archive/proposals/ should enter handler (not 404 route not found)');
  assert.strictEqual(res3.status, 410, 'Retired POST /api/archive/proposals/ should return 410 Gone');
  assert.notStrictEqual(res3.body?.error, 'API route not found', 'Should not report API route not found');

  // 4. GET /api/projects/
  console.log('\n[Unit 4] GET /api/projects/ (with trailing slash)');
  const res4Norm = await makeRequest('/api/projects', 'GET', authHeaders);
  const res4Slash = await makeRequest('/api/projects/', 'GET', authHeaders);
  assert.strictEqual(res4Slash.status, 200, 'GET /api/projects/ should return 200');
  assert.deepStrictEqual(res4Slash.body, res4Norm.body, 'GET /api/projects/ should match /api/projects');

  // 5. GET /api/notes/
  console.log('\n[Unit 5] GET /api/notes/ (with trailing slash)');
  const res5Norm = await makeRequest('/api/notes', 'GET', authHeaders);
  const res5Slash = await makeRequest('/api/notes/', 'GET', authHeaders);
  assert.strictEqual(res5Slash.status, 200, 'GET /api/notes/ should return 200');
  assert.deepStrictEqual(stableApiBody(res5Slash.body), stableApiBody(res5Norm.body), 'GET /api/notes/ should match /api/notes apart from measured generation time');

  // 6. Multiple trailing slashes /// & Query parameters
  console.log('\n[Unit 6] Multiple trailing slashes and query parameter parsing');
  const res6 = await makeRequest('/api/archive/proposals///?project=personal-vault', 'GET', authHeaders);
  assert.strictEqual(res6.status, 200, 'Multiple trailing slashes with query string should return 200');
  assert.strictEqual(res6.body?.projectId, 'personal-vault', 'Query param project=personal-vault must be correctly parsed');

  // 7. Non-API static page paths (/ and /index.html)
  console.log('\n[Unit 7] Non-API static paths remain unaltered');
  const res7Root = await makeRequest('/', 'GET');
  assert.strictEqual(res7Root.status, 200, 'Static root / should return 200');
  assert(res7Root.text.includes('<!DOCTYPE html>') || res7Root.text.includes('<html'), 'Root / should serve HTML');

  // 8. Unknown /api/ path returns standard API 404
  console.log('\n[Unit 8] Unknown /api/ path returns standard 404 API route not found');
  const res8 = await makeRequest('/api/unknown/route/', 'GET', authHeaders);
  assert.strictEqual(res8.status, 404, 'Unknown /api/ route should return status 404');
  assert.strictEqual(res8.body?.error, 'API route not found', 'Unknown /api/ route should return error API route not found');
  assert.strictEqual(res8.body?.path, '/api/unknown/route', 'Returned path should be normalized');

  console.log('\n✅ All API route normalization regression tests passed successfully!');
  process.exit(0);
}

runTests().catch(err => {
  console.error('\n❌ Test failed:', err);
  process.exit(1);
});
