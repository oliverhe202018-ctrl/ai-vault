#!/usr/bin/env node

/**
 * Standalone Resumable Vector Backfill Tool
 * Supports:
 *  - Memory-capped execution (--max-old-space-size=512)
 *  - Resumability & Idempotency
 *  - Row-level rollback tracking via log file
 *  - sqlite-vec extension integration
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { pipeline, env } = require('@xenova/transformers');

const DB_PATH = process.env.AI_VAULT_DB || path.resolve(process.env.AI_VAULT_DATA_DIR || '.', 'vault.db');
const CACHE_DIR = process.env.AI_VAULT_CACHE_DIR || path.resolve('.cache/transformers');
const TRACKING_FILE = process.env.AI_VAULT_BACKFILL_LOG || path.resolve('artifacts/backfill-inserted-ids.json');

env.cacheDir = CACHE_DIR;
env.localModelPath = CACHE_DIR;

const isRollback = process.argv.includes('--rollback');
const dryRun = process.argv.includes('--dry-run');
const batchSize = 25;

async function run() {
  console.log(`[BACKFILL] Connecting to database: ${DB_PATH}`);
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');

  // Try to load sqlite-vec
  let hasVec = false;
  try {
    const sqliteVec = require('sqlite-vec');
    sqliteVec.load(db);
    hasVec = true;
    console.log('[BACKFILL] Loaded sqlite-vec extension successfully.');
  } catch (e) {
    console.warn('[BACKFILL] sqlite-vec extension not loaded (falling back to chunks.embedding only):', e.message);
  }

  // --- ROLLBACK MODE ---
  if (isRollback) {
    console.log(`[ROLLBACK] Starting row-level rollback using log: ${TRACKING_FILE}`);
    if (!fs.existsSync(TRACKING_FILE)) {
      console.log('[ROLLBACK] No tracking log found. Nothing to rollback.');
      db.close();
      return;
    }
    const insertedIds = JSON.parse(fs.readFileSync(TRACKING_FILE, 'utf8'));
    console.log(`[ROLLBACK] Found ${insertedIds.length} inserted chunk IDs to roll back.`);

    const deleteVec = hasVec ? db.prepare('DELETE FROM chunk_embeddings WHERE chunk_id = ?') : null;
    const clearBlob = db.prepare('UPDATE chunks SET embedding = NULL WHERE id = ?');

    const rollbackTx = db.transaction((ids) => {
      let count = 0;
      for (const id of ids) {
        if (deleteVec) deleteVec.run(id);
        clearBlob.run(id);
        count++;
      }
      return count;
    });

    const rolledBack = rollbackTx(insertedIds);
    console.log(`[ROLLBACK] Successfully rolled back ${rolledBack} chunk vectors.`);
    fs.unlinkSync(TRACKING_FILE);
    db.close();
    return;
  }

  // --- BACKFILL MODE ---
  const now = new Date().toISOString();
  // Filter out expired notes as per commit 64a0012
  const pendingStmt = db.prepare(`
    SELECT c.id, c.heading, c.text, c.embedding
    FROM chunks c
    JOIN notes n ON n.id = c.note_id
    LEFT JOIN chunk_embeddings_rowids v ON v.id = c.id
    WHERE (v.id IS NULL OR c.embedding IS NULL OR length(c.embedding) != 2048)
      AND (n.valid_until IS NULL OR n.valid_until = '' OR n.valid_until > ?)
    ORDER BY c.rowid ASC
  `);

  const pendingRows = pendingStmt.all(now);
  console.log(`[BACKFILL] Found ${pendingRows.length} active chunks requiring embedding backfill.`);

  if (pendingRows.length === 0) {
    console.log('[BACKFILL] Database is already 100% backfilled. Nothing to do.');
    db.close();
    return;
  }

  if (dryRun) {
    console.log('[BACKFILL] Dry run completed. Sample pending chunks:', pendingRows.slice(0, 5).map(r => r.id));
    db.close();
    return;
  }

  console.log('[BACKFILL] Initializing Xenova/bge-small-zh-v1.5 model...');
  const extractor = await pipeline('feature-extraction', 'Xenova/bge-small-zh-v1.5', { quantized: true });

  const existingTracked = fs.existsSync(TRACKING_FILE) ? JSON.parse(fs.readFileSync(TRACKING_FILE, 'utf8')) : [];
  const insertedSet = new Set(existingTracked);

  const saveBlobStmt = db.prepare('UPDATE chunks SET embedding = ? WHERE id = ?');
  const insertVecStmt = hasVec ? db.prepare('INSERT OR REPLACE INTO chunk_embeddings(chunk_id, embedding) VALUES (?, ?)') : null;

  let totalProcessed = 0;
  const startTime = Date.now();

  for (let i = 0; i < pendingRows.length; i += batchSize) {
    const batch = pendingRows.slice(i, i + batchSize);
    const writeBatch = [];

    for (const chunk of batch) {
      const textToEmbed = `${chunk.heading || ''}\n${chunk.text || ''}`.trim().slice(0, 8000);
      const out = await extractor(textToEmbed, { pooling: 'mean', normalize: true });
      const floatArray = new Float32Array(out.data);
      const buffer = Buffer.from(floatArray.buffer, floatArray.byteOffset, floatArray.byteLength);
      writeBatch.push({ id: chunk.id, buffer });
    }

    // Atomic transaction for the batch
    db.transaction((items) => {
      for (const item of items) {
        saveBlobStmt.run(item.buffer, item.id);
        if (insertVecStmt) insertVecStmt.run(item.id, item.buffer);
        insertedSet.add(item.id);
      }
    })(writeBatch);

    totalProcessed += batch.length;
    // Persist tracked IDs checkpoint every 250 items
    if (totalProcessed % 250 === 0 || totalProcessed === pendingRows.length) {
      fs.writeFileSync(TRACKING_FILE, JSON.stringify([...insertedSet]));
      const rate = (totalProcessed / ((Date.now() - startTime) / 1000)).toFixed(1);
      console.log(`[BACKFILL PROGRESS] ${totalProcessed} / ${pendingRows.length} (${((totalProcessed/pendingRows.length)*100).toFixed(1)}%) - ${rate} chunks/sec`);
    }

    // Micro-sleep to yield event loop and allow GC
    await new Promise(r => setTimeout(r, 10));
  }

  fs.writeFileSync(TRACKING_FILE, JSON.stringify([...insertedSet]));
  console.log(`[BACKFILL] Successfully processed ${totalProcessed} chunks in ${((Date.now() - startTime) / 1000).toFixed(1)}s.`);

  // Final check
  const remainingAfter = pendingStmt.all(new Date().toISOString()).length;
  console.log(`[BACKFILL] Remaining unindexed active chunks: ${remainingAfter}`);

  db.close();
}

run().catch(e => {
  console.error('[BACKFILL ERROR]', e);
  process.exit(1);
});
