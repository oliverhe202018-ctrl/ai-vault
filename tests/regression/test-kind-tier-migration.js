// P0 回归测试：验证 kind_tier 迁移结果、pin 权限约束、向后兼容性
// 运行方式：node tests/regression/test-kind-tier-migration.js
const path = require('path');
const store = require('../../store');

const db = store.getDb();
let passed = 0, failed = 0;

function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log('='.repeat(60));
console.log('P0 kind_tier 迁移回归测试');
console.log('='.repeat(60));

// === 1. Schema 验证 ===
console.log('\n--- 1. Schema 验证 ---');
const cols = db.prepare('PRAGMA table_info(notes)').all().map(r => r.name);
check('kind_tier 列存在', cols.includes('kind_tier'), `实际列：${cols}`);
check('merged_to 列存在', cols.includes('merged_to'), `实际列：${cols}`);
const colInfo = db.prepare('PRAGMA table_info(notes)').all();
const kindTierCol = colInfo.find(c => c.name === 'kind_tier');
check("kind_tier 默认值为 'literature'", kindTierCol && kindTierCol.dflt_value === "'literature'", `实际默认值：${kindTierCol?.dflt_value}`);

const indexes = db.prepare('PRAGMA index_list(notes)').all().map(r => r.name);
check('idx_notes_kind_tier 索引存在', indexes.includes('idx_notes_kind_tier'), `实际索引：${indexes}`);

// === 2. kind='??' 修正验证 ===
console.log('\n--- 2. kind="??" 修正验证 ---');
const weirdCount = db.prepare("SELECT COUNT(*) as n FROM notes WHERE kind = '??'").get().n;
check('kind="??" 笔记数为 0', weirdCount === 0, `实际：${weirdCount} 条`);

const fixedNotes = db.prepare("SELECT id, kind FROM notes WHERE id IN ('note-1785819706673', 'note-1785820380590')").all();
check('两条原 ?? 笔记 kind 已修正为 知识', fixedNotes.length === 2 && fixedNotes.every(n => n.kind === '知识'), `实际：${JSON.stringify(fixedNotes)}`);

// === 3. kind_tier 分布验证 ===
console.log('\n--- 3. kind_tier 分布验证 ---');
const total = db.prepare('SELECT COUNT(*) as n FROM notes').get().n;
check('笔记总数为 1086', total === 1086, `实际：${total}`);

const tierRows = db.prepare("SELECT COALESCE(kind_tier, 'literature') as tier, COUNT(*) as n FROM notes GROUP BY COALESCE(kind_tier, 'literature')").all();
const tierMap = {};
tierRows.forEach(r => { tierMap[r.tier] = r.n; });
check('fleeting 数量为 49', tierMap.fleeting === 49, `实际：${JSON.stringify(tierMap)}`);
check('literature 数量为 1020', tierMap.literature === 1020, `实际：${JSON.stringify(tierMap)}`);
check('permanent 数量为 17', tierMap.permanent === 17, `实际：${JSON.stringify(tierMap)}`);
check('三层总数等于笔记总数', Object.values(tierMap).reduce((a, b) => a + b, 0) === total, `三层总和：${Object.values(tierMap).reduce((a, b) => a + b, 0)}`);

// === 4. 迁移规则一致性验证 ===
console.log('\n--- 4. 迁移规则一致性验证 ---');
const sopNonPerm = db.prepare("SELECT COUNT(*) as n FROM notes WHERE kind IN ('SOP', '决策') AND COALESCE(kind_tier, 'literature') != 'permanent'").get().n;
check('所有 kind=SOP/决策 的笔记 tier=permanent', sopNonPerm === 0, `异常：${sopNonPerm} 条`);

const coreBgNonPerm = db.prepare("SELECT COUNT(*) as n FROM notes WHERE title LIKE '[项目背景-核心]%' AND COALESCE(kind_tier, 'literature') != 'permanent' AND merged_to IS NULL").get().n;
check('所有 [项目背景-核心] 标题笔记 tier=permanent（排除降级重复笔记）', coreBgNonPerm === 0, `异常：${coreBgNonPerm} 条`);

