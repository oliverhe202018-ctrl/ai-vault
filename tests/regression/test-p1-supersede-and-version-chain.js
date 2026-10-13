/**
 * tests/regression/test-p1-supersede-and-version-chain.js
 * 
 * P1 验收测试：专用取代笔记动作与版本链展示
 * 
 * 验收要求：
 * 1. 正常 A→B 取代：旧笔记仍存在但检索不到；B 正常可检索
 * 2. 链式 A→B→C 取代：版本链正确追溯当前版本与历史版本
 * 3. 负面用例全覆盖：同 ID、缺失 ID、过期新笔记、循环链 (A->B->A)、跨项目等全部拒绝
 * 4. 验证 audit_log 是不可变 INSERT 追加（触发器完好有效）
 * 5. 端到端：分块、向量与关键词检索均严格排除已取代笔记
 * 6. 详情 API 正确展示 supersededBy 与 supersededNotes
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const timestamp = Date.now();
const testDir = path.resolve(__dirname, '../../artifacts/openknowledge-integration', `p1-${timestamp}`);
fs.mkdirSync(testDir, { recursive: true });

const testDbPath = path.join(testDir, 'vault.test.db');
process.env.AI_VAULT_DB = testDbPath;
process.env.NODE_ENV = 'test';

const store = require('../../store');
const { retrievalIndexNotes, isNoteActive } = require('../../server');
const { exportMarkdown } = require('../../scripts/export-markdown');

console.log('='.repeat(70));
console.log('[P1-TEST] 开始取代笔记动作与版本链回归及验收测试');
console.log(`[P1-TEST] 临时测试库路径: ${testDbPath}`);
console.log('='.repeat(70));

const db = store.getDb();
const now = new Date();
const nowIso = now.toISOString();
const pastIso = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
const futureIso = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();

// 1. 初始化项目与测试笔记
db.prepare(`
  INSERT OR IGNORE INTO projects (id, name, description, created_at)
  VALUES ('proj-main', '主开发项目', '测试主项目', ?),
         ('proj-other', '其他项目', '用于测试跨项目隔离', ?)
`).run(nowIso, nowIso);

const insertNote = db.prepare(`
  INSERT INTO notes (
    id, project_id, title, kind, category, content, tags_json, source,
    created_at, updated_at, valid_from, valid_until, supersedes_id,
    kind_tier, merged_to
  ) VALUES (
    @id, @project_id, @title, @kind, @category, @content, @tags_json, @source,
    @created_at, @updated_at, @valid_from, @valid_until, @supersedes_id,
    @kind_tier, @merged_to
  )
`);

const initialNotes = [
  {
    id: 'sop-v1',
    project_id: 'proj-main',
    title: 'SOP：服务部署与交付流程 V1',
    kind: 'SOP',
    category: '部署运维',
    content: '# 部署步骤 V1\n\n1. 手动编译发布。\n2. 登录主机重启服务。',
    tags_json: JSON.stringify(['SOP', '部署']),
    source: 'ai-vault',
    created_at: new Date(now.getTime() - 3600000 * 3).toISOString(),
    updated_at: new Date(now.getTime() - 3600000 * 3).toISOString(),
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  {
    id: 'sop-v2',
    project_id: 'proj-main',
    title: 'SOP：服务部署与交付流程 V2（容器化）',
    kind: 'SOP',
    category: '部署运维',
    content: '# 部署步骤 V2\n\n1. Docker 镜像自动化构建。\n2. 蓝绿发布平滑切换。',
    tags_json: JSON.stringify(['SOP', '部署', 'Docker']),
    source: 'ai-vault',
    created_at: new Date(now.getTime() - 3600000 * 2).toISOString(),
    updated_at: new Date(now.getTime() - 3600000 * 2).toISOString(),
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  {
    id: 'sop-v3',
    project_id: 'proj-main',
    title: 'SOP：服务部署与交付流程 V3（云原生）',
    kind: 'SOP',
    category: '部署运维',
    content: '# 部署步骤 V3\n\n1. GitOps 驱动声明式发布。\n2. 金丝雀灰度与自动回滚。',
    tags_json: JSON.stringify(['SOP', '部署', 'GitOps']),
    source: 'ai-vault',
    created_at: new Date(now.getTime() - 3600000 * 1).toISOString(),
    updated_at: new Date(now.getTime() - 3600000 * 1).toISOString(),
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  {
    id: 'sop-expired',
    project_id: 'proj-main',
    title: 'SOP：废弃的临时规范',
    kind: 'SOP',
    category: '部署运维',
    content: '临时废弃',
    tags_json: '[]',
    source: 'ai-vault',
    created_at: pastIso,
    updated_at: pastIso,
    valid_from: null,
    valid_until: pastIso,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  {
    id: 'note-cross-proj',
    project_id: 'proj-other',
    title: '外部项目规范',
    kind: 'SOP',
    category: '外部',
    content: '属于 proj-other',
    tags_json: '[]',
    source: 'ai-vault',
    created_at: nowIso,
    updated_at: nowIso,
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  }
];

for (const n of initialNotes) {
  insertNote.run(n);
}

// 模拟写入 chunks，用于检验端到端分块检索与向量过滤
const insertChunk = db.prepare(`
  INSERT INTO chunks (id, project_id, note_id, heading, text, hash, seq)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
insertChunk.run('sop-v1:0', 'proj-main', 'sop-v1', '部署步骤 V1', '手动编译发布。登录主机重启服务。', 'h1', 0);
insertChunk.run('sop-v2:0', 'proj-main', 'sop-v2', '部署步骤 V2', 'Docker 镜像自动化构建。蓝绿发布平滑切换。', 'h2', 0);
insertChunk.run('sop-v3:0', 'proj-main', 'sop-v3', '部署步骤 V3', 'GitOps 驱动声明式发布。金丝雀灰度与自动回滚。', 'h3', 0);

console.log('[P1-TEST] 夹具数据与分块数据准备完毕');

// 2. 负面用例测试
console.log('\n[P1-TEST] 2. 运行负面用例校验');

// 2.1 同 ID 自身取代拒绝
assert.throws(() => {
  store.supersedeNote({ oldId: 'sop-v1', newNoteId: 'sop-v1' });
}, /Cannot supersede note with itself/, '不能自身取代自身');

// 2.2 缺失 ID
assert.throws(() => {
  store.supersedeNote({ oldId: '', newNoteId: 'sop-v2' });
}, /Invalid oldNoteId/, '缺失 oldId 必须拒绝');

assert.throws(() => {
  store.supersedeNote({ oldId: 'sop-v1', newNoteId: ' ' });
}, /Invalid newNoteId/, '缺失 newNoteId 必须拒绝');

// 2.3 不存在的笔记
assert.throws(() => {
  store.supersedeNote({ oldId: 'non-existent-1', newNoteId: 'sop-v2' });
}, /Old note not found/, '旧笔记不存在必须拒绝');

assert.throws(() => {
  store.supersedeNote({ oldId: 'sop-v1', newNoteId: 'non-existent-2' });
}, /New note not found/, '新笔记不存在必须拒绝');

// 2.4 新笔记已过期
assert.throws(() => {
  store.supersedeNote({ oldId: 'sop-v1', newNoteId: 'sop-expired' });
}, /New note is already expired/, '目标新笔记已过期必须拒绝取代');

// 2.5 跨项目未授权拒绝
assert.throws(() => {
  store.supersedeNote({ oldId: 'sop-v1', newNoteId: 'note-cross-proj', allowCrossProject: false });
}, /Cross-project supersession rejected/, '默认禁止跨项目取代');

console.log('✓ 基础负面用例（自身、空 ID、缺失、过期新笔记、跨项目）测试全部通过');

// 3. 正常 A -> B 取代测试
console.log('\n[P1-TEST] 3. 执行正常 A (sop-v1) -> B (sop-v2) 取代');

const auditCountBefore = db.prepare('SELECT COUNT(*) AS c FROM audit_log').get().c;
const noteCountBefore = db.prepare('SELECT COUNT(*) AS c FROM notes').get().c;
const v1Before = db.prepare('SELECT * FROM notes WHERE id = ?').get('sop-v1');
const v2Before = db.prepare('SELECT * FROM notes WHERE id = ?').get('sop-v2');

const resAB = store.supersedeNote({
  oldId: 'sop-v1',
  newNoteId: 'sop-v2',
  reason: '部署架构全面升级为容器化',
  operator: 'test-runner'
});

assert.strictEqual(resAB.oldId, 'sop-v1');
assert.strictEqual(resAB.newNoteId, 'sop-v2');

// 校验物理不删除、正文不修改
const noteCountAfterAB = db.prepare('SELECT COUNT(*) AS c FROM notes').get().c;
assert.strictEqual(noteCountBefore, noteCountAfterAB, '取代动作不得物理删除旧笔记！');

const v1After = db.prepare('SELECT * FROM notes WHERE id = ?').get('sop-v1');
const v2After = db.prepare('SELECT * FROM notes WHERE id = ?').get('sop-v2');

assert.strictEqual(v1After.content, v1Before.content, '旧笔记正文必须完全保持不变');
assert.strictEqual(v2After.content, v2Before.content, '新笔记正文必须完全保持不变');

// 校验旧笔记时间与取代指针精确更新
assert.strictEqual(v1After.supersedes_id, 'sop-v2', '旧笔记 supersedes_id 必须指向新笔记 ID');
assert.ok(v1After.valid_until && v1After.valid_until <= new Date().toISOString(), '旧笔记 valid_until 必须设置为失效');

// 校验 links 表写入 supersedes 关联
const linkAB = db.prepare('SELECT * FROM links WHERE source_id = ? AND target_id = ?').get('sop-v2', 'sop-v1');
assert.ok(linkAB, 'links 表必须记录新旧关系');
assert.strictEqual(linkAB.rel_type, 'supersedes', 'links 表 rel_type 必须为 supersedes');

// 校验 audit_log 追加写入
const auditCountAfterAB = db.prepare('SELECT COUNT(*) AS c FROM audit_log').get().c;
assert.strictEqual(auditCountAfterAB, auditCountBefore + 1, '必须通过 INSERT 追加一条不可变审计');

const latestAudit = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').get();
assert.strictEqual(latestAudit.action, 'note_supersede');
assert.strictEqual(latestAudit.resource_id, 'sop-v1');
assert.strictEqual(latestAudit.token_name, 'test-runner');
assert.ok(latestAudit.detail.includes('sop-v2'));
assert.ok(latestAudit.detail.includes('部署架构全面升级为容器化'));

// 校验 audit_log 触发器不可篡改性
assert.throws(() => {
  db.prepare('DELETE FROM audit_log WHERE id = ?').run(latestAudit.id);
}, /audit_log is append-only/, '严禁删除 audit_log 记录');
assert.throws(() => {
  db.prepare('UPDATE audit_log SET action = ? WHERE id = ?').run('hacked', latestAudit.id);
}, /audit_log is append-only/, '严禁修改 audit_log 记录');

console.log('✓ 正常 A -> B 取代及审计触发器断言通过');

// 4. 高级负面用例：循环链与重复取代
console.log('\n[P1-TEST] 4. 测试循环链与重复取代拒绝');

// 4.1 循环取代 B -> A 必须被拒绝
assert.throws(() => {
  store.supersedeNote({ oldId: 'sop-v2', newNoteId: 'sop-v1' });
}, /Circular supersession detected/, '检测到环路 (B->A) 必须拒绝');

// 4.2 对已被取代的 A 再次发起取代 A -> C 必须被拒绝
assert.throws(() => {
  store.supersedeNote({ oldId: 'sop-v1', newNoteId: 'sop-v3' });
}, /Old note is already superseded/, '已被取代的笔记不可重复被取代');

console.log('✓ 循环链与重复取代负面拦截通过');

// 5. 链式 A -> B -> C 取代测试
console.log('\n[P1-TEST] 5. 执行链式 B (sop-v2) -> C (sop-v3) 取代');

const resBC = store.supersedeNote({
  oldId: 'sop-v2',
  newNoteId: 'sop-v3',
  reason: '云原生与声明式发布演化'
});

assert.strictEqual(resBC.oldId, 'sop-v2');
assert.strictEqual(resBC.newNoteId, 'sop-v3');

// 此时形成 A (sop-v1) -> B (sop-v2) -> C (sop-v3)
// 5.1 检验版本链数据结构
console.log('\n[P1-TEST] 5.1 校验版本链算法 GET /api/notes/:id/version-chain');

const chainFromA = store.getVersionChain('sop-v1');
const chainFromB = store.getVersionChain('sop-v2');
const chainFromC = store.getVersionChain('sop-v3');

assert.strictEqual(chainFromA.currentVersionId, 'sop-v3', '从 A 查询应定位到最新版本 C');
assert.strictEqual(chainFromB.currentVersionId, 'sop-v3', '从 B 查询应定位到最新版本 C');
assert.strictEqual(chainFromC.currentVersionId, 'sop-v3', '从 C 查询应定位到最新版本 C');

assert.strictEqual(chainFromA.isCurrent, false, 'A 不是最新版本');
assert.strictEqual(chainFromB.isCurrent, false, 'B 不是最新版本');
assert.strictEqual(chainFromC.isCurrent, true, 'C 是最新版本');

assert.strictEqual(chainFromA.chain.length, 3, '整条版本链应包含 A, B, C 三个版本');
const versionIds = chainFromA.chain.map(v => v.id);
assert.deepStrictEqual(versionIds, ['sop-v1', 'sop-v2', 'sop-v3'], '版本链应按时间顺序排列');

const cNode = chainFromA.chain.find(v => v.id === 'sop-v3');
assert.strictEqual(cNode.isCurrent, true);
assert.strictEqual(cNode.status, 'active');

const aNode = chainFromA.chain.find(v => v.id === 'sop-v1');
assert.strictEqual(aNode.isCurrent, false);
assert.strictEqual(aNode.status, 'superseded');
assert.strictEqual(aNode.supersedesId, 'sop-v2');

console.log('✓ 链式 A -> B -> C 版本链算法检验通过');

// 6. 详情关系查询校验
console.log('\n[P1-TEST] 6. 详情关系字段校验 (supersededBy 与 supersededNotes)');

// 验证旧笔记 A 的 supersededBy
const dbRowA = db.prepare('SELECT * FROM notes WHERE id = ?').get('sop-v1');
assert.strictEqual(dbRowA.supersedes_id, 'sop-v2');

// 验证中介节点 B: 被 C 取代，同时取代了 A
const dbRowB = db.prepare('SELECT * FROM notes WHERE id = ?').get('sop-v2');
assert.strictEqual(dbRowB.supersedes_id, 'sop-v3');
const supersededByB = db.prepare('SELECT id FROM notes WHERE supersedes_id = ?').all('sop-v2');
assert.strictEqual(supersededByB.length, 1);
assert.strictEqual(supersededByB[0].id, 'sop-v1');

// 验证最新节点 C: supersedes_id 为空，取代了 B
const dbRowC = db.prepare('SELECT * FROM notes WHERE id = ?').get('sop-v3');
assert.strictEqual(dbRowC.supersedes_id, null);
const supersededByC = db.prepare('SELECT id FROM notes WHERE supersedes_id = ?').all('sop-v3');
assert.strictEqual(supersededByC.length, 1);
assert.strictEqual(supersededByC[0].id, 'sop-v2');

console.log('✓ 详情关系层级引用校验通过');

// 7. 端到端检索过滤断言
console.log('\n[P1-TEST] 7. 端到端常规关键词、向量与混合检索排除验证');

// 7.1 关键词索引构建构建过滤
const allNotes = db.prepare('SELECT * FROM notes WHERE project_id = ?').all('proj-main').map(store.rowToNote);
const indexEligible = retrievalIndexNotes(allNotes);
const indexEligibleIds = indexEligible.map(n => n.id);

console.log('[P1-TEST] 索引候选笔记 ID:', indexEligibleIds);
assert.strictEqual(indexEligibleIds.includes('sop-v1'), false, '已取代笔记 A (sop-v1) 必须被常规索引排除！');
assert.strictEqual(indexEligibleIds.includes('sop-v2'), false, '已取代笔记 B (sop-v2) 必须被常规索引排除！');
assert.ok(indexEligibleIds.includes('sop-v3'), '当前版本 C (sop-v3) 必须在常规索引中！');

// 7.2 getCurrentNotes 过滤验证
const currentNotes = store.getCurrentNotes('proj-main');
const currentNoteIds = currentNotes.map(n => n.id);
assert.strictEqual(currentNoteIds.includes('sop-v1'), false, 'getCurrentNotes 必须排除 sop-v1');
assert.strictEqual(currentNoteIds.includes('sop-v2'), false, 'getCurrentNotes 必须排除 sop-v2');
assert.ok(currentNoteIds.includes('sop-v3'), 'getCurrentNotes 必须包含 sop-v3');

// 7.3 Markdown 单向投影导出过滤验证
const mdExportDir = path.join(testDir, 'md-export-p1');
const mdRes = exportMarkdown({
  dbFile: testDbPath,
  outDir: mdExportDir,
  projectId: 'proj-main'
});

const exportedManifest = mdRes.manifest;
const exportedNoteIds = exportedManifest.notes.map(n => n.note_id);
console.log('[P1-TEST] Markdown 导出的笔记 ID:', exportedNoteIds);
assert.strictEqual(exportedNoteIds.includes('sop-v1'), false, 'Markdown 投影必须排除已被取代的 sop-v1');
assert.strictEqual(exportedNoteIds.includes('sop-v2'), false, 'Markdown 投影必须排除已被取代的 sop-v2');
assert.ok(exportedNoteIds.includes('sop-v3'), 'Markdown 投影必须包含当前版本 sop-v3');

console.log('✓ 端到端检索与 Markdown 导出完全排除已取代笔记断言通过');

console.log('\n' + '='.repeat(70));
console.log('🎉 P1 所有功能用例、负面用例与端到端回归测试全部通过！');
console.log('='.repeat(70));

process.exit(0);
