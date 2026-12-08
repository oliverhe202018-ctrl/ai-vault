// Isolated mock-upstream regression for same-source and cross-source fallback.
// No real provider is contacted and no real vault.db is touched.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { test, before, after } = require('node:test');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-model-fallback-'));
process.env.AI_VAULT_DB = path.join(dir, 'vault.db');
process.env.AI_VAULT_DATA_DIR = dir;
process.env.NODE_ENV = 'test';

const store = require('../../store');
const pool = require('../../model-pool');

let server;
let baseUrl = '';
let deadUrl = '';
let behavior = async model => ok(model);
let seen = [];
let lastAttemptTimeout = 0;

function ok(model) {
  return {
    status: 200,
    body: { choices: [{ message: { content: `ok:${model}` } }], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }
  };
}
function status(code, message) {
  return { status: code, body: { error: { message: message || `HTTP ${code}` } } };
}
function empty() {
  return { status: 200, body: { choices: [{ message: { content: '' } }], usage: { total_tokens: 1 } } };
}
function hang() {
  return { hang: true };
}

before(async () => {
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch {}
    const model = body.model || '';
    seen.push(model);
    const result = await behavior(model);
    if (result.hang) return;
    res.writeHead(result.status || 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result.body || {}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  deadUrl = `http://127.0.0.1:${probe.address().port}/v1`;
  await new Promise(resolve => probe.close(resolve));
});

after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  try { store.getDb().close(); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
});

function connection(id, priority = 0, extra = {}) {
  return { id, name: id, baseUrl: `${baseUrl}/v1`, model: id, enabled: true, priority, ...extra };
}

async function reset(connections, extra = {}) {
  const previous = await pool.settings();
  await pool.save({ connections: [], deletedConnectionIds: previous.connections.map(c => c.id), activeConnectionId: '' });
  await pool.save({
    connections,
    activeConnectionId: connections[0]?.id || '',
    autoSwitch: true,
    maxAttempts: 6,
    maxAttemptsPerSource: 3,
    requestBudgetMs: 60000,
    attemptTimeoutMs: 45000,
    ...extra
  });
  store.getDb().prepare('DELETE FROM chat_model_cooldown').run();
  store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=NULL,last_error=NULL,last_error_at=NULL').run();
  store.getDb().prepare("DELETE FROM usage_events WHERE event_type='model_call'").run();
  seen = [];
}

function setOptions(patch) {
  const row = store.getDb().prepare('SELECT options_json FROM chat_model_router WHERE id=1').get();
  const options = { ...JSON.parse(row.options_json || '{}'), ...patch };
  store.getDb().prepare('UPDATE chat_model_router SET options_json=? WHERE id=1').run(JSON.stringify(options));
}

async function invoke(connection, attempt = {}) {
  lastAttemptTimeout = Number(attempt.timeoutMs || 0);
  const controller = new AbortController();
  const timeout = Math.max(50, Math.min(Number(attempt.timeoutMs || 5000), 5000));
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture' },
      body: JSON.stringify({ model: connection.model, messages: [{ role: 'user', content: 'ping' }] }),
      signal: controller.signal
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error?.message || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const content = payload.choices?.[0]?.message?.content;
    if (content === undefined || content === null || !String(content).trim()) {
      const error = new Error('模型没有返回可用回复内容');
      error.code = 'MODEL_EMPTY_CONTENT';
      throw error;
    }
    return { content, usage: payload.usage || {}, connection };
  } finally {
    clearTimeout(timer);
  }
}

