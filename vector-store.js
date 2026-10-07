// [P2-T1] vector-store.js — 向量存储与近邻检索
// 优先使用 hnswlib-node（若本机有编译工具链）；否则降级到纯 JS 线性扫描。
// 1000 笔记 × 平均 4 chunk = 4000 向量，线性扫描 TopK 在 Node.js 中 < 50ms，满足 < 500ms 验收。
//
// 持久化：
//   vault_vectors.bin — hnswlib 序列化文件（若可用），或纯 JSON 数组（降级模式）
//   vault_vectors.json — chunkId → 向量下标 + contentHash + dim 的映射元数据
// 写入走 Phase 1 的 writeAtomic 模式（写 .tmp → renameSync）。

const fs = require('fs');
const path = require('path');
const embedder = require('./embedder');

const VECTOR_DATA_DIR = process.env.AI_VAULT_DATA_DIR || __dirname;
const VECTORS_BIN = path.join(VECTOR_DATA_DIR, 'vault_vectors.bin');
const VECTORS_MAP = path.join(VECTOR_DATA_DIR, 'vault_vectors.json');
const EXPECTED_DIMENSION = 512;

function isValidVector(vec) {
  return Boolean(vec && (Array.isArray(vec) || ArrayBuffer.isView(vec)) && vec.length === EXPECTED_DIMENSION);
}

function warnInvalidVector(context, vec) {
  console.warn(`[AI Vault] rejected invalid embedding in ${context}: expected ${EXPECTED_DIMENSION} dimensions, received ${vec?.length ?? 0}`);
}

// [P2-T1] 可选 hnswlib 加载；失败优雅降级
let Hnswlib = null;
try {
  Hnswlib = require('hnswlib-node');
} catch {
  Hnswlib = null;
}

// 内存状态
let store = {
  dimension: 0,
  model: '',
  chunks: [],          // [{ chunkId, docId, hash, vec: number[] }]
  index: null,         // hnswlib 实例（可用时）
  backend: 'none'      // 'hnsw' | 'linear' | 'none'
};

function writeAtomic(filePath, payload) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

// [P2-T1] 加载已持久化的向量
function load() {
  try {
    const map = JSON.parse(fs.readFileSync(VECTORS_MAP, 'utf8'));
    if (!map || !Array.isArray(map.chunks)) return false;
    if (map.dimension !== EXPECTED_DIMENSION) {
      warnInvalidVector('persisted vector metadata', { length: map.dimension || 0 });
      return false;
    }
    store.dimension = map.dimension || 0;
    store.model = map.model || '';
    store.chunks = map.chunks.map(item => ({ ...item, vec: null })); // 向量暂不载入内存
    // 加载向量数据
    if (map.backend === 'hnsw' && Hnswlib && fs.existsSync(VECTORS_BIN)) {
      try {
        const numElements = store.chunks.length;
        if (numElements > 0 && store.dimension > 0) {
          const index = new Hnswlib.HierarchicalNSW('cosine', store.dimension);
          index.initIndex(numElements, 16, 200);
          index.readIndexSync(VECTORS_BIN);
          store.index = index;
          store.backend = 'hnsw';
          // 向量保持 null（hnswlib 内部已索引）
          return true;
        }
      } catch (error) {
        console.warn('[AI Vault] hnsw index load failed, fallback to linear:', error.message);
      }
    }
    // 纯 JSON 模式：从 .bin 文件读取向量数组
    if (map.backend === 'linear' && fs.existsSync(VECTORS_BIN)) {
      try {
        const vectors = JSON.parse(fs.readFileSync(VECTORS_BIN, 'utf8'));
        if (Array.isArray(vectors) && vectors.length === store.chunks.length) {
          if (!vectors.every(isValidVector)) {
            const invalid = vectors.find(vec => !isValidVector(vec));
            warnInvalidVector('persisted linear vector data', invalid);
            store.chunks = [];
            store.dimension = 0;
            store.backend = 'none';
            return false;
          }
          store.chunks.forEach((chunk, i) => { chunk.vec = vectors[i]; });
          store.backend = 'linear';
          return true;
        }
      } catch (error) {
        console.warn('[AI Vault] linear vector load failed:', error.message);
      }
    }
    // 元数据存在但向量文件丢失 → 需重建
    store.chunks = [];
    store.dimension = 0;
    store.backend = 'none';
    return false;
  } catch {
    store = { dimension: 0, model: '', chunks: [], index: null, backend: 'none' };
    return false;
  }
}

