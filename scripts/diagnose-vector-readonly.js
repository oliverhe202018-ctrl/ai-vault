// Read-only inspection: never require store.js (its initialization migrates).
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const sqliteVec = require('sqlite-vec');
async function main() {
  const source = path.resolve(process.argv[2] || 'vault.db');
  const destination = process.argv[3];
  if(destination && (path.resolve(destination)===source || fs.existsSync(path.resolve(destination)))) {
    throw new Error('Snapshot destination must be a new file distinct from the source database');
  }
  const db = new Database(source, { readonly: true, fileMustExist: true });
  sqliteVec.load(db);
  db.pragma('query_only = ON');
  const emit = (label, value) => console.log('[REAL_DB_READ]', label, JSON.stringify(value));
  emit('runtime', { node: process.version, abi: process.versions.modules, betterSqlite3: require('better-sqlite3/package.json').version, vec: db.prepare('SELECT vec_version() version').get() });
  emit('schema', db.prepare("SELECT name,sql FROM sqlite_master WHERE name LIKE 'chunk_embeddings%' OR name='vector_sync_failures'").all());
  for (const table of ['notes','chunks','chunk_embeddings_rowids','chunk_embeddings_chunks','chunk_embeddings_vector_chunks00','chunk_embeddings_info','vector_sync_failures']) {
    try { emit(table, db.prepare(`SELECT COUNT(*) count FROM ${table}`).get()); } catch(e) { emit(table, { error:e.message }); }
  }
  emit('empty_note_ids',db.prepare("SELECT COUNT(*) count FROM notes WHERE id IS NULL OR trim(id)=''").get());
  // Rowids shadow table avoids fetching every 512-dimensional vector.
  emit('coverage',db.prepare(`SELECT COUNT(*) chunks,
    SUM(c.embedding IS NOT NULL) blobs,
    SUM(v.id IS NOT NULL) vectors,
    SUM(v.id IS NULL) missing,
    SUM(v.id IS NULL AND n.id IS NULL) missing_orphan,
    SUM(v.id IS NULL AND trim(COALESCE(c.note_id,''))='') missing_empty_id,
    SUM(v.id IS NULL AND n.valid_until IS NOT NULL AND n.valid_until<=?) missing_expired,
    SUM(v.id IS NULL AND n.id IS NOT NULL AND trim(n.id)<>'' AND (n.valid_until IS NULL OR n.valid_until>?)) missing_active
    FROM chunks c LEFT JOIN chunk_embeddings_rowids v ON v.id=c.id LEFT JOIN notes n ON n.id=c.note_id`).get(new Date().toISOString(),new Date().toISOString()));
  emit('failures', db.prepare('SELECT * FROM vector_sync_failures ORDER BY id DESC LIMIT 10').all());
  emit('memory', {free:os.freemem(),total:os.totalmem()});
  if(destination) { await db.backup(path.resolve(destination)); emit('backup',{ destination:path.resolve(destination) }); }
  db.close();
}
main().catch(e=>{console.error(e.stack);process.exitCode=1;});
