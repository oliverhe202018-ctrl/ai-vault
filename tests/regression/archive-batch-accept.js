/**
 * Batch acceptance must tolerate a stale UI item: skip an already-accepted
 * proposal and continue accepting the remaining pending proposals.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('events');

const tmpDbPath = path.join(os.tmpdir(), `ai-vault-batch-accept-${process.pid}-${Date.now()}.db`);
const port = 35000 + (process.pid % 1000);
process.env.AI_VAULT_DB = tmpDbPath;
process.env.PORT = String(port);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

async function request(pathname, token, body) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'x-vault-token': token },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json() };
}

async function main() {
  const store = require('../../store');
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /归档批量接口不可用：前后端版本不一致/, 'stale server route failures must tell the user to restart');
  store.saveData({
    projects: [{ id: 'batch-project', name: 'Batch project', description: '', color: '#000', createdAt: new Date().toISOString() }],
    notes: [], categories: []
  });
  store.createOrReuseArchiveProposal({ id: 'stale-item', projectId: 'batch-project', title: 'Already accepted', kind: '知识', summary: 'stale item', source: 'manual' });
  store.createOrReuseArchiveProposal({ id: 'pending-item', projectId: 'batch-project', title: 'Still pending', kind: '知识', summary: 'pending item', source: 'manual' });
  store.acceptArchiveProposal('stale-item');
  const token = store.createToken('archive-batch-test', 'admin').plaintext;
  const app = require('../../server');
  if (!app.server.listening) await once(app.server, 'listening');

  try {
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.match(page.headers.get('cache-control') || '', /no-store/, 'HTML must not be cached after a frontend hotfix');
    const legacy = await request('/api/archive/proposals/accept', token, { proposalId: 'stale-item', projectId: 'batch-project' });
    assert.deepStrictEqual({ status: legacy.status, error: legacy.body.error }, { status: 409, error: 'Proposal is not pending' }, 'fixture must reproduce the UI error');

    const batch = await request('/api/archive/proposals/accept-batch', token, { proposalIds: ['stale-item', 'pending-item'], projectId: 'batch-project' });
    assert.strictEqual(batch.status, 200, `batch endpoint should not fail for a stale item: ${JSON.stringify(batch.body)}`);
    assert.deepStrictEqual(batch.body.acceptedProposalIds, ['pending-item']);
    assert.deepStrictEqual(batch.body.skippedProposalIds, ['stale-item']);
    assert.strictEqual(store.getArchiveProposal('pending-item').status, 'accepted');

    store.createOrReuseArchiveProposal({ id: 'near-old', projectId: 'batch-project', title: 'SQLite WAL 草稿 A', kind: '决策', summary: 'SQLite 数据库采用 WAL 并每日备份。', suggestedTags: ['SQLite', '备份'], source: 'manual', createdAt: '2026-08-01T00:00:00.000Z' });
    store.createOrReuseArchiveProposal({ id: 'near-new', projectId: 'batch-project', title: 'SQLite WAL 草稿 B', kind: '决策', summary: 'SQLite 数据库采用 WAL 并每日备份。', suggestedTags: ['SQLite', '备份'], source: 'manual', createdAt: '2026-08-02T00:00:00.000Z' });
    store.refreshArchiveReviewCandidates();
    const candidates = store.listArchiveReviewCandidates('batch-project').filter(item => new Set([item.proposalAId, item.proposalBId]).has('near-old') && new Set([item.proposalAId, item.proposalBId]).has('near-new'));
    assert(candidates.length, 'fixture must create a near-duplicate review candidate');
    const dedupe = await request('/api/archive/proposals/review-candidates/resolve-batch', token, { projectId: 'batch-project', candidateIds: candidates.map(item => item.id) });
    assert.strictEqual(dedupe.status, 200, `batch dedupe endpoint should succeed: ${JSON.stringify(dedupe.body)}`);
    assert.deepStrictEqual(dedupe.body.result.retainedProposalIds, ['near-new']);
    assert.deepStrictEqual(dedupe.body.result.supersededProposalIds, ['near-old']);
    assert(dedupe.body.result.estimatedTokensSaved > 0, 'batch dedupe reports estimated future-context token saving');
    const usage = store.getUsageSummary({ range: 'all', project: 'batch-project' });
    assert(usage.tokens.estimatedSaved > 0, 'dedupe token estimate persists for the popup summary');
    console.log('✅ archive batch accept regression passed');
  } finally {
    await new Promise(resolve => app.server.close(resolve));
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tmpDbPath + suffix); } catch {}
    }
  }
}

main().catch(error => {
  console.error('❌ archive batch accept regression failed:', error);
  process.exitCode = 1;
});