// [P2-T1] 增量更新：按 contentHash 对比，只对新增/变更的 chunk 重新 embed
// chunksToIndex: [{ chunkId, docId, hash, text }]
// 返回 { added, reused, total }
async function buildIncremental(chunksToIndex, options = {}) {
  const force = Boolean(options.force);
  // Startup may have already seeded all persisted vectors while the current
  // content scan finds no changed chunks.  Treat that as a true no-op instead
  // of rebuilding an empty store and discarding the seeded index.
  if (!force && Array.isArray(chunksToIndex) && chunksToIndex.length === 0 && store.chunks.length > 0) {
    return { added: 0, reused: store.chunks.length, total: store.chunks.length, backend: store.backend, changed: false, updatedChunkIds: [], updatedDocIds: [] };
  }
  const embedStatus = embedder.getStatus();
  if (embedStatus.status !== 'ready') {
    // 模型未就绪：尝试触发加载
    await embedder.ensurePipeline();
  }
  const status = embedder.getStatus();
  if (status.status !== 'ready') {
    store = { dimension: status.dimension, model: status.model, chunks: [], index: null, backend: 'none' };
    throw new Error(`embedder unavailable: ${status.message}`);
  }

  const dim = status.dimension;
  const existingByChunkId = new Map(store.chunks.map(c => [c.chunkId, c]));
  const existingByHash = new Map(store.chunks.filter(c => c.hash).map(c => [`${c.docId}:${c.hash}`, c]));
  const newChunks = [];
  const reused = [];
  let validInputCount = 0;

  for (const item of chunksToIndex) {
    if (!item || !item.chunkId || !item.docId || !item.hash) continue;
    validInputCount++;
    if (item.vec && item.vec.length !== dim) {
      warnInvalidVector(`incremental chunk ${item.chunkId}`, item.vec);
      newChunks.push({ ...item, vec: null });
      continue;
    }
    if (force) { newChunks.push(item); continue; }
    const sameId = existingByChunkId.get(item.chunkId);
    if (sameId && sameId.hash === item.hash && sameId.vec && sameId.vec.length === dim) {
      reused.push(item);
      continue;
    }
    // 同 docId 下相同 hash 的旧向量可复用
    const sameHash = existingByHash.get(`${item.docId}:${item.hash}`);
    if (sameHash && sameHash.vec && sameHash.vec.length === dim) {
      // 复用旧向量但更新 chunkId 引用
      newChunks.push({ ...item, vec: sameHash.vec, reusedFrom: sameHash.chunkId });
      continue;
    }
    newChunks.push(item);
  }

  // [T9-followup] 冷启动时 SQLite 已播种全部同 hash 向量，则无需重建索引或重写大型持久化文件。
  if (!force && newChunks.length === 0 && reused.length === validInputCount && store.chunks.length === validInputCount) {
    return { added: 0, reused: validInputCount, total: store.chunks.length, backend: store.backend, changed: false, updatedChunkIds: [], updatedDocIds: [] };
  }

  // 批量 embed 新 chunk（[T9] 分批 + setImmediate 让出事件循环，避免冷启动全量重建阻塞 HTTP 请求）
  const toEmbed = newChunks.filter(c => !c.vec);
  const EMBED_BATCH = 32;
  for (let i = 0; i < toEmbed.length; i += EMBED_BATCH) {
    const batch = toEmbed.slice(i, i + EMBED_BATCH);
    const vecs = await embedder.embed(batch.map(c => c.text));
    if (vecs.length !== batch.length || !vecs.every(vec => isValidVector(vec) && Array.from(vec).every(Number.isFinite))) {
      throw new Error(`Embedding batch failed: expected ${batch.length} vectors of ${dim} dimensions, received ${vecs.length}; ${embedder.getStatus().message}`);
    }
    batch.forEach((c, j) => { c.vec = vecs[j] || []; });
    await new Promise(resolve => setImmediate(resolve));
  }

  // 合并结果：保留旧 chunk + 复用的 + 新计算的
  const keepOld = new Map(store.chunks.filter(c => {
    return chunksToIndex.some(item => item.chunkId === c.chunkId && item.hash === c.hash);
  }).map(c => [c.chunkId, c]));

  const merged = new Map();
  // 先放旧 chunk（hash 未变）
  chunksToIndex.forEach(item => {
    const old = existingByChunkId.get(item.chunkId);
    if (old && old.hash === item.hash && old.vec) merged.set(item.chunkId, { ...old });
  });
  // 再放新 chunk
  newChunks.forEach(item => {
    if (item.vec && item.vec.length === dim) {
      merged.set(item.chunkId, { chunkId: item.chunkId, docId: item.docId, hash: item.hash, vec: item.vec });
    }
  });

  // 构建新 store
  store.dimension = dim;
  store.model = status.model;
  store.chunks = [...merged.values()];
  store.index = null;
  store.backend = 'none';

  if (store.chunks.length > 0) {
    if (Hnswlib) {
      try {
        const index = new Hnswlib.HierarchicalNSW('cosine', dim);
        const maxElements = Math.max(store.chunks.length, 16);
        index.initIndex(maxElements, 16, 200);
        store.chunks.forEach((chunk, i) => {
          if (chunk.vec && chunk.vec.length === dim) index.addPoint(chunk.vec, i);
        });
        store.index = index;
        store.backend = 'hnsw';
      } catch (error) {
        console.warn('[AI Vault] hnsw build failed, fallback to linear:', error.message);
        store.backend = 'linear';
      }
    } else {
      store.backend = 'linear';
    }
  }

  // SQLite 是正式持久层时由调用方增量回写变化 chunk；避免每次改动都重写遗留全量向量文件。
  if (options.persist !== false) persist();
  return {
    added: toEmbed.length,
    reused: validInputCount - toEmbed.length,
    total: store.chunks.length,
    backend: store.backend,
    changed: true,
    updatedChunkIds: newChunks.filter(chunk => chunk.vec && chunk.vec.length === dim).map(chunk => chunk.chunkId),
    updatedDocIds: [...new Set(newChunks.filter(chunk => chunk.vec && chunk.vec.length === dim).map(chunk => chunk.docId))]
  };
}

