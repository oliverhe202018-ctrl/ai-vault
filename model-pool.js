// Chat model routing only. Embeddings deliberately do not use this module.
const store = require('./store');
const crypto = require('crypto');
const net = require('net');

let initialization;
const inFlight = new Map();
const probeCache = new Map();
const SENTINEL_MODEL = '*';
const RESERVE_MS = 3000;
const PROBE_CACHE_MS = 30000;

const DEFAULTS = {
  autoSwitch: false,
  cooldownSeconds: 60,
  softThreshold: 0.9,
  sameSourceFallback: true,
  crossSourceFallback: null,
  maxAttempts: 6,
  maxAttemptsPerSource: 3,
  requestBudgetMs: 60000,
  attemptTimeoutMs: 45000,
  connectProbeTimeoutMs: 3000,
  modelCooldownSeconds: 60,
  modelCooldown5xxSeconds: 120,
  connectionCooldownSeconds: 300,
  connectCooldownSeconds: 30,
  connectCooldownMaxSeconds: 300,
  stickyFailover: true
};

const CONNECT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
  'ENETUNREACH', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
]);

function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600000).toISOString().slice(0, 10);
}
function dayStart(now) { return `${beijingDay(now)}T00:00:00+08:00`; }

function causeCode(error) {
  let current = error;
  const seen = new Set();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const code = String(current.code || '');
    if (CONNECT_CODES.has(code)) return code;
    current = current.cause;
  }
  return '';
}

function classifyError(error) {
  if (!error) return { retry: false, reason: 'unknown', scope: 'none' };
  if (error.code === 'MODEL_EMPTY_CONTENT') return { retry: true, reason: 'empty_content', scope: 'model' };
  const status = Number(error.status || 0);
  const text = String(error.message || '').toLowerCase();
  if (status === 401 || status === 403) return { retry: true, reason: 'credentials', scope: 'connection' };
  if (status === 429) return { retry: true, reason: 'rate_or_quota', scope: 'model' };
  if (status >= 500 && status <= 599) return { retry: true, reason: 'upstream', scope: 'model' };
  if (/insufficient.*(balance|quota)|余额不足|额度耗尽/.test(text)) return { retry: true, reason: 'balance', scope: 'connection' };
  if (/no available channel for model/.test(text)) return { retry: true, reason: 'channel_or_balance', scope: 'model' };
  if (status >= 400 && status < 500) return { retry: false, reason: 'request', scope: 'none' };
  const code = causeCode(error);
  if (code) return { retry: true, reason: 'connect', scope: 'connection' };
  if (/fetch failed|econnrefused|econnreset|enotfound|ehostunreach|enetunreach|network|socket|etimedout/.test(text)) {
    return { retry: true, reason: 'network', scope: 'connection' };
  }
  if (error.name === 'AbortError' || /timeout|timed out|aborted|超时/.test(text)) return { retry: true, reason: 'timeout', scope: 'model' };
  return { retry: false, reason: 'validation_or_response', scope: 'none' };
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

function parseOptions(raw) {
  const options = { ...DEFAULTS, ...(raw || {}) };
  const num = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  options.autoSwitch = Boolean(options.autoSwitch);
  options.sameSourceFallback = options.sameSourceFallback !== false;
  options.stickyFailover = options.stickyFailover !== false;
  options.softThreshold = num(options.softThreshold, DEFAULTS.softThreshold);
  options.cooldownSeconds = num(options.cooldownSeconds, DEFAULTS.cooldownSeconds);
  options.modelCooldownSeconds = num(options.modelCooldownSeconds, options.cooldownSeconds);
  options.cooldownSeconds = options.modelCooldownSeconds;
  options.modelCooldown5xxSeconds = num(options.modelCooldown5xxSeconds, DEFAULTS.modelCooldown5xxSeconds);
  options.connectionCooldownSeconds = num(options.connectionCooldownSeconds, DEFAULTS.connectionCooldownSeconds);
  options.connectCooldownSeconds = num(options.connectCooldownSeconds, DEFAULTS.connectCooldownSeconds);
  options.connectCooldownMaxSeconds = num(options.connectCooldownMaxSeconds, DEFAULTS.connectCooldownMaxSeconds);
  options.maxAttempts = num(options.maxAttempts, DEFAULTS.maxAttempts);
  options.maxAttemptsPerSource = num(options.maxAttemptsPerSource, DEFAULTS.maxAttemptsPerSource);
  options.requestBudgetMs = num(options.requestBudgetMs, DEFAULTS.requestBudgetMs);
  options.attemptTimeoutMs = num(options.attemptTimeoutMs, DEFAULTS.attemptTimeoutMs);
  options.connectProbeTimeoutMs = num(options.connectProbeTimeoutMs, DEFAULTS.connectProbeTimeoutMs);
  // null means "follow autoSwitch"; explicit true/false is independent.
  options.crossSourceFallback = options.crossSourceFallback === null || options.crossSourceFallback === undefined
    ? options.autoSwitch
    : Boolean(options.crossSourceFallback);
  return options;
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
          options_json TEXT NOT NULL, last_switch_json TEXT);
          CREATE TABLE IF NOT EXISTS chat_model_cooldown (
          connection_id TEXT NOT NULL, model TEXT NOT NULL, cooldown_until TEXT NOT NULL,
          reason TEXT, last_error TEXT, last_error_at TEXT, fail_count INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (connection_id, model));
          CREATE INDEX IF NOT EXISTS idx_chat_model_cooldown_until ON chat_model_cooldown(cooldown_until);`);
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
  const model = String(c.model || '').trim().slice(0, 160);
  const fallbackModels = Array.isArray(c.fallbackModels)
    ? [...new Set(c.fallbackModels.map(value => String(value || '').trim()).filter(Boolean))]
      .filter(name => name !== model)
      .slice(0, 5)
    : [];
  if (fallbackModels.some(name => name.length > 160)) throw new Error('降级模型名称过长');
  return {
    id,
    name: String(c.name || '自定义模型').slice(0, 80),
    baseUrl,
    model,
    enabled: c.enabled !== false,
    priority: Number.isFinite(Number(c.priority)) ? Number(c.priority) : index,
    dailyLimit: limit,
    limitUnit: c.limitUnit === 'tokens' ? 'tokens' : 'calls',
    fallbackModels,
    enabledForFallback: c.enabledForFallback !== false
  };
}

function usage(id, now) {
  const row = store.getDb().prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(CASE WHEN json_valid(metadata_json) THEN COALESCE(json_extract(metadata_json,'$.totalTokens'),0) ELSE 0 END),0) AS tokens
    FROM usage_events WHERE event_type='model_call' AND connection_id=? AND created_at>=? AND created_at<?`).get(id, new Date(dayStart(now)).toISOString(), new Date(new Date(dayStart(now)).getTime() + 86400000).toISOString());
  return { calls: row.calls + (inFlight.get(id) || 0), tokens: row.tokens };
}

