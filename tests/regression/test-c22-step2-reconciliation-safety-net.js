const path = require('path');
const os = require('os');
const fs = require('fs');
const tmpDb = path.join(os.tmpdir(), `test_step2_${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDb;
process.env.PORT = '39124';

const assert = require('assert');
const serverMod = require('../../server.js');

async function runTest() {
  console.log('[TEST] Starting C22 Step 2 reconciliation safety net test...');

  serverMod.resetVaultIndexReadyPromise();

  // Initial dataset
  const data = {
    projects: [
      { id: 'project-alpha', name: 'Alpha' },
      { id: 'project-beta', name: 'Beta' }
    ],
    notes: [
      {
        id: 'note-init-1',
        title: 'Initial Note 1 System Baseline',
        kind: '知识',
        category: 'core',
        projectId: 'project-alpha',
        tags: ['baseline'],
        content: 'Initial architecture baseline content for testing reconciliation.',
        source: 'manual',
        kindTier: 'literature',
        updatedAt: '2026-10-24T10:00:00.000Z'
      }
    ]
  };

  // Prebuild index
  await serverMod.initializeVaultIndexAsync(data);
  assert.strictEqual(serverMod.getVaultIndexReady(), true);

  // Initial retrieval check
  let res = await serverMod.hybridRetrieve(data, 'Initial architecture baseline', 'project-alpha', 3);
  assert.strictEqual(res.found, true);
  assert.strictEqual(res.candidates[0].id, 'note-init-1');

  // ==========================================
  // Path 1: Feedback (反馈)
  // Simulate feedback modifying content and updatedAt without touching the index directly
  // ==========================================
  console.log('[TEST] Testing Path 1: Feedback modification...');
  const note1 = data.notes.find(n => n.id === 'note-init-1');
  note1.content += '\nUser feedback added: quantum computing hyper-optimization protocol applied.';
  note1.updatedAt = '2026-10-24T11:00:00.000Z';
  note1.lastFeedbackAt = '2026-10-24T11:00:00.000Z';

  // Retrieve using new keyword from feedback
  res = await serverMod.hybridRetrieve(data, 'quantum computing hyper-optimization', 'project-alpha', 3);
  assert.strictEqual(res.found, true, 'Feedback modified content should be found via reconciliation');
  assert.strictEqual(res.candidates[0].id, 'note-init-1');

  // ==========================================
  // Path 2: Import (导入)
  // Simulate batch/external import inserting notes directly into data.notes
  // ==========================================
  console.log('[TEST] Testing Path 2: External Import...');
  data.notes.push({
    id: 'note-imported-99',
    title: 'Batch Imported Distributed Consensus Protocol',
    kind: '知识',
    category: 'consensus',
    projectId: 'project-alpha',
    tags: ['raft', 'paxos'],
    content: 'Distributed consensus algorithm Byzantine fault tolerance mechanism detailed.',
    source: 'import',
    kindTier: 'literature',
    updatedAt: '2026-10-24T12:00:00.000Z'
  });

  res = await serverMod.hybridRetrieve(data, 'Byzantine fault tolerance', 'project-alpha', 3);
  assert.strictEqual(res.found, true, 'Imported note should be found via reconciliation');
  assert.strictEqual(res.candidates[0].id, 'note-imported-99');

  // ==========================================
  // Path 3: Archive proposal acceptance (归档提案接受)
  // Simulate accepting an archive proposal into data.notes
  // ==========================================
  console.log('[TEST] Testing Path 3: Archive Proposal Acceptance...');
  data.notes.push({
    id: 'note-accepted-archive-42',
    title: 'Accepted Archive Decision: Migrate Cache to Redis Cluster',
    kind: '决策',
    category: 'infrastructure',
    projectId: 'project-alpha',
    tags: ['decision', 'redis'],
    content: 'Archived decision record confirming migration to sharded Redis cluster for session cache.',
    source: 'archive-queue',
    kindTier: 'permanent',
    updatedAt: '2026-10-24T13:00:00.000Z'
  });

  res = await serverMod.hybridRetrieve(data, 'sharded Redis cluster session cache', 'project-alpha', 3);
  assert.strictEqual(res.found, true, 'Accepted archive note should be found via reconciliation');
  assert.strictEqual(res.candidates[0].id, 'note-accepted-archive-42');

  // ==========================================
  // Path 4: MOC Generation (MOC 生成)
  // Simulate synthetic MOC generation directly inserted into data.notes
  // ==========================================
  console.log('[TEST] Testing Path 4: MOC Generation...');
  data.notes.push({
    id: 'note-moc-synthetic',
    title: 'Map of Content: Machine Learning Pipeline Overview',
    kind: '知识',
    category: 'moc',
    projectId: 'project-alpha',
    tags: ['moc', 'pipeline'],
    content: 'Synthetic MOC index linking feature engineering, model training, and continuous eval loops.',
    source: 'moc-generator',
    kindTier: 'literature',
    updatedAt: '2026-10-24T14:00:00.000Z'
  });

  res = await serverMod.hybridRetrieve(data, 'feature engineering continuous eval loops', 'project-alpha', 3);
  assert.strictEqual(res.found, true, 'MOC note should be found via reconciliation');
  assert.strictEqual(res.candidates[0].id, 'note-moc-synthetic');

  // ==========================================
  // Path 5: Project Migration (项目迁移)
  // Migrate note-imported-99 from project-alpha to project-beta
  // ==========================================
  console.log('[TEST] Testing Path 5: Project Migration...');
  const importedNote = data.notes.find(n => n.id === 'note-imported-99');
  importedNote.projectId = 'project-beta';
  importedNote.updatedAt = '2026-10-24T15:00:00.000Z';

  // Search in old project-alpha
  const resOldProject = await serverMod.hybridRetrieve(data, 'Byzantine fault tolerance', 'project-alpha', 3);
  assert.ok(
    !resOldProject.candidates || !resOldProject.candidates.some(c => c.id === 'note-imported-99'),
    'Migrated note should no longer appear in project-alpha'
  );

  // Search in new project-beta
  const resNewProject = await serverMod.hybridRetrieve(data, 'Byzantine fault tolerance', 'project-beta', 3);
  assert.strictEqual(resNewProject.found, true, 'Migrated note must be found in project-beta');
  assert.strictEqual(resNewProject.candidates[0].id, 'note-imported-99');

  console.log('[TEST] All 5 unhooked mutation paths passed reconciliation test successfully!');

  // Cleanup
  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  process.exit(0);
}

runTest().catch(err => {
  console.error('[TEST] FAILED:', err);
  process.exit(1);
});
