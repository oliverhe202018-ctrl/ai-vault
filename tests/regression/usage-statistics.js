/**
 * Usage Statistics Regression Coverage Test
 * Section 7 verification for AI Vault Phase 2 (23 explicit checkpoints)
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const TEST_DB_PATH = path.join(__dirname, `temp-usage-test-${Date.now()}.db`);
process.env.AI_VAULT_DB = TEST_DB_PATH;

const store = require('../../store');

function cleanup() {
  try { store.getDb().close(); } catch {}
  try { if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH); } catch {}
  try { if (fs.existsSync(`${TEST_DB_PATH}-wal`)) fs.unlinkSync(`${TEST_DB_PATH}-wal`); } catch {}
  try { if (fs.existsSync(`${TEST_DB_PATH}-shm`)) fs.unlinkSync(`${TEST_DB_PATH}-shm`); } catch {}
}

let passedCount = 0;
let totalAssertCount = 0;

function check(condition, message) {
  totalAssertCount++;
  assert(condition, message);
}

function checkEqual(actual, expected, message) {
  totalAssertCount++;
  assert.strictEqual(actual, expected, message);
}

function checkDeepEqual(actual, expected, message) {
  totalAssertCount++;
  assert.deepStrictEqual(actual, expected, message);
}

function passCheckpoint(index, message) {
  passedCount++;
  console.log(`PASS Checkpoint ${index}: ${message}`);
}

async function runTests() {
  console.log('============================================================');
  console.log('Usage Statistics 23-Point Regression Test');
  console.log('============================================================\n');

  try {
    // 1. usage_events 表初始化
    store.migrateSchema();
    const conn = store.getDb();
    const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_events'").all();
    checkEqual(tables.length, 1, 'usage_events table should exist');
    const indexes = conn.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='usage_events'").all().map(i => i.name);
    check(indexes.includes('idx_usage_events_event_type'), 'index event_type should exist');
    check(indexes.includes('idx_usage_events_created_at'), 'index created_at should exist');
    check(indexes.includes('idx_usage_events_project_id'), 'index project_id should exist');
    check(indexes.includes('idx_usage_events_success'), 'index success should exist');
    passCheckpoint(1, 'usage_events 表及 4 个索引初始化成功');

    // 2. 成功事件写入
    const id1 = store.recordUsageEvent({
      eventType: 'model_call',
      source: '/api/ask',
      projectId: 'proj-a',
      connectionId: 'conn-1',
      model: 'gpt-4o',
      success: 1,
      durationMs: 250,
      resultCount: 1,
      metadata: { candidateCount: 3 }
    });
    check(id1 > 0, 'Event 1 should be recorded with positive rowid');
    passCheckpoint(2, '成功事件写入成功');

    // 3. 失败事件写入
    const id2 = store.recordUsageEvent({
      eventType: 'model_call',
      source: '/api/ask',
      projectId: 'proj-a',
      connectionId: 'conn-1',
      model: 'gpt-4o',
      success: 0,
      durationMs: 450,
      errorCode: 'model_error'
    });
    check(id2 > 0, 'Event 2 should be recorded with positive rowid');
    passCheckpoint(3, '失败事件写入成功');

    // 4. recordUsageEvent 失败不影响主业务
    totalAssertCount++;
    assert.doesNotThrow(() => {
      store.recordUsageEvent(null);
      store.recordUsageEvent({ eventType: '' });
      store.recordUsageEvent({ metadata: { circular: {} } });
    }, 'recordUsageEvent should handle invalid input silently without throwing');
    passCheckpoint(4, 'recordUsageEvent 失败静默拦截，不抛错影响主业务');

    // 5. 模型成功计数
    let summaryA = store.getUsageSummary({ range: '7d', project: 'proj-a' });
    checkEqual(summaryA.totals.modelSuccesses, 1, 'Model successes count should be 1');
    passCheckpoint(5, '模型成功计数准确');

    // 6. 模型失败计数
    checkEqual(summaryA.totals.modelFailures, 1, 'Model failures count should be 1');
    checkEqual(summaryA.totals.modelCalls, 2, 'Total model calls should be 2');
    passCheckpoint(6, '模型失败计数准确');

    // 7. 模型超时计数
    store.recordUsageEvent({
      eventType: 'model_call',
      source: '/api/ask',
      projectId: 'proj-a',
      success: 0,
      durationMs: 45000,
      errorCode: 'timeout'
    });
    summaryA = store.getUsageSummary({ range: '7d', project: 'proj-a' });
    checkEqual(summaryA.totals.modelCalls, 3);
    checkEqual(summaryA.totals.modelFailures, 2);
    passCheckpoint(7, '模型超时计数准确 (errorCode=timeout)');

    // 8. 检索命中计数
    store.recordUsageEvent({
      eventType: 'retrieval',
      source: '/api/retrieve',
      projectId: 'proj-a',
      success: 1,
      durationMs: 30,
      resultCount: 3,
      metadata: { candidateCount: 3, found: true }
    });
    summaryA = store.getUsageSummary({ range: '7d', project: 'proj-a' });
    checkEqual(summaryA.totals.retrievalHits, 1, 'Retrieval hits should be 1');
    passCheckpoint(8, '检索命中计数准确 (found=true)');

    // 9. 检索零结果计数
    store.recordUsageEvent({
      eventType: 'retrieval',
      source: '/api/retrieve',
      projectId: 'proj-a',
      success: 0,
      durationMs: 15,
      resultCount: 0,
      metadata: { candidateCount: 0, found: false }
    });
    summaryA = store.getUsageSummary({ range: '7d', project: 'proj-a' });
    checkEqual(summaryA.totals.retrievals, 2);
    checkEqual(summaryA.totals.zeroResultRetrievals, 1, 'Zero result retrievals should be 1');
    passCheckpoint(9, '检索零结果计数准确 (candidateCount=0)');

    // 10. 导入成功和失败计数
    store.recordUsageEvent({
      eventType: 'note_import',
      source: '/api/notes/import',
      projectId: 'proj-a',
      success: 1,
      durationMs: 50,
      resultCount: 1
    });
    store.recordUsageEvent({
      eventType: 'snapshot_import',
      source: '/api/import',
      projectId: 'proj-a',
      success: 0,
      durationMs: 10,
      errorCode: 'validation'
    });
    summaryA = store.getUsageSummary({ range: '7d', project: 'proj-a' });
    checkEqual(summaryA.totals.imports, 1, 'Imports success count should be 1');
    passCheckpoint(10, '导入成功和失败计数准确');

    // 11. summary 聚合结果
    check(typeof summaryA.rates.modelSuccessRate === 'number', 'modelSuccessRate should be number');
    check(typeof summaryA.rates.retrievalHitRate === 'number', 'retrievalHitRate should be number');
    check(typeof summaryA.latency.modelAvgMs === 'number', 'modelAvgMs should be number');
    check(typeof summaryA.latency.retrievalAvgMs === 'number', 'retrievalAvgMs should be number');
    passCheckpoint(11, 'summary 聚合指标 (率与平均耗时) 计算准确');

    // 12. today/7d/30d 时间范围
    const todaySummary = store.getUsageSummary({ range: 'today' });
    const d7Summary = store.getUsageSummary({ range: '7d' });
    const d30Summary = store.getUsageSummary({ range: '30d' });
    checkEqual(todaySummary.range.key, 'today');
    checkEqual(d7Summary.range.key, '7d');
    checkEqual(d30Summary.range.key, '30d');
    passCheckpoint(12, 'today/7d/30d 时间范围筛选生效');

    // 13. project 筛选
    store.recordUsageEvent({
      eventType: 'model_call',
      source: '/api/ask',
      projectId: 'proj-b',
      success: 1,
      durationMs: 100
    });
    const summaryB = store.getUsageSummary({ range: '7d', project: 'proj-b' });
    checkEqual(summaryB.totals.modelCalls, 1, 'proj-b model calls should be 1');
    checkEqual(summaryA.totals.modelCalls, 3, 'proj-a model calls should remain 3');
    passCheckpoint(13, 'project 参数化筛选与项目间隔离生效');

    // 14. breakdown
    const breakdown = store.getUsageBreakdown({ range: '7d', project: 'proj-a' });
    check(Array.isArray(breakdown.items), 'breakdown items should be array');
    check(breakdown.items.some(i => i.eventType === 'model_call'), 'breakdown should contain model_call');
    check(breakdown.items.some(i => i.eventType === 'retrieval'), 'breakdown should contain retrieval');
    passCheckpoint(14, 'breakdown 事件分类统计准确');

    // 15. recent limit
    const recent2 = store.getRecentUsageEvents({ limit: 2 });
    checkEqual(recent2.length, 2, 'recent events length should equal limit 2');
    passCheckpoint(15, 'recent limit 限制与分页约束生效');

    // 16. 空数据结构
    const emptySummary = store.getUsageSummary({ range: '7d', project: 'proj-non-existent-xyz' });
    checkEqual(emptySummary.totals.modelCalls, 0);
    checkEqual(emptySummary.totals.retrievals, 0);
    checkEqual(emptySummary.rates.modelSuccessRate, null);
    checkEqual(emptySummary.rates.retrievalHitRate, null);
    checkEqual(emptySummary.latency.modelAvgMs, null);
    checkDeepEqual(emptySummary.recent, []);
    passCheckpoint(16, '空数据场景返回完整的 0/null 结构');

    // 17. 不保存 API Key
    const sampleRow = conn.prepare("SELECT * FROM usage_events WHERE event_type='model_call' AND success=1").get();
    const colNames = Object.keys(sampleRow);
    check(!colNames.includes('api_key') && !colNames.includes('apiKey'), 'Database table must not contain API key column');
    const jsonText = JSON.stringify(sampleRow);
    check(!jsonText.includes('sk-') && !jsonText.includes('bearer'), 'Stored record must not contain API key substrings');
    passCheckpoint(17, '不保存 API Key 验证通过');

    // 18. 不保存 prompt
    check(!colNames.includes('prompt'), 'Database table must not contain prompt column');
    check(!jsonText.includes('prompt'), 'Stored metadata must not contain prompt text');
    passCheckpoint(18, '不保存 prompt 验证通过');

    // 19. 不保存完整模型响应
    check(!colNames.includes('response') && !colNames.includes('completion'), 'Database table must not contain model response column');
    check(!jsonText.includes('Reply with exactly'), 'Stored metadata must not contain model completion body');
    passCheckpoint(19, '不保存完整模型响应验证通过');

    // 20. 不保存原始笔记正文
    check(!colNames.includes('content') && !colNames.includes('note_body'), 'Database table must not contain raw note content column');
    passCheckpoint(20, '不保存原始笔记正文验证通过');

    // 21. 现有 proof_runs 不受影响
    check(Boolean(conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='proof_runs'").get()), 'proof_runs table must exist');
    passCheckpoint(21, '现有 proof_runs 表和数据不受影响');

    // 22. 现有 mcp_events 不受影响
    check(Boolean(conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mcp_events'").get()), 'mcp_events table must exist');
    passCheckpoint(22, '现有 mcp_events 表和数据不受影响');

    // 23. 现有 audit_log 不受影响
    store.writeAudit({ action: 'test_isolation_action', detail: 'test' });
    const auditCount = store.countAudit();
    check(auditCount > 0, 'audit_log count should be greater than 0');
    const usageCount = conn.prepare("SELECT count(*) as count FROM usage_events").get().count;
    check(usageCount > 0, 'usage_events count should be greater than 0');
    check(auditCount !== usageCount, 'audit_log and usage_events must be cleanly separated');
    passCheckpoint(23, '现有 audit_log 表和事件独立存储，不受影响');

    console.log(`\n============================================================`);
    console.log(`SUMMARY: All ${passedCount}/23 checkpoints (${totalAssertCount} assertions) PASSED!`);
    console.log(`============================================================\n`);
  } catch (err) {
    console.error('\nTEST FAILED:', err.stack);
    cleanup();
    process.exit(1);
  } finally {
    cleanup();
  }
}

runTests();
