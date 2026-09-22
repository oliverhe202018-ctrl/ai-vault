const Database = require('better-sqlite3');
const path = require('path');

const dbPath = path.join(__dirname, '..', 'vault.db');
const db = new Database(dbPath);

console.log('[REAL_ALGO_CALL] Running migration on projects table...');

const existingCols = db.prepare('PRAGMA table_info(projects)').all().map(c => c.name);
console.log('[REAL_ALGO_CALL] Existing columns before migration:', existingCols);

const colsToAdd = [
  { name: 'code_index_status', sql: "ALTER TABLE projects ADD COLUMN code_index_status TEXT DEFAULT 'pending'" },
  { name: 'code_index_last_synced_at', sql: "ALTER TABLE projects ADD COLUMN code_index_last_synced_at TEXT" },
  { name: 'code_index_node_count', sql: "ALTER TABLE projects ADD COLUMN code_index_node_count INTEGER DEFAULT 0" },
  { name: 'code_index_edge_count', sql: "ALTER TABLE projects ADD COLUMN code_index_edge_count INTEGER DEFAULT 0" }
];

for (const col of colsToAdd) {
  if (!existingCols.includes(col.name)) {
    db.exec(col.sql);
    console.log(`[REAL_ALGO_CALL] Added column: ${col.name}`);
  } else {
    console.log(`[REAL_ALGO_CALL] Column already exists: ${col.name}`);
  }
}

const afterCols = db.prepare('PRAGMA table_info(projects)').all().map(c => ({ name: c.name, type: c.type, dflt_value: c.dflt_value }));
console.log('[REAL_ALGO_CALL] Columns after migration:');
console.log(JSON.stringify(afterCols, null, 2));

db.close();
