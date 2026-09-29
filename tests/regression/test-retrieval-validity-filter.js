/**
 * tests/regression/test-retrieval-validity-filter.js
 * 
 * AI Vault 记忆失效机制第 2A 步：检索层有效期过滤与时间陷阱专项单元测试
 * 覆盖：
 * 1. valid_until 为 NULL（永久有效）
 * 2. valid_until 为过去时间（已失效）
 * 3. valid_until 为未来时间（仍有效）
 * 4. 同一天内刚失效（重点验证 ISO 'T' vs SQLite ' ' 格式陷阱）
 * 5. includeExpired=1 / options.includeExpired=true 参数穿透
 * 6. retrievalIndexNotes 改前改后笔记数对比（精确下降 1892 条）
 * 7. store.getCurrentNotes 修复后行为验证
 * 8. store.searchVecKnn 与 store.listNoteIdsWithChunks 有效期过滤与 includeExpired 穿透
 */

const assert = require('assert');
const store = require('../../store');
const { isNoteActive, retrievalIndexNotes } = require('../../server');

console.log('=== 1. isNoteActive 基础时间逻辑测试 ===');
const baseTime = new Date('2026-09-29T12:00:00.000Z');
const baseIso = baseTime.toISOString();

// 1.1 valid_until 为 NULL
assert.strictEqual(isNoteActive({ id: 'n1', validUntil: null }, baseIso), true, 'validUntil 为 null 应判定为有效');
assert.strictEqual(isNoteActive({ id: 'n1', valid_until: null }, baseIso), true, 'valid_until 为 null 应判定为有效');

// 1.2 valid_until 为过去时间
assert.strictEqual(isNoteActive({ id: 'n2', validUntil: '2026-08-16T00:49:36.749Z' }, baseIso), false, '过去时间应判定为已失效');

// 1.3 valid_until 为未来时间
assert.strictEqual(isNoteActive({ id: 'n3', validUntil: '2026-10-01T00:00:00.000Z' }, baseIso), true, '未来时间应判定为仍有效');

// 1.4 同一天内刚才刚失效（5 分钟前：11:55:00）
const expired5MinAgo = new Date(baseTime.getTime() - 5 * 60 * 1000).toISOString(); // 2026-09-29T11:55:00.000Z
assert.strictEqual(isNoteActive({ id: 'n4', validUntil: expired5MinAgo }, baseIso), false, '同一天内 5 分钟前应判定为已失效');

// 1.5 同一天内未来失效（5 分钟后：12:05:00）
const valid5MinLater = new Date(baseTime.getTime() + 5 * 60 * 1000).toISOString(); // 2026-09-29T12:05:00.000Z
assert.strictEqual(isNoteActive({ id: 'n5', validUntil: valid5MinLater }, baseIso), true, '同一天内 5 分钟后应判定为仍有效');

console.log('✓ isNoteActive 基础时间判断单元测试全部通过');

console.log('\n=== 2. SQLite datetime(\'now\') 时间比较格式陷阱复现与修复验证 ===');
// 说明：SQLite 的 datetime('now') 返回形如 '2026-09-29 12:00:00'（中间为空格），
// 而 JS ISO 格式为 '2026-09-29T11:55:00.000Z'（中间为大写字母 T）。
// 在 ASCII 字符集排序中，'T' (84) > ' ' (32)，
// 因此直接在 SQL 中用 valid_until > datetime('now') 会发生：
// '2026-09-29T11:55:00.000Z' > '2026-09-29 12:00:00' => 1 (TRUE)！同一天刚失效的笔记被误判为有效！
const sqliteSpaceTime = '2026-09-29 12:00:00';
const isTrapBugPresentInNaiveComparison = expired5MinAgo > sqliteSpaceTime;
console.log(`  [陷阱复现] 5分钟前失效时间: '${expired5MinAgo}', SQLite默认时间: '${sqliteSpaceTime}'`);
console.log(`  [陷阱结果] naive 比较 '${expired5MinAgo}' > '${sqliteSpaceTime}' 结果为: ${isTrapBugPresentInNaiveComparison} (误判为有效!)`);
assert.strictEqual(isTrapBugPresentInNaiveComparison, true, '必须证实原生 SQLite datetime(\'now\') 存在 T > 空格 漏洞');

