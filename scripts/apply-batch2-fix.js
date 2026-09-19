/**
 * scripts/apply-batch1-fix.js
 * Explicit transaction fix for Batch 2 (13 notes -> ai-trader).
 */
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, '../vault.db');
const db = new Database(DB_PATH);

db.pragma('busy_timeout = 5000');

const ids = [
  "session-1787015042739-142",
  "session-1786895135539-142",
  "session-1786805796254-142",
  "session-1786700155910-142",
  "session-1786429481258-142",
  "session-1786342020494-142",
  "session-1786252827946-142",
  "session-1786154152164-142",
  "session-1786065166189-142",
  "session-1785942914808-142",
  "session-1785835355615-142",
  "session-1785743245670-142",
  "session-1785651626738-142"
];

const targetProject = 'project-1785849495736';

const runFix = db.transaction(() => {
  let notesUpdated = 0;
  const updateNoteStmt = db.prepare('UPDATE notes SET project_id = ? WHERE id = ?');
  for (const id of ids) {
    const res = updateNoteStmt.run(targetProject, id);
    notesUpdated += res.changes;
  }

  const q = 'UPDATE chunks SET project_id = ? WHERE note_id IN (' + ids.map(() => '?').join(',') + ')';
  const chunksRes = db.prepare(q).run(targetProject, ...ids);

  const insertAuditStmt = db.prepare('INSERT INTO audit_log (timestamp, token_id, token_name, action, resource_id, ip, detail) VALUES (?, ?, ?, ?, ?, ?, ?)');

  insertAuditStmt.run(
    new Date().toISOString(),
    'local-agent',
    'system-admin',
    'manual_project_fix_batch2',
    'batch2-13-notes',
    '127.0.0.1',
    JSON.stringify({
      target_project: targetProject,
      note_ids: ids,
      notes_updated: notesUpdated,
      chunks_updated: chunksRes.changes
    })
  );

  return { notesUpdated, chunksUpdated: chunksRes.changes };
});

const result = runFix();
console.log('[BATCH2_FIX_RESULT] Notes updated:', result.notesUpdated);
console.log('[BATCH2_FIX_RESULT] Chunks updated:', result.chunksUpdated);

db.close();
