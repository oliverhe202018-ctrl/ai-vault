/**
 * Regression Test: Archive Project Routing & Resolution
 */
const assert = require('assert');
const store = require('../../store');
const { resolveProjectId, archiveProposalToNote } = require('../../server');

console.log('=== Running Archive Project Routing Regression Tests ===');

const data = {
  projects: [
    { id: 'personal-vault', name: '个人 AI Vault' },
    { id: 'project-1785849495736', name: 'ai-trader' },
    { id: 'workspace-321dcc912ad1', name: 'eth-ol' }
  ],
  notes: []
};

const uid = Date.now() + '-' + Math.floor(Math.random() * 100000);

// 1. Test propose_archive with 'ai-trader' resolves to 'project-1785849495736'
const resolvedTrader = resolveProjectId(data, 'ai-trader');
assert.strictEqual(resolvedTrader, 'project-1785849495736', 'ai-trader should resolve to project-1785849495736');

const propTrader = store.createOrReuseArchiveProposal({
  title: 'ai-trader news coverage gate test ' + uid,
  summary: 'fail-open retry mechanism',
  suggestedTags: ['ai-trader', 'news-coverage-gate'],
  projectId: resolvedTrader,
  source: 'agent-propose'
});
assert(propTrader.created || propTrader.proposal, 'Proposal for ai-trader should be created or returned');
assert.strictEqual(propTrader.proposal.projectId, 'project-1785849495736', 'Proposal projectId must be project-1785849495736');
console.log('✓ Test 1 Passed: ai-trader archive proposal gets correct projectId');

// 2. Test project resolution without project or with unresolvable project does NOT default to personal-vault
let threwOnEmpty = false;
try {
  resolveProjectId(data, '');
} catch (e) {
  threwOnEmpty = true;
  assert(e.message.includes('project_id is required'), 'Empty project must throw required error');
}
assert(threwOnEmpty, 'Empty project must throw error instead of falling back to personal-vault');

let threwOnUnknown = false;
try {
  resolveProjectId(data, 'non-existent-proj');
} catch (e) {
  threwOnUnknown = true;
  assert(e.message.includes('无法匹配到项目'), 'Error should describe missing project');
}
assert(threwOnUnknown, 'Unknown project must throw error instead of silently falling back to personal-vault');

const propUnassigned = store.createOrReuseArchiveProposal({
  title: 'unassigned proposal test ' + uid,
  summary: 'some generic finding',
  suggestedTags: ['general'],
  projectId: null,
  source: 'agent-propose'
});
assert(propUnassigned.created || propUnassigned.proposal, 'Proposal without project should be created');
assert.strictEqual(propUnassigned.proposal.projectId, null, 'Unassigned proposal projectId must be null, not personal-vault');
console.log('✓ Test 2 Passed: Unassigned proposal projectId is null and does not fallback');

// 3. Test accepting unassigned proposal fails without project specification
let acceptThrew = false;
try {
  archiveProposalToNote(propUnassigned.proposal, data, null);
} catch (e) {
  acceptThrew = true;
  assert(e.message.includes('草稿归属项目未确定'), 'Should throw error requiring project assignment');
}
assert(acceptThrew, 'Accepting unassigned proposal without projectId must fail');
console.log('✓ Test 3 Passed: Cannot accept unassigned proposal without target project');

// 4. Test updating unassigned proposal project and accepting
const updated = store.updateArchiveProposalProject(propUnassigned.proposal.id, 'project-1785849495736');
assert(updated, 'Proposal project should be updated');
assert.strictEqual(updated.projectId, 'project-1785849495736', 'Updated proposal projectId must match');

const note = archiveProposalToNote(updated, data, null);
assert.strictEqual(note.projectId, 'project-1785849495736', 'Converted note projectId must match reassigned project');
console.log('✓ Test 4 Passed: Reassigned proposal converts to note with correct projectId');

// 5. Test batch accept with per-item project overrides
const propA = store.createOrReuseArchiveProposal({
  title: 'batch prop A ' + uid,
  summary: 'summary A',
  projectId: null,
  source: 'agent-propose'
});
const propB = store.createOrReuseArchiveProposal({
  title: 'batch prop B ' + uid,
  summary: 'summary B',
  projectId: null,
  source: 'agent-propose'
});

const noteA = archiveProposalToNote(propA.proposal, data, 'project-1785849495736');
const noteB = archiveProposalToNote(propB.proposal, data, 'workspace-321dcc912ad1');

assert.strictEqual(noteA.projectId, 'project-1785849495736', 'noteA must belong to ai-trader');
assert.strictEqual(noteB.projectId, 'workspace-321dcc912ad1', 'noteB must belong to eth-ol');
console.log('✓ Test 5 Passed: Batch items can route to distinct designated projects');

console.log('\nAll Archive Project Routing Regression Tests Passed!\n');

process.exit(0);
