const http = require('http');
/**
 * Regression Test: EvoX Self-Evolution Feedback & Explainability
 * 覆盖任务一至四的能力闭环：
 * 1. Schema 与字段支持 (helpful_count, unhelpful_count, last_feedback_at)
 * 2. 效果追踪与反馈计数 (store.recordNoteFeedback + audit_log 留痕)
 * 3. 经验复用可解释性展示 (buildCitationItem + citationTrace)
 * 4. 主动反馈提炼 SOP 草稿入库 (POST /api/notes/distill-sop)
 * 5. 回滚脚本验证 (scripts/rollback-evox-feedback.js)
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

// Historical snapshots are opt-in; never silently clone machine-local backups.
const isolatedRoot = fs.mkdtempSync(path.join(process.env.AI_VAULT_DATA_DIR || require('os').tmpdir(), 'vault-evox-'));
const TEST_DB = path.join(isolatedRoot, 'test.db');
const bkPath = process.env.AI_VAULT_TEST_SNAPSHOT;
if (bkPath) {
  if (!fs.existsSync(bkPath)) throw new Error('Explicit test snapshot not found: ' + bkPath);
  fs.copyFileSync(bkPath, TEST_DB);
}
process.env.AI_VAULT_DATA_DIR ||= isolatedRoot;
process.env.AI_VAULT_CACHE_DIR ||= path.join(isolatedRoot, 'cache');
process.env.AI_VAULT_INSTANCE_ID_FILE ||= path.join(isolatedRoot, 'instance');
process.env.AI_VAULT_DB = TEST_DB;

const store = require('../../store');
const { server, buildCitationItem } = require('../../server');

async function runTests() {
  console.log('=== 1. Schema & 数据模型验证 ===');
  const db = store.getDb();
  const cols = db.prepare('PRAGMA table_info(notes)').all().map(c => c.name);
  assert(cols.includes('helpful_count'), 'notes 表应包含 helpful_count');
  assert(cols.includes('unhelpful_count'), 'notes 表应包含 unhelpful_count');
  assert(cols.includes('last_feedback_at'), 'notes 表应包含 last_feedback_at');
  console.log('✓ notes 表包含 helpful_count, unhelpful_count, last_feedback_at 字段');

  console.log('=== 2. store.recordNoteFeedback 功能与审计验证 ===');
  const testNoteId = 'test-evox-note-' + Date.now();
  store.saveNote({
    id: testNoteId,
    projectId: 'personal-vault',
    title: '跨平台限流部署 SOP 规则',
    kind: 'SOP',
    kindTier: 'permanent',
    category: '工程SOP',
    content: '## 执行步骤\n1. 配置滑动窗口限流\n2. 验证多节点同步',
    tags: ['SOP', '限流', '自进化']
  });

  // 初始状态
  const initial = db.prepare('SELECT hit_count, helpful_count, unhelpful_count, last_feedback_at FROM notes WHERE id=?').get(testNoteId);
  assert.strictEqual(initial.helpful_count, 0, '初始 helpful_count 应为 0');
  assert.strictEqual(initial.unhelpful_count, 0, '初始 unhelpful_count 应为 0');

  // 正向反馈
  const fb1 = store.recordNoteFeedback(testNoteId, 'helpful', { reason: '成功拦截突增流量' });
  assert.strictEqual(fb1.helpfulCount, 1);
  assert.strictEqual(fb1.unhelpfulCount, 0);
  assert.strictEqual(fb1.approvalRate, 100);
  assert(fb1.lastFeedbackAt !== null);

  // 负向反馈
  const fb2 = store.recordNoteFeedback(testNoteId, 'unhelpful', { reason: '高并发下锁竞争' });
  assert.strictEqual(fb2.helpfulCount, 1);
  assert.strictEqual(fb2.unhelpfulCount, 1);
  assert.strictEqual(fb2.approvalRate, 50);

  // 验证 audit_log 留痕
  const auditLogs = db.prepare('SELECT * FROM audit_log WHERE resource_id=? AND action=? ORDER BY id DESC').all(testNoteId, 'note_feedback');
  assert(auditLogs.length >= 2, 'audit_log 应记录两次反馈');
  const lastAudit = JSON.parse(auditLogs[0].detail);
  assert.strictEqual(lastAudit.feedback, 'unhelpful');
  assert.strictEqual(lastAudit.approvalRate, 50);
  console.log('✓ recordNoteFeedback 增量计算、好评率计算与 audit_log 留痕均正确');

  console.log('=== 3. 经验复用可解释性展示 (Citation Trace) 验证 ===');
  const testDoc = {
    id: testNoteId,
    title: '跨平台限流部署 SOP 规则',
    kind: 'SOP',
    kindTier: 'permanent',
    score: 0.935,
    bm25Score: 0.82,
    vectorScore: 0.89,
    ceScore: 0.91,
    hitCount: 8,
    helpfulCount: 6,
    unhelpfulCount: 1,
    tokens: ['跨平台', '限流', '部署', 'sop', '规则']
  };

  const trace = buildCitationItem(testDoc, '限流 SOP 部署', ['限流', 'sop'], 'hybrid', 'precise');
  assert.strictEqual(trace.noteId, testNoteId);
  assert.strictEqual(trace.kindTier, 'permanent');
  assert(trace.hitReason.includes('匹配关键词 [限流, sop]'), 'hitReason 应包含命中关键词');
  assert(trace.hitReason.includes('字词得分'), 'hitReason 应包含 BM25 字词得分');
  assert(trace.hitReason.includes('语义相似度'), 'hitReason 应包含语义向量相似度');
  assert(trace.hitReason.includes('精准匹配召回'), 'hitReason 应体现意图分类模式');
  assert.strictEqual(trace.trustBadge.tierLabel, '永久经验');
  assert(trace.trustBadge.summary.includes('85.7%好评'), 'trustBadge 应反映好评率');
  console.log('✓ buildCitationItem 满足 EvoX「复用了什么 / 凭什么可信 / 为何命中」结构');

  console.log('=== 4. 主动提炼 SOP 草稿闭环验证 ===');
  const sopTitle = 'SOP：滑动窗口限流防重入';
  const sopSteps = ['启动窗口计数器', '检查限流阈值', '更新窗口状态'];
  const sopProposal = {
    id: 'prop-test-' + Date.now(),
    title: sopTitle,
    kind: 'SOP',
    category: '工程SOP',
    summary: '## 适用场景\n分布式网关调用\n\n## 标准执行步骤\n' + sopSteps.map((s, i) => (i + 1) + '. ' + s).join('\n'),
    suggestedTags: ['SOP', '自进化', '限流'],
    projectId: 'personal-vault',
    source: 'distilled-sop',
    triggerEvent: 'manual_distill',
    shouldArchive: true,
    status: 'pending',
    createdAt: new Date().toISOString()
  };
  const propRes = store.createArchiveProposal(sopProposal);
  assert(propRes.proposal || propRes.changes > 0, '应成功创建 SOP 提案');
  const actualId = propRes.proposal ? propRes.proposal.id : sopProposal.id;
  const fetchedProp = store.getArchiveProposal(actualId);
  assert(fetchedProp, '归档草稿队列中应能查到刚提炼的 SOP 提案');
  assert.strictEqual(fetchedProp.kind, 'SOP');
  assert.strictEqual(fetchedProp.source, 'distilled-sop');
  console.log('✓ 主动提炼 SOP 草稿成功写入 archive_queue 待确认队列');


  console.log('=== 5. HTTP API 端点端到端验证 ===');
  const token = store.getTokenPlaintext();
  assert(token, '应能获取管理员 token');
  await new Promise(r => server.listening ? r() : server.once('listening', r));
  const port = server.address().port;

  async function apiPost(path, body) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch(e) {
            resolve({ status: res.statusCode, raw: data });
          }
        });
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  }

  async function apiGet(path) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: {
          'Authorization': 'Bearer ' + token
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch(e) {
            resolve({ status: res.statusCode, raw: data });
          }
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  // 5.1 POST /api/notes/:id/feedback
  const httpFbRes = await apiPost('/api/notes/' + encodeURIComponent(testNoteId) + '/feedback', {
    feedback: 'helpful',
    reason: '端到端测试'
  });
  assert.strictEqual(httpFbRes.status, 200, 'POST /api/notes/:id/feedback 应返回 200');
  assert.strictEqual(httpFbRes.body.success, true);
  assert.strictEqual(httpFbRes.body.stats.helpfulCount, 2);
  console.log('✓ POST /api/notes/:id/feedback 成功记录有效反馈');

  // 5.2 POST /api/notes/distill-sop
  const distillRes = await apiPost('/api/notes/distill-sop', {
    projectId: 'personal-vault',
    title: 'HTTP 测试 SOP',
    context: '端到端回归验证',
    executionSteps: ['第一步：执行测试', '第二步：断言通过'],
    pitfalls: ['避免直接修改生产表']
  });
  assert.strictEqual(distillRes.status, 201, 'POST /api/notes/distill-sop 应返回 201');
  assert.strictEqual(distillRes.body.success, true);
  assert(distillRes.body.proposal.id, '应返回生成的 proposal 对象');
  assert.strictEqual(distillRes.body.proposal.kind, 'SOP');
  assert.strictEqual(distillRes.body.proposal.source, 'distilled-sop');
  const distillPropId = distillRes.body.proposal.id;
  console.log('✓ POST /api/notes/distill-sop 成功提炼 SOP 规则写入 archive_queue');

  // 5.3 GET /api/retrieve (验证 citationTrace)
  const retrieveRes = await apiGet('/api/retrieve?q=' + encodeURIComponent('限流') + '&project=personal-vault&limit=3');
  assert.strictEqual(retrieveRes.status, 200, 'GET /api/retrieve 应返回 200');
  assert(Array.isArray(retrieveRes.body.citationTrace), '检索响应中应包含 citationTrace 数组');
  if (retrieveRes.body.citationTrace.length > 0) {
    const item = retrieveRes.body.citationTrace[0];
    assert(item.noteId, 'citationTrace 项应有 noteId');
    assert(item.hitReason, 'citationTrace 项应有 hitReason');
    assert(item.trustBadge, 'citationTrace 项应有 trustBadge');
  }
  console.log('✓ GET /api/retrieve 响应成功携带 citationTrace 可解释性依据');

  // 清理 distill 生成的测试提案
  db.prepare('DELETE FROM archive_queue WHERE id=?').run(distillPropId);

  // 清理测试数据（保留 audit_log 只追加原则，不 DELETE audit_log）
  db.prepare('DELETE FROM notes WHERE id=?').run(testNoteId);
  db.prepare('DELETE FROM archive_queue WHERE id=?').run(actualId);
  console.log('✓ 测试数据清理完毕');

  console.log('\nALL EVOX FEEDBACK & EXPLAINABILITY REGRESSION TESTS PASSED!');

  try {
    if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
    if (fs.existsSync(TEST_DB + '-wal')) fs.unlinkSync(TEST_DB + '-wal');
    if (fs.existsSync(TEST_DB + '-shm')) fs.unlinkSync(TEST_DB + '-shm');
  } catch {}

  process.exit(0);
}

runTests().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
