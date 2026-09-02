const assert = require('assert');
const store = require('../store');

console.log('Testing P0 idle/agent routing without projectId fallback...');

const title = '测试未归属项目草稿_' + Date.now();
const res = store.createOrReuseArchiveProposal({
  title,
  summary: '这是一段未明确归属项目的提炼草稿内容，用于验证项目路由是否正确',
  kind: '决策',
  projectId: null,
  source: 'test-idle',
  suggestedTags: ['测试']
});

console.log('Created proposal result:', res);
assert.ok(res.proposal, 'Proposal should be created');
assert.strictEqual(res.proposal.projectId, null, 'Proposal projectId MUST remain null and NOT fallback to personal-vault');

store.deleteArchiveProposal(res.proposal.id);
console.log('✅ P0 idle/test routing regression test PASSED!');
