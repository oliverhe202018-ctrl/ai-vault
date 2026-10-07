// Real-provider verification, strictly on a temporary database copy.
// Usage: node scripts/verify-model-pool.js <baseline-copy.db>
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');
const root = path.resolve(__dirname, '..');
const out = path.join(root, 'artifacts/2026-10-07/task1');
const dir = process.env.AI_VAULT_VERIFY_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-model-real-'));
const file = path.join(dir, 'vault.db');
const baseline = path.resolve(process.argv[2] || '');
if (!process.argv[2] || baseline === path.join(root, 'vault.db')) throw new Error('Supply an existing isolated baseline copy');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const before = hash(path.join(root, 'vault.db'));
fs.mkdirSync(out, { recursive: true });
if (!process.env.AI_VAULT_VERIFY_DIR) {
  fs.copyFileSync(baseline, file);
  fs.copyFileSync(path.join(root, 'vault_secrets.json'), path.join(dir, 'vault_secrets.json'));
}
const log = [];
function emit(label, value) { const line = label + ' ' + JSON.stringify(value); console.log(line); log.push(line); fs.writeFileSync(path.join(out, process.env.AI_VAULT_VERIFY_UI_ONLY ? 'real-ui-output.txt' : 'real-model-output.txt'), log.join('\n')); }
let child, browser;
async function main() {
  emit('[REAL_DB_HASH_BEFORE]', { sha256: before, temporaryDatabase: file });
  const port = 3048;
  const base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, AI_VAULT_DB: file, AI_VAULT_DATA_DIR: dir, AI_VAULT_CACHE_DIR: path.join(dir, 'cache'), AI_VAULT_INSTANCE_ID_FILE: path.join(dir, 'instance-id'), PORT: String(port), NODE_ENV: 'test' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const serverLog = fs.createWriteStream(path.join(out, 'server-output.txt'));
  const sanitizedLog = data => serverLog.write(String(data).replace(/(\[AI Vault\] token:)\s*\S+/g, '$1 [REDACTED]'));
  child.stdout.on('data', sanitizedLog); child.stderr.on('data', sanitizedLog);
  for (let n = 0; n < 100; n++) {
    try { if ((await fetch(`${base}/api/ping`)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 300));
    if (n === 99) throw new Error('Temporary server failed to start');
  }
  const token = (await (await fetch(`${base}/api/vault-token`)).json()).token;
  async function api(url, body) {
    const response = await fetch(base + url, { method: body ? 'POST' : 'GET', headers: { 'x-vault-token': token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  }
  let config = (await api('/api/model-config')).body;
  emit('[REAL_CONFIG]', config);
  if (!process.env.AI_VAULT_VERIFY_UI_ONLY) {
  const target = config.connections.find(c => c.baseUrl.startsWith('https://')) || config.connections[0];
  if (!target) throw new Error('No saved provider to verify');
  const available = await api('/api/model-config/models', { connectionId: target.id });
  emit('[REAL_MODEL_LIST]', available);
  if (available.status !== 200) throw new Error('Real provider model listing failed');
  const names = available.body.models;
  const model = names.find(name => /gemini.*flash/.test(name) && !/thinking|image/.test(name)) || names.find(name => /mini|flash/.test(name)) || names[0];
  if (!model) throw new Error('Provider returned no models');
  if (!process.env.AI_VAULT_VERIFY_SKIP_SINGLE) {
    const test = await api('/api/model-config/test', { connectionId: target.id, model });
    emit('[REAL_MODEL_CALL]', test);
    // Free-provider limits are upstream constraints. Separate the successful
    // single test from failover verification by a bounded 60-second window.
    await new Promise(resolve => setTimeout(resolve, 60000));
  }
  const secretFile = path.join(dir, 'vault_secrets.json');
  const secrets = JSON.parse(fs.readFileSync(secretFile));
  const badId = `verify-bad-${Date.now()}`;
  const goodId = `verify-good-${Date.now()}`;
  secrets.apiKeys[badId] = secrets.apiKeys[target.id];
  secrets.apiKeys[goodId] = secrets.apiKeys[target.id];
  fs.writeFileSync(secretFile, JSON.stringify(secrets));
  config.connections = [{ ...target, id: badId, name: '真实失败模型', model: 'non-existent-model-xyz', priority: 0 }, { ...target, id: goodId, model, priority: 1 }];
  config.activeConnectionId = badId; config.autoSwitch = true; config.cooldownSeconds = 600;
  config.deletedConnectionIds = (await api('/api/model-config')).body.connections.map(c => c.id);
  emit('[REAL_POOL_SAVE]', await api('/api/model-config', config));
  const result = await api('/api/model/analyze-import', { documents: [{ path: 'validation.txt', content: 'AI Vault stores project knowledge in SQLite.' }] });
  emit('[REAL_FAILOVER_CALL]', result);
  config = (await api('/api/model-config')).body;
  emit('[REAL_FAILOVER_STATE]', config);
  const db = new Database(file, { readonly: true });
  emit('[REAL_USAGE_EVENTS]', db.prepare("SELECT id,connection_id,model,success,error_code,metadata_json,created_at FROM usage_events WHERE source IN ('/api/model/analyze-import','/api/model-config/test-model') ORDER BY id DESC LIMIT 6").all()); db.close();
  }
  // Screenshots show real response-derived states, never injected fixture data.
  const runtime = process.env.CODEX_NODE_MODULES || 'C:/Users/a2515/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules';
  const { chromium } = require(path.join(runtime, 'playwright'));
  browser = await chromium.launch({ headless: true, channel: 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
  await page.goto(base); await page.waitForTimeout(1500);
  await page.locator('[data-view="settings"]').click();
  await page.locator('#openModelConfig').click();
  await page.locator('#modelPoolCards').waitFor();
  await page.screenshot({ path: path.join(out, 'model-switched.png'), fullPage: true });
  await page.locator('#modelPoolCards .cooldown').screenshot({ path: path.join(out, 'model-cooldown.png') }).catch(error => emit('[SCREENSHOT_UNAVAILABLE]', { reason: error.message }));
  await page.locator('#modelPoolCards .available').first().screenshot({ path: path.join(out, 'model-normal.png') });
  emit('[REAL_UI]', { screenshots: ['model-normal.png', 'model-cooldown.png', 'model-switched.png'], console: 'Actual local API state' });
}
main().catch(error => { emit('[REAL_VERIFICATION_ERROR]', { message: error.message }); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  if (child) child.kill();
  emit('[REAL_DB_HASH_AFTER]', { sha256: hash(path.join(root, 'vault.db')), unchanged: before === hash(path.join(root, 'vault.db')) });
});
