// [P1-A] 归并动作回归测试：验证内容追加、merged_to/source 降级、原始内容保留、幂等性
// 运行方式：node tests/regression/test-merge-action.js
const path = require('path');
const fs = require('fs');

const TEST_DB = path.join(__dirname, 'tmp_merge_action.db');
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
const bkPath = path.resolve(__dirname, '../../backups/vault_pre_2b_cleanup_20260929.db');
if (fs.existsSync(bkPath)) {
  fs.copyFileSync(bkPath, TEST_DB);
}
process.env.AI_VAULT_DB = TEST_DB;

const store = require('../../store');

const db = store.getDb();
let passed = 0, failed = 0;

function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log('='.repeat(60));
console.log('P1-A 归并动作回归测试');
console.log('='.repeat(60));

// 准备测试数据
const now = new Date().toISOString();
const sourceId = `test-merge-source-${Date.now()}`;
const targetId = `test-merge-target-${Date.now()}`;
const otherTargetId = `test-merge-other-${Date.now()}`;

const insertNote = db.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,created_at,updated_at,kind_tier,merged_to)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

insertNote.run(sourceId, 'personal-vault', '测试归并源笔记', '知识', '测试', '这是源笔记的内容，用于归并测试。包含一些关键信息。', '[]', 'test', 100, '', 0, 0, now, now, 'literature', null);
insertNote.run(targetId, 'personal-vault', '测试归并目标笔记', '决策', '测试', '# 目标笔记\n\n这是目标笔记的原始内容。', '[]', 'test', 100, '', 0, 0, now, now, 'permanent', null);
insertNote.run(otherTargetId, 'personal-vault', '测试归并其他目标', '决策', '测试', '# 其他目标笔记', '[]', 'test', 100, '', 0, 0, now, now, 'permanent', null);

// 测试 1: 归并操作成功执行
console.log('\n--- 1. 归并操作成功执行 ---');
{
  const result = store.mergeNote(sourceId, targetId);
  check('merged=true', result.merged === true, `实际: ${result.merged}`);
  check('source.mergedTo 指向 target', result.source.mergedTo === targetId, `实际: ${result.source.mergedTo}`);
  check('source.source 以 merged: 开头', result.source.source.startsWith('merged:'), `实际: ${result.source.source}`);
  check('target.content 包含归并来源标记', result.target.content.includes('归并来源'));
  check('target.content 包含源笔记ID', result.target.content.includes(sourceId));
  check('原始内容保留', result.target.content.includes('这是目标笔记的原始内容'));
  check('包含"## 补充知识"章节', result.target.content.includes('## 补充知识'));
}

// 测试 2: 被合并笔记的原始内容未被删除
console.log('\n--- 2. 被合并笔记原始内容未被删除 ---');
{
  const source = store.getNote(sourceId);
  check('源笔记存在', source !== null);
  check('源笔记原始内容保留', source && source.content.includes('这是源笔记的内容'));
  check('mergedTo 正确设置', source && source.mergedTo === targetId);
  check('source 降级标记', source && source.source.startsWith('merged:'));
}

// 测试 3: 幂等性
console.log('\n--- 3. 幂等性：重复归并同一对笔记不重复追加 ---');
{
  const targetBefore = store.getNote(targetId);
  const countBefore = (targetBefore.content.match(/归并来源/g) || []).length;
  const result = store.mergeNote(sourceId, targetId);
  check('merged=false（已合并）', result.merged === false, `实际: ${result.merged}`);
  check('reason=already-merged', result.reason === 'already-merged', `实际: ${result.reason}`);
  const targetAfter = store.getNote(targetId);
  const countAfter = (targetAfter.content.match(/归并来源/g) || []).length;
  check('归并记录数量不变', countAfter === countBefore, `前: ${countBefore} 后: ${countAfter}`);
}

