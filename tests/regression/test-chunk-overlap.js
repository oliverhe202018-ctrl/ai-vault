// [P3-lite] chunk overlap 回归测试
// 验证：1) overlap 正确添加 2) 首块无 overlap 3) 跳过逻辑保护存量笔记
// 运行方式：node tests/regression/test-chunk-overlap.js
const store = require('../../store');
const crypto = require('crypto');

const db = store.getDb();
let passed = 0, failed = 0;

function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

function contentHash(value) {
  return crypto.createHash('sha1').update(String(value || ''), 'utf8').digest('hex').slice(0, 12);
}

// 从 server.js 提取 chunkNote 逻辑进行独立测试（避免启动完整 server）
const CHUNK_OVERLAP_RATIO = 0.15;
const CHUNK_MAX_OVERLAP = 200;

function chunkNote(note) {
  let heading = '正文';
  const chunks = [];
  const blocks = String(note.content || '').split(/\n\s*\n/).map(block => block.trim()).filter(Boolean);
  blocks.forEach((block, index) => {
    const title = block.match(/^#{1,4}\s+(.+)$/m)?.[1];
    if (title) heading = title.trim();
    let text = block.slice(0, 1800);
    if (index > 0) {
      const prevBlock = blocks[index - 1];
      const overlapLen = Math.min(Math.floor(prevBlock.length * CHUNK_OVERLAP_RATIO), CHUNK_MAX_OVERLAP);
      if (overlapLen > 0) {
        text = prevBlock.slice(-overlapLen) + '\n' + text;
      }
    }
    chunks.push({ id: `${note.id}:${index}`, heading, text });
  });
  return chunks;
}

(async () => {
console.log('='.repeat(60));
console.log('P3-lite chunk overlap 回归测试');
console.log('='.repeat(60));

const now = new Date().toISOString();
const testProject = `test-overlap-${Date.now()}`;
db.prepare('INSERT OR IGNORE INTO projects (id,name,description,color,created_at) VALUES (?,?,?,?,?)').run(
  testProject, 'overlap测试', '临时', '#999', now);

// === 测试 1: overlap 正确添加 ===
console.log('\n--- 1. overlap 正确添加 ---');
{
  const block1 = 'A'.repeat(100); // 100 chars
  const block2 = 'B'.repeat(50);
  const content = `${block1}\n\n${block2}`;
  const note = { id: `test-ov-1-${Date.now()}`, content };
  const chunks = chunkNote(note);
  check('生成了 2 个 chunk', chunks.length === 2, `实际: ${chunks.length}`);
  // block1 = 100 chars, 15% = 15 chars overlap
  const expectedOverlap = block1.slice(-15);
  check('第二个 chunk 包含 overlap', chunks[1].text.startsWith(expectedOverlap), `前15字符: "${chunks[1].text.slice(0, 15)}" vs "${expectedOverlap}"`);
  check('overlap 后是换行', chunks[1].text.charAt(15) === '\n', `第16字符: "${chunks[1].text.charAt(15)}"`);
  check('换行后是 block2 内容', chunks[1].text.slice(16) === block2, `剩余: "${chunks[1].text.slice(16)}"`);
}

// === 测试 2: 首块无 overlap ===
console.log('\n--- 2. 首块无 overlap ---');
{
  const content = 'First block content.\n\nSecond block.';
  const note = { id: `test-ov-2-${Date.now()}`, content };
  const chunks = chunkNote(note);
  check('第一个 chunk 无 overlap 前缀', chunks[0].text === 'First block content.', `实际: "${chunks[0].text}"`);
}

// === 测试 3: 单块笔记无 overlap ===
console.log('\n--- 3. 单块笔记无 overlap ---');
{
  const content = 'Only one block.';
  const note = { id: `test-ov-3-${Date.now()}`, content };
  const chunks = chunkNote(note);
  check('只有 1 个 chunk', chunks.length === 1);
  check('该 chunk 无 overlap', chunks[0].text === 'Only one block.');
}

// === 测试 4: overlap 上限 ===
console.log('\n--- 4. overlap 上限 200 chars ---');
{
  const block1 = 'X'.repeat(2000); // very long block
  const block2 = 'Y'.repeat(100);
  const content = `${block1}\n\n${block2}`;
  const note = { id: `test-ov-4-${Date.now()}`, content };
  const chunks = chunkNote(note);
  // 15% of 2000 = 300, but capped at 200
  const overlapPart = chunks[1].text.split('\n')[0];
  check('overlap 被限制在 200 chars', overlapPart.length === 200, `实际长度: ${overlapPart.length}`);
}

// === 测试 5: 空 block 不产生 overlap ===
console.log('\n--- 5. 短 block overlap 边界 ---');
{
  const block1 = 'Short.'; // 6 chars, 15% = 0 (floor)
  const block2 = 'Next.';
  const content = `${block1}\n\n${block2}`;
  const note = { id: `test-ov-5-${Date.now()}`, content };
  const chunks = chunkNote(note);
  // 15% of 6 = 0.9 → floor = 0 → no overlap
  check('6字符 block 不产生 overlap (floor=0)', chunks[1].text === block2, `实际: "${chunks[1].text}"`);
}

// === 测试 6: 三块笔记的 overlap 链 ===
console.log('\n--- 6. 三块笔记的 overlap 链 ---');
{
  const block1 = 'A'.repeat(100);
  const block2 = 'B'.repeat(100);
  const block3 = 'C'.repeat(100);
  const content = `${block1}\n\n${block2}\n\n${block3}`;
  const note = { id: `test-ov-6-${Date.now()}`, content };
  const chunks = chunkNote(note);
  check('生成了 3 个 chunk', chunks.length === 3);
  // chunk[1] 的 overlap 来自 block1（不是 chunk[0]，不级联）
  const overlap1 = block1.slice(-15);
  check('chunk[1] overlap 来自 block1', chunks[1].text.startsWith(overlap1));
  // chunk[2] 的 overlap 来自 block2（原始文本，不是包含 overlap 的 chunk[1]）
  const overlap2 = block2.slice(-15);
  check('chunk[2] overlap 来自 block2（不级联）', chunks[2].text.startsWith(overlap2));
  // 验证不级联：chunk[2] 的 overlap 部分应该只包含 B，不包含 A
  const chunk2Overlap = chunks[2].text.split('\n')[0];
  check('chunk[2] overlap 部分只含 B', chunk2Overlap === 'B'.repeat(15), `实际: "${chunk2Overlap}"`);
}

// === 测试 7: getFirstChunkHashes 批量查询 ===
console.log('\n--- 7. getFirstChunkHashes 批量查询 ---');
{
  const noteId = `test-ov-7-${Date.now()}`;
  const content = 'Test content for hash check.\n\nSecond paragraph.';
  const noteHash = contentHash(content);
  const blocks = content.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
  const firstChunkHash = contentHash(`${noteHash}:正文:${blocks[0].slice(0, 200)}`);

  // 插入笔记和 chunk
  db.prepare('INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,created_at,updated_at,kind_tier) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    noteId, testProject, 'hash测试', '知识', '测试', content, '[]', 'test', 100, noteHash, 0, 0, now, now, 'literature');
  store.replaceChunks(noteId, [
    { id: `${noteId}:0`, heading: '正文', text: blocks[0], hash: firstChunkHash },
    { id: `${noteId}:1`, heading: '正文', text: blocks[1], hash: contentHash(`${noteHash}:正文:${blocks[1].slice(0, 200)}`) }
  ]);

  const hashes = store.getFirstChunkHashes();
  check('hashes 包含测试笔记', hashes.has(noteId));
  check('hash 值正确', hashes.get(noteId) === firstChunkHash, `实际: ${hashes.get(noteId)} vs ${firstChunkHash}`);

  // 清理
  db.prepare('DELETE FROM chunks WHERE note_id=?').run(noteId);
  db.prepare('DELETE FROM notes WHERE id=?').run(noteId);
}

// === 测试 8: 跳过逻辑 — 内容未变更时不 re-chunk ===
console.log('\n--- 8. 跳过逻辑 — 内容未变更时不 re-chunk ---');
{
  const noteId = `test-ov-8-${Date.now()}`;
  const content = 'Unchanged content for skip test.\n\nSecond paragraph here.';
  const noteHash = contentHash(content);
  const blocks = content.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);

  // 先插入无 overlap 的旧 chunk（模拟存量数据）
  const oldFirstChunkHash = contentHash(`${noteHash}:正文:${blocks[0].slice(0, 200)}`);
  db.prepare('INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,created_at,updated_at,kind_tier) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    noteId, testProject, 'skip测试', '知识', '测试', content, '[]', 'test', 100, noteHash, 0, 0, now, now, 'literature');
  store.replaceChunks(noteId, [
    { id: `${noteId}:0`, heading: '正文', text: blocks[0], hash: oldFirstChunkHash },
    { id: `${noteId}:1`, heading: '正文', text: blocks[1], hash: contentHash(`${noteHash}:正文:${blocks[1].slice(0, 200)}`) }
  ]);

  // 模拟 rebuildVectorsAndAutoLinks 的跳过检查
  const existingHashes = store.getFirstChunkHashes();
  const newChunks = chunkNote({ id: noteId, content });
  const newFirstChunkHash = contentHash(`${noteHash}:${newChunks[0].heading}:${newChunks[0].text.slice(0, 200)}`);

  check('首 chunk hash 一致（overlap 不影响 index 0）', existingHashes.get(noteId) === newFirstChunkHash,
    `旧: ${existingHashes.get(noteId)} 新: ${newFirstChunkHash}`);

  // 验证：如果 hash 一致，跳过 replaceChunks
  if (existingHashes.get(noteId) === newFirstChunkHash) {
    // 不调用 replaceChunks，验证旧 chunk 仍在
    const oldChunks = db.prepare('SELECT seq, text FROM chunks WHERE note_id=? ORDER BY seq').all(noteId);
    check('旧 chunk[1] 无 overlap 前缀', !oldChunks[1].text.includes('\n' + blocks[0].slice(-15)),
      `chunk[1] 前30字符: "${oldChunks[1].text.slice(0, 30)}"`);
  }

  // 清理
  db.prepare('DELETE FROM chunks WHERE note_id=?').run(noteId);
  db.prepare('DELETE FROM notes WHERE id=?').run(noteId);
}

// === 测试 9: 内容变更时触发 re-chunk ===
console.log('\n--- 9. 内容变更时触发 re-chunk ---');
{
  const noteId = `test-ov-9-${Date.now()}`;
  const oldContent = 'Old content here.\n\nOld second paragraph.';
  const newContent = 'NEW content changed.\n\nNew second paragraph.';
  const oldHash = contentHash(oldContent);
  const newHash = contentHash(newContent);
  const oldBlocks = oldContent.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);

  // 插入旧 chunk
  db.prepare('INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,created_at,updated_at,kind_tier) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    noteId, testProject, 'change测试', '知识', '测试', oldContent, '[]', 'test', 100, oldHash, 0, 0, now, now, 'literature');
  store.replaceChunks(noteId, [
    { id: `${noteId}:0`, heading: '正文', text: oldBlocks[0], hash: contentHash(`${oldHash}:正文:${oldBlocks[0].slice(0, 200)}`) }
  ]);

  // 模拟内容变更后的 hash 检查
  const existingHashes = store.getFirstChunkHashes();
  const newChunks = chunkNote({ id: noteId, content: newContent });
  const newFirstChunkHash = contentHash(`${newHash}:${newChunks[0].heading}:${newChunks[0].text.slice(0, 200)}`);

  check('首 chunk hash 不一致（内容已变更）', existingHashes.get(noteId) !== newFirstChunkHash,
    `旧: ${existingHashes.get(noteId)} 新: ${newFirstChunkHash}`);

  // 清理
  db.prepare('DELETE FROM chunks WHERE note_id=?').run(noteId);
  db.prepare('DELETE FROM notes WHERE id=?').run(noteId);
}

// === 测试 10: 新笔记（无存量 chunk）不跳过 ===
console.log('\n--- 10. 新笔记不跳过 ---');
{
  const existingHashes = store.getFirstChunkHashes();
  const newNoteId = `test-ov-10-${Date.now()}`;
  check('新笔记不在 hashes 中', !existingHashes.has(newNoteId));
}

// 清理
db.prepare('DELETE FROM projects WHERE id=?').run(testProject);

console.log('\n' + '='.repeat(60));
console.log(`P3-lite chunk overlap: ${passed} passed, ${failed} failed`);
console.log('='.repeat(60));
process.exit(failed > 0 ? 1 : 0);
})();