function settingsFor(id) {
  return pool.settings().then(value => value.connections.find(c => c.id === id));
}
function cooldownRows() {
  return store.getDb().prepare('SELECT * FROM chat_model_cooldown ORDER BY connection_id, model').all();
}
function lastEvent() {
  return store.getDb().prepare("SELECT * FROM usage_events WHERE event_type='model_call' ORDER BY id DESC LIMIT 1").get();
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('1. same-source 429 falls back to fallbackModels even when autoSwitch=false', async () => {
  behavior = async model => model === 'flash' ? status(429, 'rate limited') : ok(model);
  await reset([
    connection('gw', 0, { model: 'flash', fallbackModels: ['flash-sg'] })
  ], { autoSwitch: false, crossSourceFallback: false, cooldownSeconds: 60 });

  const result = await pool.route('gw', invoke);
  assert.equal(result.content, 'ok:flash-sg');
  assert.deepEqual(seen, ['flash', 'flash-sg']);
  assert.equal(result.switched, false);
  assert.equal(result.modelSwitched, true);
  assert.equal(result.fallback.tier, 'same_source_fallback');
  const gw = await settingsFor('gw');
  assert.equal(gw.status, 'partial');
  assert.equal(gw.model, 'flash');
  assert.equal(gw.modelCooldowns.length, 1);
  assert.equal(gw.modelCooldowns[0].model, 'flash');
  assert.equal(gw.modelCooldowns[0].reason, 'rate_or_quota');
  const rateRow = cooldownRows().find(row => row.connection_id === 'gw' && row.model === 'flash');
  const rateMs = Date.parse(rateRow.cooldown_until) - Date.now();
  assert.ok(rateMs > 55000 && rateMs <= 61000, `429 model cooldown should be 60s, got ${rateMs}ms`);
  const event = lastEvent();
  const meta = JSON.parse(event.metadata_json);
  assert.equal(meta.tier, 'same_source_fallback');
  assert.equal(meta.requestedModel, 'flash');
  assert.equal(meta.actualModel, 'flash-sg');
  assert.ok(meta.requestId);
  assert.ok(String(meta.chain).includes('flash'));
  assert.equal((await pool.settings()).activeConnectionId, 'gw');
});

test('2. same-source exhausted falls over to the next healthy source', async () => {
  behavior = async model => {
    if (model === 'flash') return status(429, 'rate limited');
    if (model === 'flash-sg') return status(503, 'upstream down');
    return ok(model);
  };
  await reset([
    connection('gw', 0, { model: 'flash', fallbackModels: ['flash-sg'] }),
    connection('agnes', 1, { model: 'a1', fallbackModels: ['a2'] })
  ], { autoSwitch: true, crossSourceFallback: true });

  const result = await pool.route('gw', invoke);
  assert.equal(result.content, 'ok:a1');
  assert.deepEqual(seen, ['flash', 'flash-sg', 'a1']);
  assert.equal(result.switched, true);
  assert.equal(result.fallback.tier, 'cross_source');
  assert.equal((await pool.settings()).activeConnectionId, 'agnes');
  assert.equal((await settingsFor('gw')).status, 'cooldown');
});

test('3. ECONNREFUSED source is fused quickly and its fallback model is skipped', async () => {
  behavior = async model => model === 'p' ? status(503, 'primary down') : ok(model);
  await reset([
    connection('primary', 0, { model: 'p' }),
    connection('dead', 1, { model: 'd', baseUrl: deadUrl, fallbackModels: ['d2'] })
  ], { autoSwitch: true, crossSourceFallback: true });

  const started = Date.now();
  const error = await pool.route('primary', invoke).then(() => null, caught => caught);
  assert.ok(error);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `connect failure should be fast, got ${elapsed}ms`);
  assert.deepEqual(seen, ['p']);
  assert.ok(error.attempts.some(item => item.connectionId === 'dead' && item.reason === 'connect'));
  const dead = await settingsFor('dead');
  assert.equal(dead.status, 'cooldown');
  assert.ok(cooldownRows().some(row => row.connection_id === 'dead' && row.model === '*' && row.reason === 'connect'));
});

test('4. a cooling connection is skipped without any network attempt', async () => {
  // Continue from test 3: clear only the primary cooldown, keep the dead source fused.
  store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=NULL,last_error=NULL,last_error_at=NULL WHERE id=?').run('primary');
  seen = [];
  behavior = async model => status(503, 'still down');
  const error = await pool.route('primary', invoke).then(() => null, caught => caught);
  assert.ok(error);
  assert.deepEqual(seen, ['p']);
  assert.ok(error.attempts.some(item => item.connectionId === 'dead' && item.reason === 'connection_cooldown'));
});

test('5. 401 cools the whole source and does not try its fallback models', async () => {
  behavior = async model => model === 'flash' ? status(401, 'invalid token') : ok(model);
  await reset([
    connection('gw', 0, { model: 'flash', fallbackModels: ['flash-sg'] }),
    connection('agnes', 1, { model: 'a1' })
  ], { autoSwitch: true, crossSourceFallback: true });

  const result = await pool.route('gw', invoke);
  assert.equal(result.content, 'ok:a1');
  assert.deepEqual(seen, ['flash', 'a1']);
  const gw = await settingsFor('gw');
  assert.equal(gw.status, 'cooldown');
  assert.ok(cooldownRows().some(row => row.connection_id === 'gw' && row.model === '*' && row.reason === 'credentials'));
});

