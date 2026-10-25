const path = require('path');
const os = require('os');
const fs = require('fs');
const assert = require('assert');

const tmpDb = path.join(os.tmpdir(), `test_c23_self_heal_${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDb;
process.env.PORT = '39131';

const serverMod = require('../../server.js');
const store = require('../../store.js');
const embedder = require('../../embedder.js');
const vectorHealth = require('../../vector-health.js');

async function testSelfHealingFailures() {
  console.log('[TEST] Starting C23 Self-Healing Repeated Failure Test...');
  serverMod.resetVaultIndexReadyPromise();

  // Create project
  store.getDb().prepare("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)").run('heal-proj', 'Heal Proj', new Date().toISOString());

  // Insert 35 un-embedded chunks across notes
  // 32 bad chunks that will fail embedding, and 3 good chunks
  console.log('[TEST] Inserting 35 chunks lacking embeddings (32 will simulate persistent failure, 3 are normal)...');
  const nowIso = new Date().toISOString();

  // Insert 1 bad note with 32 chunks
  const badNote = {
    id: 'note-bad-32',
    projectId: 'heal-proj',
    title: 'Bad Note With 32 Chunks',
    kind: '知识',
    category: 'test',
    tags: ['test'],
    content: 'Paragraph.\n\n'.repeat(32),
    kindTier: 'literature',
    updatedAt: new Date(Date.now() + 1000).toISOString() // Newer timestamp to be picked first
  };
  store.saveNote(badNote);
  const badChunks = [];
  for (let i = 0; i < 32; i++) {
    badChunks.push({
      id: `bad-chunk-${i}`,
      note_id: badNote.id,
      project_id: badNote.projectId,
      seq: i,
      heading: `Section ${i}`,
      text: `Bad chunk content ${i}`,
      tokens_json: '[]',
      bytes: 20,
      hash: `hash-bad-${i}`,
      embedding: null,
      created_at: nowIso
    });
  }
  store.replaceChunks(badNote.id, badChunks);

  // Insert 1 good note with 3 chunks
  const goodNote = {
    id: 'note-good-3',
    projectId: 'heal-proj',
    title: 'Good Note With 3 Chunks',
    kind: '知识',
    category: 'test',
    tags: ['test'],
    content: 'Good paragraph 1.\n\nGood paragraph 2.\n\nGood paragraph 3.',
    kindTier: 'literature',
    updatedAt: new Date(Date.now() - 5000).toISOString() // Older timestamp
  };
  store.saveNote(goodNote);
  const goodChunks = [];
  for (let i = 0; i < 3; i++) {
    goodChunks.push({
      id: `good-chunk-${i}`,
      note_id: goodNote.id,
      project_id: goodNote.projectId,
      seq: i,
      heading: `Good Section ${i}`,
      text: `Good chunk content ${i}`,
      tokens_json: '[]',
      bytes: 20,
      hash: `hash-good-${i}`,
      embedding: null,
      created_at: nowIso
    });
  }
  store.replaceChunks(goodNote.id, goodChunks);

  // Ensure embedder ready
  await embedder.ensurePipeline();
  const origEmbed = embedder.embed;

  // Simulate embedder throwing on bad chunks
  embedder.embed = async (texts) => {
    const text = texts[0] || '';
    if (text.includes('Bad chunk content')) {
      throw new Error('SIMULATED_CHUNK_EMBED_FAILURE');
    }
    return origEmbed(texts);
  };

  // Run idle self healing batch 1
  console.log('\n--- Run 1 of runIdleVectorSelfHealing(32) ---');
  const res1 = await serverMod.runIdleVectorSelfHealing(32);
  console.log(`[HEAL-RUN-1] Processed: ${res1.processed}`);

  const failures1 = store.getDb().prepare('SELECT count(*) as cnt FROM vector_sync_failures WHERE operation = ?').get('idle_healing').cnt;
  console.log(`[HEAL-RUN-1] Failures in vector_sync_failures: ${failures1}`);

  // Run idle self healing batch 2
  console.log('\n--- Run 2 of runIdleVectorSelfHealing(32) ---');
  const res2 = await serverMod.runIdleVectorSelfHealing(32);
  console.log(`[HEAL-RUN-2] Processed: ${res2.processed}`);

  const failures2 = store.getDb().prepare('SELECT count(*) as cnt FROM vector_sync_failures WHERE operation = ?').get('idle_healing').cnt;
  console.log(`[HEAL-RUN-2] Total failures in vector_sync_failures after Run 2: ${failures2}`);

  // Run idle self healing batch 3 (failures reach threshold 3)
  console.log('\n--- Run 3 of runIdleVectorSelfHealing(32) ---');
  const res3 = await serverMod.runIdleVectorSelfHealing(32);
  console.log(`[HEAL-RUN-3] Processed: ${res3.processed}`);
  const failures3 = store.getDb().prepare('SELECT count(*) as cnt FROM vector_sync_failures WHERE operation = ?').get('idle_healing').cnt;
  console.log(`[HEAL-RUN-3] Total failures in vector_sync_failures after Run 3: ${failures3}`);

  // Run idle self healing batch 4 (bad chunks now backed off, good chunks get executed)
  console.log('\n--- Run 4 of runIdleVectorSelfHealing(32) ---');
  const res4 = await serverMod.runIdleVectorSelfHealing(32);
  console.log(`[HEAL-RUN-4] Processed: ${res4.processed}`);

  // Check whether good chunks ever got processed
  const goodChunksDone = store.getDb().prepare('SELECT count(*) as cnt FROM chunks WHERE note_id=? AND embedding IS NOT NULL').get(goodNote.id).cnt;
  console.log(`[HEAL-RESULT] Good chunks processed: ${goodChunksDone} / 3`);
  console.log(`[HEAL-CONCLUSION] Did repeated bad chunks monopolize all 32 slots and starve good chunks? -> ${goodChunksDone === 0}`);
  assert.strictEqual(goodChunksDone, 3, 'All 3 good chunks must be processed without being starved');
  assert.strictEqual(res4.processed, 3, 'Run 4 must process exactly 3 good chunks');

  // Verify failure exposure in health list
  const healthFailures = store.listVectorSyncFailures({ unresolvedOnly: true });
  assert.ok(healthFailures.length >= 32, 'Failed chunks must be exposed in health records');
  console.log(`[HEAL-HEALTH] Unresolved failure records exposed: ${healthFailures.length}`);

  // Restore embedder
  embedder.embed = origEmbed;

  // Cleanup
  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  console.log('[TEST] Completed.');
  process.exit(0);
}

testSelfHealingFailures().catch(err => {
  console.error('[TEST] FAILED:', err);
  process.exit(1);
});