const fleetingInvalid = db.prepare("SELECT COUNT(*) as n FROM notes WHERE COALESCE(kind_tier, 'literature') = 'fleeting' AND (LENGTH(content) > 500 OR COALESCE(hit_count, 0) > 0) AND merged_to IS NULL").get().n;
check('所有 fleeting 笔记满足 短内容(<=500)+零命中（排除降级笔记）', fleetingInvalid === 0, `异常：${fleetingInvalid} 条`);

// === 5. pin 权限收窄验证 ===
console.log('\n--- 5. pin 权限收窄验证 ---');
const pinNonPerm = db.prepare("SELECT COUNT(*) as n FROM notes WHERE pin = 1 AND COALESCE(kind_tier, 'literature') != 'permanent'").get().n;
check('pin=1 的笔记全部是 permanent 层', pinNonPerm === 0, `异常：${pinNonPerm} 条`);

const pinPerm = db.prepare("SELECT COUNT(*) as n FROM notes WHERE pin = 1 AND COALESCE(kind_tier, 'literature') = 'permanent'").get().n;
check('pin=1 的笔记数 > 0（现有 pin 未被破坏）', pinPerm > 0, `实际：${pinPerm} 条`);

// === 6. city-lord 重复笔记处理验证 ===
console.log('\n--- 6. city-lord 重复笔记处理验证 ---');
const keepNote = db.prepare("SELECT kind_tier, pin, merged_to FROM notes WHERE id = 'note-1785858290961'").get();
check('保留笔记 tier=permanent', keepNote && keepNote.kind_tier === 'permanent', `实际：${keepNote?.kind_tier}`);
check('保留笔记 pin=1', keepNote && keepNote.pin === 1, `实际：${keepNote?.pin}`);
check('保留笔记 merged_to 为空', keepNote && keepNote.merged_to === null, `实际：${keepNote?.merged_to}`);

for (const demoteId of ['note-1785795133901', 'note-1785795774009']) {
  const demote = db.prepare('SELECT kind_tier, pin, merged_to FROM notes WHERE id = ?').get(demoteId);
  check(`${demoteId} tier=fleeting`, demote && demote.kind_tier === 'fleeting', `实际：${demote?.kind_tier}`);
  check(`${demoteId} pin=0`, demote && demote.pin === 0, `实际：${demote?.pin}`);
  check(`${demoteId} merged_to=note-1785858290961`, demote && demote.merged_to === 'note-1785858290961', `实际：${demote?.merged_to}`);
}

// === 7. 向后兼容性验证 ===
console.log('\n--- 7. 向后兼容性验证 ---');
const onboardingPins = db.prepare("SELECT id, title, project_id FROM notes WHERE pin = 1 AND title LIKE '[项目背景-核心]%'").all();
check('onboarding 核心背景笔记 pin=1 仍然有效', onboardingPins.length >= 6, `实际：${onboardingPins.length} 条`);

const permPinned = db.prepare("SELECT COUNT(*) as n FROM notes WHERE COALESCE(kind_tier,'literature')='permanent' AND pin=1").get().n;
check('permanent 层不参与低价值扫描候选（有 pin=1 保护）', permPinned >= 6, `实际：${permPinned} 条 permanent+pin=1`);

const projectsWithPerm = db.prepare("SELECT DISTINCT project_id FROM notes WHERE COALESCE(kind_tier, 'literature') = 'permanent'").all();
check('至少 6 个项目有 permanent 笔记', projectsWithPerm.length >= 6, `实际：${projectsWithPerm.length} 个项目`);

// === 8. merged_to 字段验证 ===
console.log('\n--- 8. merged_to 字段验证 ---');
const mergedNotes = db.prepare('SELECT id, merged_to FROM notes WHERE merged_to IS NOT NULL').all();
check('merged_to 使用数为 2', mergedNotes.length === 2, `实际：${mergedNotes.length} 条`);
check('所有 merged_to 指向有效笔记', mergedNotes.every(n => db.prepare('SELECT 1 as ok FROM notes WHERE id = ?').get(n.merged_to)), '存在悬空 merged_to 引用');

console.log(`\n${'='.repeat(60)}`);
console.log(`回归测试结果：PASS=${passed}  FAIL=${failed}`);
console.log('='.repeat(60));

process.exit(failed === 0 ? 0 : 1);
