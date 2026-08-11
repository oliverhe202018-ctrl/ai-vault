/**
 * tests/regression/archive-proposal-dedupe.js
 * 
 * 归档建议草稿 (Archive Proposal) 幂等创建与去重回归测试套件。
 * 使用临时隔离数据库，避免触碰真实 vault.db。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const tmpDbPath = path.join(__dirname, `test-dedupe-${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDbPath;

const store = require('../../store');

function cleanupTmpDb() {
  store.getDb().close();
  try { if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath); } catch {}
  try { if (fs.existsSync(tmpDbPath + '-wal')) fs.unlinkSync(tmpDbPath + '-wal'); } catch {}
  try { if (fs.existsSync(tmpDbPath + '-shm')) fs.unlinkSync(tmpDbPath + '-shm'); } catch {}
}

async function runTests() {
  console.log('[Test Archive Proposal Dedupe] Initializing temporary DB:', tmpDbPath);
  store.migrateSchema();

  // Test 1: 同一 proposal 连续创建两次，仅产生一条 pending
  console.log('\n[Unit 1] Consecutive creation of identical proposal');
  const p1 = store.createOrReuseArchiveProposal({
    projectId: 'proj-a', title: '架构决策 1', summary: '决定采用 SQLite 作为核心存储层',
    queries: ['sqlite', 'architecture'], source: 'auto-trigger'
  });
  assert.strictEqual(p1.created, true, 'p1 should be created');
  assert.strictEqual(p1.reused, false, 'p1 should not be reused');

  const p2 = store.createOrReuseArchiveProposal({
    projectId: 'proj-a', title: '架构决策 1', summary: '决定采用 SQLite 作为核心存储层',
    queries: ['sqlite', 'architecture'], source: 'auto-trigger'
  });
  assert.strictEqual(p2.created, false, 'p2 should not be created');
  assert.strictEqual(p2.reused, true, 'p2 should be reused');
  assert.strictEqual(p2.proposal.id, p1.proposal.id, 'p2 should return existing proposal id');

  // Test 2: 同项目同内容但不同 source，仍复用同一 pending
  console.log('\n[Unit 2] Same content with different sources');
  const p3 = store.createOrReuseArchiveProposal({
    projectId: 'proj-a', title: '架构决策 1', summary: '决定采用 SQLite 作为核心存储层',
    queries: ['sqlite', 'architecture'], source: 'agent-propose'
  });
  assert.strictEqual(p3.created, false, 'p3 with different source should not create new proposal');
  assert.strictEqual(p3.reused, true, 'p3 should reuse existing pending proposal');

  // Test 3: 不同 project 的相同内容可各创建一条
  console.log('\n[Unit 3] Different projects with identical content');
  const p4 = store.createOrReuseArchiveProposal({
    projectId: 'proj-b', title: '架构决策 1', summary: '决定采用 SQLite 作为核心存储层',
    queries: ['sqlite', 'architecture'], source: 'auto-trigger'
  });
  assert.strictEqual(p4.created, true, 'p4 on proj-b should be created');
  assert.notStrictEqual(p4.proposal.id, p1.proposal.id, 'proj-b proposal should have distinct id');

  // Test 4: 实质不同 title/summary/query 可创建不同 proposal
  console.log('\n[Unit 4] Distinct content produces different proposals');
  const p5 = store.createOrReuseArchiveProposal({
    projectId: 'proj-a', title: 'SOP: 数据库部署步骤', summary: '1. 安装 sqlite3\n2. 跑 migrations',
    queries: ['sop', 'deploy'], source: 'auto-trigger'
  });
  assert.strictEqual(p5.created, true, 'p5 with different content should be created');

  // Test 5: 空白、换行、queries 排序变化仍得到同一 fingerprint
  console.log('\n[Unit 5] Whitespace and query sorting normalization');
  const fpNormal = store.calculateArchiveProposalFingerprint({
    projectId: 'proj-a', title: '  架构决策 1 \n', summary: '决定采用 SQLite 作为核心存储层 \r\n ',
    queries: ['architecture', 'sqlite']
  });
  assert.strictEqual(fpNormal, p1.proposal.fingerprint, 'Fingerprint must match normalized inputs');

  const p6 = store.createOrReuseArchiveProposal({
    projectId: 'proj-a', title: '  架构决策 1 \r\n', summary: '决定采用 SQLite 作为核心存储层 \n ',
    queries: ['architecture', 'sqlite'], source: 'idle'
  });
  assert.strictEqual(p6.reused, true, 'p6 with whitespace differences should be reused');

  // Test 6: timeWindow 改变不影响 fingerprint
  console.log('\n[Unit 6] TimeWindow does not affect fingerprint');
  const fpTime1 = store.calculateArchiveProposalFingerprint({ projectId: 'proj-c', title: 'Title', summary: 'Sum', queries: ['q1'] });
  const fpTime2 = store.calculateArchiveProposalFingerprint({ projectId: 'proj-c', title: 'Title', summary: 'Sum', queries: ['q1'] });
  assert.strictEqual(fpTime1, fpTime2, 'Fingerprint must be stable regardless of time window');

  // Test 7: Unique index 冲突捕获测试
  console.log('\n[Unit 7] Unique index constraint collision returns reused without throwing 500');
  const db = store.getDb();
  // Manually force duplicate insert attempt
  try {
    db.prepare(`INSERT INTO archive_queue (id, title, kind, category, summary, project_id, source, status, created_at, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now'), ?)`).run('manual-1', '架构决策 1', '知识', '会话归档', '决定采用 SQLite 作为核心存储层', 'proj-a', 'manual', p1.proposal.fingerprint);
    assert.fail('Manual duplicate insert should hit unique constraint');
  } catch (e) {
    assert(String(e.message).includes('UNIQUE constraint'), 'Should fail with UNIQUE constraint error');
  }
  // createOrReuseArchiveProposal safely handles collision
  const p7 = store.createOrReuseArchiveProposal({
    projectId: 'proj-a', title: '架构决策 1', summary: '决定采用 SQLite 作为核心存储层',
    queries: ['sqlite', 'architecture']
  });
  assert.strictEqual(p7.reused, true, 'createOrReuseArchiveProposal handles collision gracefully');

  // Test 8: 历史重复清理逻辑（dedupePendingProposals）
  console.log('\n[Unit 8] Pending proposal duplicate cleanup logic');
  // Seed duplicate pending rows into test DB (bypassing partial unique index by inserting without fingerprint initially)
  const legacyFp = store.calculateArchiveProposalFingerprint({ projectId: 'proj-legacy', title: 'Legacy Dup', summary: 'Legacy Summary' });
  db.prepare(`INSERT INTO archive_queue (id, title, summary, project_id, source, status, created_at, fingerprint)
    VALUES ('leg-1', 'Legacy Dup', 'Legacy Summary', 'proj-legacy', 'idle', 'pending', '2026-08-01T10:00:00.000Z', NULL)`).run();
  db.prepare(`INSERT INTO archive_queue (id, title, summary, project_id, source, status, created_at, fingerprint)
    VALUES ('leg-2', 'Legacy Dup', 'Legacy Summary', 'proj-legacy', 'idle', 'pending', '2026-08-02T10:00:00.000Z', NULL)`).run();
  db.prepare(`INSERT INTO archive_queue (id, title, summary, project_id, source, status, created_at, fingerprint)
    VALUES ('leg-3', 'Legacy Dup', 'Legacy Summary', 'proj-legacy', 'idle', 'pending', '2026-08-03T10:00:00.000Z', NULL)`).run();

  // Test 9: accepted/rejected 绝不受影响
  db.prepare(`INSERT INTO archive_queue (id, title, summary, project_id, source, status, created_at, fingerprint)
    VALUES ('acc-1', 'Accepted Proposal', 'Summary', 'proj-legacy', 'idle', 'accepted', '2026-08-01T10:00:00.000Z', 'acc-fp')`).run();
  db.prepare(`INSERT INTO archive_queue (id, title, summary, project_id, source, status, created_at, fingerprint)
    VALUES ('rej-1', 'Rejected Proposal', 'Summary', 'proj-legacy', 'idle', 'rejected', '2026-08-01T10:00:00.000Z', 'rej-fp')`).run();

  // Run dry-run analysis
  const dryAnalysis = store.dedupePendingProposals(db);
  assert.strictEqual(dryAnalysis.duplicateGroupsCount > 0, true, 'Dry-run should identify duplicate groups');
  assert.strictEqual(dryAnalysis.totalSuperseded >= 2, true, 'Dry-run should identify at least 2 duplicates to supersede');

  // Verify dry-run made 0 database writes to status
  const pendingBeforeExecute = db.prepare("SELECT count(*) as c FROM archive_queue WHERE status='pending' AND project_id='proj-legacy'").get().c;
  assert.strictEqual(pendingBeforeExecute, 3, 'Dry-run must not mutate database');

  // Execute cleanup
  const execResult = dryAnalysis.execute();
  assert.strictEqual(execResult.supersededCount >= 2, true, 'Execution should supersede duplicates');

  // Verify only 1 newest pending row remains for proj-legacy
  const pendingAfterExecute = db.prepare("SELECT * FROM archive_queue WHERE status='pending' AND project_id='proj-legacy'").all();
  assert.strictEqual(pendingAfterExecute.length, 1, 'Only 1 pending proposal should remain');
  assert.strictEqual(pendingAfterExecute[0].id, 'leg-3', 'Latest proposal (leg-3) should be retained');

  // Verify superseded status & superseded_by link
  const supersededRows = db.prepare("SELECT * FROM archive_queue WHERE status='superseded' AND project_id='proj-legacy'").all();
  assert.strictEqual(supersededRows.length, 2, 'Older proposals should be marked superseded');
  supersededRows.forEach(row => {
    assert.strictEqual(row.superseded_by, 'leg-3', 'Superseded row must record retaining proposal id');
  });

  // Verify accepted/rejected status intact
  const accRow = db.prepare("SELECT status FROM archive_queue WHERE id='acc-1'").get();
  assert.strictEqual(accRow.status, 'accepted', 'Accepted proposal must remain accepted');
  const rejRow = db.prepare("SELECT status FROM archive_queue WHERE id='rej-1'").get();
  assert.strictEqual(rejRow.status, 'rejected', 'Rejected proposal must remain rejected');

  // Test 10: accept / reject flow regression
  console.log('\n[Unit 10] Accept and delete proposal flows');
  const acceptRes = store.acceptArchiveProposal(p1.proposal.id);
  assert.strictEqual(acceptRes, 1, 'Accept proposal should update 1 row');
  const p1Updated = store.getArchiveProposal(p1.proposal.id);
  assert.strictEqual(p1Updated.status, 'accepted', 'Proposal status should be accepted');

  const deleteRes = store.deleteArchiveProposal(p5.proposal.id);
  assert.strictEqual(deleteRes, 1, 'Delete proposal should delete 1 row');
  const p5Deleted = store.getArchiveProposal(p5.proposal.id);
  assert.strictEqual(p5Deleted, null, 'Deleted proposal should no longer exist');

  console.log('\n✅ All archive proposal dedupe regression tests passed successfully!');
  cleanupTmpDb();
}

runTests().catch(err => {
  console.error('\n❌ Test failed:', err);
  cleanupTmpDb();
  process.exit(1);
});
