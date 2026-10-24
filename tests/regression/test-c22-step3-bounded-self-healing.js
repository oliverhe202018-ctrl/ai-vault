const path = require('path');
const os = require('os');
const fs = require('fs');
const tmpDb = path.join(os.tmpdir(), `test_step3_${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDb;
process.env.PORT = '39125';

const assert = require('assert');
const serverMod = require('../../server.js');
const store = require('../../store.js');
const embedder = require('../../embedder.js');
const vectorHealth = require('../../vector-health.js');

async function runTest() {
  console.log('[TEST] Starting C22 Step 3 bounded self-healing & concurrency retry test...');

  serverMod.resetVaultIndexReadyPromise();

  // Insert project in SQLite to satisfy FK
  store.getDb().prepare("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)").run('proj-healing', 'Healing Test', new Date().toISOString());

  const data = {
    projects: [{ id: 'proj-healing', name: 'Healing Test' }],
    notes: []
  };

  await serverMod.initializeVaultIndexAsync(data);

  // Initialize embedder pipeline
  await embedder.ensurePipeline();
  assert.strictEqual(embedder.getStatus().status, 'ready');

  // ============================================================
  // Scenario 1: Embedder failure followed by recovery & idle healing
  // ============================================================
  console.log('[TEST] Scenario 1: Embedder failure followed by recovery...');
  const originalEmbed = embedder.embed;
  let simulatedEmbedderDown = true;
  embedder.embed = async (texts) => {
    if (simulatedEmbedderDown) {
      throw new Error('Simulated embedder network failure');
    }
    return originalEmbed(texts);
  };

  const note1 = {
    id: 'note-healing-1',
    title: 'Fault Tolerant Architecture Under Partial Network Partition',
    kind: '知识',
    category: 'resilience',
    projectId: 'proj-healing',
    tags: ['fault-tolerance'],
    content: 'Detailed description of message retry patterns and idempotency keys across microservices.',
    source: 'manual',
    kindTier: 'literature',
    updatedAt: new Date().toISOString()
  };

  // Save note in store and memory
  store.saveNote(note1);
  data.notes.unshift(note1);

  // Replace chunks for note1 (simulating note save first phase)
  const chunks1 = serverMod.chunkNote(note1);
  store.replaceChunks(note1.id, chunks1);

  // Background update fails because embedder is down
  let failed = false;
  try {
    await serverMod.rebuildVectorsAndAutoLinks(data, [note1.id]);
  } catch (err) {
    failed = true;
  }
  // Even if rebuildVectorsAndAutoLinks catches internally, chunks have no embedding
  const chunksInDb = store.getDb().prepare('SELECT id, embedding FROM chunks WHERE note_id=?').all(note1.id);
  assert.ok(chunksInDb.length > 0, 'Chunks should be present in database');
  const missingCountBefore = chunksInDb.filter(c => !c.embedding || c.embedding.length !== 2048).length;
  assert.strictEqual(missingCountBefore, chunksInDb.length, 'All chunks should lack embeddings while embedder is down');

  const healthBefore = vectorHealth.health();
  console.log(`[TEST] Health coverage missing before recovery: ${healthBefore.coverage?.missing}`);
  assert.ok(healthBefore.coverage?.missing > 0, 'Health should report missing vectors');

  // Recover embedder
  console.log('[TEST] Restoring embedder and triggering idle self-healing scanner...');
  simulatedEmbedderDown = false;

  const healRes = await serverMod.runIdleVectorSelfHealing(32);
  console.log(`[TEST] Idle self-healing processed: ${healRes.processed} chunks`);
  assert.ok(healRes.processed > 0, 'Idle scanner should process missing chunks');

  // Verify chunks now have valid embedding in chunks table and vec0
  const chunksAfter = store.getDb().prepare('SELECT id, embedding FROM chunks WHERE note_id=?').all(note1.id);
  for (const c of chunksAfter) {
    assert.ok(c.embedding && c.embedding.length === 2048, `Chunk ${c.id} must have 2048-byte embedding`);
    const vecRow = store.getDb().prepare('SELECT chunk_id FROM chunk_embeddings WHERE chunk_id=?').get(c.id);
    assert.ok(vecRow, `Chunk ${c.id} must exist in chunk_embeddings virtual table`);
  }

  const healthAfter = vectorHealth.health();
  console.log(`[TEST] Health coverage missing after recovery: ${healthAfter.coverage?.missing}`);
  assert.strictEqual(healthAfter.coverage?.missing, 0, 'All missing chunks should be resolved');

  // ============================================================
  // Scenario 2: Concurrent saves (simulating original "向量修复正在执行" busy lock)
  // ============================================================
  console.log('[TEST] Scenario 2: Concurrent saves with busy lock and backoff retry...');

  const note2 = {
    id: 'note-healing-2',
    title: 'Concurrent Transaction Isolation Levels and WAL Checkpoint Behavior',
    kind: '知识',
    category: 'database',
    projectId: 'proj-healing',
    tags: ['concurrency', 'sqlite'],
    content: 'Evaluation of SQLite WAL mode readers-do-not-block-writers semantics under high query concurrency.',
    source: 'manual',
    kindTier: 'literature',
    updatedAt: new Date().toISOString()
  };
  store.saveNote(note2);
  data.notes.unshift(note2);
  store.replaceChunks(note2.id, serverMod.chunkNote(note2));

  // Acquire exclusive lock manually to simulate an active long-running rebuild
  let lockReleased = false;
  let releaseLock;
  const lockPromise = new Promise(resolve => { releaseLock = resolve; });

  const busyBackgroundPromise = vectorHealth.exclusive(async () => {
    console.log('[TEST] Long-running task acquired exclusive lock...');
    await lockPromise;
    console.log('[TEST] Long-running task released exclusive lock.');
  });

  // Attempt to run rebuild for note2 while lock is held
  let lockErrorCaught = false;
  try {
    await serverMod.rebuildVectorsAndAutoLinks(data, [note2.id]);
  } catch (err) {
    lockErrorCaught = true;
    console.log(`[TEST] Caught expected busy lock error: "${err.message}"`);
    assert.ok(err.message.includes('向量修复正在执行'), 'Should throw 向量修复正在执行');
  }
  assert.strictEqual(lockErrorCaught, true, 'Busy lock error should be thrown when lock is held');

  // Schedule retry with custom small delay for test (100ms)
  console.log('[TEST] Scheduling retry with custom fast delay...');
  serverMod.scheduleVectorRetry(data, [note2.id], 1, 100);

  // Release the busy lock
  releaseLock();
  await busyBackgroundPromise;

  // Wait for retry to execute and complete
  console.log('[TEST] Waiting for retry to complete...');
  await new Promise(r => setTimeout(r, 600));

  // Verify note2's chunks have valid embeddings
  const chunks2After = store.getDb().prepare('SELECT id, embedding FROM chunks WHERE note_id=?').all(note2.id);
  assert.ok(chunks2After.length > 0, 'Note 2 chunks must exist');
  for (const c of chunks2After) {
    assert.ok(c.embedding && c.embedding.length === 2048, `Note 2 chunk ${c.id} must have 2048-byte embedding`);
    const vecRow = store.getDb().prepare('SELECT chunk_id FROM chunk_embeddings WHERE chunk_id=?').get(c.id);
    assert.ok(vecRow, `Note 2 chunk ${c.id} must exist in chunk_embeddings virtual table`);
  }

  const finalHealth = vectorHealth.health();
  console.log(`[TEST] Final health coverage missing: ${finalHealth.coverage?.missing}`);
  assert.strictEqual(finalHealth.coverage?.missing, 0, 'Total missing vectors should be 0 across all notes');

  // Clean up
  embedder.embed = originalEmbed;
  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  console.log('[TEST] PASS: C22 Step 3 bounded self-healing & concurrency retry verified successfully!');
  process.exit(0);
}

runTest().catch(err => {
  console.error('[TEST] FAILED:', err);
  process.exit(1);
});
