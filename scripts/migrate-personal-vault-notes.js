/**
 * scripts/migrate-personal-vault-notes.js
 * Supports: --confirm, --rollback <batch_id>
 */

const store = require("../store");
const crypto = require("crypto");

const db = store.getDb();

db.exec(`
  CREATE TABLE IF NOT EXISTS migration_audit_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    from_project_id TEXT NOT NULL,
    to_project_id TEXT NOT NULL,
    previous_updated_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_migration_batch_id ON migration_audit_snapshots(batch_id);
`);

const args = process.argv.slice(2);
const isConfirm = args.includes("--confirm");
const rollbackIdx = args.indexOf("--rollback");
const rollbackBatchId = rollbackIdx !== -1 ? args[rollbackIdx + 1] : null;

if (rollbackBatchId) {
  console.log("\n=== [ROLLBACK MODE] Rolling back batch: " + rollbackBatchId + " ===\n");
  const snapshots = db.prepare("SELECT * FROM migration_audit_snapshots WHERE batch_id = ?").all(rollbackBatchId);
  if (snapshots.length === 0) {
    console.error("[ERROR] No snapshots found for batch ID: " + rollbackBatchId);
    process.exit(1);
  }

  const tx = db.transaction(() => {
    for (const snap of snapshots) {
      db.prepare("UPDATE notes SET project_id = ?, updated_at = ? WHERE id = ?").run(snap.from_project_id, snap.previous_updated_at || new Date().toISOString(), snap.note_id);
      db.prepare("UPDATE chunks SET project_id = ? WHERE note_id = ?").run(snap.from_project_id, snap.note_id);
      store.writeAudit({
        actor: "user_migration_rollback",
        action: "note_project_migration_rollback",
        target: snap.note_id,
        detail: "Rolled back note " + snap.note_id + " from " + snap.to_project_id + " back to " + snap.from_project_id + " (batch: " + rollbackBatchId + ")"
      });
      console.log("[ROLLED BACK] Note " + snap.note_id + " -> " + snap.from_project_id);
    }
  });
  tx.immediate();
  console.log("\nBatch " + rollbackBatchId + " successfully rolled back (" + snapshots.length + " notes reverted).\n");
  process.exit(0);
}

const MIGRATION_CANDIDATES = [
  {
    "id": "note-1786370797006",
    "targetProjectId": "project-1785849495736",
    "targetProjectName": "ai-trader"
  },
  {
    "id": "note-1786714569636-8254fbe9",
    "targetProjectId": "project-1785849495736",
    "targetProjectName": "ai-trader"
  },
  {
    "id": "note-1786714569636-e32cf319",
    "targetProjectId": "project-1785849495736",
    "targetProjectName": "ai-trader"
  },
  {
    "id": "note-1786952101990",
    "targetProjectId": "project-1785849495736",
    "targetProjectName": "ai-trader"
  },
  {
    "id": "note-1786952103240",
    "targetProjectId": "project-1785849495736",
    "targetProjectName": "ai-trader"
  }
];

console.log("\n=== Migration Tool Mode: " + (isConfirm ? "[REAL EXECUTE]" : "[DRY-RUN PREVIEW]") + " ===\n");

const batchId = "batch-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex");
let pendingCount = 0;

for (const item of MIGRATION_CANDIDATES) {
  const note = db.prepare("SELECT id, project_id, title, kind, updated_at FROM notes WHERE id=?").get(item.id);
  if (!note) {
    console.warn("[SKIP] Note not found: " + item.id);
    continue;
  }
  if (note.project_id === item.targetProjectId) {
    console.log("[ALREADY IN TARGET] Note " + item.id + " is already in " + item.targetProjectName);
    continue;
  }

  console.log("[TO_MIGRATE] " + note.id + " | \"" + note.title + "\" (" + note.project_id + " -> " + item.targetProjectName + " [" + item.targetProjectId + "])");
  pendingCount++;

  if (isConfirm) {
    const tx = db.transaction(() => {
      db.prepare("INSERT INTO migration_audit_snapshots (batch_id, note_id, from_project_id, to_project_id, previous_updated_at) VALUES (?, ?, ?, ?, ?)").run(
        batchId,
        note.id,
        note.project_id,
        item.targetProjectId,
        note.updated_at
      );
      db.prepare("UPDATE notes SET project_id=?, updated_at=datetime('now') WHERE id=?").run(item.targetProjectId, item.id);
      db.prepare("UPDATE chunks SET project_id=? WHERE note_id=?").run(item.targetProjectId, item.id);
      const chunksCount = db.prepare("SELECT COUNT(*) as count FROM chunks WHERE note_id=?").get(item.id).count;
      store.writeAudit({
        actor: "user_confirmed_migration",
        action: "note_project_migration",
        target: item.id,
        detail: "Migrated note " + item.id + " (\"" + note.title + "\") from " + note.project_id + " to " + item.targetProjectId + " (" + item.targetProjectName + "). Synced " + chunksCount + " chunks. Batch ID: " + batchId
      });
    });
    tx.immediate();
    console.log("  => Successfully migrated with snapshot & audit");
  }
}

if (!isConfirm) {
  console.log("\n[DRY-RUN] " + pendingCount + " notes ready to migrate.\nTo execute: node scripts/migrate-personal-vault-notes.js --confirm\n");
} else {
  console.log("\n[SUCCESS] Successfully migrated " + pendingCount + " notes! Batch ID: " + batchId + "\nTo rollback this batch if needed: node scripts/migrate-personal-vault-notes.js --rollback " + batchId + "\n");
}