// [P2-T1] 持久化：元数据走 JSON 原子写；向量数据按 backend 写
function persist() {
  const map = {
    dimension: store.dimension,
    model: store.model,
    backend: store.backend,
    chunks: store.chunks.map(c => ({ chunkId: c.chunkId, docId: c.docId, hash: c.hash }))
  };
  writeAtomic(VECTORS_MAP, map);
  if (store.backend === 'hnsw' && store.index) {
    try { store.index.writeIndexSync(VECTORS_BIN); } catch (error) { console.warn('[AI Vault] hnsw persist failed:', error.message); }
  } else if (store.backend === 'linear') {
    writeAtomic(VECTORS_BIN, store.chunks.map(c => c.vec || []));
  }
}

// [P2-T1] searchKnn(queryVec, k, filter) — filter 为可选 (docId) => boolean
function searchKnn(queryVec, k = 20, filter) {
  if (!queryVec || !queryVec.length || store.chunks.length === 0 || store.backend === 'none') return [];
  const safeK = Math.min(k, store.chunks.length);
  const allowedIndices = typeof filter === 'function'
    ? store.chunks.map((c, i) => (filter(c.docId) ? i : -1)).filter(i => i >= 0)
    : store.chunks.map((_, i) => i);

  if (store.backend === 'hnsw' && store.index) {
    try {
      // hnswlib 不能直接传 filter，退化为对全库 searchKnn 后过滤
      const result = store.index.searchKnn(queryVec, Math.min(safeK * 4, store.chunks.length));
      const hits = [];
      (result.neighbors || []).forEach((idx, rank) => {
        if (idx < 0 || idx >= store.chunks.length) return;
        const chunk = store.chunks[idx];
        if (filter && !filter(chunk.docId)) return;
        const dist = result.distances ? result.distances[rank] : 0;
        hits.push({ chunkId: chunk.chunkId, docId: chunk.docId, similarity: 1 - dist, rank });
      });
      return hits.slice(0, safeK);
    } catch (error) {
      // 失败降级到线性
    }
  }
  // 纯 JS 线性扫描（降级模式）
  const scored = [];
  for (const idx of allowedIndices) {
    const chunk = store.chunks[idx];
    if (!chunk.vec || chunk.vec.length !== queryVec.length) continue;
    const sim = embedder.cosineSimilarity(queryVec, chunk.vec);
    scored.push({ chunkId: chunk.chunkId, docId: chunk.docId, similarity: sim });
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, safeK).map((hit, rank) => ({ ...hit, rank }));
}