// 测试 4: 已合并到其他目标的笔记拒绝再次合并
console.log('\n--- 4. 已合并到其他目标的笔记拒绝再次合并 ---');
{
  const anotherSourceId = `test-merge-source2-${Date.now()}`;
  insertNote.run(anotherSourceId, 'personal-vault', '测试已合并源笔记2', '知识', '测试', '内容2', '[]', 'test', 50, '', 0, 0, now, now, 'literature', otherTargetId);
  let threw = false, errMsg = '';
  try { store.mergeNote(anotherSourceId, targetId); }
  catch (e) { threw = true; errMsg = e.message; }
  check('抛出错误', threw);
  check('错误信息包含"already merged"', errMsg.includes('already merged'), `实际: ${errMsg}`);
}

// 测试 5: 目标笔记必须是 permanent 层
console.log('\n--- 5. 目标笔记必须是 permanent 层 ---');
{
  const litTargetId = `test-merge-lit-target-${Date.now()}`;
  const litSourceId = `test-merge-lit-source-${Date.now()}`;
  insertNote.run(litTargetId, 'personal-vault', '测试literature目标', '知识', '测试', '内容', '[]', 'test', 50, '', 0, 0, now, now, 'literature', null);
  insertNote.run(litSourceId, 'personal-vault', '测试literature源', '知识', '测试', '内容', '[]', 'test', 50, '', 0, 0, now, now, 'fleeting', null);
  let threw = false, errMsg = '';
  try { store.mergeNote(litSourceId, litTargetId); }
  catch (e) { threw = true; errMsg = e.message; }
  check('抛出错误', threw);
  check('错误信息包含"permanent"', errMsg.includes('permanent'), `实际: ${errMsg}`);
}

// 测试 6: kind 匹配不同章节名称
console.log('\n--- 6. 不同 kind 匹配不同章节名称 ---');
{
  const sopSourceId = `test-merge-sop-src-${Date.now()}`;
  const sopTargetId = `test-merge-sop-tgt-${Date.now()}`;
  insertNote.run(sopSourceId, 'personal-vault', '测试SOP源', 'SOP', '测试', 'SOP内容', '[]', 'test', 50, '', 0, 0, now, now, 'literature', null);
  insertNote.run(sopTargetId, 'personal-vault', '测试SOP目标', '决策', '测试', '# SOP目标', '[]', 'test', 50, '', 0, 0, now, now, 'permanent', null);
  const result = store.mergeNote(sopSourceId, sopTargetId);
  check('SOP归并成功', result.merged === true);
  check('包含"## 补充流程"章节', result.target.content.includes('## 补充流程'), `实际内容: ${result.target.content}`);
}

// 测试 7: 同一章节多次归并追加到正确位置
console.log('\n--- 7. 同一章节多次归并追加到正确位置 ---');
{
  const multiSourceId = `test-merge-multi-src-${Date.now()}`;
  insertNote.run(multiSourceId, 'personal-vault', '测试多次归并源', '知识', '测试', '第二次归并的内容', '[]', 'test', 50, '', 0, 0, now, now, 'literature', null);
  const targetBefore = store.getNote(targetId);
  const countBefore = (targetBefore.content.match(/归并来源/g) || []).length;
  const result = store.mergeNote(multiSourceId, targetId);
  check('第二次归并成功', result.merged === true);
  const targetAfter = store.getNote(targetId);
  const countAfter = (targetAfter.content.match(/归并来源/g) || []).length;
  check('归并记录增加1', countAfter === countBefore + 1, `前: ${countBefore} 后: ${countAfter}`);
}

// 清理测试数据（保留 audit_log 只追加原则）
console.log('\n--- 清理测试数据 ---');
db.prepare("DELETE FROM notes WHERE id LIKE 'test-merge-%'").run();
check('清理完成', true);

console.log('\n' + '='.repeat(60));
console.log(`P1-A 归并动作: ${passed} passed, ${failed} failed`);
console.log('='.repeat(60));

try {
  if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
  if (fs.existsSync(TEST_DB + '-wal')) fs.unlinkSync(TEST_DB + '-wal');
  if (fs.existsSync(TEST_DB + '-shm')) fs.unlinkSync(TEST_DB + '-shm');
} catch {}

process.exit(failed > 0 ? 1 : 0);
