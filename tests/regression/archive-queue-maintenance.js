/**
 * Archive queue maintenance regression: exact duplicates may be superseded,
 * while metadata-near duplicates remain review candidates and never alter notes.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tmpDbPath = path.join(__dirname, `test-archive-maintenance-${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDbPath;
const store = require('../../store');

function cleanup() {
  try { store.getDb().close(); } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(tmpDbPath + suffix); } catch {}
  }
}

try {
  store.migrateSchema();
  const db = store.getDb();

  // Legacy exact duplicates have no fingerprint and must be superseded, never deleted.
  for (const [id, createdAt] of [['exact-old', '2026-08-01T00:00:00.000Z'], ['exact-new', '2026-08-02T00:00:00.000Z']]) {
    db.prepare(`INSERT INTO archive_queue (id,title,kind,summary,suggested_tags_json,project_id,source,status,created_at,fingerprint)
      VALUES (?,?,?,?,?,'maintenance-project','idle','pending',?,NULL)`)
      .run(id, '相同草稿', '知识', '完全相同的摘要', '["SQLite"]', createdAt);
  }
  db.prepare(`INSERT INTO archive_queue (id,title,kind,summary,project_id,source,status,created_at,fingerprint)
    VALUES ('accepted-history','历史已接受','决策','不得改变','maintenance-project','manual','accepted','2026-08-01T00:00:00.000Z','accepted-fingerprint')`).run();

  // These differ in title/query, so they are not exact duplicates.  Their similar
  // summary/tags/type must create only a metadata review candidate.
  const nearA = store.createOrReuseArchiveProposal({
    id: 'near-a', projectId: 'maintenance-project', title: 'WAL 方案草稿 A', kind: '决策',
    summary: 'SQLite 数据库存储方案采用 WAL 与定期备份。', suggestedTags: ['SQLite', '备份'], queries: ['wal backup'], source: 'manual', createdAt: '2026-08-03T00:00:00.000Z'
  });
  const nearB = store.createOrReuseArchiveProposal({
    id: 'near-b', projectId: 'maintenance-project', title: 'WAL 方案草稿 B', kind: '架构决策',
    summary: 'SQLite 数据库存储方案：采用 WAL 和定期备份。', suggestedTags: ['sqlite', '备份'], queries: ['sqlite durability'], source: 'manual', createdAt: '2026-08-04T00:00:00.000Z'
  });
  assert(nearA.created && nearB.created, 'near duplicates must remain separate pending proposals');
  assert.strictEqual(nearB.proposal.kind, '决策', 'controlled kind aliases are canonicalized at ingest');

  const report = store.runArchiveQueueMaintenance({ executeExactDedupe: true });
  assert.strictEqual(report.integrityOk, true, 'maintenance must report a healthy SQLite database');
  assert.strictEqual(report.exactDuplicates.executed, true, 'missing legacy fingerprints trigger safe exact cleanup');
  assert.strictEqual(report.exactDuplicates.supersededCount, 1, 'only the older exact duplicate is superseded');
  assert.strictEqual(db.prepare("SELECT status FROM archive_queue WHERE id='exact-old'").get().status, 'superseded');
  assert.strictEqual(db.prepare("SELECT superseded_by FROM archive_queue WHERE id='exact-old'").get().superseded_by, 'exact-new');
  assert.strictEqual(db.prepare("SELECT status FROM archive_queue WHERE id='accepted-history'").get().status, 'accepted', 'accepted history is never altered');

  const candidates = store.listArchiveReviewCandidates('maintenance-project');
  const candidate = candidates.find(item => new Set([item.proposalAId, item.proposalBId]).has('near-a') && new Set([item.proposalAId, item.proposalBId]).has('near-b'));
  assert(candidate, 'metadata-near proposals must be exposed for review');
  assert(candidate.score >= 0.72, 'review candidate must meet the conservative metadata threshold');
  assert(!Object.hasOwn(candidate, 'summary'), 'review rows expose no memory/body content');
  assert.strictEqual(store.getArchiveProposal('near-a').status, 'pending', 'near candidates are not auto-accepted or superseded');
  assert.strictEqual(store.getArchiveProposal('near-b').status, 'pending', 'near candidates are not auto-accepted or superseded');

  // A connected set of metadata candidates must keep the newest proposal once,
  // rather than processing each pair independently and leaving older proposals behind.
  const nearC = store.createOrReuseArchiveProposal({
    id: 'near-c', projectId: 'maintenance-project', title: 'WAL 方案草稿 C', kind: '决策',
    summary: 'SQLite 数据库存储方案：采用 WAL 和定期备份。', suggestedTags: ['SQLite', '备份'], queries: ['sqlite wal recovery'], source: 'manual', createdAt: '2026-08-05T00:00:00.000Z'
  });
  assert(nearC.created, 'third near duplicate must remain pending before explicit review');
  store.refreshArchiveReviewCandidates();
  const connectedCandidates = store.listArchiveReviewCandidates('maintenance-project').filter(item => ['near-a', 'near-b', 'near-c'].includes(item.proposalAId) || ['near-a', 'near-b', 'near-c'].includes(item.proposalBId));
  const batchResolution = store.resolveArchiveReviewCandidatesByRecommendation('maintenance-project', connectedCandidates.map(item => item.id));
  assert.strictEqual(batchResolution.resolved, true, 'batch recommendation requires explicit execution');
  assert.deepStrictEqual(batchResolution.retainedProposalIds, ['near-c'], 'batch dedupe keeps the newest proposal in a connected candidate group');
  assert.strictEqual(batchResolution.supersededProposalIds.length, 2, 'all older proposals in the connected group are marked superseded');
  assert(batchResolution.estimatedTokensSaved > 0, 'batch result exposes only an estimated future-context token saving');
  assert.strictEqual(store.getArchiveProposal('near-a').status, 'superseded');
  assert.strictEqual(store.getArchiveProposal('near-b').status, 'superseded');
  assert.strictEqual(store.getArchiveProposal('near-c').status, 'pending');

  console.log('✅ archive queue maintenance regression passed');
} catch (error) {
  console.error('❌ archive queue maintenance regression failed:', error);
  process.exitCode = 1;
} finally {
  cleanup();
}
