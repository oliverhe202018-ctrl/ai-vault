const assert = require('assert');
const { inferProposalProject } = require('../../project-resolver');

async function main() {
  console.log('Running archive project inference regression tests...');

  const testData = {
    projects: [
      { id: 'workspace-3a79b2006565', name: 'city-lord', location: { rootPath: 'D:\\project\\city-lord' }, description: '城市领主元宇宙' },
      { id: 'workspace-24415956b727', name: 'city-lord-app', location: { rootPath: 'D:\\project\\city-lord-app' }, description: '城市领主移动客户端' },
      { id: 'workspace-6ebdb4125c4d', name: 'by', location: { rootPath: 'D:\\project\\by' }, description: 'BY 架构与调度器' },
      { id: 'workspace-f24a59d39d32', name: 'Sanya-project', location: { rootPath: 'D:\\project\\Sanya-project' }, description: '三亚保税区进口牛肉深加工' }
    ],
    notes: [
      { projectId: 'workspace-3a79b2006565', title: '领地护盾注入与结算', tags: ['领地护盾', 'fortification', '安全'] },
      { projectId: 'workspace-24415956b727', title: '移动端 Supabase 登录集成', tags: ['GoTrue', 'Supabase', '移动端'] },
      { projectId: 'workspace-f24a59d39d32', title: '海南采购巴西冷冻牛霖', tags: ['牛霖', '冷冻牛肉', '保税区'] }
    ]
  };

  // Test 1: Direct Project ID match
  const resId = inferProposalProject(testData, { title: '修复 workspace-3a79b2006565 路由' });
  assert.equal(resId.projectId, 'workspace-3a79b2006565');
  assert.equal(resId.confidence, 'high');
  assert.equal(resId.preselect, true);
  console.log('PASS Test 1: Direct Project ID match');

  // Test 2: Longest-match-first (city-lord-app over city-lord)
  const resLongest = inferProposalProject(testData, { title: 'city-lord-app 移动端构建发布流程' });
  assert.equal(resLongest.projectId, 'workspace-24415956b727');
  assert.equal(resLongest.confidence, 'high');
  assert.equal(resLongest.preselect, true);
  console.log('PASS Test 2: Longest match first');

  // Test 3: Short name word boundary gate ('by' vs 'created by')
  const resShortBy = inferProposalProject(testData, { title: 'by 项目架构设计与调度器实现' });
  assert.equal(resShortBy.projectId, 'workspace-6ebdb4125c4d');
  console.log('PASS Test 3a: Valid short project name match');

  const resGenericBy = inferProposalProject(testData, { title: 'Created by assistant during refactoring' });
  assert.notEqual(resGenericBy.projectId, 'workspace-6ebdb4125c4d');
  console.log('PASS Test 3b: Generic preposition \ by\ is not falsely matched');

  // Test 4: Distinctive tag universe match
  const resTag = inferProposalProject(testData, { title: '结算异常修复', suggestedTags: ['领地护盾', 'fortification', '自动归档'] });
  assert.equal(resTag.projectId, 'workspace-3a79b2006565');
  assert.equal(resTag.confidence, 'high');
  assert.equal(resTag.preselect, true);
  console.log('PASS Test 4: Distinctive tag universe match');

  // Test 5: Code path matching
  const resPath = inferProposalProject(testData, { title: '身份校验故障', summary: '排查 lib/supabase/admin.ts 中的 token 异常' });
  assert.equal(resPath.projectId, 'workspace-24415956b727');
  console.log('PASS Test 5: Code path matching');

  // Test 6: Conservative gating: Medium confidence must NOT preselect
  const resMed = inferProposalProject(testData, { title: '模块调整', summary: '相关代码', suggestedTags: ['移动端'] });
  assert.equal(resMed.preselect, false);
  console.log('PASS Test 6: Conservative gating: Medium/Low confidence does not preselect');

  // Test 7: Low/None confidence fallback
  const resNone = inferProposalProject(testData, { title: '无相关描述', summary: '随机内容' });
  assert.equal(resNone.projectId, null);
  assert.equal(resNone.preselect, false);
  console.log('PASS Test 7: Low/None confidence fallback');

  
  // 8. 测试数据库持久化与字段读取
  const Database = require('better-sqlite3');
  const tempDbPath = ':memory:';
  const db = new Database(tempDbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_queue (
      id TEXT PRIMARY KEY,
      title TEXT,
      kind TEXT,
      category TEXT,
      summary TEXT,
      suggested_tags_json TEXT,
      project_id TEXT,
      source TEXT,
      trigger_event TEXT,
      queries_json TEXT,
      should_archive INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',
      created_at TEXT NOT NULL,
      inferred_project_id TEXT,
      inferred_confidence TEXT,
      inferred_reason TEXT
    );
  `);

  const insertStmt = db.prepare(`
    INSERT INTO archive_queue (id, title, kind, category, summary, suggested_tags_json, project_id, source, trigger_event, queries_json, should_archive, status, created_at, inferred_project_id, inferred_confidence, inferred_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertStmt.run('prop-test-1', '测试提案', '决策', '架构', '摘要内容', '[]', null, 'agent-propose', null, '[]', 1, 'pending', new Date().toISOString(), 'workspace-3a79b2006565', 'high', '命中项目名 "city-lord"');

  const row = db.prepare('SELECT * FROM archive_queue WHERE id = ?').get('prop-test-1');
  assert.equal(row.inferred_project_id, 'workspace-3a79b2006565', 'inferred_project_id saved');
  assert.equal(row.inferred_confidence, 'high', 'inferred_confidence saved');
  assert.equal(row.inferred_reason, '命中项目名 "city-lord"', 'inferred_reason saved');
  console.log('PASS Test 8: Database schema and inference fields persistence');

  db.close();
  try { fs.unlinkSync(tempDbPath); } catch (_) {}

  console.log('\nAll 8 archive project inference tests passed successfully.');
}

main().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
