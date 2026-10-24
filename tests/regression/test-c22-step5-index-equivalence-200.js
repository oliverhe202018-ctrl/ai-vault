const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const assert = require('assert');

const tmpDb = path.join(os.tmpdir(), `test_step5_${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDb;
process.env.PORT = '39126';

const server = require('../../server.js');
const {
  tokenize,
  normalizeTags,
  chunkNote,
  retrievalIndexNotes,
  isNoteActive,
  retrieveKeywordMode,
  ensureVaultIndex
} = server;

function contentHash(value) {
  return crypto.createHash('sha1').update(String(value || ''), 'utf8').digest('hex').slice(0, 12);
}

function sourcePath(note) {
  if (note.source) return String(note.source);
  return `${note.projectId || 'personal-vault'}/${note.category || '未分类'}/${note.title || note.id}.md`;
}

// 5f7274a original buildVaultIndex implementation using server.js real tokenizer & chunker
function buildVaultIndex5f(data, options = {}) {
  const documents = retrievalIndexNotes(data.notes, options).map(note => {
    const chunks = chunkNote(note);
    const metaTokens = tokenize([note.title, note.kind, note.category, ...normalizeTags(note.tags), sourcePath(note)].join(' '));
    const docLen = chunks.reduce((sum, chunk) => sum + chunk.tokens.length, 0);
    return {
      id: note.id,
      projectId: note.projectId || 'personal-vault',
      title: note.title || '无标题',
      kind: note.kind || '知识',
      category: note.category || '未分类',
      tags: normalizeTags(note.tags),
      source: sourcePath(note),
      bytes: Buffer.byteLength(String(note.content || ''), 'utf8'),
      hash: contentHash(note.content),
      updatedAt: note.updatedAt,
      kindTier: note.kindTier || 'literature',
      hitCount: Number(note.hitCount || 0),
      helpfulCount: Number(note.helpfulCount || 0),
      unhelpfulCount: Number(note.unhelpfulCount || 0),
      lastFeedbackAt: note.lastFeedbackAt || null,
      tokens: metaTokens,
      chunks,
      docLen
    };
  });
  const inverted = Object.create(null);
  documents.forEach(document => {
    const tfMap = new Map();
    const chunkMap = new Map();
    document.tokens.forEach(token => tfMap.set(token, (tfMap.get(token) || 0) + 1));
    document.chunks.forEach(chunk => {
      chunk.tokens.forEach(token => {
        tfMap.set(token, (tfMap.get(token) || 0) + 1);
        if (!chunkMap.has(token)) chunkMap.set(token, new Set());
        chunkMap.get(token).add(chunk.id);
      });
    });
    tfMap.forEach((tf, token) => {
      if (!Array.isArray(inverted[token])) inverted[token] = [];
      inverted[token].push({ docId: document.id, tf, chunkIds: chunkMap.has(token) ? [...chunkMap.get(token)] : [] });
    });
  });
  const docCount = documents.length;
  const avgDocLen = docCount ? documents.reduce((sum, doc) => sum + doc.docLen, 0) / docCount : 0;
  return { version: 2, generatedAt: new Date().toISOString(), fingerprint: documents.map(document => `${document.id}:${document.updatedAt}:${document.hash}`).join('|'), docCount, avgDocLen, documents, inverted };
}

async function runTest() {
  console.log('[TEST] Starting C22 Step 5 real tokenizer & retrieval equivalence (>= 200 queries)...');

  // Vocabulary for generating realistic notes and queries
  const techTerms = [
    '架构设计', '向量数据库', '增量更新', '高并发', '事务隔离',
    '内存索引', '倒排索引', '故障转移', '心跳检测', '系统容灾',
    '缓存击穿', '限流熔断', '服务发现', '分布式锁', '消息队列',
    'raft协议', 'paxos共识', '数据分片', '读写分离', '性能优化'
  ];

  const projects = [
    { id: 'proj-main', name: 'Main System' },
    { id: 'proj-sub', name: 'Subsystem' }
  ];

  const notes = [];
  let noteCounter = 1;

  function createNote(i) {
    const termA = techTerms[i % techTerms.length];
    const termB = techTerms[(i * 3 + 1) % techTerms.length];
    const termC = techTerms[(i * 7 + 2) % techTerms.length];
    return {
      id: `note-eq-${noteCounter++}`,
      projectId: i % 2 === 0 ? 'proj-main' : 'proj-sub',
      title: `${termA}与${termB}最佳工程实践方案`,
      kind: i % 3 === 0 ? '决策' : (i % 3 === 1 ? 'SOP' : '知识'),
      category: i % 2 === 0 ? 'architecture' : 'database',
      tags: [termA, termB, 'phase3'],
      content: `本文深入探讨${termA}与${termB}在生产环境的落地。结合${termC}保障系统在高可用场景下的稳定性与正确性。` + `详细说明内容段落。`.repeat(5),
      source: 'manual',
      kindTier: i % 3 === 0 ? 'permanent' : 'literature',
      updatedAt: new Date(Date.now() - i * 60000).toISOString()
    };
  }

  // 1. Initial 60 notes
  for (let i = 0; i < 60; i++) {
    notes.push(createNote(i));
  }

  const data = { projects, notes };

  // Initialize incremental index
  server.resetVaultIndexReadyPromise();
  await server.initializeVaultIndexAsync(data);
  assert.strictEqual(server.getVaultIndexReady(), true);

  // 2. Perform 100 random mutations: 增, 改, 删, 取代, 合并
  console.log('[TEST] Applying 100 random mutations (增, 改, 删, 取代, 合并)...');
  const rngSeed = 42;
  let seed = rngSeed;
  function pseudoRandom() {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  }

  for (let step = 0; step < 100; step++) {
    const op = Math.floor(pseudoRandom() * 5); // 0: 增, 1: 改, 2: 删, 3: 取代, 4: 合并
    if (op === 0) {
      // 增
      const newNote = createNote(100 + step);
      data.notes.unshift(newNote);
    } else if (op === 1) {
      // 改
      const activeNotes = data.notes.filter(n => !n.supersedesId && !n.mergedTo);
      if (activeNotes.length > 0) {
        const idx = Math.floor(pseudoRandom() * activeNotes.length);
        const target = activeNotes[idx];
        const newTerm = techTerms[(step * 5) % techTerms.length];
        target.title = `${newTerm}优化修订版`;
        target.content += `\n新增工程细节：${newTerm}实施记录。`;
        target.updatedAt = new Date().toISOString();
      }
    } else if (op === 2) {
      // 删
      if (data.notes.length > 20) {
        const delIdx = Math.floor(pseudoRandom() * data.notes.length);
        data.notes.splice(delIdx, 1);
      }
    } else if (op === 3) {
      // 取代
      const activeNotes = data.notes.filter(n => !n.supersedesId && !n.mergedTo);
      if (activeNotes.length > 0) {
        const oldNote = activeNotes[Math.floor(pseudoRandom() * activeNotes.length)];
        const successor = createNote(200 + step);
        successor.projectId = oldNote.projectId;
        data.notes.unshift(successor);
        oldNote.supersedesId = successor.id;
        oldNote.updatedAt = new Date().toISOString();
      }
    } else if (op === 4) {
      // 合并
      const activeNotes = data.notes.filter(n => !n.supersedesId && !n.mergedTo);
      if (activeNotes.length > 2) {
        const source = activeNotes[0];
        const target = activeNotes[1];
        source.mergedTo = target.id;
        source.updatedAt = new Date().toISOString();
      }
    }
  }

  // Ensure incremental index reconciles
  const incrementalIndex = ensureVaultIndex(data);
  const baseline5fIndex = buildVaultIndex5f(data);

  console.log(`[TEST] Comparing index metadata:`);
  console.log(`Incremental docCount: ${incrementalIndex.docCount}, Baseline docCount: ${baseline5fIndex.docCount}`);

  assert.strictEqual(incrementalIndex.docCount, baseline5fIndex.docCount, 'docCount must match');
  assert.strictEqual(
    Math.round(incrementalIndex.avgDocLen * 100),
    Math.round(baseline5fIndex.avgDocLen * 100),
    'avgDocLen must match'
  );

  // 3. Generate 220 queries and compare retrieval candidates and BM25 scores
  console.log('[TEST] Executing 220 queries comparing incremental index vs baseline 5f7274a...');
  const queryList = [];
  // Single-term queries
  techTerms.forEach(t => {
    queryList.push(t);
    queryList.push(`${t}方案`);
    queryList.push(`${t}最佳实践`);
  });
  // Multi-term queries
  for (let i = 0; i < techTerms.length; i++) {
    for (let j = i + 1; j < Math.min(i + 5, techTerms.length); j++) {
      queryList.push(`${techTerms[i]} ${techTerms[j]}`);
      queryList.push(`${techTerms[i]}在${techTerms[j]}中的应用与容灾`);
    }
  }
  // Title/intent style queries
  for (let i = 0; i < 40; i++) {
    queryList.push(`如何设计${techTerms[i % techTerms.length]}系统`);
  }

  const finalQueries = queryList.slice(0, 220);
  assert.ok(finalQueries.length >= 200, 'Must have at least 200 queries');

  let matchCount = 0;
  for (let qIdx = 0; qIdx < finalQueries.length; qIdx++) {
    const q = finalQueries[qIdx];
    const proj = qIdx % 3 === 0 ? 'proj-main' : (qIdx % 3 === 1 ? 'proj-sub' : null);

    // Run retrieveKeywordMode on incremental index
    const resInc = retrieveKeywordMode(data, q, proj, 5);
    // Run retrieveKeywordMode on baseline 5f7274a index
    const resBase = retrieveKeywordMode(data, q, proj, 5, { index: baseline5fIndex });

    // Compare results
    const incCands = resInc.candidateDocuments || [];
    const baseCands = resBase.candidateDocuments || [];

    assert.strictEqual(
      incCands.length,
      baseCands.length,
      `Query "${q}" candidate count mismatch: ${incCands.length} vs ${baseCands.length}`
    );

    for (let c = 0; c < incCands.length; c++) {
      assert.strictEqual(
        incCands[c].id,
        baseCands[c].id,
        `Query "${q}" rank ${c} docId mismatch: ${incCands[c].id} vs ${baseCands[c].id}`
      );
      assert.strictEqual(
        incCands[c].score,
        baseCands[c].score,
        `Query "${q}" doc ${incCands[c].id} score mismatch: ${incCands[c].score} vs ${baseCands[c].score}`
      );
    }
    matchCount++;
  }

  console.log(`[TEST] Successfully verified ${matchCount}/${finalQueries.length} queries with 100% exact match!`);

  // Clean up tmpDb
  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  console.log('[TEST] PASS: C22 Step 5 real tokenizer & retrieval equivalence verified successfully!');
  process.exit(0);
}

runTest().catch(err => {
  console.error('[TEST] FAILED:', err);
  process.exit(1);
});
