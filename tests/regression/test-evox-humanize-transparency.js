
/**
 * EvoX citationTrace 自然语言转译与检索决策过程透明化 回归测试
 * 覆盖:
 * 1. humanizeHitReason 各种匹配组合的转译正确性
 * 2. buildRetrievalDecision 自适应截断与意图感知的转译正确性
 * 3. trustBadge.summary 零反馈文案与好评文案正确性
 * 4. GET /api/retrieve 响应体独立携带 retrievalDecision 与 citationTrace[].humanHitReason
 * 5. GET /api/evox/last-retrieval 状态持久化与回读
 * 6. GET /api/ask retrieval 结构与解释性字段集成
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const fs = require('fs');

const TEST_DB = path.join(__dirname, 'tmp_humanize_transparency.db');
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
const bkPath = path.resolve(__dirname, '../../backups/vault_pre_2b_cleanup_20260929.db');
if (fs.existsSync(bkPath)) {
  fs.copyFileSync(bkPath, TEST_DB);
}
process.env.AI_VAULT_DB = TEST_DB;

const store = require('../../store');
const {
  server,
  humanizeHitReason,
  buildRetrievalDecision,
  buildCitationItem,
  detectRetrievalIntent,
  computeAdaptiveCutoff
} = require('../../server');

async function main() {
  console.log('=== 1. humanizeHitReason 单元测试 ===');

  // 1.1 关键词匹配为主 + 精准匹配召回
  const h1 = humanizeHitReason('匹配关键词 [归档, 档建, 建议] 且 字词得分 1.00 且 精准匹配召回', ['归档', '档建', '建议'], '精准匹配召回', 0.95);
  console.log('  1.1 关键词+精准:', h1);
  assert(h1.includes('因为任务里提到了「归档」「档建」「建议」'), '应提取关键词并以自然语言说明');
  assert(h1.includes('且是精确匹配到的结果'), '精准匹配应带后缀说明');

  // 1.2 语义相似度主导 + 精准匹配召回
  const h2 = humanizeHitReason('语义相似度 0.88 且 精准匹配召回', [], '精准匹配召回', 0.88, { vectorScore: 0.88 });
  console.log('  1.2 语义+精准:', h2);
  assert(h2.includes('内容主题和当前任务的语义高度吻合'), '无关键词时语义主导应自然描述');
  assert(h2.includes('且是精确匹配到的结果'), '应带精确匹配后缀');

  // 1.3 关键词匹配 + 宽泛探索召回
  const h3 = humanizeHitReason('匹配关键词 [限流, 熔断] 且 语义相似度 0.75 且 宽泛探索召回', ['限流', '熔断'], '宽泛探索召回', 0.82);
  console.log('  1.3 关键词+宽泛:', h3);
  assert(h3.includes('因为任务里提到了「限流」「熔断」'), '应正确包含关键词');
  assert(h3.includes('并在广泛探索中被关联召回'), '宽泛召回应体现关联探索');

  // 1.4 从纯技术字符串自动提取并转译
  const h4 = humanizeHitReason('匹配关键词 [部署, 回滚] 且 字词得分 0.85 且 精准匹配召回');
  console.log('  1.4 字符串自解析:', h4);
  assert(h4.includes('因为任务里提到了「部署」「回滚」'), '纯字符串应能正则提取关键词');
  assert(h4.includes('且是精确匹配到的结果'), '纯字符串应能正则提取精准模式');

  // 1.5 兜底相关度
  const h5 = humanizeHitReason('hybrid综合相关度匹配');
  console.log('  1.5 兜底上下文匹配:', h5);
  assert(h5.includes('内容与当前任务的上下文高度吻合'), '兜底应自然友好');

  console.log('✓ humanizeHitReason 单元测试全部通过\n');

  console.log('=== 2. buildRetrievalDecision 单元测试 ===');

  // 2.1 真实算法检验：精准模式下，候选充足(6条)且在第3条后出现断崖(0.91 -> 0.30)
  // 严格遵守安全护栏：minK=3, maxK=6，即使第2条分低，也必须保底至少3条！
  const preciseCliffCandidates = [
    { id: '1', score: 0.95, pureRelevance: 0.95 },
    { id: '2', score: 0.93, pureRelevance: 0.93 },
    { id: '3', score: 0.91, pureRelevance: 0.91 },
    { id: '4', score: 0.30, pureRelevance: 0.30 },
    { id: '5', score: 0.25, pureRelevance: 0.25 },
    { id: '6', score: 0.20, pureRelevance: 0.20 }
  ];
  const cutoffResult1 = computeAdaptiveCutoff(preciseCliffCandidates, '系统流量保护');
  assert.strictEqual(cutoffResult1.meta.minK, 3, 'Precise 模式下限 minK 必须为 3');
  assert.strictEqual(cutoffResult1.meta.maxK, 6, 'Precise 模式上限 maxK 必须为 6（具备往上扩展到6条的空间）');
  assert.strictEqual(cutoffResult1.meta.chosenK, 3, '断崖出现在第3条后，chosenK 必须为 3，决不能击穿保底下限');
  assert.strictEqual(cutoffResult1.meta.elbowAt, 3);
  assert.strictEqual(cutoffResult1.meta.reason, 'elbow_cliff_drop');

  const d1 = buildRetrievalDecision(cutoffResult1.meta, '系统流量保护', preciseCliffCandidates.length);
  console.log('  2.1 精准断崖截断 summary:', d1.summary);
  console.log('  2.1 精准断崖截断 detail:', d1.detail);
  assert(d1.summary.includes('检索到第 3 条时，相关性明显下降，所以在这里停住了'));
  assert(d1.detail.includes('断崖截断点: 第 3 条'));
  assert(d1.detail.includes('自适应范围: 3~6 条'));

  // 2.2 真实算法检验：精准模式下，高质量候选持续到第5条(0.95, 0.93, 0.92, 0.91, 0.90 -> 0.30)
  // 验证精准模式切实具备从 3 条向上扩展至 6 条的能力！
  const preciseExtendedCandidates = [
    { id: '1', score: 0.95, pureRelevance: 0.95 },
    { id: '2', score: 0.93, pureRelevance: 0.93 },
    { id: '3', score: 0.92, pureRelevance: 0.92 },
    { id: '4', score: 0.91, pureRelevance: 0.91 },
    { id: '5', score: 0.90, pureRelevance: 0.90 },
    { id: '6', score: 0.30, pureRelevance: 0.30 }
  ];
  const cutoffResult2 = computeAdaptiveCutoff(preciseExtendedCandidates, '故障排查深度经验');
  assert.strictEqual(cutoffResult2.meta.minK, 3);
  assert.strictEqual(cutoffResult2.meta.maxK, 6);
  assert.strictEqual(cutoffResult2.meta.chosenK, 5, '高相关性经验延伸至第5条时，自适应算法应扩展选取5条');
  assert.strictEqual(cutoffResult2.meta.elbowAt, 5);

  const d2 = buildRetrievalDecision(cutoffResult2.meta, '故障排查深度经验', preciseExtendedCandidates.length);
  console.log('  2.2 精准扩展截断 summary:', d2.summary);
  console.log('  2.2 精准扩展截断 detail:', d2.detail);
  assert(d2.summary.includes('检索到第 5 条时，相关性明显下降，所以在这里停住了'));
  assert(d2.detail.includes('自适应范围: 3~6 条'));

  // 2.3 真实算法检验：启发式宽泛探索（包含概览/架构）达到上限（minK=6, maxK=12）
  const broadCandidates = Array.from({ length: 15 }, (_, i) => ({
    id: 'b' + i,
    score: 0.95 - i * 0.005,
    pureRelevance: 0.95 - i * 0.005
  }));
  const cutoffResult3 = computeAdaptiveCutoff(broadCandidates, '系统架构概览与核心总结');
  assert.strictEqual(cutoffResult3.meta.intent, 'broad');
  assert.strictEqual(cutoffResult3.meta.minK, 6, 'Broad 模式下限 minK 必须为 6');
  assert.strictEqual(cutoffResult3.meta.maxK, 12, 'Broad 模式上限 maxK 必须为 12');
  assert.strictEqual(cutoffResult3.meta.chosenK, 12);
  assert.strictEqual(cutoffResult3.meta.reason, 'max_reached');

  const d3 = buildRetrievalDecision(cutoffResult3.meta, '系统架构概览与核心总结', broadCandidates.length);
  console.log('  2.3 宽泛探索达到上限 summary:', d3.summary);
  assert(d3.summary.includes('这是一个综合性问题，检索放宽到了 12 条以覆盖更全面的信息'));
  assert(d3.detail.includes('根据你的问题包含概览/汇总类词汇，采用了更宽泛的检索模式'));

  // 2.4 候选数量较少 (小于 minK=3 时全量保留)
  const fewCandidates = [{ id: 'f1', score: 0.9, pureRelevance: 0.9 }, { id: 'f2', score: 0.8, pureRelevance: 0.8 }];
  const cutoffResult4 = computeAdaptiveCutoff(fewCandidates, '极少记录查询');
  assert.strictEqual(cutoffResult4.meta.chosenK, 2);
  assert.strictEqual(cutoffResult4.meta.reason, 'candidates_le_min_k');

  const d4 = buildRetrievalDecision(cutoffResult4.meta, '极少记录查询', fewCandidates.length);
  console.log('  2.4 候选较少 summary:', d4.summary);
  assert(d4.summary.includes('候选经验数量较少（共 2 条），已全部保留展示'));

  console.log('✓ buildRetrievalDecision 真实算法集成测试全部通过\n');

  console.log('=== 3. trustBadge 凭据文案自然化测试 ===');

  // 3.1 零反馈核心经验
  const docZeroFeedback = {
    id: 'note-001',
    title: '架构决策：SQLite存储层',
    kind: '决策',
    kindTier: 'permanent',
    hitCount: 5,
    helpfulCount: 0,
    unhelpfulCount: 0
  };
  const c1 = buildCitationItem(docZeroFeedback, 'SQLite', ['sqlite'], 'hybrid', 'precise');
  console.log('  3.1 零反馈凭据文案:', c1.trustBadge.summary);
  assert(c1.trustBadge.summary.includes('高信度核心经验 · 累计复用 5 次，暂无用户反馈'), '零反馈时文案应自然说明暂无反馈');

  // 3.2 有好评反馈经验
  const docWithFeedback = {
    id: 'note-002',
    title: '部署与发布 SOP',
    kind: 'SOP',
    kindTier: 'permanent',
    hitCount: 7,
    helpfulCount: 2,
    unhelpfulCount: 0
  };
  const c2 = buildCitationItem(docWithFeedback, '部署', ['部署'], 'hybrid', 'precise');
  console.log('  3.2 有反馈凭据文案:', c2.trustBadge.summary);
  assert(c2.trustBadge.summary.includes('已验证 · 100%好评 (2/2) · 累计复用 7 次'), '有好评反馈时格式应保持一致');

  console.log('✓ trustBadge 凭据文案测试全部通过\n');

  console.log('=== 4. HTTP API 集成测试 ===');
  await new Promise(r => server.listening ? r() : server.once('listening', r));
  const port = server.address().port;
  const token = store.getTokenPlaintext();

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

  // 4.1 测试 GET /api/retrieve
  const retrieveRes = await apiGet('/api/retrieve?q=' + encodeURIComponent('系统架构概览') + '&project=personal-vault');
  assert.strictEqual(retrieveRes.status, 200, 'GET /api/retrieve 应返回 200');
  const retrieveData = retrieveRes.body;

  // 检查独立的 retrievalDecision
  assert(retrieveData.retrievalDecision, '响应体中必须存在独立的 retrievalDecision 字段');
  assert(typeof retrieveData.retrievalDecision.summary === 'string', 'retrievalDecision 应包含自然语言 summary');
  assert(typeof retrieveData.retrievalDecision.detail === 'string', 'retrievalDecision 应包含自然语言 detail');
  assert.strictEqual(retrieveData.retrievalDecision.intent, 'broad', '根据问题包含概览应感知为 broad');
  console.log('  ✓ GET /api/retrieve retrievalDecision: ' + retrieveData.retrievalDecision.summary);

  // 检查 citationTrace[].humanHitReason
  if (retrieveData.citationTrace && retrieveData.citationTrace.length > 0) {
    const firstCite = retrieveData.citationTrace[0];
    assert(firstCite.hitReason, 'citationTrace 项保留原始 hitReason');
    assert(firstCite.humanHitReason, 'citationTrace 项必须包含 humanHitReason');
    assert(firstCite.trustBadge, 'citationTrace 项必须包含 trustBadge');
    console.log('  ✓ 原始 hitReason: ' + firstCite.hitReason);
    console.log('  ✓ 转译 humanHitReason: ' + firstCite.humanHitReason);
  }

  // 4.2 测试 GET /api/evox/last-retrieval
  const lastRes = await apiGet('/api/evox/last-retrieval?project=personal-vault');
  assert.strictEqual(lastRes.status, 200, 'GET /api/evox/last-retrieval 应返回 200');
  const lastData = lastRes.body;
  assert(lastData.lastRetrieval, '应记录上次检索状态');
  assert.strictEqual(lastData.lastRetrieval.query, '系统架构概览', '记录的检索 query 应吻合');
  assert(lastData.lastRetrieval.retrievalDecision, '记录的状态中应有 retrievalDecision');
  console.log('  ✓ GET /api/evox/last-retrieval 回读成功');

  // 4.3 测试 GET /api/ask
  const askRes = await apiGet('/api/ask?q=' + encodeURIComponent('归档建议') + '&project=personal-vault');
  assert.strictEqual(askRes.status, 200, 'GET /api/ask 应返回 200');
  const askData = askRes.body;
  if (askData.retrieval) {
    assert(askData.retrieval.retrievalDecision, 'ask 的 retrieval 中应有 retrievalDecision');
    if (askData.retrieval.citationTrace && askData.retrieval.citationTrace.length > 0) {
      assert(askData.retrieval.citationTrace[0].humanHitReason, 'ask citationTrace 项应有 humanHitReason');
    }
    console.log('  ✓ GET /api/ask retrieval 成功整合解释性字段');
  }

  console.log('\n======================================================');
  console.log('ALL EVOX HUMANIZE & TRANSPARENCY REGRESSION TESTS PASSED!');
  console.log('======================================================');

  try {
    if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
    if (fs.existsSync(TEST_DB + '-wal')) fs.unlinkSync(TEST_DB + '-wal');
    if (fs.existsSync(TEST_DB + '-shm')) fs.unlinkSync(TEST_DB + '-shm');
  } catch {}

  process.exit(0);
}

main().catch(err => {
  console.error('测试失败:', err);
  process.exit(1);
});
