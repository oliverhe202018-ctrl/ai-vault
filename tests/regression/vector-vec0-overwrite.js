const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_FILE = path.join(os.tmpdir(), `ai-vault-vec-overwrite-${process.pid}-${Date.now()}.db`);
process.env.AI_VAULT_DB = DB_FILE;

const store = require('../../store');
let failures = 0;

function assert(condition, label) {
  if (condition) console.log(`  PASS ${label}`);
  else {
    failures += 1;
    console.error(`  FAIL ${label}`);
  }
}

function vector(seed) {
  const vec = new Float32Array(512);
  for (let index = 0; index < vec.length; index += 1) vec[index] = seed + index / 10000;
  return vec;
}

function readVec(chunkId) {
  const row = store.getDb().prepare('SELECT embedding FROM chunk_embeddings WHERE chunk_id=?').get(chunkId);
  return row && Buffer.from(row.embedding);
}

function readBlob(chunkId) {
  const row = store.getDb().prepare('SELECT embedding FROM chunks WHERE id=?').get(chunkId);
  return row && Buffer.from(row.embedding);
}

function saveNoteSnapshot(note) {
  store.saveData({
    projects: [{ id: 'personal-vault', name: 'Vector overwrite fixture' }],
    categories: ['fixture'],
    notes: [note]
  });
}

function persistChunkVectors(entries) {
  return entries.map(entry => {
    store.saveChunkEmbedding(entry.id, entry.vec);
    return store.saveChunkEmbeddingVec(entry.id, entry.vec);
  });
}

function cleanup() {
  try { store.getDb().close(); } catch {}
  for (const file of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    try { fs.unlinkSync(file); } catch {}
  }
}

try {
  console.log('[single] same chunk_id content/embedding update');
  const singleOld = vector(0.1);
  const singleNew = vector(0.9);
  saveNoteSnapshot({
    id: 'note-single',
    projectId: 'personal-vault',
    title: 'Single chunk',
    kind: '知识',
    category: 'fixture',
    content: 'old content',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  store.replaceChunks('note-single', [{ id: 'note-single:0', heading: '正文', text: 'old content', hash: 'old-hash' }]);
  assert(persistChunkVectors([{ id: 'note-single:0', vec: singleOld }])[0].success, '首次 vec0 写入成功');

  saveNoteSnapshot({
    id: 'note-single',
    projectId: 'personal-vault',
    title: 'Single chunk',
    kind: '知识',
    category: 'fixture',
    content: 'new content',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  store.replaceChunks('note-single', [{ id: 'note-single:0', heading: '正文', text: 'new content', hash: 'new-hash' }]);
  const singleResult = persistChunkVectors([{ id: 'note-single:0', vec: singleNew }])[0];
  assert(singleResult.success && singleResult.deleted === 1 && singleResult.inserted === 1, '相同 chunk_id 使用事务化 DELETE + INSERT 覆盖');
  assert(readVec('note-single:0').equals(Buffer.from(singleNew.buffer)), 'vec0 保存的是新向量');
  assert(!readVec('note-single:0').equals(Buffer.from(singleOld.buffer)), 'vec0 不再残留旧向量');
  assert(readBlob('note-single:0').equals(readVec('note-single:0')), 'chunks.embedding 与 vec0 新向量一致');

  console.log('[multi] multiple chunks from one note update together');
  const oldEntries = [0, 1, 2].map(index => ({ id: `note-multi:${index}`, vec: vector(0.2 + index) }));
  const newEntries = [0, 1, 2].map(index => ({ id: `note-multi:${index}`, vec: vector(5.2 + index) }));
  saveNoteSnapshot({
    id: 'note-multi',
    projectId: 'personal-vault',
    title: 'Multi chunk',
    kind: '知识',
    category: 'fixture',
    content: 'old a\n\nold b\n\nold c',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  store.replaceChunks('note-multi', oldEntries.map((entry, index) => ({
    id: entry.id, heading: `H${index}`, text: `old ${index}`, hash: `old-${index}`
  })));
  assert(persistChunkVectors(oldEntries).every(result => result.success), '多个 chunk 首次 vec0 写入成功');

  saveNoteSnapshot({
    id: 'note-multi',
    projectId: 'personal-vault',
    title: 'Multi chunk',
    kind: '知识',
    category: 'fixture',
    content: 'new a\n\nnew b\n\nnew c',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  store.replaceChunks('note-multi', newEntries.map((entry, index) => ({
    id: entry.id, heading: `H${index}`, text: `new ${index}`, hash: `new-${index}`
  })));
  const multiResults = persistChunkVectors(newEntries);
  assert(multiResults.every(result => result.success && result.deleted === 1 && result.inserted === 1), '多个相同 chunk_id 均完成原子覆盖');
  assert(newEntries.every(entry => readVec(entry.id).equals(Buffer.from(entry.vec.buffer))), '多个 vec0 行全部更新为新向量');
  assert(newEntries.every(entry => readBlob(entry.id).equals(readVec(entry.id))), '多个 chunks.embedding 与 vec0 行逐一一致');
  assert(store.listVectorSyncFailures({ unresolvedOnly: true }).length === 0, '成功覆盖后无未解决向量同步失败');

  console.log('[failure tracking] caller-visible status and durable diagnostic');
  store.getDb().exec('DROP TABLE chunk_embeddings');
  const originalWarn = console.warn;
  const expectedWarnings = [];
  console.warn = (...args) => expectedWarnings.push(args.join(' '));
  const failedWrite = store.saveChunkEmbeddingVec('note-multi:0', vector(9.9));
  console.warn = originalWarn;
  const recordedFailure = store.listVectorSyncFailures({ unresolvedOnly: true })
    .find(entry => entry.chunkId === 'note-multi:0');
  assert(failedWrite.success === false && failedWrite.skipped === false && failedWrite.error, '写入失败向调用方返回结构化失败状态');
  assert(Boolean(recordedFailure && recordedFailure.error), '写入失败持久化到 vector_sync_failures');
  assert(expectedWarnings.some(line => line.includes('vec save failed')), '写入失败仍保留显式运行日志');

  console.log(failures === 0 ? '\nALL VECTOR VEC0 OVERWRITE TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error('TEST ERROR:', error);
  process.exitCode = 1;
} finally {
  cleanup();
}
