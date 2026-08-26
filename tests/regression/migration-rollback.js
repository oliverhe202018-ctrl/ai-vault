const assert = require("assert");
const Database = require("better-sqlite3");
const db = new Database("./vault.db", { timeout: 10000 });

async function runTest() {
  console.log("=== Running Migration & Rollback Regression Test ===");

  db.exec("CREATE TABLE IF NOT EXISTS migration_audit_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, note_id TEXT NOT NULL, from_project_id TEXT NOT NULL, to_project_id TEXT NOT NULL, previous_updated_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));");

  const testNoteId = "note-test-migration-" + Date.now();
  const testChunkId = "chunk-test-" + Date.now();
  const initialProjectId = "personal-vault";
  const targetProjectId = "project-1785849495736";

  db.prepare("INSERT INTO notes (id, project_id, title, kind, source, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))")
    .run(testNoteId, initialProjectId, "Test Migration Note", "决策", "test", "Sample content for migration test");

  db.prepare("INSERT INTO chunks (id, note_id, project_id, text, seq) VALUES (?, ?, ?, ?, ?)")
    .run(testChunkId, testNoteId, initialProjectId, "Sample chunk text", 0);

  console.log("✓ Created test note and chunk in personal-vault");

  const batchId = "batch-test-" + Date.now();
  const noteBefore = db.prepare("SELECT * FROM notes WHERE id=?").get(testNoteId);

  const tx = db.transaction(() => {
    db.prepare("INSERT INTO migration_audit_snapshots (batch_id, note_id, from_project_id, to_project_id, previous_updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(batchId, testNoteId, noteBefore.project_id, targetProjectId, noteBefore.updated_at);
    db.prepare("UPDATE notes SET project_id=?, updated_at=datetime('now') WHERE id=?").run(targetProjectId, testNoteId);
    db.prepare("UPDATE chunks SET project_id=? WHERE note_id=?").run(targetProjectId, testNoteId);
  });
  tx.immediate();

  const noteAfterMigration = db.prepare("SELECT project_id FROM notes WHERE id=?").get(testNoteId);
  const chunkAfterMigration = db.prepare("SELECT project_id FROM chunks WHERE id=?").get(testChunkId);
  assert.strictEqual(noteAfterMigration.project_id, targetProjectId, "Note should be migrated to target project");
  assert.strictEqual(chunkAfterMigration.project_id, targetProjectId, "Chunk should be synchronized to target project");
  console.log("✓ Migration executed and chunks synchronized");

  const snapshots = db.prepare("SELECT * FROM migration_audit_snapshots WHERE batch_id=?").all(batchId);
  assert.strictEqual(snapshots.length, 1, "Snapshot should exist for batch");

  const rollbackTx = db.transaction(() => {
    for (const snap of snapshots) {
      db.prepare("UPDATE notes SET project_id=?, updated_at=? WHERE id=?").run(snap.from_project_id, snap.previous_updated_at, snap.note_id);
      db.prepare("UPDATE chunks SET project_id=? WHERE note_id=?").run(snap.from_project_id, snap.note_id);
    }
  });
  rollbackTx.immediate();

  const noteAfterRollback = db.prepare("SELECT project_id FROM notes WHERE id=?").get(testNoteId);
  const chunkAfterRollback = db.prepare("SELECT project_id FROM chunks WHERE id=?").get(testChunkId);
  assert.strictEqual(noteAfterRollback.project_id, initialProjectId, "Note should be restored to personal-vault");
  assert.strictEqual(chunkAfterRollback.project_id, initialProjectId, "Chunk should be restored to personal-vault");
  console.log("✓ Rollback successfully restored note and chunk project_id to original state");

  db.prepare("DELETE FROM chunks WHERE id=?").run(testChunkId);
  db.prepare("DELETE FROM notes WHERE id=?").run(testNoteId);
  db.prepare("DELETE FROM migration_audit_snapshots WHERE batch_id=?").run(batchId);
  console.log("✓ Cleaned up test artifacts");

  console.log("All Migration & Rollback Regression Tests Passed!");
  process.exit(0);
}

runTest().catch(err => { console.error(err); process.exit(1); });