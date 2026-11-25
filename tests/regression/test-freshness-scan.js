// [P1-B] 新鲜度扫描回归测试：验证不同阈值下的笔记标记、高频过时标记、提案类型区分
// 运行方式：node tests/regression/test-freshness-scan.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-freshness-'));
process.env.AI_VAULT_DB = path.join(tmpDir, 'fixture.db');
const store = require('../../store');
const freshnessScan = require('../../freshness-scan');

const db = store.getDb();
db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('personal-vault', 'Personal AI Vault', '2026-01-01T00:00:00Z')").run();
let passed = 0, failed = 0;

function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log('='.repeat(60));
console.log('P1-B 新鲜度扫描回归测试');
console.log('='.repeat(60));

// 准备测试数据：创建不同新鲜度状态的 permanent 笔记
const now = new Date('2026-08-06T12:00:00Z');
const oldDate = new Date(now.getTime() - 120 * 24 * 60 * 60 * 1000).toISOString(); // 120 天前
const recentDate = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000).toISOString(); // 10 天前
const coreOldDate = new Date(now.getTime() - 70 * 24 * 60 * 60 * 1000).toISOString(); // 70 天前（超过 60 天核心阈值）

const testIds = [];
function insertTestNote(id, title, kind, tier, updatedAt, hitCount, lastHitAt) {
  testIds.push(id);
  db.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,kind_tier,merged_to)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, 'personal-vault', title, kind, '测试', '内容', '[]', 'test', 50, '', 0,
    hitCount || 0, lastHitAt || null, updatedAt, updatedAt, tier, null);
}

// 笔记 1: 过时的 regular permanent（120天未更新，超 90 天阈值）
insertTestNote('test-fresh-stale-regular', '测试过时permanent', '决策', 'permanent', oldDate, 0, null);
// 笔记 2: 过时的核心背景（70天未更新，超 60 天阈值）
insertTestNote('test-fresh-stale-core', '[项目背景-核心] 测试项目架构', '项目背景', 'permanent', coreOldDate, 0, null);
// 笔记 3: 最近更新的 permanent（不应被标记）
insertTestNote('test-fresh-recent', '测试新鲜permanent', '决策', 'permanent', recentDate, 0, null);
// 笔记 4: 高频检索但内容过时（hit_count=8, last_hit_at 近期, updated_at 120天前）
insertTestNote('test-fresh-high-freq-stale', '测试高频过时', '决策', 'permanent', oldDate, 8, recentDate);
// 笔记 5: 已合并的笔记（不应出现在扫描结果中）
insertTestNote('test-fresh-merged', '测试已合并', '决策', 'permanent', oldDate, 0, null);
db.prepare('UPDATE notes SET merged_to=? WHERE id=?').run('test-fresh-stale-regular', 'test-fresh-merged');

// 测试 1: 扫描结果正确识别过时笔记
console.log('\n--- 1. 扫描结果正确识别过时笔记 ---');
{
  const scan = freshnessScan.scanFreshnessCandidates({ now: now.toISOString() });
  const ids = scan.candidates.map(c => c.id);
  check('过时 regular permanent 被标记', ids.includes('test-fresh-stale-regular'));
  check('过时核心背景被标记', ids.includes('test-fresh-stale-core'));
  check('最近更新的不被标记', !ids.includes('test-fresh-recent'));
  check('已合并笔记不被标记', !ids.includes('test-fresh-merged'));
}

// 测试 2: 核心背景使用 60 天阈值
console.log('\n--- 2. 核心背景使用 60 天阈值 ---');
{
  const scan = freshnessScan.scanFreshnessCandidates({ now: now.toISOString() });
  const coreCandidate = scan.candidates.find(c => c.id === 'test-fresh-stale-core');
  check('核心背景候选存在', coreCandidate !== undefined);
  check('核心背景阈值为 60 天', coreCandidate && coreCandidate.thresholdDays === 60, `实际: ${coreCandidate && coreCandidate.thresholdDays}`);
  check('核心背景 isCoreBackground=true', coreCandidate && coreCandidate.isCoreBackground === true);
}

// 测试 3: regular permanent 使用 90 天阈值
console.log('\n--- 3. regular permanent 使用 90 天阈值 ---');
{
  const scan = freshnessScan.scanFreshnessCandidates({ now: now.toISOString() });
  const regularCandidate = scan.candidates.find(c => c.id === 'test-fresh-stale-regular');
  check('regular permanent 候选存在', regularCandidate !== undefined);
  check('regular 阈值为 90 天', regularCandidate && regularCandidate.thresholdDays === 90, `实际: ${regularCandidate && regularCandidate.thresholdDays}`);
  check('regular isCoreBackground=false', regularCandidate && regularCandidate.isCoreBackground === false);
}