test('6. empty content cools only that model and tries the same-source fallback', async () => {
  behavior = async model => model === 'flash' ? empty() : ok(model);
  await reset([
    connection('gw', 0, { model: 'flash', fallbackModels: ['flash-sg'] })
  ], { autoSwitch: false, crossSourceFallback: false });

  const result = await pool.route('gw', invoke);
  assert.equal(result.content, 'ok:flash-sg');
  assert.deepEqual(seen, ['flash', 'flash-sg']);
  const gw = await settingsFor('gw');
  assert.equal(gw.status, 'partial');
  assert.equal(gw.modelCooldowns[0].reason, 'empty_content');
  const emptyRow = cooldownRows().find(row => row.connection_id === 'gw' && row.model === 'flash');
  const emptyMs = Date.parse(emptyRow.cooldown_until) - Date.now();
  assert.ok(emptyMs > 115000 && emptyMs <= 121000, `empty-content model cooldown should be 120s, got ${emptyMs}ms`);
  const failed = store.getDb().prepare("SELECT * FROM usage_events WHERE connection_id='gw' AND success=0 ORDER BY id DESC LIMIT 1").get();
  assert.equal(failed.error_code, 'empty_content');
});

test('7. request budget stops the chain with MODEL_FALLBACK_BUDGET_EXHAUSTED', async () => {
  behavior = async () => hang();
  await reset([
    connection('s1', 0), connection('s2', 1), connection('s3', 2)
  ], { autoSwitch: true, crossSourceFallback: true });
  setOptions({ requestBudgetMs: 400, attemptTimeoutMs: 150, maxAttempts: 6 });

  const error = await pool.route('s1', invoke).then(() => null, caught => caught);
  assert.ok(error);
  assert.equal(error.code, 'MODEL_FALLBACK_BUDGET_EXHAUSTED');
  assert.ok(error.attempts.length <= 2, `expected bounded attempts, got ${error.attempts.length}`);
});

test('8. maxAttempts caps the chain with MODEL_FALLBACK_ATTEMPT_LIMIT', async () => {
  behavior = async () => status(503, 'down');
  await reset([
    connection('s1', 0), connection('s2', 1), connection('s3', 2), connection('s4', 3)
  ], { autoSwitch: true, crossSourceFallback: true });
  setOptions({ maxAttempts: 2 });

  const error = await pool.route('s1', invoke).then(() => null, caught => caught);
  assert.ok(error);
  assert.equal(error.code, 'MODEL_FALLBACK_ATTEMPT_LIMIT');
  assert.equal(error.attempts.length, 2);
});

test('9. normalize cleans fallbackModels and persists enabledForFallback', async () => {
  const saved = await pool.save({
    connections: [{ id: 'n1', name: 'n1', baseUrl: `${baseUrl}/v1`, model: 'm', enabled: true, priority: 0,
      fallbackModels: ['x', 'x', '', 'm', 'y'], enabledForFallback: false }],
    activeConnectionId: 'n1',
    requestBudgetMs: 60000,
    attemptTimeoutMs: 45000
  });
  const item = saved.connections.find(c => c.id === 'n1');
  assert.deepEqual(item.fallbackModels, ['x', 'y']);
  assert.equal(item.enabledForFallback, false);
});

test('10. legacy single-model config still uses connection-level cooldown', async () => {
  behavior = async () => status(429, 'rate limited');
  await reset([connection('legacy', 0)], { autoSwitch: false, crossSourceFallback: false });

  await assert.rejects(pool.route('legacy', invoke), /rate limited/);
  const legacy = await settingsFor('legacy');
  assert.equal(legacy.status, 'cooldown');
  assert.equal(cooldownRows().length, 0);
  assert.equal(seen.length, 1);
});

test('11. fallback and global fields survive a save/settings/save round-trip', async () => {
  await reset([connection('rt', 0, { model: 'm', fallbackModels: ['m2', 'm3'] })], {
    autoSwitch: true,
    crossSourceFallback: true,
    sameSourceFallback: true,
    maxAttempts: 5,
    requestBudgetMs: 70000,
    connectionCooldownSeconds: 240
  });
  const first = await pool.settings();
  const again = await pool.save({ ...first, connections: first.connections });
  const item = again.connections.find(c => c.id === 'rt');
  assert.deepEqual(item.fallbackModels, ['m2', 'm3']);
  assert.equal(again.maxAttempts, 5);
  assert.equal(again.requestBudgetMs, 70000);
  assert.equal(again.connectionCooldownSeconds, 240);
  assert.equal(again.crossSourceFallback, true);
});

