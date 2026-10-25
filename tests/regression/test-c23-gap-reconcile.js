const path = require('path');
const os = require('os');
const fs = require('fs');
const assert = require('assert');

const tmpDb = path.join(os.tmpdir(), `test_c23_gap_reconcile_${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDb;
process.env.PORT = '39130';

const serverMod = require('../../server.js');

async function testReconcileGaps() {
  console.log('[TEST] Starting C23 Reconcile Gap Analysis...');
  serverMod.resetVaultIndexReadyPromise();

  // Test 1: Time-driven expiration
  console.log('\n--- Test 1: Time-driven expiration ---');
  const t0 = new Date('2026-10-25T10:00:00.000Z');
  const tExpire = new Date('2026-10-25T10:05:00.000Z');
  const tAfter = new Date('2026-10-25T10:10:00.000Z');

  const expNote = {
    id: 'note-time-exp-1',
    projectId: 'test-proj',
    title: 'Temporary Flash Sale Campaign Protocol',
    kind: '知识',
    category: 'promo',
    tags: ['campaign', 'flash'],
    content: 'Temporary token configuration for flash sale event protocol.',
    valid_until: tExpire.toISOString(),
    validUntil: tExpire.toISOString(),
    updatedAt: t0.toISOString()
  };

  const data = {
    projects: [{ id: 'test-proj', name: 'Test Proj' }],
    notes: [expNote]
  };

  // Prebuild index at t0
  await serverMod.initializeVaultIndexAsync(data, { nowIso: t0.toISOString() });
  
  // Search at t0 (before expiration)
  const resBefore = await serverMod.hybridRetrieve(data, 'flash sale campaign protocol', 'test-proj', 3, 'hybrid', { nowIso: t0.toISOString() });
  console.log(`[GAP-TEST-1] Search before expiration (t0): found=${resBefore.found}, candidateCount=${resBefore.candidates.length}`);
  assert.strictEqual(resBefore.found, true, 'Note must be found before expiration');

  // Search at tAfter (after expiration), running reconcile via retrieveOpts
  const resAfter = await serverMod.hybridRetrieve(data, 'flash sale campaign protocol', 'test-proj', 3, 'hybrid', { nowIso: tAfter.toISOString() });
  console.log(`[GAP-TEST-1] Search after expiration (tAfter): found=${resAfter.found}, candidateCount=${resAfter.candidates.length}`);
  
  const expFoundAfter = resAfter.candidates && resAfter.candidates.some(c => c.id === 'note-time-exp-1');
  console.log(`[GAP-TEST-1] Result: Is expired note still returned by retrieval? -> ${expFoundAfter}`);
  assert.strictEqual(expFoundAfter, false, 'Expired note must not be returned after expiration');

  // Test 2: Edit where length and updatedAt are unchanged
  console.log('\n--- Test 2: Edit with same length and same updatedAt ---');
  const editNote = {
    id: 'note-same-len-1',
    projectId: 'test-proj',
    title: 'Architecture Review for Redis Cache',
    kind: '知识',
    category: 'database',
    tags: ['redis', 'cache'],
    content: 'Primary cache backend is Redis Cluster with Sentinel.', // 53 chars
    updatedAt: t0.toISOString()
  };
  data.notes.push(editNote);

  // Reconcile to pick up editNote
  let resEdit1 = await serverMod.hybridRetrieve(data, 'Sentinel', 'test-proj', 3, 'hybrid', { nowIso: t0.toISOString() });
  console.log(`[GAP-TEST-2] Initial search for "Sentinel": found=${resEdit1.found}`);
  assert.strictEqual(resEdit1.found, true, 'editNote must be found initially');

  // Modify content: same length (53 chars), same updatedAt, replace Sentinel with Memcached
  editNote.content = 'Primary cache backend is Redis Cluster with Memcached'; // 53 chars
  
  let resOldWord = await serverMod.hybridRetrieve(data, 'Sentinel', 'test-proj', 3, 'hybrid', { nowIso: t0.toISOString() });
  let resNewWord = await serverMod.hybridRetrieve(data, 'Memcached', 'test-proj', 3, 'hybrid', { nowIso: t0.toISOString() });

  const oldWordFound = resOldWord.candidates && resOldWord.candidates.some(c => c.id === 'note-same-len-1');
  const newWordFound = resNewWord.candidates && resNewWord.candidates.some(c => c.id === 'note-same-len-1');
  console.log(`[GAP-TEST-2] Search after edit (same length 53 chars & unchanged updatedAt):`);
  console.log(`  - Old word "Sentinel" still found: ${oldWordFound}`);
  console.log(`  - New word "Memcached" found: ${newWordFound}`);
  console.log(`[GAP-TEST-2] Conclusion: Edit with same length and same updatedAt is LEAKED/MISSED by reconcile: ${!newWordFound && oldWordFound}`);
  assert.strictEqual(oldWordFound, false, 'Old content must not be returned after edit');
  assert.strictEqual(newWordFound, true, 'New content must be returned after edit');

  // Test 3: Store write notification path
  console.log('\n--- Test 3: Store write notification path ---');
  const store = require('../../store.js');
  const storeNote = {
    id: 'note-store-notify-1',
    projectId: 'test-proj',
    title: 'Store Notification Hook Note',
    kind: '知识',
    category: 'database',
    tags: ['store', 'notify'],
    content: 'Testing store write observer notification into incremental index.',
    updatedAt: new Date().toISOString()
  };
  data.notes.push(storeNote);
  store.getDb().prepare("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)").run('test-proj', 'Test Proj', new Date().toISOString());
  store.saveNote(storeNote);
  const resStore = await serverMod.hybridRetrieve(data, 'observer notification incremental', 'test-proj', 3, 'hybrid');
  const storeNoteFound = resStore.candidates && resStore.candidates.some(c => c.id === 'note-store-notify-1');
  console.log(`[REGRESSION-TEST-3] Store-notified note found in index: ${storeNoteFound}`);
  assert.strictEqual(storeNoteFound, true, 'Store write must notify index');

  // Cleanup
  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  console.log('\n[GAP-TEST] All gap tests completed successfully.');
  process.exit(0);
}

testReconcileGaps().catch(err => {
  console.error('[GAP-TEST] FAILED:', err);
  process.exit(1);
});