function loadCooldowns(now) {
  const byConnection = new Map();
  let rows = [];
  try {
    rows = store.getDb().prepare('SELECT * FROM chat_model_cooldown WHERE cooldown_until > ?').all(new Date(now).toISOString());
  } catch { rows = []; }
  for (const row of rows) {
    if (!byConnection.has(row.connection_id)) byConnection.set(row.connection_id, new Map());
    byConnection.get(row.connection_id).set(row.model, {
      model: row.model,
      cooldownUntil: row.cooldown_until,
      reason: row.reason,
      lastError: row.last_error,
      lastErrorAt: row.last_error_at,
      failCount: Number(row.fail_count || 1)
    });
  }
  return byConnection;
}

function laterDate(left, right) {
  const a = Date.parse(left || '');
  const b = Date.parse(right || '');
  if (!Number.isFinite(a) && !Number.isFinite(b)) return null;
  if (!Number.isFinite(a)) return right;
  if (!Number.isFinite(b)) return left;
  return a >= b ? left : right;
}

async function settings(now = Date.now()) {
  await initialize();
  const db = store.getDb();
  const router = db.prepare('SELECT * FROM chat_model_router WHERE id=1').get();
  const options = parseOptions(JSON.parse(router.options_json || '{}'));
  const secrets = store.loadSecrets();
  const cooldownMap = loadCooldowns(now);
  // Sentinel rows persist fail_count beyond cooldown expiry so TCP backoff can escalate 30→60→120→240→300.
  const sentinelRows = new Map(db.prepare(`SELECT connection_id, fail_count FROM chat_model_cooldown WHERE model='*'`).all().map(row => [row.connection_id, row]));
  const connections = db.prepare('SELECT * FROM chat_model_pool').all().map(row => {
    const c = JSON.parse(row.config_json);
    const todayUsage = usage(c.id, now);
    const exhausted = c.dailyLimit !== null && todayUsage[c.limitUnit] >= c.dailyLimit * options.softThreshold;
    const entries = cooldownMap.get(c.id) || new Map();
    const sentinel = entries.get(SENTINEL_MODEL) || null;
    const knownModels = [c.model, ...(c.fallbackModels || [])].filter(Boolean);
    const modelCooldowns = knownModels
      .filter(model => entries.has(model))
      .map(model => {
        const item = entries.get(model);
        return { model, status: 'cooldown', cooldownUntil: item.cooldownUntil, reason: item.reason, lastError: item.lastError, lastErrorAt: item.lastErrorAt, failCount: item.failCount };
      });
    const connectionCooldown = laterDate(row.cooldown_until, sentinel?.cooldownUntil);
    const connectionCooling = Date.parse(connectionCooldown || '') > now;
    const allModelsCooling = knownModels.length > 0 && modelCooldowns.length === knownModels.length;
    const status = !c.enabled ? 'disabled'
      : exhausted ? 'exhausted'
        : connectionCooling || allModelsCooling ? 'cooldown'
          : modelCooldowns.length ? 'partial'
            : 'available';
    return {
      ...c,
      hasApiKey: Boolean(secrets.apiKeys?.[c.id]),
      todayUsage,
      status,
      cooldownUntil: connectionCooling ? connectionCooldown : null,
      cooldownReason: sentinel?.reason || null,
      connectFailCount: Number(sentinelRows.get(c.id)?.fail_count || 0),
      modelCooldowns,
      lastError: row.last_error,
      lastErrorAt: row.last_error_at,
      updatedAt: row.updated_at
    };
  }).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  return {
    activeConnectionId: router.active_id,
    connections,
    ...options,
    lastSwitch: router.last_switch_json ? JSON.parse(router.last_switch_json) : null,
    day: beijingDay(now)
  };
}

