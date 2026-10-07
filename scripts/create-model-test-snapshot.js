// Extract the real configuration from an isolated baseline into a minimal
// isolated test database; do not load historical notes for model-button tests.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.resolve(__dirname, '..');
const source = path.resolve(process.argv[2] || '');
const dir = path.resolve(process.argv[3] || '');
if (!process.argv[2] || !process.argv[3] || source === path.join(root, 'vault.db')) throw new Error('Supply isolated baseline and a new output directory');
const target = path.join(dir, 'vault.db');
if (fs.existsSync(target)) throw new Error('Target database already exists; use a new output directory');
fs.mkdirSync(dir, { recursive: true });
process.env.AI_VAULT_DB = target;
process.env.AI_VAULT_DATA_DIR = dir;
process.env.AI_VAULT_INSTANCE_ID_FILE = path.join(dir, 'instance-id');
const input = new Database(source, { readonly: true });
const row = input.prepare('SELECT * FROM model_settings WHERE id=1').get(); input.close();
if (!row) throw new Error('Baseline has no real model settings');
fs.copyFileSync(path.join(root, 'vault_secrets.json'), path.join(dir, 'vault_secrets.json'));
const store = require('../store');
store.getDb().transaction(() => {
  store.getDb().prepare('INSERT INTO model_settings(id,active_connection_id,connections_json,updated_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET active_connection_id=excluded.active_connection_id,connections_json=excluded.connections_json,updated_at=excluded.updated_at').run(row.active_connection_id, row.connections_json, row.updated_at);
  store.writeAudit({ action: 'model_test_config_snapshot', detail: JSON.stringify({ source, table: 'model_settings', changes: 1 }) });
})();
store.getDb().close();
console.log('[REAL_CONFIG_SNAPSHOT]', JSON.stringify({ source, target, activeConnectionId: row.active_connection_id, connections: JSON.parse(row.connections_json).length }));
