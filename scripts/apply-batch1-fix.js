/**
 * scripts/apply-batch1-fix.js
 * Explicit transaction fix for Batch 1 (15 notes -> city-lord).
 */
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, '../vault.db');
const db = new Database(DB_PATH);

db.pragma('busy_timeout = 5000');

const ids = [
  'session-1787015269765-168',
  'session-1786895325242-168',
  'session-1786806002862-168',
  'note-1786714983002-b79021c3',
  'note-1786714982997-50351a12',
  'session-1786700410087-168',
  'session-1786429641618-168',
  'session-1786342186597-168',
  'session-1786253010121-168',
  'session-1786154249239-168',
  'session-1786065365262-168',
  'session-1785943274777-168',
  'session-1785835881327-168',
  'session-1785743535331-168',
  'session-1785651935299-168'
];

const targetProject = 'workspace-3a79b2006565';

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
    'manual_project_fix_batch1',
    'batch1-15-notes',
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
console.log('[BATCH1_FIX_RESULT] Notes updated:', result.notesUpdated);
console.log('[BATCH1_FIX_RESULT] Chunks updated:', result.chunksUpdated);

db.close();
