// [P2] 入库前置校验回归测试：验证向量相似度检索、warning 字段、existing_note_id
// 运行方式：node tests/regression/test-similarity-check.js
const store = require('../../store');
const embedder = require('../../embedder');

const db = store.getDb();
let passed = 0, failed = 0;

function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

(async () => {
console.log('='.repeat(60));
console.log('P2 入库前置校验回归测试');
console.log('='.repeat(60));

const now = new Date().toISOString();
// 使用独立测试项目，避免与真实 permanent 笔记交叉
const testProject = `test-sim-project-${Date.now()}`;
// 插入测试项目（满足外键约束）
db.prepare('INSERT OR IGNORE INTO projects (id,name,description,color,created_at) VALUES (?,?,?,?,?)').run(
  testProject, 'P2测试项目', '临时测试用', '#999', now);

// 插入测试 permanent 笔记
const existingId = `test-sim-existing-${Date.now()}`;
const existingContent = 'AI Vault 是一个跨平台 AI 长期记忆系统，使用 SQLite 存储层和向量检索。核心架构包括笔记三层分类、归档队列和 MCP 桥接。';
db.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,kind_tier,merged_to)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  existingId, testProject, '测试现有permanent', '决策', '测试', existingContent, '[]', 'test', 200, '', 0, 0, null, now, now, 'permanent', null);

// 插入一条非 permanent 笔记（不应被匹配）
const litId = `test-sim-lit-${Date.now()}`;
db.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,kind_tier,merged_to)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  litId, testProject, '测试literature', '知识', '测试', existingContent, '[]', 'test', 200, '', 0, 0, null, now, now, 'literature', null);

// 构造 mock 向量
// 相似内容 → 高余弦相似度（>= 0.85）
// 不相似内容 → 低余弦相似度（< 0.85）
const dim = 512;
function makeVec(seed) {
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i++) v[i] = Math.sin(seed * (i + 1) * 0.01);
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  for (let i = 0; i < dim; i++) v[i] /= norm;
  return Array.from(v);
}

// 两个非常相似的向量（微小扰动）
const vecA = makeVec(1.0);
const vecB = makeVec(1.001); // 极小扰动 → 余弦相似度接近 1.0

// 不相似的向量
const vecC = makeVec(100.0);
const simAC = embedder.cosineSimilarity(vecA, vecC);

console.log(`  向量 sim(A,B)=${embedder.cosineSimilarity(vecA, vecB).toFixed(4)}  sim(A,C)=${simAC.toFixed(4)}`);

// 测试 1: 高相似度内容触发 warning
console.log('\n--- 1. 高相似度内容触发 warning ---');
{
  const result = await store.findSimilarPermanent('highly similar content', testProject, 'nonexistent-id', {
    queryEmbedding: vecA,
    existingEmbeddings: [vecB], // 对应 existingId 的 embedding
    threshold: 0.85
  });
  check('返回非 null', result !== null, `实际: ${JSON.stringify(result)}`);
  check('existingNoteId 正确', result && result.existingNoteId === existingId, `实际: ${result && result.existingNoteId}`);
  check('similarity >= 0.85', result && result.similarity >= 0.85, `实际: ${result && result.similarity}`);
  check('包含 existingTitle', result && result.existingTitle === '测试现有permanent');
}

// 测试 2: 低相似度内容不触发 warning
console.log('\n--- 2. 低相似度内容不触发 warning ---');
{
  const result = await store.findSimilarPermanent('completely different content', testProject, 'nonexistent-id', {
    queryEmbedding: vecC,
    existingEmbeddings: [vecA], // 对应 existingId 的 embedding
    threshold: 0.85
  });
  check('返回 null（相似度低于阈值）', result === null, `实际: ${JSON.stringify(result)}`);
}

// 测试 3: 排除非 permanent 笔记
console.log('\n--- 3. 排除非 permanent 笔记 ---');
{
  // 即使 literature 笔记内容完全相同，也不应被匹配
  const result = await store.findSimilarPermanent('test content', testProject, 'nonexistent-id', {
    queryEmbedding: vecA,
    existingEmbeddings: [vecB], // 只有第一个 permanent 笔记的 embedding
    threshold: 0.85
  });
  check('只匹配 permanent 笔记', result !== null);
  check('匹配的是 existingId', result && result.existingNoteId === existingId);
}