function intOption(value, fallback, min, max, label) {
  const numericFallback = Number(fallback);
  const base = Number.isFinite(numericFallback) && numericFallback >= min && numericFallback <= max ? numericFallback : min;
  const number = value === undefined ? base : Number(value);
  if (!Number.isFinite(number) || number < min || number > max) throw new Error(`${label}应为 ${min}–${max}`);
  return Math.round(number);
}

async function save(body) {
  const before = await settings();
  const routerRow = store.getDb().prepare('SELECT options_json FROM chat_model_router WHERE id=1').get();
  const rawOptions = routerRow ? JSON.parse(routerRow.options_json || '{}') : {};
  if (!Array.isArray(body.connections) || body.connections.length > 64) throw new Error('模型列表必须为数组，最多 64 项');
  const connections = body.connections.map((c, i) => normalize(c, i));
  const deletedIds = new Set(Array.isArray(body.deletedConnectionIds) ? body.deletedConnectionIds.map(String) : []);
  if (connections.some(c => deletedIds.has(c.id))) throw new Error('同一模型不能同时保存和删除');
  const ids = new Set(connections.map(c => c.id));
  if (ids.size !== connections.length) throw new Error('模型 ID 不能重复');
  const active = body.activeConnectionId === undefined ? before.activeConnectionId : String(body.activeConnectionId);
  const activeConfig = connections.find(c => c.id === active) || before.connections.find(c => c.id === active && !deletedIds.has(c.id));
  if (active && (!activeConfig || !activeConfig.enabled)) throw new Error('当前模型必须存在且启用');
  const options = {
    autoSwitch: body.autoSwitch === undefined ? before.autoSwitch : Boolean(body.autoSwitch),
    cooldownSeconds: body.cooldownSeconds === undefined ? before.cooldownSeconds : Number(body.cooldownSeconds),
    softThreshold: body.softThreshold === undefined ? before.softThreshold : Number(body.softThreshold),
    sameSourceFallback: body.sameSourceFallback === undefined ? before.sameSourceFallback : Boolean(body.sameSourceFallback),
    // Keep null ("follow autoSwitch") unless the caller explicitly sets a boolean.
    crossSourceFallback: body.crossSourceFallback !== undefined
      ? Boolean(body.crossSourceFallback)
      : (rawOptions.crossSourceFallback === undefined ? null : rawOptions.crossSourceFallback),
    maxAttempts: intOption(body.maxAttempts, before.maxAttempts, 1, 12, '最大尝试次数'),
    maxAttemptsPerSource: intOption(body.maxAttemptsPerSource, before.maxAttemptsPerSource, 1, 6, '单源最大模型数'),
    requestBudgetMs: intOption(body.requestBudgetMs, before.requestBudgetMs, 5000, 300000, '总预算'),
    attemptTimeoutMs: intOption(body.attemptTimeoutMs, before.attemptTimeoutMs, 1000, 300000, '单次超时'),
    connectProbeTimeoutMs: intOption(body.connectProbeTimeoutMs, before.connectProbeTimeoutMs, 500, 10000, '探活超时'),
    modelCooldownSeconds: body.modelCooldownSeconds === undefined ? before.modelCooldownSeconds : Number(body.modelCooldownSeconds),
    modelCooldown5xxSeconds: body.modelCooldown5xxSeconds === undefined ? before.modelCooldown5xxSeconds : Number(body.modelCooldown5xxSeconds),
    connectionCooldownSeconds: body.connectionCooldownSeconds === undefined ? before.connectionCooldownSeconds : Number(body.connectionCooldownSeconds),
    connectCooldownSeconds: body.connectCooldownSeconds === undefined ? before.connectCooldownSeconds : Number(body.connectCooldownSeconds),
    connectCooldownMaxSeconds: body.connectCooldownMaxSeconds === undefined ? before.connectCooldownMaxSeconds : Number(body.connectCooldownMaxSeconds),
    stickyFailover: body.stickyFailover === undefined ? before.stickyFailover : Boolean(body.stickyFailover)
  };
  for (const [key, label] of [['cooldownSeconds', '冷却期'], ['modelCooldownSeconds', '模型冷却期'], ['modelCooldown5xxSeconds', '5xx 冷却期'], ['connectionCooldownSeconds', '连接冷却期'], ['connectCooldownSeconds', '连接故障冷却期'], ['connectCooldownMaxSeconds', '连接故障冷却上限']]) {
    if (!Number.isFinite(options[key]) || options[key] < 1 || options[key] > 86400) throw new Error(`${label}应为 1–86400 秒`);
  }
  if (!Number.isFinite(options.softThreshold) || options.softThreshold <= 0 || options.softThreshold > 1) throw new Error('软阈值应大于 0 且不超过 1');
  // Keep the legacy field in sync so old clients and the old UI stay meaningful.
  options.cooldownSeconds = options.modelCooldownSeconds;
  const secrets = store.loadSecrets();
  body.connections.forEach((c, i) => { if (typeof c.apiKey === 'string' && c.apiKey.trim()) secrets.apiKeys[connections[i].id] = c.apiKey.trim(); });
  store.saveSecrets(secrets);
  const now = new Date().toISOString();
  const db = store.getDb();
  db.transaction(() => {
    const upsert = db.prepare('INSERT INTO chat_model_pool(id,config_json,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at');
    connections.forEach(c => upsert.run(c.id, JSON.stringify(c), now));
    // Explicit submitted deletions only; no notes/projects are loaded or persisted.
    deletedIds.forEach(id => {
      const result = db.prepare('DELETE FROM chat_model_pool WHERE id=?').run(id);
      const cooldownResult = db.prepare('DELETE FROM chat_model_cooldown WHERE connection_id=?').run(id);
      audit('model_pool_delete', id, { changes: result.changes, cooldownRows: cooldownResult.changes });
    });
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

function chainText(attempts, connectionId, model, reason) {
  const list = [...(attempts || []), { connectionId, model, reason: reason || 'ok' }];
  return list.map(item => `${item.connectionId}/${item.model}:${item.reason || 'ok'}`).join(' -> ');
}

function secondsForModel(reason, config) {
  if (reason === 'rate_or_quota' || reason === 'channel_or_balance') return config.modelCooldownSeconds;
  return config.modelCooldown5xxSeconds;
}

function secondsForConnection(reason, config, failCount) {
  if (reason === 'credentials' || reason === 'balance') return config.connectionCooldownSeconds;
  if (reason === 'rate_or_quota' || reason === 'empty_content' || reason === 'channel_or_balance') return config.modelCooldownSeconds;
  if (reason === 'upstream' || reason === 'timeout') return config.modelCooldown5xxSeconds;
  const exponent = Math.max(0, Number(failCount || 1) - 1);
  return Math.min(config.connectCooldownMaxSeconds, config.connectCooldownSeconds * Math.pow(2, exponent));
}

function isLegacyConnection(connection) {
  return !(Array.isArray(connection.fallbackModels) && connection.fallbackModels.length);
}

function coolModel(connection, model, classification, error, config, now) {
  // Legacy single-model connections keep the old connection-level cooldown exactly.
  if (isLegacyConnection(connection)) {
    return coolConnection(connection, classification, error, config, now, { legacy: true });
  }
  const db = store.getDb();
  const until = new Date(now + secondsForModel(classification.reason, config) * 1000).toISOString();
  db.transaction(() => {
    db.prepare(`INSERT INTO chat_model_cooldown(connection_id,model,cooldown_until,reason,last_error,last_error_at,fail_count)
      VALUES(?,?,?,?,?,?,1)
      ON CONFLICT(connection_id,model) DO UPDATE SET cooldown_until=excluded.cooldown_until,reason=excluded.reason,
      last_error=excluded.last_error,last_error_at=excluded.last_error_at,fail_count=chat_model_cooldown.fail_count+1`)
      .run(connection.id, model, until, classification.reason, error.message, new Date(now).toISOString());
    db.prepare('UPDATE chat_model_pool SET last_error=?,last_error_at=? WHERE id=?')
      .run(error.message, new Date(now).toISOString(), connection.id);
    audit('model_pool_model_cooldown', connection.id, { model, reason: classification.reason, cooldownUntil: until });
  })();
  return until;
}

function coolConnection(connection, classification, error, config, now, options = {}) {
  const db = store.getDb();
  const legacy = options.legacy === true;
  const existing = legacy ? null : db.prepare('SELECT * FROM chat_model_cooldown WHERE connection_id=? AND model=?').get(connection.id, SENTINEL_MODEL);
  const failCount = legacy ? 1 : Number(existing?.fail_count || 0) + 1;
  const until = new Date(now + secondsForConnection(classification.reason, config, failCount) * 1000).toISOString();
  db.transaction(() => {
    if (!legacy) {
      db.prepare(`INSERT INTO chat_model_cooldown(connection_id,model,cooldown_until,reason,last_error,last_error_at,fail_count)
        VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(connection_id,model) DO UPDATE SET cooldown_until=excluded.cooldown_until,reason=excluded.reason,
        last_error=excluded.last_error,last_error_at=excluded.last_error_at,fail_count=excluded.fail_count`)
        .run(connection.id, SENTINEL_MODEL, until, classification.reason, error.message, new Date(now).toISOString(), failCount);
    }
    db.prepare('UPDATE chat_model_pool SET cooldown_until=?,last_error=?,last_error_at=? WHERE id=?')
      .run(until, error.message, new Date(now).toISOString(), connection.id);
    audit('model_pool_connection_cooldown', connection.id, { reason: classification.reason, cooldownUntil: until, failCount, legacy });
  })();
  return until;
}

function clearRecovered(connectionId, model) {
  const db = store.getDb();
  const row = db.prepare('SELECT cooldown_until,last_error FROM chat_model_pool WHERE id=?').get(connectionId);
  const modelRow = db.prepare('SELECT 1 AS present FROM chat_model_cooldown WHERE connection_id=? AND model IN (?,?) LIMIT 1').get(connectionId, model, SENTINEL_MODEL);
  if (!row?.cooldown_until && !row?.last_error && !modelRow) return;
  db.transaction(() => {
    const result = db.prepare('DELETE FROM chat_model_cooldown WHERE connection_id=? AND model IN (?,?)').run(connectionId, model, SENTINEL_MODEL);
    db.prepare('UPDATE chat_model_pool SET cooldown_until=NULL,last_error=NULL,last_error_at=NULL WHERE id=?').run(connectionId);
    if (result.changes || row?.cooldown_until || row?.last_error) audit('model_pool_recovered', connectionId, { model });
  })();
}

async function clearCooldowns(filter = {}) {
  await initialize();
  const db = store.getDb();
  const connectionId = filter.connectionId ? String(filter.connectionId) : '';
  const model = filter.model ? String(filter.model) : '';
  db.transaction(() => {
    let result;
    if (connectionId && model) result = db.prepare('DELETE FROM chat_model_cooldown WHERE connection_id=? AND model=?').run(connectionId, model);
    else if (connectionId) result = db.prepare('DELETE FROM chat_model_cooldown WHERE connection_id=?').run(connectionId);
    else result = db.prepare('DELETE FROM chat_model_cooldown WHERE cooldown_until < ?').run(new Date().toISOString());
    if (connectionId) db.prepare('UPDATE chat_model_pool SET cooldown_until=NULL,last_error=NULL,last_error_at=NULL WHERE id=?').run(connectionId);
    audit('model_pool_cooldown_clear', connectionId || null, { model: model || null, changes: result.changes });
  })();
}

function probeReachable(connection, timeoutMs) {
  const cached = probeCache.get(connection.id);
  if (cached && Date.now() - cached.at < PROBE_CACHE_MS) return Promise.resolve(cached.ok);
  return new Promise(resolve => {
    let settled = false;
    let socket;
    const finish = ok => {
      if (settled) return;
      settled = true;
      probeCache.set(connection.id, { at: Date.now(), ok });
      try { socket?.destroy(); } catch {}
      resolve(ok);
    };
    try {
      const url = new URL(connection.baseUrl);
      const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
      socket = net.connect({ host: url.hostname, port });
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

function buildPlan(config, selected, options = {}) {
  const sameSource = config.sameSourceFallback !== false;
  const crossSource = Boolean(config.crossSourceFallback);
  const probe = crossSource && !options.single
    ? config.connections.find(c => c.id !== selected.id && c.enabled && c.status === 'available' && c.lastErrorAt)
    : null;
  const ordered = [];
  if (probe) ordered.push(probe);
  ordered.push(selected);
  if (crossSource) {
    for (const c of config.connections) {
      if (c.id === selected.id || c.id === probe?.id) continue;
      if (!c.enabled || c.enabledForFallback === false) continue;
      ordered.push(c);
    }
  }
  const seen = new Set();
  const plan = [];
  for (const connection of ordered) {
    if (seen.has(connection.id)) continue;
    seen.add(connection.id);
    const names = sameSource ? [connection.model, ...(connection.fallbackModels || [])] : [connection.model];
    const models = [...new Set(names.filter(Boolean))].slice(0, config.maxAttemptsPerSource);
    if (!models.length) continue;
    plan.push({ connection, models, tier: connection.id === selected.id ? 'primary' : 'cross_source' });
  }
  return plan;
}

async function route(connectionId, invoke, options = {}) {
  const start = Date.now();
  const requestId = crypto.randomUUID();
  const config = await settings();
  const selectedId = connectionId || config.activeConnectionId;
  const selected = config.connections.find(c => c.id === selectedId);

  if (options.single) {
    if (!selected && !options.overrideBaseUrl) throw new Error('未配置大模型连接');
    const connection = selected || { id: selectedId || 'temporary', model: options.overrideModel, baseUrl: options.overrideBaseUrl, enabled: true, fallbackModels: [] };
    const model = options.overrideModel === undefined ? connection.model : options.overrideModel;
    return attempt(connection, model, {
      single: true,
      requestId,
      requestedConnectionId: selectedId || connection.id,
      requestedModel: model,
      tier: 'single',
      attemptIndex: 1,
      attemptTotal: 1,
      timeoutMs: options.timeoutMs,
      attempts: [],
      options
    });
  }

  if (!selected) throw new Error('未配置启用中的大模型连接');

  const callerTimeout = Math.max(0, Number(options.timeoutMs) || 0);
  const budgetMs = Math.max(Number(config.requestBudgetMs) || DEFAULTS.requestBudgetMs, callerTimeout);
  const attemptCap = Math.max(Number(config.attemptTimeoutMs) || DEFAULTS.attemptTimeoutMs, callerTimeout);
  const reserveMs = Math.min(RESERVE_MS, Math.max(0, budgetMs - 1000));
  const remaining = () => budgetMs - (Date.now() - start);
  const now = Date.now();
  const connectionCooling = new Map();
  const modelCooling = new Map();
  for (const c of config.connections) {
    const until = Date.parse(c.cooldownUntil || '');
    if (Number.isFinite(until) && until > now) connectionCooling.set(c.id, until);
    for (const item of c.modelCooldowns || []) {
      const modelUntil = Date.parse(item.cooldownUntil || '');
      if (Number.isFinite(modelUntil) && modelUntil > now) modelCooling.set(`${c.id}::${item.model}`, modelUntil);
    }
  }

  const plan = buildPlan(config, selected, options);
  const attempts = [];
  let lastError;
  let attemptedTotal = 0;

  for (const step of plan) {
    if (attemptedTotal >= config.maxAttempts) break;
    if (remaining() <= Math.max(reserveMs, 1000)) break;
    if (!step.connection.enabled) {
      attempts.push({ connectionId: step.connection.id, model: step.connection.model, reason: 'disabled', scope: 'connection' });
      continue;
    }
    const currentUsage = usage(step.connection.id, Date.now());
    if (step.connection.dailyLimit !== null && currentUsage[step.connection.limitUnit] >= step.connection.dailyLimit * config.softThreshold) {
      attempts.push({ connectionId: step.connection.id, model: step.connection.model, reason: 'exhausted', scope: 'connection' });
      continue;
    }
    const connectionUntil = connectionCooling.get(step.connection.id);
    if (connectionUntil && connectionUntil > Date.now()) {
      attempts.push({ connectionId: step.connection.id, model: step.connection.model, reason: 'connection_cooldown', scope: 'connection' });
      continue;
    }
    if (step.connection.connectFailCount > 0 && !isLegacyConnection(step.connection)) {
      const ok = await probeReachable(step.connection, config.connectProbeTimeoutMs);
      if (!ok) {
        const classification = { retry: true, reason: 'connect', scope: 'connection' };
        const error = new Error(`连接不可达：${step.connection.name || step.connection.id}`);
        const until = coolConnection(step.connection, classification, error, config, Date.now());
        connectionCooling.set(step.connection.id, Date.parse(until));
        attempts.push({ connectionId: step.connection.id, model: step.connection.model, reason: 'connect_probe_failed', scope: 'connection' });
        lastError = error;
        continue;
      }
    }

    let attemptedModels = 0;
    let all5xx = true;
    for (let index = 0; index < step.models.length; index++) {
      if (attemptedTotal >= config.maxAttempts) break;
      const model = step.models[index];
      const left = remaining();
      if (left <= Math.max(reserveMs, 1000)) break;
      const modelUntil = modelCooling.get(`${step.connection.id}::${model}`);
      if (modelUntil && modelUntil > Date.now()) {
        attempts.push({ connectionId: step.connection.id, model, reason: 'model_cooldown', scope: 'model' });
        continue;
      }
      attemptedModels++;
      attemptedTotal++;
      const tier = step.tier === 'primary'
        ? (index === 0 ? 'primary' : 'same_source_fallback')
        : (index === 0 ? 'cross_source' : 'cross_source_fallback');
      const reserveForAttempt = attempts.length === 0 ? 0 : reserveMs;
      const timeoutMs = Math.max(1000, Math.min(attemptCap, left - reserveForAttempt));
      const attemptIndex = attempts.length + 1;
      try {
        const result = await attempt(step.connection, model, {
          single: false,
          requestId,
          requestedConnectionId: selected.id,
          requestedModel: selected.model,
          tier,
          attemptIndex,
          attemptTotal: plan.reduce((sum, item) => sum + item.models.length, 0),
          timeoutMs,
          attempts,
          options
        });
        const switched = step.connection.id !== selected.id;
        const switchReason = attempts.length ? attempts[attempts.length - 1].reason : null;
        if (switched && config.stickyFailover) {
          const change = {
            from: selected.id,
            to: step.connection.id,
            reason: switchReason,
            at: new Date().toISOString(),
            tier,
            chain: chainText(attempts, step.connection.id, model, 'ok')
          };
          store.getDb().transaction(() => {
            store.getDb().prepare('UPDATE chat_model_router SET active_id=?,last_switch_json=? WHERE id=1').run(step.connection.id, JSON.stringify(change));
            store.getDb().prepare('UPDATE model_settings SET active_connection_id=?,updated_at=? WHERE id=1').run(step.connection.id, change.at);
            audit('model_pool_switch', step.connection.id, change);
          })();
          console.warn('[model-pool] switched', {
            requestId,
            from: selected.id,
            to: step.connection.id,
            tier,
            reason: switchReason,
            chain: change.chain
          });
        }
        if (index > 0) {
          console.warn('[model-pool] model fallback', {
            requestId,
            connectionId: step.connection.id,
            requestedModel: selected.model,
            actualModel: model,
            tier,
            reason: switchReason
          });
        }
        return {
          ...result,
          requestId,
          switched,
          modelSwitched: index > 0,
          switchReason,
          durationMs: Date.now() - start,
          fallback: {
            requestedConnectionId: selected.id,
            requestedModel: selected.model,
            actualConnectionId: step.connection.id,
            actualModel: model,
            tier,
            attempts
          }
        };
      } catch (error) {
        lastError = error;
        const classification = classifyError(error);
        if (!classification.retry) throw error;
        if (classification.scope === 'connection') {
          const until = coolConnection(step.connection, classification, error, config, Date.now());
          connectionCooling.set(step.connection.id, Date.parse(until));
          attempts.push({ connectionId: step.connection.id, model, reason: classification.reason, scope: classification.scope });
          console.warn('[model-pool] connection cooldown', {
            requestId,
            connectionId: step.connection.id,
            model,
            reason: classification.reason,
            cooldownUntil: until
          });
          all5xx = false;
          break;
        }
        const until = coolModel(step.connection, model, classification, error, config, Date.now());
        modelCooling.set(`${step.connection.id}::${model}`, Date.parse(until));
        attempts.push({ connectionId: step.connection.id, model, reason: classification.reason, scope: classification.scope });
        console.warn('[model-pool] model cooldown', {
          requestId,
          connectionId: step.connection.id,
          model,
          reason: classification.reason,
          cooldownUntil: until
        });
        if (classification.reason !== 'upstream') all5xx = false;
      }
    }
    if (all5xx && !isLegacyConnection(step.connection) && attemptedModels === step.models.length && attemptedModels > 0) {
      const classification = { retry: true, reason: 'upstream_all_5xx', scope: 'connection' };
      const error = lastError || new Error('上游全部 5xx');
      const until = coolConnection(step.connection, classification, error, config, Date.now());
      connectionCooling.set(step.connection.id, Date.parse(until));
    }
  }

  const err = new Error(`全部模型不可用（禁用、冷却或今日用量已耗尽）${lastError ? '：' + redact(lastError.message) : ''}`);
  err.code = attemptedTotal >= config.maxAttempts ? 'MODEL_FALLBACK_ATTEMPT_LIMIT'
    : remaining() <= Math.max(reserveMs, 1000) ? 'MODEL_FALLBACK_BUDGET_EXHAUSTED'
      : 'MODEL_POOL_EXHAUSTED';
  err.attempts = attempts;
  throw err;

  async function attempt(connection, model, context) {
    const began = Date.now();
    const effective = { ...connection, model };
    let result, error;
    inFlight.set(connection.id, (inFlight.get(connection.id) || 0) + 1);
    try {
      result = await invoke(effective, { timeoutMs: context.timeoutMs });
      if (!context.single) clearRecovered(connection.id, model);
      return result;
    } catch (caught) {
      error = caught;
      error.message = redact(error.message, options.overrideApiKey);
      throw error;
    } finally {
      inFlight.set(connection.id, Math.max(0, (inFlight.get(connection.id) || 1) - 1));
      const classification = error ? classifyError(error) : null;
      record({
        connection: effective,
        source: options.source,
        projectId: options.projectId,
        success: !error,
        durationMs: Date.now() - began,
        errorCode: classification ? classification.reason : null,
        metadata: {
          ...(result?.usage || error?.usage || {}),
          switched: Boolean(context.tier && context.tier !== 'primary' && context.tier !== 'single'),
          switchReason: context.attempts?.length ? context.attempts[context.attempts.length - 1].reason : '',
          singleTest: Boolean(context.single),
          error: error ? redact(error.message, options.overrideApiKey) : '',
          httpStatus: Number(error?.status || 0),
          requestId: context.requestId,
          requestedConnectionId: context.requestedConnectionId,
          requestedModel: context.requestedModel,
          actualConnectionId: connection.id,
          actualModel: model,
          attemptIndex: context.attemptIndex,
          attemptTotal: context.attemptTotal,
          tier: context.tier,
          scope: classification ? classification.scope : 'ok',
          chain: chainText(context.attempts, connection.id, model, classification ? classification.reason : 'ok')
        }
      });
    }
  }
}

module.exports = { initialize, settings, save, route, classifyError, beijingDay, clearCooldowns };
