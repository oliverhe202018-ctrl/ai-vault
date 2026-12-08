// Isolated HTTP boundary fixtures; these are not real provider metrics.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-empty-content-'));
Object.assign(process.env, { AI_VAULT_DB: path.join(dir, 'vault.db'), AI_VAULT_DATA_DIR: dir,
  AI_VAULT_CACHE_DIR: path.join(dir, 'cache'), AI_VAULT_INSTANCE_ID_FILE: path.join(dir, 'instance'),
  PORT: '0', ARCHIVE_TRIGGER_ENABLED: 'false', NODE_ENV: 'test' });
const store = require('../../store');
let secrets = { apiKeys: { primary: 'fixture-key', backup: 'fixture-key' } };
store.loadSecrets = () => secrets;
store.saveSecrets = value => { secrets = value; };
const pool = require('../../model-pool');
const token = store.createToken('empty-content-test', 'admin').plaintext;
let content, seen = [];
const upstream = http.createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw); seen.push(body.model);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { content: body.model === 'primary' ? content : '["valid"]',
    reasoning_content: 'PRIVATE_REASONING_MUST_NOT_ESCAPE' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 2, completion_tokens: 5, total_tokens: 7,
      completion_tokens_details: { reasoning_tokens: 5 } } }));
});
let app;
async function reset(autoSwitch = true) {
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  await pool.save({ connections: ['primary', 'backup'].map((id, priority) => ({ id, name: id, model: id,
    baseUrl, priority, enabled: true })), activeConnectionId: 'primary', autoSwitch });
  store.getDb().prepare('DELETE FROM chat_model_cooldown').run();
  store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=NULL,last_error=NULL,last_error_at=NULL WHERE id IN (?,?)').run('primary', 'backup');
  seen = [];
}
async function post(endpoint, body) {
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-vault-token': token }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
(async () => {
  try {
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    app = require('../../server');
    if (!app.server.listening) await new Promise(resolve => app.server.once('listening', resolve));
    for (content of [undefined, null, '', '  \n ']) {
      await reset();
      const result = await post('/api/model/suggest-tags', { title: 'fixture', content: 'fixture' });
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.deepEqual(result.body.tags, ['valid']);
      assert.deepEqual(seen, ['primary', 'backup']);
      const failed = store.getDb().prepare("SELECT * FROM usage_events WHERE connection_id='primary' AND event_type='model_call' ORDER BY id DESC LIMIT 1").get();
      assert.equal(failed.success, 0);
      assert.equal(failed.error_code, 'empty_content');
      const usage = JSON.parse(failed.metadata_json);
      assert.equal(usage.outputTokens, 5); assert.equal(usage.totalTokens, 7);
      assert.equal(usage.reasoningTokens, 5);
      assert.ok(!JSON.stringify(result).includes('PRIVATE_REASONING'));
    }
    await reset(); content = null;
    const single = await post('/api/model-config/test', { connectionId: 'primary' });
    assert.equal(single.status, 400); assert.deepEqual(seen, ['primary']);
    assert.equal((await pool.settings()).activeConnectionId, 'primary');
    assert.equal((await pool.settings()).connections.find(c => c.id === 'primary').status, 'available');
    await reset(false);
    const disabled = await post('/api/model/suggest-tags', { title: 'fixture' });
    assert.equal(disabled.status, 400); assert.deepEqual(seen, ['primary']);
    await reset(); content = '["primary-valid"]';
    const normal = await post('/api/model/suggest-tags', { title: 'fixture' });
    assert.deepEqual(normal.body.tags, ['primary-valid']); assert.deepEqual(seen, ['primary']);
    console.log('[ISOLATED_HTTP_FIXTURES] PASS empty/null/missing/whitespace, fallback, metering, single, disabled, valid content');
  } finally {
    app?.server.closeAllConnections(); if (app) await new Promise(resolve => app.server.close(resolve));
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    store.getDb().close(); fs.rmSync(dir, { recursive: true, force: true });
  }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