// 测试 4: 排除已合并笔记
console.log('\n--- 4. 排除已合并笔记 ---');
{
  const mergedId = `test-sim-merged-${Date.now()}`;
  db.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,kind_tier,merged_to)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mergedId, testProject, '测试已合并permanent', '决策', '测试', 'merged content', '[]', 'test', 50, '', 0, 0, null, now, now, 'permanent', existingId);
  // 查询应排除已合并笔记（SQL: COALESCE(merged_to, '') = ''）
  // 此时只有 existingId 一条未合并 permanent，mock 只需提供 1 个 embedding
  const result = await store.findSimilarPermanent('test', testProject, 'nonexistent-id', {
    queryEmbedding: vecA,
    existingEmbeddings: [vecB],
    threshold: 0.85
  });
  check('结果不为 null', result !== null);
  check('匹配 existingId 而非 mergedId', result && result.existingNoteId === existingId, `实际: ${result && result.existingNoteId}`);
  // 清理
  db.prepare('DELETE FROM notes WHERE id=?').run(mergedId);
}

// 测试 5: 排除自身（excludeNoteId）
console.log('\n--- 5. 排除自身 ---');
{
  const result = await store.findSimilarPermanent(existingContent, testProject, existingId, {
    queryEmbedding: vecA,
    existingEmbeddings: [],
    threshold: 0.85
  });
  check('排除自身后返回 null（无其他 permanent）', result === null, `实际: ${JSON.stringify(result)}`);
}

// 测试 6: 无 permanent 笔记时返回 null
console.log('\n--- 6. 无 permanent 笔记时返回 null ---');
{
  const result = await store.findSimilarPermanent('test', 'nonexistent-project-xyz', 'nonexistent-id', {
    queryEmbedding: vecA,
    existingEmbeddings: [],
    threshold: 0.85
  });
  check('无 permanent 笔记返回 null', result === null);
}

// 测试 7: 自定义阈值
console.log('\n--- 7. 自定义阈值 ---');
{
  // 用高阈值 0.999，即使相似也可能不触发
  const result = await store.findSimilarPermanent('test', testProject, 'nonexistent-id', {
    queryEmbedding: vecA,
    existingEmbeddings: [vecB],
    threshold: 0.999
  });
  const sim = embedder.cosineSimilarity(vecA, vecB);
  if (sim < 0.999) {
    check('阈值 0.999 时不触发', result === null, `sim=${sim}, 实际: ${JSON.stringify(result)}`);
  } else {
    check('阈值 0.999 时触发（sim >= 0.999）', result !== null);
  }
}

// 测试 8: embedder 不可用时优雅降级
console.log('\n--- 8. embedder 不可用时优雅降级 ---');
{
  // 不提供 mock embeddings，且 embedder 状态为 unavailable
  const status = embedder.getStatus();
  console.log(`  embedder status: ${status.status}`);
  if (status.status !== 'ready') {
    const result = await store.findSimilarPermanent('test content', testProject, 'nonexistent-id');
    check('embedder 不可用时返回 null', result === null, `实际: ${JSON.stringify(result)}`);
  } else {
    check('embedder 可用（跳过降级测试）', true);
  }
}

// 测试 9: 多条 permanent 时返回最高相似度
console.log('\n--- 9. 多条 permanent 时返回最高相似度 ---');
{
  const secondPermanentId = `test-sim-second-${Date.now()}`;
  db.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,kind_tier,merged_to)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    secondPermanentId, testProject, '测试第二个permanent', 'SOP', '测试', 'second content', '[]', 'test', 50, '', 0, 0, null, now, now, 'permanent', null);

  // 查询返回 2 条 permanent: [existingId, secondPermanentId]
  // vecA 与 vecB 高度相似（对应 existingId），与 vecC 不相似（对应 secondPermanentId）
  const result = await store.findSimilarPermanent('test', testProject, 'nonexistent-id', {
    queryEmbedding: vecA,
    existingEmbeddings: [vecB, vecC],
    threshold: 0.85
  });
  check('返回最高相似度匹配', result !== null);
  check('匹配的是 existingId（最高相似度）', result && result.existingNoteId === existingId, `实际: ${result && result.existingNoteId}`);
  check('similarity >= 0.85', result && result.similarity >= 0.85, `实际: ${result && result.similarity}`);

  // 清理
  db.prepare('DELETE FROM notes WHERE id=?').run(secondPermanentId);
}

// 清理测试数据
console.log('\n--- 清理测试数据 ---');
db.prepare('DELETE FROM notes WHERE id=?').run(existingId);
db.prepare('DELETE FROM notes WHERE id=?').run(litId);
db.prepare('DELETE FROM projects WHERE id=?').run(testProject);
check('清理完成', true);

console.log('\n' + '='.repeat(60));
console.log(`P2 入库前置校验: ${passed} passed, ${failed} failed`);
console.log('='.repeat(60));
process.exit(failed > 0 ? 1 : 0);
})(); // end async IIFE