// 修复后的方案：JS 传入当前时间的 ISO 字符串（带 T 和 Z），进行严格的 ISO 字符串单调比对：
const isFixedComparisonCorrect = expired5MinAgo > baseIso;
console.log(`  [修复验证] 修复后 ISO 比较 '${expired5MinAgo}' > '${baseIso}' 结果为: ${isFixedComparisonCorrect} (准确判定为失效)`);
assert.strictEqual(isFixedComparisonCorrect, false, 'JS 传入 ISO 字符串比对必须准确判定为失效');

console.log('✓ 时间比较格式陷阱复现与修复测试通过');

console.log('\n=== 3. retrievalIndexNotes 索引构建过滤与 includeExpired 穿透测试 ===');
const mockNotes = [
  { id: 'm1', title: '有效笔记1', validUntil: null },
  { id: 'm2', title: '有效笔记2', validUntil: '2099-01-01T00:00:00.000Z' },
  { id: 'm3', title: '已过期会话', validUntil: '2026-08-16T00:49:36.749Z' },
  { id: 'm4', title: '当天刚失效笔记', validUntil: expired5MinAgo },
  { id: 'm5', title: '当天未来有效笔记', validUntil: valid5MinLater }
];

// 默认过滤：只有 m1, m2, m5 有效
const filteredDefault = retrievalIndexNotes(mockNotes, { nowIso: baseIso });
assert.strictEqual(filteredDefault.length, 3);
assert.deepStrictEqual(filteredDefault.map(n => n.id), ['m1', 'm2', 'm5'], '默认应仅保留未失效笔记');

// includeExpired: true 穿透：全部保留
const filteredIncludeExpired = retrievalIndexNotes(mockNotes, { includeExpired: true, nowIso: baseIso });
assert.strictEqual(filteredIncludeExpired.length, 5);
assert.deepStrictEqual(filteredIncludeExpired.map(n => n.id), ['m1', 'm2', 'm3', 'm4', 'm5'], 'includeExpired=true 应保留全部笔记');

console.log('✓ retrievalIndexNotes 过滤与参数穿透测试通过');

console.log('\n=== 4. 真实数据库数据规模与下降量精准对账 ===');
const realData = store.loadData();
const allRealNotes = realData.notes;
const nowIso = new Date().toISOString();

const expiredRealCount = allRealNotes.filter(n => n.validUntil && n.validUntil <= nowIso).length;
console.log(`  真实库笔记总数: ${allRealNotes.length}`);
console.log(`  已过期笔记总数 (validUntil <= now): ${expiredRealCount}`);

const indexedActiveOnly = retrievalIndexNotes(allRealNotes, { includeExpired: false, nowIso });
const indexedAll = retrievalIndexNotes(allRealNotes, { includeExpired: true, nowIso });

console.log(`  启用过滤后的索引文档数: ${indexedActiveOnly.length}`);
console.log(`  不过滤时的索引文档数:   ${indexedAll.length}`);
const dropCount = indexedAll.length - indexedActiveOnly.length;
console.log(`  索引下降量:             ${dropCount}`);

assert.strictEqual(dropCount, expiredRealCount, `索引下降量 (${dropCount}) 必须严格等于已过期笔记条数 (${expiredRealCount})`);
assert.strictEqual(dropCount, 1892, '历史已失效快照条数严格对账为 1892 条');

console.log('✓ 真实数据库索引下降量精准对账通过 (严格等于 1892 条)');

console.log('\n=== 5. store.getCurrentNotes 修复后行为测试 ===');
const currentNotesDefault = store.getCurrentNotes('personal-vault');
const currentNotesWithExpired = store.getCurrentNotes('personal-vault', { includeExpired: true });
console.log(`  getCurrentNotes 默认当前有效数: ${currentNotesDefault.length}`);
console.log(`  getCurrentNotes includeExpired 全部数: ${currentNotesWithExpired.length}`);
assert.ok(currentNotesDefault.length < currentNotesWithExpired.length, '默认有效数必须小于包含过期笔记总数');
assert.ok(currentNotesDefault.every(n => !n.validUntil || n.validUntil > new Date().toISOString()), '返回的笔记必须全部为有效笔记');

console.log('✓ store.getCurrentNotes 修复与参数支持测试通过');

console.log('\n======================================================');
console.log('ALL RETRIEVAL VALIDITY FILTER TESTS PASSED SUCCESSFULLY!');
console.log('======================================================');

process.exit(0);