// 测试 4: 高频检索+内容过时标记为最高优先级
console.log('\n--- 4. 高频检索+内容过时标记为最高优先级 ---');
{
  const scan = freshnessScan.scanFreshnessCandidates({ now: now.toISOString() });
  const highFreqCandidate = scan.candidates.find(c => c.id === 'test-fresh-high-freq-stale');
  check('高频过时候选存在', highFreqCandidate !== undefined);
  check('优先级为 high', highFreqCandidate && highFreqCandidate.priority === 'high', `实际: ${highFreqCandidate && highFreqCandidate.priority}`);
  check('hitCount=8', highFreqCandidate && highFreqCandidate.hitCount === 8);
  check('reason 包含"高频检索"', highFreqCandidate && highFreqCandidate.reason.includes('高频检索'));
  check('highPriorityCount >= 1', scan.highPriorityCount >= 1, `实际: ${scan.highPriorityCount}`);
}

// 测试 5: 非高频过时笔记为 normal 优先级
console.log('\n--- 5. 非高频过时笔记为 normal 优先级 ---');
{
  const scan = freshnessScan.scanFreshnessCandidates({ now: now.toISOString() });
  const normalCandidate = scan.candidates.find(c => c.id === 'test-fresh-stale-regular');
  check('优先级为 normal', normalCandidate && normalCandidate.priority === 'normal', `实际: ${normalCandidate && normalCandidate.priority}`);
  check('reason 不包含"高频检索"', normalCandidate && !normalCandidate.reason.includes('高频检索'));
}

// 测试 6: 归档建议草稿已下线 — runFreshnessScan 不再向 archive_queue 写入提案
console.log('\n--- 6. 归档建议草稿已下线：runFreshnessScan 不再写入 archive_queue ---');
{
  const beforeCount = db.prepare("SELECT COUNT(*) as n FROM archive_queue WHERE source='auto-freshness-scan'").get().n;
  const result = freshnessScan.runFreshnessScan({ now: now.toISOString() });
  const afterCount = db.prepare("SELECT COUNT(*) as n FROM archive_queue WHERE source='auto-freshness-scan'").get().n;
  check('返回 retired=true', result.retired === true);
  check('提案数组为空', Array.isArray(result.proposals) && result.proposals.length === 0);
  check('archive_queue 未新增记录', afterCount === beforeCount, `前: ${beforeCount} 后: ${afterCount}`);
}

// 测试 7: 幂等性 - 重复扫描依然保持零写入
console.log('\n--- 7. 幂等性：重复扫描保持零写入 ---');
{
  const beforeCount = db.prepare("SELECT COUNT(*) as n FROM archive_queue WHERE source='auto-freshness-scan'").get().n;
  const result = freshnessScan.runFreshnessScan({ now: now.toISOString() });
  const afterCount = db.prepare("SELECT COUNT(*) as n FROM archive_queue WHERE source='auto-freshness-scan'").get().n;
  check('提案数量不变', afterCount === beforeCount, `前: ${beforeCount} 后: ${afterCount}`);
  check('第二次也返回 retired=true', result.retired === true);
}

// 测试 8: 自定义阈值参数
console.log('\n--- 8. 自定义阈值参数 ---');
{
  // 用 1 天阈值，10 天前更新的笔记也应被标记为过时
  const scan = freshnessScan.scanFreshnessCandidates({ now: now.toISOString(), permanentDays: 1, coreDays: 1 });
  const ids = scan.candidates.map(c => c.id);
  check('阈值=1天时 10天前的笔记被标记', ids.includes('test-fresh-recent'), `候选: ${ids.join(',')}`);
}

// 测试 9: 已合并笔记被排除
console.log('\n--- 9. 已合并笔记被排除 ---');
{
  const scan = freshnessScan.scanFreshnessCandidates({ now: now.toISOString() });
  const ids = scan.candidates.map(c => c.id);
  check('已合并笔记不出现在候选中', !ids.includes('test-fresh-merged'));
}

// 清理测试数据
console.log('\n--- 清理测试数据 ---');
testIds.forEach(id => db.prepare('DELETE FROM notes WHERE id=?').run(id));
db.prepare("DELETE FROM archive_queue WHERE source='auto-freshness-scan'").run();
try { db.close(); } catch {}
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
check('清理完成', true);

console.log('\n' + '='.repeat(60));
console.log(`P1-B 新鲜度扫描: ${passed} passed, ${failed} failed`);
console.log('='.repeat(60));
process.exit(failed > 0 ? 1 : 0);
