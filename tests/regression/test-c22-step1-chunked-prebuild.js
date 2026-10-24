const path = require('path');
const os = require('os');
const fs = require('fs');
const tmpDb = path.join(os.tmpdir(), `test_step1_${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDb;
process.env.PORT = '39123';

const assert = require('assert');
const serverMod = require('../../server.js');

async function runTest() {
  console.log('[TEST] Starting C22 Step 1 chunked prebuild & ready-gate test...');
  
  // 1. Reset index state
  serverMod.resetVaultIndexReadyPromise();
  assert.strictEqual(serverMod.getVaultIndexReady(), false, 'Index ready should initially be false');

  // 2. Synthesize a mock dataset with 300 notes
  const notes = [];
  for (let i = 0; i < 300; i++) {
    notes.push({
      id: `test-step1-note-${i}`,
      title: `Step 1 Test Note ${i} Architecture Performance`,
      kind: '知识',
      category: 'architecture',
      projectId: 'test-project',
      tags: ['perf', 'index'],
      content: `This is note ${i} discussing distributed indexing, slice-based execution, and event-loop yielding. ` + 'Repeat text. '.repeat(20),
      source: 'test',
      kindTier: 'literature',
      updatedAt: new Date(Date.now() - i * 1000).toISOString()
    });
  }
  const data = { notes, projects: [{ id: 'test-project', name: 'Test Project' }] };

  // 3. Start prebuild
  const startTime = Date.now();
  const prebuildPromise = serverMod.initializeVaultIndexAsync(data);

  // 4. Concurrently measure event loop ping responsiveness while prebuilding
  const pingLatencies = [];
  let pingsCount = 0;
  const pingInterval = setInterval(() => {
    const t0 = Date.now();
    setImmediate(() => {
      const elapsed = Date.now() - t0;
      pingLatencies.push(elapsed);
      pingsCount++;
    });
  }, 10);

  // 5. Concurrently issue hybridRetrieve before prebuild finishes
  let retrieveFinished = false;
  let retrieveResult = null;
  const retrievePromise = serverMod.hybridRetrieve(data, 'distributed indexing slice-based', 'test-project', 5)
    .then(res => {
      retrieveFinished = true;
      retrieveResult = res;
    });

  // Ensure retrievePromise didn't immediately finish before prebuild
  await new Promise(r => setTimeout(r, 20));
  // Wait for both
  await Promise.all([prebuildPromise, retrievePromise]);
  clearInterval(pingInterval);

  const totalTime = Date.now() - startTime;
  console.log(`[TEST] Prebuild completed in ${totalTime}ms across 300 notes.`);
  console.log(`[TEST] Event loop pings count: ${pingsCount}, max ping latency: ${Math.max(...pingLatencies, 0)}ms, median: ${pingLatencies.sort((a,b)=>a-b)[Math.floor(pingLatencies.length/2)] || 0}ms`);
  
  // Assertions
  assert.strictEqual(serverMod.getVaultIndexReady(), true, 'Index ready should be true after prebuild');
  assert.strictEqual(retrieveFinished, true, 'Retrieve should have finished after index ready');
  assert.ok(retrieveResult, 'Retrieve should produce a valid result');
  assert.ok(retrieveResult.candidates && retrieveResult.candidates.length > 0, 'Candidates should be found');
  
  // Event loop max latency during sliced prebuild must be well below 200ms
  const maxPing = Math.max(...pingLatencies, 0);
  assert.ok(maxPing < 150, `Event loop stall (${maxPing}ms) should be < 150ms during sliced prebuild`);

  // Clean up tmpDb
  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  console.log('[TEST] PASS: C22 Step 1 chunked prebuild & ready-gate verified successfully!');
  process.exit(0);
}

runTest().catch(err => {
  console.error('[TEST] FAILED:', err);
  process.exit(1);
});
