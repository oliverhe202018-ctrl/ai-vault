const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const assert = require('assert');

const tmpDb = path.join(os.tmpdir(), `test_c26_scanner_${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDb;
process.env.PORT = '39148';

const serverMod = require('../../server.js');
const store = require('../../store.js');
const embedder = require('../../embedder.js');

function sendReq(method, reqPath, data = null, token = null) {
  return new Promise((resolve, reject) => {
    const payload = data ? JSON.stringify(data) : '';
    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port: 39148,
      path: reqPath,
      method,
      headers,
      timeout: 10000
    }, (res) => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(b) }); }
        catch(e) { resolve({ status: res.statusCode, raw: b }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(payload);
    req.end();
  });
}

async function runTests() {
  console.log('[TEST] Starting C26-A scanner regression tests...');
  serverMod.resetVaultIndexReadyPromise();

  const db = store.getDb();
  const nowIso = new Date().toISOString();
  db.prepare('INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)').run('c26-proj', 'C26 Proj', nowIso);

  // 1. Setup notes: 1 active (2 missing chunks), 3 inactive (expired, superseded, merged; 1 missing chunk each)
  const activeNote = {
    id: 'note-act-1',
    projectId: 'c26-proj',
    title: 'Active Note 1',
    kind: '知识',
    category: 'test',
    tags: ['active'],
    content: 'Active content paragraph 1.\n\nActive content paragraph 2.',
    kindTier: 'literature',
    updatedAt: nowIso
  };
  store.saveNote(activeNote);
  store.replaceChunks(activeNote.id, [
    { id: 'chunk-act-0', note_id: activeNote.id, project_id: 'c26-proj', seq: 0, heading: 'S1', text: 'Text 1', tokens_json: '[]', bytes: 10, hash: 'h-a0', embedding: null, created_at: nowIso },
    { id: 'chunk-act-1', note_id: activeNote.id, project_id: 'c26-proj', seq: 1, heading: 'S2', text: 'Text 2', tokens_json: '[]', bytes: 10, hash: 'h-a1', embedding: null, created_at: nowIso }
  ]);

  const expiredNote = {
    id: 'note-exp-1',
    projectId: 'c26-proj',
    title: 'Expired Note 1',
    kind: '知识',
    category: 'test',
    tags: ['expired'],
    content: 'Expired content.',
    kindTier: 'literature',
    validUntil: '2020-01-01T00:00:00.000Z',
    updatedAt: nowIso
  };
  store.saveNote(expiredNote);
  store.replaceChunks(expiredNote.id, [
    { id: 'chunk-exp-0', note_id: expiredNote.id, project_id: 'c26-proj', seq: 0, heading: 'Exp', text: 'Exp Text', tokens_json: '[]', bytes: 10, hash: 'h-e0', embedding: null, created_at: nowIso }
  ]);

  const supersededNote = {
    id: 'note-sup-1',
    projectId: 'c26-proj',
    title: 'Superseded Note 1',
    kind: '知识',
    category: 'test',
    tags: ['superseded'],
    content: 'Superseded content.',
    kindTier: 'literature',
    supersedesId: 'old-session-999',
    updatedAt: nowIso
  };
  store.saveNote(supersededNote);
  store.replaceChunks(supersededNote.id, [
    { id: 'chunk-sup-0', note_id: supersededNote.id, project_id: 'c26-proj', seq: 0, heading: 'Sup', text: 'Sup Text', tokens_json: '[]', bytes: 10, hash: 'h-s0', embedding: null, created_at: nowIso }
  ]);

  const mergedNote = {
    id: 'note-mer-1',
    projectId: 'c26-proj',
    title: 'Merged Note 1',
    kind: '知识',
    category: 'test',
    tags: ['merged'],
    content: 'Merged content.',
    kindTier: 'literature',
    mergedTo: activeNote.id,
    updatedAt: nowIso
  };
  store.saveNote(mergedNote);
  store.replaceChunks(mergedNote.id, [
    { id: 'chunk-mer-0', note_id: mergedNote.id, project_id: 'c26-proj', seq: 0, heading: 'Mer', text: 'Mer Text', tokens_json: '[]', bytes: 10, hash: 'h-m0', embedding: null, created_at: nowIso }
  ]);

  console.log('\n--- Test 1: Pending active missing chunks accurately counts ONLY active notes ---');
  serverMod.refreshPendingActiveMissingChunksAsync(true);
  await new Promise(r => setTimeout(r, 100));
  const pendingCount = serverMod.getPendingActiveMissingChunks();
  console.log(`[TEST] pendingActiveMissingChunks: ${pendingCount} (expected: 2)`);
  assert.strictEqual(pendingCount, 2, 'Pending active chunks must equal exactly 2 (excluding expired, superseded, merged)');

  await embedder.ensurePipeline();

  console.log('\n--- Test 2: Scanner yields when save is active or within 30s window ---');
  serverMod.trackSaveStart();
  const backoffRes1 = await serverMod.runIdleVectorSelfHealing(10);
  console.log('[TEST] With save in flight, scan result:', backoffRes1);
  assert.strictEqual(backoffRes1.processed, 0, 'Scanner must process 0 chunks during active save');
  assert.strictEqual(backoffRes1.reason, 'save_activity_backoff', 'Scanner must return save_activity_backoff');

  serverMod.trackSaveEnd();
  const backoffRes2 = await serverMod.runIdleVectorSelfHealing(10);
  console.log('[TEST] Within 30s of save completion, scan result:', backoffRes2);
  assert.strictEqual(backoffRes2.processed, 0, 'Scanner must process 0 chunks within 30s of save mutation');
  assert.strictEqual(backoffRes2.reason, 'save_activity_backoff', 'Scanner must return save_activity_backoff');

  serverMod.setLastNoteMutationTime(Date.now() - 35000);

  console.log('\n--- Test 3: Scanner only processes active chunks, skipping inactive chunks ---');
  const healRes = await serverMod.runIdleVectorSelfHealing(10);
  console.log(`[TEST] Self healing processed: ${healRes.processed}`);
  assert.strictEqual(healRes.processed, 2, 'Scanner must process exactly the 2 active chunks');

  const actChunksDone = db.prepare('SELECT count(*) as c FROM chunks WHERE note_id=? AND embedding IS NOT NULL').get(activeNote.id).c;
  const expChunksDone = db.prepare('SELECT count(*) as c FROM chunks WHERE note_id=? AND embedding IS NOT NULL').get(expiredNote.id).c;
  const supChunksDone = db.prepare('SELECT count(*) as c FROM chunks WHERE note_id=? AND embedding IS NOT NULL').get(supersededNote.id).c;
  const merChunksDone = db.prepare('SELECT count(*) as c FROM chunks WHERE note_id=? AND embedding IS NOT NULL').get(mergedNote.id).c;

  console.log(`[TEST] Active note chunks embedded: ${actChunksDone}/2`);
  console.log(`[TEST] Expired note chunks embedded: ${expChunksDone}/1`);
  console.log(`[TEST] Superseded note chunks embedded: ${supChunksDone}/1`);
  console.log(`[TEST] Merged note chunks embedded: ${merChunksDone}/1`);

  assert.strictEqual(actChunksDone, 2, 'Active note chunks must be embedded');
  assert.strictEqual(expChunksDone, 0, 'Expired note chunks must remain un-embedded');
  assert.strictEqual(supChunksDone, 0, 'Superseded note chunks must remain un-embedded');
  assert.strictEqual(merChunksDone, 0, 'Merged note chunks must remain un-embedded');

  const afterPending = serverMod.getPendingActiveMissingChunks();
  console.log(`[TEST] pendingActiveMissingChunks after healing: ${afterPending} (expected: 0)`);
  assert.strictEqual(afterPending, 0, 'Pending active chunks must be 0 after healing');

  console.log('\n--- Test 4: Exposure in /api/system/vector-health ---');
  let serverInstance = null;
  if (!serverMod.server.listening) {
    serverInstance = await new Promise(res => {
      const s = serverMod.server.listen(39148, '127.0.0.1', () => res(s));
    });
  }

  const token = store.createToken('c26-test', 'admin').plaintext;
  const healthRes = await sendReq('GET', '/api/system/vector-health', null, token);
  console.log(`[TEST] /api/system/vector-health status: ${healthRes.status}, pendingActiveMissingChunks: ${healthRes.body?.pendingActiveMissingChunks}`);
  assert.strictEqual(healthRes.status, 200);
  assert.strictEqual(healthRes.body.pendingActiveMissingChunks, 0);

  console.log('\n--- Test 5: Concurrent save during scanner batch processing ---');
  // Setup 6 pending chunks for note-bg-1
  const bgNote = {
    id: 'note-bg-1',
    projectId: 'c26-proj',
    title: 'Background Batch Note',
    kind: '知识',
    category: 'test',
    tags: ['bg'],
    content: 'Content for background healing test.',
    kindTier: 'literature',
    updatedAt: new Date().toISOString()
  };
  store.saveNote(bgNote);
  store.replaceChunks(bgNote.id, Array.from({ length: 6 }, (_, i) => ({
    id: `chunk-bg-${i}`,
    note_id: bgNote.id,
    project_id: 'c26-proj',
    seq: i,
    heading: `H${i}`,
    text: `Text paragraph ${i} for embedding measurement.`,
    tokens_json: '[]',
    bytes: 30,
    hash: `h-bg-${i}`,
    embedding: null,
    created_at: new Date().toISOString()
  })));

  serverMod.setLastNoteMutationTime(Date.now() - 35000);
  // Start scanner processing in background
  const scanPromise = serverMod.runIdleVectorSelfHealing(6);

  // Concurrently dispatch POST /api/notes
  const tSaveStart = performance.now();
  const saveRes = await sendReq('POST', '/api/notes', {
    projectId: 'c26-proj',
    title: 'Concurrent Ingested Note',
    content: 'This note was posted concurrently while scanner was active.',
    kind: '知识'
  }, token);
  const saveLatency = performance.now() - tSaveStart;

  console.log(`[TEST] Concurrent POST /api/notes latency: ${saveLatency.toFixed(1)}ms, status: ${saveRes.status}`);
  assert.strictEqual(saveRes.status, 201, 'POST /api/notes must succeed with 201 during scan');
  assert.ok(saveLatency < 1000, `POST latency (${saveLatency}ms) must remain small (< 1000ms)`);

  const scanRes = await scanPromise;
  console.log('[TEST] Concurrent scan promise resolved:', scanRes);

  // Wait for 30s save backoff window to pass, then complete self healing
  serverMod.setLastNoteMutationTime(Date.now() - 35000);
  const finalHealRes = await serverMod.runIdleVectorSelfHealing(32);
  console.log(`[TEST] Post-save healing processed: ${finalHealRes.processed}`);

  // Verify newly created note has embedding generated
  const savedNoteId = saveRes.body?.note?.id;
  assert.ok(savedNoteId, 'Saved note must have valid id');
  // Give background job brief moment if still queueing
  await new Promise(r => setTimeout(r, 1500));
  const newNoteChunks = db.prepare('SELECT count(*) as total, sum(case when embedding is not null and length(embedding) = 2048 then 1 else 0 end) as embedded FROM chunks WHERE note_id = ?').get(savedNoteId);
  console.log(`[TEST] New note embedded chunks: ${newNoteChunks.embedded}/${newNoteChunks.total}`);
  assert.ok(newNoteChunks.total > 0, 'New note chunks must exist');
  assert.strictEqual(newNoteChunks.embedded, newNoteChunks.total, 'New note must eventually have all chunks embedded');

  console.log('\n--- Test 6: Scanner single continuous main-thread occupancy <= 300ms ---');
  // Setup 20 pending chunks to measure continuous main-thread occupancy
  const perfNote = {
    id: 'note-perf-1',
    projectId: 'c26-proj',
    title: 'Perf Test Note',
    kind: '知识',
    category: 'test',
    tags: ['perf'],
    content: 'Content for thread stall test.',
    kindTier: 'literature',
    updatedAt: new Date().toISOString()
  };
  store.saveNote(perfNote);
  store.replaceChunks(perfNote.id, Array.from({ length: 20 }, (_, i) => ({
    id: `chunk-perf-${i}`,
    note_id: perfNote.id,
    project_id: 'c26-proj',
    seq: i,
    heading: `PerfH${i}`,
    text: `Performance benchmark chunk text ${i}.`,
    tokens_json: '[]',
    bytes: 35,
    hash: `h-perf-${i}`,
    embedding: null,
    created_at: new Date().toISOString()
  })));

  serverMod.setLastNoteMutationTime(Date.now() - 35000);

  // Heartbeat monitor running every 5ms to record max event-loop lag
  let maxLoopLagMs = 0;
  let lastHb = performance.now();
  const hbInterval = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastHb - 5);
    if (lag > maxLoopLagMs) maxLoopLagMs = lag;
    lastHb = now;
  }, 5);

  const tScanStart = performance.now();
  const perfHealRes = await serverMod.runIdleVectorSelfHealing(20);
  const scanDuration = performance.now() - tScanStart;
  clearInterval(hbInterval);

  console.log(`[TEST] Scanner processed ${perfHealRes.processed} chunks in ${scanDuration.toFixed(1)}ms. Max continuous event loop lag: ${maxLoopLagMs.toFixed(1)}ms`);
  assert.ok(maxLoopLagMs <= 300, `Continuous main-thread occupancy (${maxLoopLagMs.toFixed(1)}ms) must be <= 300ms`);


  if (serverInstance) {
    await new Promise(r => serverInstance.close(r));
  }

  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  console.log('\n[PASS] All C26-A scanner regression tests passed successfully!');
  process.exit(0);
}

runTests().catch(err => {
  console.error('[FAIL] Test failed:', err);
  process.exit(1);
});
