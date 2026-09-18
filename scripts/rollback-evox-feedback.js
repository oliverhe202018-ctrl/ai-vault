/**
 * scripts/rollback-evox-feedback.js
 * 回滚 EvoX 经验复用效果追踪字段 (helpful_count, unhelpful_count, last_feedback_at)
 * 仅在需要彻底移除相关字段时执行
 */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const dataDir = process.env.AI_VAULT_DATA_DIR || path.join(__dirname, '..');
const dbPath = path.join(dataDir, 'vault.db');

if (!fs.existsSync(dbPath)) {
  console.log('[Rollback] Database not found at:', dbPath);
  process.exit(0);
}

const db = new Database(dbPath);

try {
  const tableInfo = db.prepare('PRAGMA table_info(notes)').all();
  const existingCols = tableInfo.map(c => c.name);
  const targetCols = ['helpful_count', 'unhelpful_count', 'last_feedback_at'];
  const toDrop = targetCols.filter(c => existingCols.includes(c));

  if (toDrop.length === 0) {
    console.log('[Rollback] No EvoX feedback columns found to drop.');
    process.exit(0);
  }

  console.log('[Rollback] Dropping columns from notes table:', toDrop);
  for (const col of toDrop) {
    db.prepare(`ALTER TABLE notes DROP COLUMN ${col}`).run();
    console.log(`[Rollback] Dropped column: ${col}`);
  }

  try {
    db.prepare('INSERT INTO audit_log (timestamp, token_name, action, detail) VALUES (?, ?, ?, ?)').run(
      new Date().toISOString(),
      'system_rollback',
      'rollback_evox_feedback',
      JSON.stringify({ droppedColumns: toDrop })
    );
  } catch (err) {
    console.warn('[Rollback] audit_log write error:', err.message);
  }

  console.log('[Rollback] Successfully rolled back EvoX feedback columns.');
} catch (err) {
  console.error('[Rollback] Error during rollback:', err);
  process.exit(1);
} finally {
  db.close();
}
