const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-low-value-'));
process.env.AI_VAULT_DB = path.join(root, 'fixture.db');
const store = require('../../store');
const { scanLowValueCandidates, createLowValueProposals } = require('../../low-value-scan');
const project = { id: 'low-value-project', name: 'Low value fixture', description: '', createdAt: '2026-01-01T00:00:00.000Z' };
const old = '2026-01-01T00:00:00.000Z';
const recent = '2026-08-01T00:00:00.000Z';
store.saveData({ projects: [project, { id: 'personal-vault', name: 'Personal', createdAt: old }], notes: [
  { id: 'candidate', projectId: project.id, title: 'Candidate', content: 'candidate text', createdAt: old, updatedAt: old, hitCount: 0, pin: false },
  { id: 'pinned', projectId: project.id, title: 'Pinned', content: 'pinned text', createdAt: old, updatedAt: old, hitCount: 0, pin: true },
  { id: 'recent', projectId: project.id, title: 'Recent', content: 'recent text', createdAt: recent, updatedAt: recent, hitCount: 0, pin: false },
  { id: 'popular', projectId: project.id, title: 'Popular', content: 'popular text', createdAt: old, updatedAt: old, hitCount: 3, pin: false },
  { id: 'retained', projectId: 'personal-vault', title: 'Retained', content: 'retained text', createdAt: old, updatedAt: old, hitCount: 0, pin: false }
], categories: [] });
const reviewFile = path.join(root, 'review.csv');
fs.writeFileSync(reviewFile, '"id","title"\n"retained","Retained"\n', 'utf8');
const before = store.loadData().notes.length;
store.recordRetrievalHits({ noteIds: ['candidate'] });
assert.strictEqual(store.getNote('candidate').hitCount, 1, 'retrieval updates note hit_count');
const result = scanLowValueCandidates({ now: '2026-08-04T00:00:00.000Z', days: 30, maxHitCount: 1, reviewFile });
assert.deepStrictEqual(result.candidates.map(item => item.id), ['candidate']);
assert.strictEqual(store.loadData().notes.length, before, 'scan does not modify notes');
const proposals = createLowValueProposals(result, new Date('2026-08-04T00:00:00.000Z'));
assert.strictEqual(proposals.length, 1);
assert.strictEqual(store.loadArchiveProposals(project.id).length, 1, 'scan creates one pending proposal for the project');
console.log('ALL LOW-VALUE SCAN TESTS PASSED (8 checks)');
try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
