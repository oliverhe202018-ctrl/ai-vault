// Verifies the production-compatible migration from legacy chunks(no project_id)
// to chunks(project_id + index + consistency triggers).
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..', '..');
const dbFile = path.join(os.tmpdir(), `ai-vault-chunks-migration-${process.pid}-${Date.now()}.db`);
let failures = 0;
function assert(condition, label) {
  if (condition) console.log(`  PASS ${label}`);
  else {
    failures += 1;
    console.error(`  FAIL ${label}`);
  }
}

const legacy = new Database(dbFile);
legacy.pragma('foreign_keys = ON');
legacy.exec(`
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );
  CREATE TABLE chunks (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL,
    heading TEXT,
    text TEXT,
    hash TEXT,
    seq INTEGER DEFAULT 0,
    embedding BLOB,
    FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
  );
  INSERT INTO projects(id,name,created_at) VALUES
    ('migration-a','Migration A','2026-01-01T00:00:00.000Z'),
    ('migration-b','Migration B','2026-01-02T00:00:00.000Z');
  INSERT INTO notes(id,project_id,title,created_at,updated_at) VALUES
    ('migration-note-a','migration-a','A','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
    ('migration-note-b','migration-b','B','2026-01-02T00:00:00.000Z','2026-01-02T00:00:00.000Z');
  INSERT INTO chunks(id,note_id,heading,text,hash,seq) VALUES
    ('migration-chunk-a','migration-note-a','A','A','ha',0),
    ('migration-chunk-b','migration-note-b','B','B','hb',0);
`);
legacy.close();

const childCode = `
  const store = require('./store');
  const db = store.getDb();
  const columns = db.prepare('PRAGMA table_info(chunks)').all().map(row => row.name);
  const indexes = db.prepare('PRAGMA index_list(chunks)').all().map(row => row.name);
  const missing = db.prepare("SELECT COUNT(*) n FROM chunks WHERE project_id IS NULL OR TRIM(project_id)=''").get().n;
  const mismatched = db.prepare('SELECT COUNT(*) n FROM chunks c JOIN notes n ON n.id=c.note_id WHERE c.project_id<>n.project_id').get().n;
  let triggerRejected = false;
  try {
    db.prepare("INSERT INTO chunks(id,note_id,project_id) VALUES('bad','migration-note-a','migration-b')").run();
  } catch (error) {
    triggerRejected = /must match/.test(String(error.message));
  }
  console.log(JSON.stringify({ columns, indexes, missing, mismatched, triggerRejected }));
  process.exit(0);
`;
const child = spawnSync(process.execPath, ['-e', childCode], {
  cwd: ROOT,
  env: { ...process.env, AI_VAULT_DB: dbFile },
  encoding: 'utf8',
  timeout: 30000
});
if (child.status !== 0) {
  console.error(child.stderr || child.stdout);
  process.exit(1);
}
const result = JSON.parse(child.stdout.trim().split(/\r?\n/).pop());
assert(result.columns.includes('project_id'), 'migration adds chunks.project_id');
assert(result.indexes.includes('idx_chunks_project'), 'migration creates idx_chunks_project');
assert(result.missing === 0, 'migration backfill leaves zero NULL/empty project_id rows');
assert(result.mismatched === 0, 'migration backfill leaves zero note/chunk project mismatches');
assert(result.triggerRejected, 'migration trigger rejects mismatched future chunk writes');

if (failures) {
  console.error(`FAIL ${failures} chunks migration assertions`);
  process.exit(1);
}
console.log('PASS chunks.project_id compatibility migration');
