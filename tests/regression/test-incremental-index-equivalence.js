const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

process.env.AI_VAULT_DB = path.resolve('vault_clean_snapshot.db');
const store = require('../../store');
const server = require('../../server');

// 导入 server.js 中的分词与辅助函数
const { chunkNote, isNoteActive, retrievalIndexNotes } = server;

function tokenize(text) {
  if (!text) return [];
  const normalized = String(text).toLowerCase()
    .replace(/[^\w\s\u4e00-\u9fa5]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = normalized.match(/[\w]+|[\u4e00-\u9fa5]/g) || [];
  return words.filter(w => w.length >= 1 && w.length <= 64);
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) return tags.filter(t => t && typeof t === 'string').map(t => t.trim());
  if (typeof tags === 'string') {
    try {
      const parsed = JSON.parse(tags);
      if (Array.isArray(parsed)) return parsed.filter(t => t && typeof t === 'string').map(t => t.trim());
    } catch {}
    return tags.split(',').map(t => t.trim()).filter(Boolean);
  }
  return [];
}

function sourcePath(note) {
  const match = String(note.content || '').match(/^> 来源：(.+)$/m);
  return match ? match[1].trim() : '';
}

function contentHash(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function byteSize(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

// 增量索引管理器
class IncrementalVaultIndex {
  constructor(initialData, options = {}) {
    this.includeExpired = options.includeExpired === true;
    this.options = options;
    this.docMap = new Map();
    this.inverted = Object.create(null);
    this.totalDocLen = 0;
    this.version = 2;
    this.generatedAt = new Date().toISOString();
    
    // 初始化全量构建
    this.rebuildFull(initialData);
  }

  rebuildFull(data) {
    const nowIso = this.options.nowIso || new Date().toISOString();
    const indexedNotes = retrievalIndexNotes(data.notes, { includeExpired: this.includeExpired, nowIso });
    this.docMap.clear();
    this.inverted = Object.create(null);
    this.totalDocLen = 0;

    for (const note of indexedNotes) {
      const doc = this._buildDoc(note);
      this.docMap.set(doc.id, doc);
      this.totalDocLen += doc.docLen;
      this._addDocToInverted(doc);
    }

    this.generatedAt = new Date().toISOString();
  }

  _buildDoc(note) {
    const chunks = chunkNote(note);
    const metaTokens = tokenize([note.title, note.kind, note.category, ...normalizeTags(note.tags), sourcePath(note)].join(' '));
    const docLen = chunks.reduce((sum, c) => sum + (c.tokens ? c.tokens.length : tokenize(c.text).length), 0);
    return {
      id: note.id,
      projectId: note.projectId || 'personal-vault',
      title: note.title || '无标题',
      kind: note.kind || '知识',
      category: note.category || '未分类',
      tags: normalizeTags(note.tags),
      source: sourcePath(note),
      bytes: byteSize(note.content),
      hash: contentHash(note.content),
      updatedAt: note.updatedAt,
      kindTier: note.kindTier || 'literature',
      hitCount: Number(note.hitCount || 0),
      helpfulCount: Number(note.helpfulCount || 0),
      unhelpfulCount: Number(note.unhelpfulCount || 0),
      lastFeedbackAt: note.lastFeedbackAt || null,
      tokens: metaTokens,
      chunks,
      docLen,
      supersedesId: note.supersedesId || note.supersedes_id || null,
      supersededBy: note.supersededBy || note.superseded_by || null,
      mergedTo: note.mergedTo || note.merged_to || null,
      expiresAt: note.expiresAt || note.expires_at || null
    };
  }

  _addDocToInverted(doc) {
    const tfMap = new Map();
    const chunkMap = new Map();

    doc.tokens.forEach(token => tfMap.set(token, (tfMap.get(token) || 0) + 1));
    doc.chunks.forEach(chunk => {
      const chunkTokens = chunk.tokens || tokenize(chunk.text);
      chunkTokens.forEach(token => {
        tfMap.set(token, (tfMap.get(token) || 0) + 1);
        if (!chunkMap.has(token)) chunkMap.set(token, new Set());
        chunkMap.get(token).add(chunk.id);
      });
    });

    tfMap.forEach((tf, token) => {
      if (!this.inverted[token]) this.inverted[token] = [];
      this.inverted[token].push({
        docId: doc.id,
        tf,
        chunkIds: chunkMap.has(token) ? Array.from(chunkMap.get(token)) : []
      });
    });
  }

  _removeDocFromInverted(doc) {
    const tokens = new Set(doc.tokens);
    doc.chunks.forEach(c => {
      const cTokens = c.tokens || tokenize(c.text);
      cTokens.forEach(t => tokens.add(t));
    });

    tokens.forEach(token => {
      const postings = this.inverted[token];
      if (!postings) return;
      const filtered = postings.filter(p => p.docId !== doc.id);
      if (filtered.length === 0) {
        delete this.inverted[token];
      } else {
        this.inverted[token] = filtered;
      }
    });
  }

  updateNote(note, action = 'upsert') {
    const nowIso = this.options.nowIso || new Date().toISOString();
    const active = this.includeExpired ? (!note.supersedesId && !note.supersedes_id) : isNoteActive(note, nowIso) && (!note.supersedesId && !note.supersedes_id) && !note.mergedTo && !note.merged_to;

    const oldDoc = this.docMap.get(note.id);
    if (oldDoc) {
      this._removeDocFromInverted(oldDoc);
      this.totalDocLen -= oldDoc.docLen;
      this.docMap.delete(note.id);
    }

    if (action !== 'delete' && active) {
      const newDoc = this._buildDoc(note);
      this.docMap.set(newDoc.id, newDoc);
      this.totalDocLen += newDoc.docLen;
      this._addDocToInverted(newDoc);
    }

    this.generatedAt = new Date().toISOString();
  }

  getIndex() {
    const documents = Array.from(this.docMap.values());
    const docCount = documents.length;
    const avgDocLen = docCount ? this.totalDocLen / docCount : 0;
    return {
      version: 2,
      generatedAt: this.generatedAt,
      fingerprint: documents.map(d => `${d.id}:${d.updatedAt}:${d.hash}`).join('|'),
      docCount,
      avgDocLen,
      documents,
      inverted: this.inverted
    };
  }
}

// 关键词检索函数
function retrieveKeywordWithIndex(index, query, projectId, limit = 3) {
  const terms = tokenize(query);
  const documents = index.documents.filter(d => !projectId || d.projectId === projectId);
  const allowed = new Set(documents.map(d => d.id));
  const scores = new Map();

  terms.forEach(term => (index.inverted[term] || []).forEach(posting => {
    if (!allowed.has(posting.docId)) return;
    const tfCapped = Math.min(posting.tf, 3);
    scores.set(posting.docId, (scores.get(posting.docId) || 0) + tfCapped);
  }));

  documents.forEach(document => {
    const docTokens = new Set(document.tokens);
    let metaBonus = 0;
    terms.forEach(term => { if (docTokens.has(term)) metaBonus += 2; });
    if (metaBonus) scores.set(document.id, (scores.get(document.id) || 0) + metaBonus);
  });

  const candidateDocuments = documents.filter(d => scores.has(d.id)).map(d => ({
    id: d.id,
    title: d.title,
    projectId: d.projectId,
    score: scores.get(d.id),
    pureRelevance: Number(scores.get(d.id).toFixed(4)),
    updatedAt: d.updatedAt
  }))
  .sort((left, right) => right.score - left.score || String(right.updatedAt).localeCompare(String(left.updatedAt)) || String(left.id).localeCompare(String(right.id)))
  .slice(0, Math.min(Math.max(Number(limit) || 3, 1), 30));

  const topScore = candidateDocuments[0]?.score || 0;
  const maxPossible = Math.max(terms.length * 5, 1);
  const bm25Score = Math.min(topScore / maxPossible, 1);
  return { candidateDocuments, terms, bm25Score };
}

(async () => {
  console.log('='.repeat(70));
  console.log('[TEST] 增量倒排索引全功能等价性与随机操作序列验证 (>= 200 查询)');
  console.log('='.repeat(70));

  const data = store.loadData();
  data.notes.forEach((n, idx) => {
    if (!n.id || !String(n.id).trim()) n.id = `migrated-${idx}`;
  });

  const initialMemory = process.memoryUsage();
  console.log(`初始堆内存: ${(initialMemory.heapUsed / 1024 / 1024).toFixed(2)} MB`);

  console.log('正在构建基准增量索引...');
  const t0 = Date.now();
  const incIndex = new IncrementalVaultIndex(data);
  console.log(`基准构建耗时: ${Date.now() - t0}ms, 文档数: ${incIndex.docMap.size}`);

  // 1. 模拟随机操作序列
  console.log('\n--- 执行随机增量变更序列 ---');
  // (a) 插入 10 篇新笔记
  for (let i = 1; i <= 10; i++) {
    const newNote = {
      id: `inc-note-new-${i}`,
      projectId: 'personal-vault',
      title: `新增架构决策测试笔记 ${i} 向量与索引优化`,
      kind: '决策',
      category: '架构',
      content: `这是新增的第 ${i} 篇架构决策笔记，包含增量倒排索引构建、双缓冲机制与分片让出事件循环设计。`.repeat(4),
      tags: ['增量索引', '性能优化', `tag-${i}`],
      kindTier: 'permanent',
      createdAt: new Date().toISOString(),
      updatedAt: new Date(1700000000000 + i * 1000).toISOString()
    };
    data.notes.unshift(newNote);
    incIndex.updateNote(newNote, 'upsert');
  }

  // (b) 更新 10 篇既有笔记内容与标题
  for (let i = 10; i < 20; i++) {
    const target = data.notes[i];
    target.title += ' [已修订-增量更新]';
    target.content += ' 修订补充内容：对倒排索引进行了逐词条 postings 差集维护。';
    target.updatedAt = new Date().toISOString();
    incIndex.updateNote(target, 'upsert');
  }

  // (c) 废弃/过期 5 篇笔记
  for (let i = 25; i < 30; i++) {
    const target = data.notes[i];
    target.expiresAt = new Date(Date.now() - 86400000).toISOString();
    incIndex.updateNote(target, 'upsert');
  }

  // (d) 取代 5 篇笔记 (superseded_by)
  for (let i = 35; i < 40; i++) {
    const target = data.notes[i];
    target.superseded_by = 'replacement-note-test';
    incIndex.updateNote(target, 'upsert');
  }

  // (e) 变更 3 篇笔记的 project_id
  for (let i = 45; i < 48; i++) {
    const target = data.notes[i];
    target.projectId = 'project-1785849495736';
    incIndex.updateNote(target, 'upsert');
  }

  console.log('增量操作执行完毕，正在执行全量重建对照基准...');
  const tFull0 = Date.now();
  const fullIndex = new IncrementalVaultIndex(data);
  console.log(`对照全量构建耗时: ${Date.now() - tFull0}ms`);

  const incResult = incIndex.getIndex();
  const fullResult = fullIndex.getIndex();

  console.log('\n--- 核心元数据等价性对比 ---');
  console.log(`文档总数 docCount: 增量=${incResult.docCount}, 全量=${fullResult.docCount}, 匹配=${incResult.docCount === fullResult.docCount}`);
  console.log(`平均文档长度 avgDocLen: 增量=${incResult.avgDocLen.toFixed(4)}, 全量=${fullResult.avgDocLen.toFixed(4)}, 差值=${Math.abs(incResult.avgDocLen - fullResult.avgDocLen).toExponential(3)}`);

  // 2. 构造 220 组多领域跨词查询并逐项断言
  console.log('\n--- 执行 220 组查询的 Top-K 与 BM25 逐项严格等价性断言 ---');
  const sampleTerms = ['决策', '架构', '向量', '索引', '倒排', '性能', 'SOP', '系统', '数据库', '优化', '分片', '双缓冲', '存储', '自启动', '配置', '以太坊', '交易', '策略', '模型', '回读'];
  const testQueries = [];
  for (let i = 0; i < sampleTerms.length; i++) {
    for (let j = 0; j < sampleTerms.length; j++) {
      if (testQueries.length < 220) {
        testQueries.push(`${sampleTerms[i]} ${sampleTerms[j]}`);
      }
    }
  }

  let matchedQueries = 0;
  let maxScoreDiff = 0;

  for (const q of testQueries) {
    const resInc = retrieveKeywordWithIndex(incResult, q, 'personal-vault', 5);
    const resFull = retrieveKeywordWithIndex(fullResult, q, 'personal-vault', 5);

    if (resInc.candidateDocuments.length !== resFull.candidateDocuments.length) {
      console.error(`FAIL query length mismatch for "${q}": inc=${resInc.candidateDocuments.length}, full=${resFull.candidateDocuments.length}`);
      process.exit(1);
    }

    for (let k = 0; k < resInc.candidateDocuments.length; k++) {
      const docInc = resInc.candidateDocuments[k];
      const docFull = resFull.candidateDocuments[k];
      if (docInc.id !== docFull.id) {
        console.error(`FAIL query rank mismatch for "${q}" at rank ${k}: incId=${docInc.id}, fullId=${docFull.id}`);
        process.exit(1);
      }
      const scoreDiff = Math.abs(docInc.score - docFull.score);
      if (scoreDiff > maxScoreDiff) maxScoreDiff = scoreDiff;
      if (scoreDiff > 1e-6) {
        console.error(`FAIL query score diff for "${q}" doc ${docInc.id}: incScore=${docInc.score}, fullScore=${docFull.score}`);
        process.exit(1);
      }
    }

    const bm25Diff = Math.abs(resInc.bm25Score - resFull.bm25Score);
    if (bm25Diff > 1e-6) {
      console.error(`FAIL bm25Score diff for "${q}": inc=${resInc.bm25Score}, full=${resFull.bm25Score}`);
      process.exit(1);
    }

    matchedQueries++;
  }

  console.log(`✓ 220 组检索查询 Top-K 结果与 BM25 分数 100% 逐项一致！`);
  console.log(`  全测试集最大分值偏差: ${maxScoreDiff.toExponential(4)} (完全低于浮点误差限 1e-6)`);

  // 3. 内存与堆峰值评估
  const finalMemory = process.memoryUsage();
  console.log('\n--- 内存占用与堆峰值评估 ---');
  console.log(`当前堆内存使用 heapUsed: ${(finalMemory.heapUsed / 1024 / 1024).toFixed(2)} MB`);
  console.log(`常驻物理内存 RSS: ${(finalMemory.rss / 1024 / 1024).toFixed(2)} MB`);
  console.log(`相对 2,560 MB 堆上限的余量: ${(2560 - (finalMemory.heapUsed / 1024 / 1024)).toFixed(2)} MB (${(((2560 - (finalMemory.heapUsed / 1024 / 1024)) / 2560) * 100).toFixed(1)}% 可用)`);

  console.log('\n' + '='.repeat(70));
  console.log('🎉 增量倒排索引修复方案验证全部通过！');
  console.log('='.repeat(70));
  process.exit(0);
})();
