const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('http');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-model-pool-'));
process.env.AI_VAULT_DB = path.join(dir, 'vault.db');
process.env.AI_VAULT_DATA_DIR = dir;
process.env.NODE_ENV = 'test';
const store = require('../../store');
const pool = require('../../model-pool');
const connection = (id, priority = 0, extra = {}) => ({ id, name: id, baseUrl: 'https://example.invalid/v1', model: id, enabled: true, priority, ...extra });
async function reset(extra = {}) {
  const previous = await pool.settings();
  await pool.save({ connections: [], deletedConnectionIds: previous.connections.map(c => c.id), activeConnectionId: '' });
  await pool.save({ connections: [connection('a'), connection('b', 2), connection('c', 1)], activeConnectionId: 'a', autoSwitch: true, cooldownSeconds: 2, softThreshold: 0.9, ...extra });
  store.getDb().prepare('DELETE FROM chat_model_cooldown').run();
  store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=NULL,last_error=NULL,last_error_at=NULL').run();
  return previous;
}
const good = async c => ({ content: c.id, usage: { totalTokens: 3 } });

test('error classification preserves HTTP and request semantics', () => {
  for (const status of [429, 503, 401, 403]) assert.equal(pool.classifyError({ status, message: 'invalid key' }).retry, true);
  for (const status of [400, 404, 422]) assert.equal(pool.classifyError({ status, message: 'invalid model' }).retry, false);
  assert.equal(pool.classifyError({ status: 400, message: 'No available channel for model' }).retry, true);
  assert.equal(pool.classifyError({ name: 'AbortError' }).reason, 'timeout');
  assert.equal(pool.classifyError({ message: 'fetch failed' }).reason, 'network');
});
test('legacy migration is idempotent and backs up before schema', async () => {
  const db = store.getDb();
  db.prepare('INSERT OR REPLACE INTO model_settings(id,active_connection_id,connections_json,updated_at) VALUES(1,?,?,?)').run('legacy', JSON.stringify([connection('legacy')]), new Date().toISOString());
  await pool.initialize(); await pool.initialize();
  assert.equal((await pool.settings()).activeConnectionId, 'legacy');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM chat_model_pool').get().n, 1);
  assert.ok(fs.readdirSync(dir).some(name => name.includes('.backup-model-pool-')));
});
test('429/503 switch once in priority order and append actual usage', async () => {
  await reset(); const seen = [];
  const result = await pool.route('a', async c => { seen.push(c.id); if (c.id === 'a') throw Object.assign(new Error('limited'), { status: 429 }); return good(c); });
  assert.deepEqual(seen, ['a', 'c']); assert.equal(result.switched, true);
  const settings = await pool.settings(); assert.equal(settings.activeConnectionId, 'c');
  assert.equal(settings.connections.find(c => c.id === 'a').status, 'cooldown');
  const event = store.getDb().prepare("SELECT * FROM usage_events WHERE event_type='model_call' ORDER BY id DESC LIMIT 1").get();
  assert.equal(event.model, 'c'); assert.equal(JSON.parse(event.metadata_json).switchReason, 'rate_or_quota');
});
test('request 400 does not switch; single test does not mutate routing/cooldown', async () => {
  await reset(); let calls = 0;
  await assert.rejects(pool.route('a', async () => { calls++; throw Object.assign(new Error('too long'), { status: 400 }); }), /too long/);
  assert.equal(calls, 1);
  await assert.rejects(pool.route('a', async () => { throw Object.assign(new Error('limited'), { status: 429 }); }, { single: true }), /limited/);
  assert.equal((await pool.settings()).connections.find(c => c.id === 'a').status, 'available');
  assert.equal((await pool.settings()).activeConnectionId, 'a');
});
test('cooldown skipped; expired cooldown probes recovery and appends audit', async () => {
  await reset();
  await pool.route('a', async c => { if (c.id === 'a') throw Object.assign(new Error('server'), { status: 503 }); return good(c); });
  const seen = [];
  await pool.route('a', async c => { seen.push(c.id); return good(c); }); assert.deepEqual(seen, ['c']);
  store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=? WHERE id=?').run('2000-01-01T00:00:00Z', 'a');
  const recovered = await pool.route('a', good); assert.equal(recovered.content, 'a');
  assert.equal((await pool.settings()).connections.find(c => c.id === 'a').lastError, null);
  assert.ok(store.getDb().prepare("SELECT id FROM audit_log WHERE action='model_pool_recovered'").get());
});
test('automatic demand probe recovers former primary without manual selection', async () => {
  await reset();
  await pool.route(null, async c => { if (c.id === 'a') throw Object.assign(new Error('server'), { status: 503 }); return good(c); });
  store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=? WHERE id=?').run('2000-01-01T00:00:00Z', 'a');
  assert.equal((await pool.route(null, good)).content, 'a');
  assert.equal((await pool.settings()).activeConnectionId, 'a');
});
test('a partial legacy save preserves missing rows; deletion is explicit', async () => {
  await reset(); await pool.save({ connections: [connection('a')], activeConnectionId: 'a' });
  assert.equal((await pool.settings()).connections.length, 3);
  await pool.save({ connections: [connection('a')], deletedConnectionIds: ['b', 'c'], activeConnectionId: 'a' });
  assert.equal((await pool.settings()).connections.length, 1);
});
test('quota, Beijing midnight, token quota and telemetry-disabled metering', async () => {
  const now = Date.now();
  assert.equal(pool.beijingDay(Date.parse('2026-10-07T15:59:59Z')), '2026-10-07');
  assert.equal(pool.beijingDay(Date.parse('2026-10-07T16:00:00Z')), '2026-10-08');
  await reset({ connections: [connection('quota-new', 0, { dailyLimit: 1 }), connection('fallback-new', 1)], activeConnectionId: 'quota-new' });
  store.getDb().prepare('UPDATE sync_settings SET telemetry_enabled=0 WHERE id=1').run();
  await pool.route('quota-new', good);
  assert.equal((await pool.settings()).connections[0].status, 'exhausted');
  assert.equal((await pool.route('quota-new', good)).content, 'fallback-new');
  const nextDay = await pool.settings(now + 86400000);
  assert.equal(nextDay.connections[0].status, 'available');
  await reset({ connections: [connection('token-new', 0, { dailyLimit: 3, limitUnit: 'tokens' }), connection('fallback-new', 1)], activeConnectionId: 'token-new' });
  await pool.route('token-new', good);
  assert.equal((await pool.settings()).connections[0].status, 'exhausted');
});
test('manual selection, disabled automatic switching, all unavailable bounded', async () => {
  await reset({ activeConnectionId: 'b' }); assert.equal((await pool.route(null, good)).content, 'b');
  await reset({ autoSwitch: false }); let calls = 0;
  await assert.rejects(pool.route('a', async () => { calls++; throw Object.assign(new Error('server'), { status: 503 }); }), /server/); assert.equal(calls, 1);
  await reset(); calls = 0;
  await assert.rejects(pool.route('a', async () => { calls++; throw Object.assign(new Error('server'), { status: 503 }); }), /全部模型不可用/); assert.equal(calls, 3);
  await assert.rejects(pool.route('a', good), /全部模型不可用/);
});
test('secrets excluded; precise persistence cannot touch notes; audit immutable', async () => {
  await reset({ connections: [connection('secret', 0, { apiKey: 'private-test-value' })], activeConnectionId: 'secret' });
  assert.equal((await pool.settings()).connections[0].hasApiKey, true);
  assert.ok(!JSON.stringify(await pool.settings()).includes('private-test-value'));
  await assert.rejects(pool.route('secret', async () => { throw Object.assign(new Error('private-test-value'), { status: 401 }); }), error => !error.message.includes('private-test-value'));
  assert.ok(!store.getDb().prepare('SELECT config_json FROM chat_model_pool').get().config_json.includes('private-test-value'));
  assert.throws(() => store.getDb().prepare('UPDATE audit_log SET action=? WHERE id=1').run('bad'), /append-only/);
  assert.throws(() => store.getDb().prepare('DELETE FROM audit_log WHERE id=1').run(), /append-only/);
});
test('simulated HTTP upstream 429, 503, timeout, 200 uses bounded fallback', async () => {
  const upstream = http.createServer((req, res) => {
    const id = req.url.slice(1);
    if (id === 'timeout') return;
    res.writeHead(id === 'a' ? 429 : id === 'c' ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ content: 'ok', usage: { totalTokens: 4 } }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const invoke = async c => {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 50);
    try {
      const response = await fetch(`${base}/${c.id}`, { signal: controller.signal });
      if (!response.ok) throw Object.assign(new Error(`upstream HTTP ${response.status}`), { status: response.status });
      return response.json();
    } finally { clearTimeout(timer); }
  };
  try {
    await reset(); assert.equal((await pool.route('a', invoke)).content, 'ok');
    await reset({ connections: [connection('timeout'), connection('b', 1)], activeConnectionId: 'timeout' });
    assert.equal((await pool.route(null, invoke)).switchReason, 'timeout');
  } finally { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); }
});
test('temporary test override key is redacted from response and stored event', async () => {
  await reset();
  const temporaryKey = 'temporary-unsaved-private-key';
  await assert.rejects(pool.route('a', async () => { throw Object.assign(new Error(`echo ${temporaryKey}`), { status: 401 }); }, { single: true, overrideApiKey: temporaryKey }), error => !error.message.includes(temporaryKey));
  const event = store.getDb().prepare("SELECT metadata_json FROM usage_events ORDER BY id DESC LIMIT 1").get();
  assert.ok(!event.metadata_json.includes(temporaryKey));
});