test('12. single:true never cools, switches, or triggers cross-source fallback', async () => {
  behavior = async () => status(429, 'rate limited');
  await reset([
    connection('gw', 0, { model: 'flash', fallbackModels: ['flash-sg'] }),
    connection('agnes', 1, { model: 'a1' })
  ], { autoSwitch: true, crossSourceFallback: true });

  await assert.rejects(pool.route('gw', invoke, { single: true }), /rate limited/);
  const gw = await settingsFor('gw');
  assert.equal(gw.status, 'available');
  assert.equal(cooldownRows().length, 0);
  assert.equal((await pool.settings()).activeConnectionId, 'gw');
  assert.deepEqual(seen, ['flash']);
  assert.equal(JSON.parse(lastEvent().metadata_json).singleTest, true);
});

test('13. in-flight quota accounting prevents a second concurrent call', async () => {
  behavior = async model => { await sleep(80); return ok(model); };
  await reset([connection('q', 0, { dailyLimit: 1, limitUnit: 'calls' })], {
    autoSwitch: false,
    crossSourceFallback: false,
    softThreshold: 0.9
  });

  const first = pool.route('q', invoke);
  await sleep(20);
  const second = await pool.route('q', invoke).then(() => null, caught => caught);
  const result = await first;
  assert.equal(result.content, 'ok:q');
  assert.ok(second);
  assert.equal(seen.length, 1);
});

test('14. expired cooldown probes the former primary and switches back', async () => {
  behavior = async model => {
    if (model === 'flash') return status(429, 'rate limited');
    if (model === 'flash-sg') return status(503, 'fallback down');
    return ok(model);
  };
  await reset([
    connection('gw', 0, { model: 'flash', fallbackModels: ['flash-sg'] }),
    connection('agnes', 1, { model: 'a1' })
  ], { autoSwitch: true, crossSourceFallback: true });
  const failed = await pool.route('gw', invoke);
  assert.equal(failed.content, 'ok:a1');
  assert.equal((await pool.settings()).activeConnectionId, 'agnes');

  store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=? WHERE id=?').run('2000-01-01T00:00:00Z', 'gw');
  store.getDb().prepare('DELETE FROM chat_model_cooldown WHERE connection_id=?').run('gw');
  behavior = async model => ok(model);
  const recovered = await pool.route(null, invoke);
  assert.equal(recovered.content, 'ok:flash');
  assert.equal((await pool.settings()).activeConnectionId, 'gw');
  assert.ok(store.getDb().prepare("SELECT id FROM audit_log WHERE action='model_pool_recovered'").get());
});

test('15. a caller timeout of 90000ms is not truncated by the 60000ms default budget', async () => {
  behavior = async model => { await sleep(120); return ok(model); };
  await reset([connection('long', 0, { model: 'thinker' })], {
    autoSwitch: false,
    crossSourceFallback: false
  });
  setOptions({ requestBudgetMs: 60000, attemptTimeoutMs: 45000 });
  const result = await pool.route('long', invoke, { timeoutMs: 90000 });
  assert.equal(result.content, 'ok:thinker');
  assert.ok(lastAttemptTimeout > 60000, `caller timeout was truncated to ${lastAttemptTimeout}`);
});

test('16. TCP connect backoff persists across cooldown expiry and escalates 30s to 60s', async () => {
  await reset([connection('backoff', 0, { baseUrl: deadUrl, model: 'b' })], {
    autoSwitch: false,
    crossSourceFallback: false
  });
  const first = await pool.route('backoff', invoke).then(() => null, error => error);
  assert.ok(first);
  let row = store.getDb().prepare("SELECT * FROM chat_model_cooldown WHERE connection_id='backoff' AND model='*'").get();
  assert.equal(row.fail_count, 1);
  const firstMs = Date.parse(row.cooldown_until) - Date.now();
  assert.ok(firstMs > 25000 && firstMs <= 31000, `first connect cooldown should be 30s, got ${firstMs}ms`);

  // Expire both mirrors while keeping fail_count, then let the next request probe and escalate.
  store.getDb().prepare("UPDATE chat_model_cooldown SET cooldown_until='2000-01-01T00:00:00.000Z' WHERE connection_id='backoff' AND model='*'").run();
  store.getDb().prepare("UPDATE chat_model_pool SET cooldown_until='2000-01-01T00:00:00.000Z' WHERE id='backoff'").run();
  const dead = await settingsFor('backoff');
  assert.equal(dead.status, 'available');
  assert.equal(dead.connectFailCount, 1);

  const second = await pool.route('backoff', invoke).then(() => null, error => error);
  assert.ok(second);
  row = store.getDb().prepare("SELECT * FROM chat_model_cooldown WHERE connection_id='backoff' AND model='*'").get();
  assert.equal(row.fail_count, 2);
  const secondMs = Date.parse(row.cooldown_until) - Date.now();
  assert.ok(secondMs > 50000 && secondMs <= 61000, `second connect cooldown should be 60s, got ${secondMs}ms`);
});
