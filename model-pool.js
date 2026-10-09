// Chat model routing only. Embeddings deliberately do not use this module.
const store = require('./store');
const crypto = require('crypto');
let initialization;
const inFlight = new Map();
const DEFAULTS = { autoSwitch: false, cooldownSeconds: 60, softThreshold: 0.9 };

function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600000).toISOString().slice(0, 10);
}
function dayStart(now) { return `${beijingDay(now)}T00:00:00+08:00`; }
function classifyError(error) {
  if (error.code === 'MODEL_EMPTY_CONTENT') return { retry: true, reason: 'empty_content' };
  const status = Number(error.status || 0);
  const text = String(error.message || '').toLowerCase();
  if (status === 401 || status === 403) return { retry: true, reason: 'credentials' };
  if (status === 429) return { retry: true, reason: 'rate_or_quota' };
  if (status >= 500 && status <= 599) return { retry: true, reason: 'upstream' };
  if (/no available channel for model|insufficient.*(balance|quota)|余额不足|额度耗尽/.test(text)) return { retry: true, reason: 'channel_or_balance' };
  if (status >= 400 && status < 500) return { retry: false, reason: 'request' };
  if (error.name === 'AbortError' || /timeout|timed out|aborted|超时/.test(text)) return { retry: true, reason: 'timeout' };
  if (/fetch failed|econn|enotfound|network|socket|etimedout/.test(text)) return { retry: true, reason: 'network' };
  return { retry: false, reason: 'validation_or_response' };
}
function redact(message, extraSecret) {
  let text = String(message || '').slice(0, 800);
  for (const secret of [...Object.values(store.loadSecrets().apiKeys || {}), extraSecret]) {
    if (secret) text = text.split(secret).join('[REDACTED]');
  }
  return text;
}
function audit(action, id, detail) {
  store.writeAudit({ action, resourceId: id, tokenName: 'model_pool', detail: JSON.stringify(detail) });
}
async function initialize() {
  if (!initialization) initialization = (async () => {
    const db = store.getDb();
    if (!db.prepare("SELECT name FROM sqlite_master WHERE name='chat_model_pool'").get()) {
      // SQLite backup includes WAL; never copy the bare file for migration backup.
      await db.backup(`${store.DB_FILE}.backup-model-pool-${Date.now()}`);
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS chat_model_pool (
          id TEXT PRIMARY KEY, config_json TEXT NOT NULL, cooldown_until TEXT,
          last_error TEXT, last_error_at TEXT, updated_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS chat_model_router (
          id INTEGER PRIMARY KEY CHECK(id=1), active_id TEXT NOT NULL DEFAULT '',
          options_json TEXT NOT NULL, last_switch_json TEXT);`);
        const old = db.prepare('SELECT * FROM model_settings WHERE id=1').get();
        const connections = old ? JSON.parse(old.connections_json || '[]') : [];
        const insert = db.prepare('INSERT OR IGNORE INTO chat_model_pool(id,config_json,updated_at) VALUES(?,?,?)');
        connections.forEach((c, i) => insert.run(c.id, JSON.stringify(normalize(c, i, true)), new Date().toISOString()));
        db.prepare('INSERT OR IGNORE INTO chat_model_router(id,active_id,options_json) VALUES(1,?,?)').run(old?.active_connection_id || '', JSON.stringify(DEFAULTS));
        audit('model_pool_migration', null, { migrated: connections.length, backup: 'SQLite backup before migration' });
      })();
    }
  })().catch(error => { initialization = null; throw error; });
  return initialization;
}
function normalize(c, index = 0, legacy = false) {
  const id = String(c.id || `model-${crypto.randomUUID()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
  if (!id) throw new Error('模型 ID 不能为空');
  let baseUrl = String(c.baseUrl || '').trim();
  try {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('模型地址必须是 http 或 https URL');
    if (url.username || url.password) throw new Error('模型地址不能包含凭据');
    baseUrl = url.toString().replace(/\/$/, '');
  } catch (error) { if (!legacy) throw error; }
  const limit = c.dailyLimit == null || c.dailyLimit === '' ? null : Number(c.dailyLimit);
  if (limit !== null && (!Number.isFinite(limit) || limit < 1)) throw new Error('每日用量上限必须大于零');
  return { id, name: String(c.name || '自定义模型').slice(0, 80), baseUrl, model: String(c.model || '').trim().slice(0, 160), enabled: c.enabled !== false, priority: Number.isFinite(Number(c.priority)) ? Number(c.priority) : index, dailyLimit: limit, limitUnit: c.limitUnit === 'tokens' ? 'tokens' : 'calls' };
}
function usage(id, now) {
  const row = store.getDb().prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(CASE WHEN json_valid(metadata_json) THEN COALESCE(json_extract(metadata_json,'$.totalTokens'),0) ELSE 0 END),0) AS tokens
    FROM usage_events WHERE event_type='model_call' AND connection_id=? AND created_at>=? AND created_at<?`).get(id, new Date(dayStart(now)).toISOString(), new Date(new Date(dayStart(now)).getTime() + 86400000).toISOString());
  return { calls: row.calls + (inFlight.get(id) || 0), tokens: row.tokens };
}
async function settings(now = Date.now()) {
  await initialize();
  const db = store.getDb();
  const router = db.prepare('SELECT * FROM chat_model_router WHERE id=1').get();
  const options = { ...DEFAULTS, ...JSON.parse(router.options_json) };
  const secrets = store.loadSecrets();
  const connections = db.prepare('SELECT * FROM chat_model_pool').all().map(row => {
    const c = JSON.parse(row.config_json);
    const todayUsage = usage(c.id, now);
    const exhausted = c.dailyLimit !== null && todayUsage[c.limitUnit] >= c.dailyLimit * options.softThreshold;
    const status = !c.enabled ? 'disabled' : exhausted ? 'exhausted' : Date.parse(row.cooldown_until || '') > now ? 'cooldown' : 'available';
    return { ...c, hasApiKey: Boolean(secrets.apiKeys?.[c.id]), todayUsage, status, cooldownUntil: row.cooldown_until, lastError: row.last_error, lastErrorAt: row.last_error_at, updatedAt: row.updated_at };
  }).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  return { activeConnectionId: router.active_id, connections, ...options, lastSwitch: router.last_switch_json ? JSON.parse(router.last_switch_json) : null, day: beijingDay(now) };
}
async function save(body) {
  const before = await settings();
  if (!Array.isArray(body.connections) || body.connections.length > 64) throw new Error('模型列表必须为数组，最多 64 项');
  const connections = body.connections.map((c, i) => normalize(c, i));
  const deletedIds = new Set(Array.isArray(body.deletedConnectionIds) ? body.deletedConnectionIds.map(String) : []);
  if (connections.some(c => deletedIds.has(c.id))) throw new Error('同一模型不能同时保存和删除');
  const ids = new Set(connections.map(c => c.id));
  if (ids.size !== connections.length) throw new Error('模型 ID 不能重复');
  const active = body.activeConnectionId === undefined ? before.activeConnectionId : String(body.activeConnectionId);
  const activeConfig = connections.find(c => c.id === active) || before.connections.find(c => c.id === active && !deletedIds.has(c.id));
  if (active && (!activeConfig || !activeConfig.enabled)) throw new Error('当前模型必须存在且启用');
  const options = { autoSwitch: body.autoSwitch === undefined ? before.autoSwitch : Boolean(body.autoSwitch), cooldownSeconds: body.cooldownSeconds === undefined ? before.cooldownSeconds : Number(body.cooldownSeconds), softThreshold: body.softThreshold === undefined ? before.softThreshold : Number(body.softThreshold) };
  if (!Number.isFinite(options.cooldownSeconds) || options.cooldownSeconds < 1 || options.cooldownSeconds > 86400) throw new Error('冷却期应为 1–86400 秒');
  if (!Number.isFinite(options.softThreshold) || options.softThreshold <= 0 || options.softThreshold > 1) throw new Error('软阈值应大于 0 且不超过 1');
  const secrets = store.loadSecrets();
  body.connections.forEach((c, i) => { if (typeof c.apiKey === 'string' && c.apiKey.trim()) secrets.apiKeys[connections[i].id] = c.apiKey.trim(); });
  store.saveSecrets(secrets);
  const now = new Date().toISOString();
  const db = store.getDb();
  db.transaction(() => {
    const upsert = db.prepare('INSERT INTO chat_model_pool(id,config_json,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at');
    connections.forEach(c => upsert.run(c.id, JSON.stringify(c), now));
    // Explicit submitted deletions only; no notes/projects are loaded or persisted.
    deletedIds.forEach(id => { const result = db.prepare('DELETE FROM chat_model_pool WHERE id=?').run(id); audit('model_pool_delete', id, { changes: result.changes }); });
    db.prepare('UPDATE chat_model_router SET active_id=?,options_json=? WHERE id=1').run(active, JSON.stringify(options));
    const completeConnections = db.prepare('SELECT config_json FROM chat_model_pool').all().map(row => JSON.parse(row.config_json));
    db.prepare('INSERT INTO model_settings(id,active_connection_id,connections_json,updated_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET active_connection_id=excluded.active_connection_id,connections_json=excluded.connections_json,updated_at=excluded.updated_at').run(active, JSON.stringify(completeConnections), now);
    audit('model_pool_config', active, { count: connections.length, ...options });
  })();
  return settings();
}
function record(event) {
  // Mandatory metering is independent of optional product telemetry; reuse usage_events.
  store.getDb().prepare(`INSERT INTO usage_events(schema_version,event_type,source,project_id,connection_id,model,success,duration_ms,error_code,metadata_json,created_at) VALUES(1,'model_call',?,?,?,?,?,?,?,?,?)`).run(event.source || 'callConfiguredModel', event.projectId || null, event.connection.id, event.connection.model, event.success ? 1 : 0, event.durationMs, event.errorCode || null, JSON.stringify(event.metadata), new Date().toISOString());
}
async function route(connectionId, invoke, options = {}) {
  const start = Date.now();
  const config = await settings();
  const selectedId = connectionId || config.activeConnectionId;
  const selected = config.connections.find(c => c.id === selectedId);
  if (options.single) {
    if (!selected && !options.overrideBaseUrl) throw new Error('未配置大模型连接');
    return attempt(selected || { id: selectedId || 'temporary', model: options.overrideModel, baseUrl: options.overrideBaseUrl }, false, null, true);
  }
  if (!selected) throw new Error('未配置启用中的大模型连接');
  // At most one expired failed model gets a demand probe before the healthy
  // current model. A successful probe supplies this call's response directly.
  const probe = config.autoSwitch ? config.connections.find(c => c.id !== selectedId && c.enabled && c.status === 'available' && c.lastErrorAt) : null;
  const ordered = [...(probe ? [probe] : []), selected, ...config.connections.filter(c => c.id !== selectedId && c.id !== probe?.id)];
  const candidates = (config.autoSwitch ? ordered : [selected]).filter(c => c.enabled && c.status === 'available');
  let lastError;
  let reason = selected.status !== 'available' ? selected.status : null;
  for (const c of candidates) {
    const currentUsage = usage(c.id, Date.now());
    if (c.dailyLimit !== null && currentUsage[c.limitUnit] >= c.dailyLimit * config.softThreshold) { reason = 'exhausted'; continue; }
    try {
      const switched = c.id !== selectedId;
      const effectiveReason = c.id === probe?.id ? 'cooldown_probe' : reason;
      const result = await attempt(c, switched, effectiveReason, false);
      if (switched) {
        const change = { from: selectedId, to: c.id, reason: effectiveReason, at: new Date().toISOString() };
        store.getDb().transaction(() => {
          store.getDb().prepare('UPDATE chat_model_router SET active_id=?,last_switch_json=? WHERE id=1').run(c.id, JSON.stringify(change));
          store.getDb().prepare('UPDATE model_settings SET active_connection_id=?,updated_at=? WHERE id=1').run(c.id, change.at);
          audit('model_pool_switch', c.id, change);
        })();
      }
      return { ...result, switched, switchReason: effectiveReason, durationMs: Date.now() - start };
    } catch (error) {
      lastError = error;
      const classification = classifyError(error);
      if (!classification.retry || !config.autoSwitch) throw error;
      reason = classification.reason;
    }
  }
  throw new Error(`全部模型不可用（禁用、冷却或今日用量已耗尽）${lastError ? '：' + redact(lastError.message) : ''}`);

  async function attempt(connection, switched, switchReason, single) {
    const began = Date.now();
    const effective = { ...connection, model: options.overrideModel === undefined ? connection.model : options.overrideModel };
    let result, error;
    inFlight.set(connection.id, (inFlight.get(connection.id) || 0) + 1);
    try {
      result = await invoke(connection);
      if (!single) {
        const db = store.getDb();
        if (connection.lastErrorAt) db.transaction(() => {
          db.prepare('UPDATE chat_model_pool SET cooldown_until=NULL,last_error=NULL,last_error_at=NULL WHERE id=?').run(connection.id);
          audit('model_pool_recovered', connection.id, { probe: 'first call after cooldown' });
        })();
      }
      return result;
    } catch (caught) {
      error = caught;
      error.message = redact(error.message, options.overrideApiKey);
      const classification = classifyError(error);
      if (!single && classification.retry) {
        const now = new Date().toISOString();
        const until = new Date(Date.now() + config.cooldownSeconds * 1000).toISOString();
        store.getDb().transaction(() => {
          store.getDb().prepare('UPDATE chat_model_pool SET cooldown_until=?,last_error=?,last_error_at=? WHERE id=?').run(until, error.message, now, connection.id);
          audit('model_pool_cooldown', connection.id, { reason: classification.reason, cooldownUntil: until });
        })();
      }
      throw error;
    } finally {
      inFlight.set(connection.id, Math.max(0, (inFlight.get(connection.id) || 1) - 1));
      record({ connection: effective, source: options.source, projectId: options.projectId, success: !error, durationMs: Date.now() - began, errorCode: error ? classifyError(error).reason : null, metadata: { ...(result?.usage || error?.usage || {}), switched, switchReason: switchReason || '', singleTest: single, error: error ? redact(error.message, options.overrideApiKey) : '', httpStatus: Number(error?.status || 0) } });
    }
  }
}
module.exports = { initialize, settings, save, route, classifyError, beijingDay };