// [P2-T1] 单文档的近邻搜索（用于自动连线）
function searchDocNeighbors(docId, k = 5, excludeDocId) {
  const chunk = store.chunks.find(c => c.docId === docId);
  if (!chunk || !chunk.vec) return [];
  // 用文档首个 chunk 的向量做查询，再过滤掉自己
  const hits = searchKnn(chunk.vec, k + 5, candidateDocId => candidateDocId !== docId && candidateDocId !== excludeDocId);
  // 聚合到文档级：同一文档取最高相似度
  const docMap = new Map();
  hits.forEach(hit => {
    const existing = docMap.get(hit.docId);
    if (!existing || hit.similarity > existing.similarity) docMap.set(hit.docId, hit);
  });
  return [...docMap.values()].slice(0, k);
}

function getStatus() {
  return {
    backend: store.backend,
    dimension: store.dimension,
    model: store.model,
    chunkCount: store.chunks.length,
    hnswlibAvailable: Boolean(Hnswlib),
    vectorsFile: fs.existsSync(VECTORS_BIN) ? VECTORS_BIN : null
  };
}

function clear() {
  store = { dimension: 0, model: '', chunks: [], index: null, backend: 'none' };
  try { fs.unlinkSync(VECTORS_BIN); } catch {}
  try { fs.unlinkSync(VECTORS_MAP); } catch {}
}

// [P3-T1] 从外部数据源（如 SQLite chunks 表）播种内存索引，取代文件加载
// rows: [{ chunkId, docId, hash, vec: number[], heading, text }]
function seedFromRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { total: 0, backend: 'none' };
  const invalid = rows.filter(r => r.vec && !isValidVector(r.vec));
  invalid.forEach(r => warnInvalidVector(`SQLite seed chunk ${r.chunkId || 'unknown'}`, r.vec));
  const valid = rows.filter(r => isValidVector(r.vec));
  if (valid.length === 0) return { total: 0, backend: 'none' };
  const dim = EXPECTED_DIMENSION;
  store.dimension = dim;
  store.chunks = valid.map(r => ({ chunkId: r.chunkId, docId: r.docId, hash: r.hash, vec: r.vec }));
  store.index = null;
  store.backend = 'none';
  if (Hnswlib) {
    try {
      const index = new Hnswlib.HierarchicalNSW('cosine', dim);
      const maxElements = Math.max(store.chunks.length, 16);
      index.initIndex(maxElements, 16, 200);
      store.chunks.forEach((chunk, i) => { if (chunk.vec && chunk.vec.length === dim) index.addPoint(chunk.vec, i); });
      store.index = index;
      store.backend = 'hnsw';
    } catch (error) {
      console.warn('[AI Vault] hnsw seed failed, fallback to linear:', error.message);
      store.backend = 'linear';
    }
  } else {
    store.backend = 'linear';
  }
  return { total: store.chunks.length, backend: store.backend };
}

// [P3-T1] 遍历内存中的 chunk（供 server.js 写回 SQLite embedding BLOB）
function forEachChunk(fn) {
  if (typeof fn !== 'function') return;
  store.chunks.forEach(chunk => fn({ chunkId: chunk.chunkId, docId: chunk.docId, hash: chunk.hash, vec: chunk.vec }));
}

module.exports = {
  load,
  buildIncremental,
  persist,
  searchKnn,
  searchDocNeighbors,
  getStatus,
  clear,
  seedFromRows,
  forEachChunk,
  VECTORS_BIN,
  VECTORS_MAP
};
