const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

function rollbackEvoxFeedback(dataDir = null) {
  const resolvedDir = dataDir || process.env.AI_VAULT_DATA_DIR || process.cwd();
  const dbPath = path.join(resolvedDir, 'vault.db');

  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found at: ${dbPath}`);
  }

  const db = new Database(dbPath);
  const versionStr = db.prepare('SELECT sqlite_version() as v').get().v;
  console.log(`[Rollback] Connecting to database: ${dbPath} (SQLite engine: ${versionStr})`);

  const cols = db.prepare("PRAGMA table_info('notes')").all().map(c => c.name);
  const targetCols = ['helpful_count', 'unhelpful_count', 'last_feedback_at'];
  const toDrop = targetCols.filter(c => cols.includes(c));

  if (toDrop.length === 0) {
    console.log('[Rollback] No EvoX feedback columns found. Nothing to roll back.');
    db.close();
    return { rolledBack: false, dropped: [] };
  }

  const [major, minor] = versionStr.split('.').map(Number);
  const supportsNativeDrop = major > 3 || (major === 3 && minor >= 35);

  if (supportsNativeDrop) {
    console.log(`[Rollback] Using native ALTER TABLE DROP COLUMN (SQLite >= 3.35.0) for: ${toDrop.join(', ')}`);
    for (const col of toDrop) {
      db.prepare(`ALTER TABLE notes DROP COLUMN ${col}`).run();
      console.log(`[Rollback] Dropped column: ${col}`);
    }
  } else {
    console.log(`[Rollback] SQLite < 3.35.0 detected. Falling back to table rebuild migration.`);
    const remainingCols = cols.filter(c => !targetCols.includes(c));
    db.exec(`
      BEGIN TRANSACTION;
      CREATE TABLE notes_backup AS SELECT ${remainingCols.join(', ')} FROM notes;
      DROP TABLE notes;
      ALTER TABLE notes_backup RENAME TO notes;
      COMMIT;
    `);
    console.log('[Rollback] Completed table rebuild without target columns.');
  }

  try {
    db.prepare("INSERT INTO audit_log (timestamp, token_name, action, detail) VALUES (?, ?, ?, ?)").run(
      new Date().toISOString(),
      'system_rollback',
      'rollback_evox_feedback',
      JSON.stringify({ droppedColumns: toDrop, engineVersion: versionStr, method: supportsNativeDrop ? 'native_drop' : 'table_rebuild' })
    );
  } catch (err) {
    console.warn('[Rollback] audit_log write warning:', err.message);
  }

  db.close();
  console.log('[Rollback] Successfully rolled back EvoX feedback columns.');
  return { rolledBack: true, dropped: toDrop };
}

if (require.main === module) {
  try {
    rollbackEvoxFeedback();
  } catch (err) {
    console.error('[Rollback Error]', err);
    process.exit(1);
  }
}

module.exports = { rollbackEvoxFeedback };
