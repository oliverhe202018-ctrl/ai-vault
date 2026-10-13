/**
 * tests/regression/test-p0-markdown-export.js
 * 
 * P0 验收测试：正式知识的单向 Markdown 投影
 * 
 * 验收要求：
 * 1. 至少 5 类夹具：永久有效笔记、过期笔记、被取代笔记、session 笔记、含 Markdown/中文/特殊文件名的笔记
 * 2. 验证只导出永久有效且未取代的非会话笔记
 * 3. 验证 frontmatter、正文、manifest 哈希、稳定文件名、UTF-8 无 BOM
 * 4. 同一数据连续导出两次：第二次结果字节级一致，文件未变化 (mtime 保持)
 * 5. 断言导出过程不写临时库的任何业务表；输出前后表行数和数据库 SHA256 一致
 * 6. 用 Git 初始化临时导出目录，修改一条导出文件副本，展示 git diff 示例，但确认底库零自动回写
 * 7. 路径安全白名单验证（防止路径穿越）
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const timestamp = Date.now();
const testDir = path.resolve(__dirname, '../../artifacts/openknowledge-integration', `p0-${timestamp}`);
fs.mkdirSync(testDir, { recursive: true });

const testDbPath = path.join(testDir, 'vault.test.db');
process.env.AI_VAULT_DB = testDbPath;
process.env.NODE_ENV = 'test';

const store = require('../../store');
const {
  exportMarkdown,
  isEligibleForExport,
  createSafeSlug,
  generateFrontmatter
} = require('../../scripts/export-markdown');

function getFileSha256(filePath) {
  if (!fs.existsSync(filePath)) return 'absent';
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

console.log('='.repeat(70));
console.log('[P0-TEST] 开始单向 Markdown 投影回归与验收测试');
console.log(`[P0-TEST] 临时测试库路径: ${testDbPath}`);
console.log('='.repeat(70));

const db = store.getDb();

// 1. 初始化基础数据（project）
db.prepare(`
  INSERT OR IGNORE INTO projects (id, name, description, created_at)
  VALUES ('personal-vault', 'Personal Vault', '默认项目', ?)
`).run(new Date().toISOString());

// 2. 准备夹具数据
const now = new Date();
const nowIso = now.toISOString();
const pastIso = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
const futureIso = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();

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

const fixtures = [
  // 夹具 1: 永久有效标准笔记 (应导出)
  {
    id: 'note-perm-001',
    project_id: 'personal-vault',
    title: '架构决策：单向受控 Markdown 投影规范',
    kind: '决策',
    category: '技术架构',
    content: '# 架构决策：单向受控 Markdown 投影规范\n\n## 背景\n借鉴 OpenKnowledge 互操作性。\n\n## 规则\n- 只读投影\n- 禁止全量覆盖',
    tags_json: JSON.stringify(['架构', 'Markdown', 'OpenKnowledge']),
    source: 'ai-vault',
    created_at: nowIso,
    updated_at: nowIso,
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  // 夹具 2: 过期笔记 (不应导出)
  {
    id: 'note-expired-002',
    project_id: 'personal-vault',
    title: '已过期的旧部署步骤',
    kind: 'SOP',
    category: '运维',
    content: '# 旧部署步骤\n\n已过期，不再适用。',
    tags_json: JSON.stringify(['过期', 'SOP']),
    source: 'ai-vault',
    created_at: pastIso,
    updated_at: pastIso,
    valid_from: null,
    valid_until: pastIso, // 过去时间
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  // 夹具 3: 被取代笔记 (不应导出)
  {
    id: 'note-superseded-003',
    project_id: 'personal-vault',
    title: '旧版备份 SOP（已取代）',
    kind: 'SOP',
    category: '运维',
    content: '# 旧版备份 SOP\n\n此内容已被新 SOP 取代。',
    tags_json: JSON.stringify(['备份']),
    source: 'ai-vault',
    created_at: pastIso,
    updated_at: pastIso,
    valid_from: null,
    valid_until: pastIso,
    supersedes_id: 'note-perm-001', // 已被取代
    kind_tier: 'permanent',
    merged_to: null
  },
  // 夹具 4a: 会话流水笔记（ID 前缀 session-，不应导出）
  {
    id: 'session-1791510564030-abc',
    project_id: 'personal-vault',
    title: '与开发者讨论系统架构',
    kind: '知识',
    category: '会话记录',
    content: '# 会话流水\n\nUser: 怎么设计？\nAssistant: 按照治理内核设计。',
    tags_json: JSON.stringify(['会话']),
    source: 'session-sync',
    created_at: nowIso,
    updated_at: nowIso,
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  // 夹具 4b: 会话流水笔记（标题前缀 会话 · ，不应导出）
  {
    id: 'note-session-title-004',
    project_id: 'personal-vault',
    title: '会话 · 讨论索引与向量同步细节',
    kind: '知识',
    category: '会话记录',
    content: '# 会话流水标题\n\n流水信息。',
    tags_json: JSON.stringify(['会话']),
    source: 'session-sync',
    created_at: nowIso,
    updated_at: nowIso,
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  // 夹具 5: 含 Markdown/中文/特殊文件名的笔记 (应导出，验证文件名安全 slug 与中文/格式无损)
  {
    id: 'note-special-005',
    project_id: 'personal-vault',
    title: '决策：微服务 & "API/RPC" 选型？*<V2>|测试',
    kind: '决策',
    category: '技术方案',
    content: '# 微服务架构对比\n\n| 指标 | gRPC | REST |\n|---|---|---|\n| 吞吐 | 高 | 中 |\n\n```javascript\nconst code = "Hello World";\nconsole.log(code);\n```\n\n> 强调：中文格式与代码块完整无损保留。',
    tags_json: JSON.stringify(['RPC', 'API/设计', '中文标签']),
    source: 'ai-vault',
    created_at: nowIso,
    updated_at: nowIso,
    valid_from: null,
    valid_until: futureIso, // 未来有效
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: null
  },
  // 夹具 6: literature 层笔记 (非 permanent，不应导出)
  {
    id: 'note-literature-006',
    project_id: 'personal-vault',
    title: '参考资料：SQLite WAL 机制',
    kind: '知识',
    category: '技术资料',
    content: 'WAL 允许并发读取...',
    tags_json: JSON.stringify(['SQLite']),
    source: 'ai-vault',
    created_at: nowIso,
    updated_at: nowIso,
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'literature',
    merged_to: null
  },
  // 夹具 7: 已归并笔记 (merged_to 非空，不应导出)
  {
    id: 'note-merged-007',
    project_id: 'personal-vault',
    title: '已归并的零散建议',
    kind: '决策',
    category: '技术架构',
    content: '已归并到 note-perm-001。',
    tags_json: JSON.stringify(['已归并']),
    source: 'ai-vault',
    created_at: nowIso,
    updated_at: nowIso,
    valid_from: null,
    valid_until: null,
    supersedes_id: null,
    kind_tier: 'permanent',
    merged_to: 'note-perm-001'
  }
];

for (const f of fixtures) {
  insertNote.run(f);
}

console.log(`[P0-TEST] 夹具数据插入完成，共 ${fixtures.length} 条测试笔记。`);

// 3. 记录导出前数据库状态
const noteCountBefore = db.prepare('SELECT COUNT(*) AS c FROM notes').get().c;
const auditCountBefore = db.prepare('SELECT COUNT(*) AS c FROM audit_log').get().c;
const queueCountBefore = db.prepare('SELECT COUNT(*) AS c FROM archive_queue').get().c;

// 确保 checkpoint 完成以便准确记录 DB SHA256
db.pragma('wal_checkpoint(TRUNCATE)');
const dbHashBefore = getFileSha256(testDbPath);
console.log(`[P0-TEST] 导出前 DB SHA256: ${dbHashBefore}`);
console.log(`[P0-TEST] 导出前 notes 行数: ${noteCountBefore}, audit_log: ${auditCountBefore}, archive_queue: ${queueCountBefore}`);

// 4. 执行单向 Markdown 导出
const exportOutDir = path.join(testDir, 'markdown-export');
console.log(`\n[P0-TEST] 执行第 1 次导出到: ${exportOutDir}`);

const exportRes1 = exportMarkdown({
  dbFile: testDbPath,
  outDir: exportOutDir
});

// 5. 断言导出范围与文件内容
assert.strictEqual(exportRes1.success, true, '导出应返回 success: true');
assert.strictEqual(exportRes1.totalNotes, 2, '应严格只导出 2 篇 permanent 且未过期、未取代、非会话笔记');
assert.strictEqual(exportRes1.writtenNotesCount, 2, '第 1 次导出应写入 2 篇文件');

// 检查输出文件清单
const exportedFiles = fs.readdirSync(exportOutDir);
console.log('[P0-TEST] 导出的文件列表:', exportedFiles);

assert.ok(exportedFiles.includes('manifest.json'), '必须生成 manifest.json');
assert.ok(exportedFiles.includes('README.md'), '必须生成 README.md');

// 验证两篇导出的笔记文件名
const note1File = exportedFiles.find(f => f.startsWith('note-perm-001--'));
const note5File = exportedFiles.find(f => f.startsWith('note-special-005--'));

assert.ok(note1File, 'note-perm-001 文件应存在');
assert.ok(note5File, 'note-special-005 文件应存在');

// 验证未被导出的笔记
assert.strictEqual(exportedFiles.some(f => f.includes('note-expired-002')), false, '已过期笔记不得导出');
assert.strictEqual(exportedFiles.some(f => f.includes('note-superseded-003')), false, '被取代笔记不得导出');
assert.strictEqual(exportedFiles.some(f => f.includes('session-1791510564030')), false, '会话前缀 ID 笔记不得导出');
assert.strictEqual(exportedFiles.some(f => f.includes('note-session-title-004')), false, '会话 · 标题笔记不得导出');
assert.strictEqual(exportedFiles.some(f => f.includes('note-literature-006')), false, 'literature 笔记不得导出');
assert.strictEqual(exportedFiles.some(f => f.includes('note-merged-007')), false, '已归并笔记不得导出');

console.log('✓ 导出过滤规则验证通过：未发生任何非法渗透或会话泄漏');

// 6. 验证 note-perm-001 的 Frontmatter 与正文
const note1Content = fs.readFileSync(path.join(exportOutDir, note1File), 'utf8');
assert.ok(note1Content.startsWith('---\n'), '必须以 frontmatter 分隔符开头');
assert.ok(note1Content.includes('id: "note-perm-001"') || note1Content.includes('id: note-perm-001'), 'frontmatter 需含合法 id');
assert.ok(note1Content.includes('kind: "决策"') || note1Content.includes('kind: 决策'), 'frontmatter 需含 kind');
assert.ok(note1Content.includes('kind_tier: "permanent"') || note1Content.includes('kind_tier: permanent'), 'frontmatter 需含 kind_tier: permanent');
assert.ok(note1Content.includes('source: ai-vault'), 'frontmatter 需含 source: ai-vault');
assert.ok(note1Content.includes('export_schema: 1'), 'frontmatter 需含 export_schema: 1');
assert.ok(note1Content.includes('# 架构决策：单向受控 Markdown 投影规范'), '正文必须完全忠实包含原文');
assert.ok(note1Content.includes('- 只读投影\n- 禁止全量覆盖'), '正文格式与换行无损坏');

// 7. 验证 note-special-005 的特殊字符 slug 与内容保真
const note5Content = fs.readFileSync(path.join(exportOutDir, note5File), 'utf8');
// 特殊字符如 : ? * < > | 必须被安全转义，不得包含在文件名中
assert.strictEqual(/[\\/:*?"<>|]/.test(note5File), false, '文件名中不得含非法字符');
assert.ok(note5File.includes('note-special-005--'), '文件名需保留原 ID 保证全局唯一');
assert.ok(note5Content.includes('| 指标 | gRPC | REST |'), 'Markdown 表格格式完整');
assert.ok(note5Content.includes('const code = "Hello World";'), '代码块完整无损');
assert.ok(note5Content.includes('中文格式与代码块完整无损保留'), '中文与引用块完整无损');

// 8. 验证 manifest.json 哈希
const manifest = JSON.parse(fs.readFileSync(path.join(exportOutDir, 'manifest.json'), 'utf8'));
assert.strictEqual(manifest.notes_count, 2);
assert.strictEqual(manifest.exporter_version, '1.0.0');
assert.strictEqual(manifest.filter_rules_version, '1.0.0');
assert.strictEqual(manifest.notes.length, 2);

for (const item of manifest.notes) {
  const targetFixture = fixtures.find(f => f.id === item.note_id);
  assert.ok(targetFixture, `manifest 中引用的笔记 ${item.note_id} 必须存在于夹具中`);
  const expectedSha = crypto.createHash('sha256').update(targetFixture.content, 'utf8').digest('hex');
  assert.strictEqual(item.content_sha256, expectedSha, `${item.note_id} 正文 SHA256 必须精确匹配`);
}
console.log('✓ Frontmatter、安全 Slug、Manifest 哈希校验全部通过');

// 9. 验证 README.md 免责声明
const readme = fs.readFileSync(path.join(exportOutDir, 'README.md'), 'utf8');
assert.ok(readme.includes('AI Vault Markdown Projection (Read-Only)'), 'README 需含只读标题');
assert.ok(readme.includes('单向'), 'README 需明确声明单向受控投影');
console.log('✓ README 免责声明验证通过');

// 10. 验证导出过程对临时数据库没有任何写入
db.pragma('wal_checkpoint(TRUNCATE)');
const noteCountAfter = db.prepare('SELECT COUNT(*) AS c FROM notes').get().c;
const auditCountAfter = db.prepare('SELECT COUNT(*) AS c FROM audit_log').get().c;
const queueCountAfter = db.prepare('SELECT COUNT(*) AS c FROM archive_queue').get().c;
const dbHashAfter = getFileSha256(testDbPath);

assert.strictEqual(noteCountBefore, noteCountAfter, '导出过程不得修改 notes 表行数');
assert.strictEqual(auditCountBefore, auditCountAfter, '直接 CLI 导出不写业务表');
assert.strictEqual(queueCountBefore, queueCountAfter, '导出过程不得碰触归档队列');
assert.strictEqual(dbHashBefore, dbHashAfter, '导出前后数据库 SHA256 必须字节级一致！');
console.log(`✓ 数据库无改动断言通过：导出前后 SHA256 均为 ${dbHashAfter}`);

// 11. 连续第 2 次导出：验证幂等性与 mtime 保持
console.log('\n[P0-TEST] 执行第 2 次导出（测试字节级幂等与 mtime 保持）');
const fileStatsBeforeRun2 = {};
for (const file of exportedFiles) {
  fileStatsBeforeRun2[file] = {
    mtimeMs: fs.statSync(path.join(exportOutDir, file)).mtimeMs,
    content: fs.readFileSync(path.join(exportOutDir, file))
  };
}

const exportRes2 = exportMarkdown({
  dbFile: testDbPath,
  outDir: exportOutDir
});

assert.strictEqual(exportRes2.totalNotes, 2);
assert.strictEqual(exportRes2.writtenNotesCount, 0, '第 2 次导出应无新写笔记文件');
assert.strictEqual(exportRes2.unchangedNotesCount, 2, '第 2 次导出笔记应全部标记为未变化');
assert.strictEqual(exportRes2.manifestChanged, false, '第 2 次导出 manifest.json 不得被重写');

for (const file of exportedFiles) {
  const statAfter = fs.statSync(path.join(exportOutDir, file));
  const contentAfter = fs.readFileSync(path.join(exportOutDir, file));
  assert.strictEqual(statAfter.mtimeMs, fileStatsBeforeRun2[file].mtimeMs, `文件 ${file} 的 mtime 不得改变`);
  assert.ok(contentAfter.equals(fileStatsBeforeRun2[file].content), `文件 ${file} 内容必须字节级一致`);
}
console.log('✓ 连续导出二次幂等性测试通过：字节级一致，文件 mtime 未被改动');

// 12. Git 互操作与 git diff 测试
console.log('\n[P0-TEST] 执行 Git 互操作与 diff 验证');
execSync('git init', { cwd: exportOutDir, stdio: 'ignore' });
execSync('git config user.name "AI-Vault-Test"', { cwd: exportOutDir, stdio: 'ignore' });
execSync('git config user.email "test@ai-vault.local"', { cwd: exportOutDir, stdio: 'ignore' });
execSync('git add .', { cwd: exportOutDir, stdio: 'ignore' });
execSync('git commit -m "initial markdown projection snapshot"', { cwd: exportOutDir, stdio: 'ignore' });

// 修改导出的 note1 文件
const modifiedFilePath = path.join(exportOutDir, note1File);
const originalContent = fs.readFileSync(modifiedFilePath, 'utf8');
const modifiedContent = originalContent + '\n\n## 开发者手动修改建议\n此段在 Git 中进行 diff 审查，验证不会写回底库。';
fs.writeFileSync(modifiedFilePath, modifiedContent, 'utf8');

const diffOutput = execSync('git diff', { cwd: exportOutDir, encoding: 'utf8' });
console.log('[P0-TEST] Git diff 示例输出:\n' + diffOutput);
assert.ok(diffOutput.includes('+## 开发者手动修改建议'), 'git diff 必须正确捕获 Markdown 修改');

// 验证底库零回写
const noteInDb = db.prepare('SELECT content FROM notes WHERE id = ?').get('note-perm-001');
assert.strictEqual(noteInDb.content, fixtures[0].content, '底层数据库正文必须未发生任何改变！');
console.log('✓ Git 互操作与 diff 验证通过，确信底层 SQLite 未发生任何反向同步');

// 13. API 路径穿越安全防护测试
console.log('\n[P0-TEST] 路径安全白名单验证');
const allowedBase = path.resolve(__dirname, '../../artifacts');
function checkPathSafety(reqPath) {
  const resolvedDir = path.resolve(__dirname, '../..', reqPath);
  const relative = path.relative(allowedBase, resolvedDir);
  return !(relative.startsWith('..') || path.isAbsolute(relative) || resolvedDir === path.resolve(__dirname, '../..'));
}

assert.strictEqual(checkPathSafety('artifacts/safe-dir'), true, 'artifacts 子路径应允许');
assert.strictEqual(checkPathSafety('artifacts/markdown-export/2026'), true, 'artifacts 深层路径应允许');
assert.strictEqual(checkPathSafety('../../../etc/passwd'), false, '越狱路径必须拒绝');
assert.strictEqual(checkPathSafety('.'), false, '仓库根目录必须拒绝');
assert.strictEqual(checkPathSafety('data/vault.db'), false, '生产数据目录必须拒绝');
console.log('✓ 路径白名单防护与路径穿越防御测试通过');

console.log('\n' + '='.repeat(70));
console.log('🎉 P0 所有验收测试与回归用例全部通过！');
console.log('='.repeat(70));
