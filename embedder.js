// [P2-T1] embedder.js — 本地离线 embedding 推理模块
// 依赖：@xenova/transformers（纯 JS + WASM，无需原生编译）
// 模型：默认 Xenova/bge-small-zh-v1.5（512 维，中文为主）
//   可通过环境变量 AI_VAULT_EMBED_MODEL 切换为 Xenova/all-MiniLM-L6-v2（384 维，英文为主）
// 首次加载从 HuggingFace 下载到本地缓存目录，之后完全离线可用。
// 模型加载失败（无网络首次下载、磁盘满等）时 status='unavailable'，调用方降级到 Phase 1 纯关键词检索。

const path = require('path');
const fs = require('fs');

// [P2-T1] 缓存目录：优先环境变量，回退到项目内 .cache/transformers
const CACHE_DIR = process.env.AI_VAULT_CACHE_DIR || path.join(__dirname, '.cache', 'transformers');
try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch {}

const DEFAULT_MODEL = 'Xenova/bge-small-zh-v1.5';
const ENGLISH_MODEL = 'Xenova/all-MiniLM-L6-v2';

// [P2-T1] 状态机：unavailable -> loading -> ready；任何失败回到 unavailable
let pipeline = null;
let status = 'unavailable';
let statusMessage = 'embedder 未初始化';
let dimension = 0;
let modelName = '';
let loadingPromise = null;
let lastUsedAt = 0;

function currentModel() {
  const requested = String(process.env.AI_VAULT_EMBED_MODEL || '').trim();
  if (!requested) return DEFAULT_MODEL;
  if (requested === 'en' || requested === 'english' || requested.toLowerCase().includes('minilm')) return ENGLISH_MODEL;
  return requested;
}

function inferDimension(name) {
  if (name.toLowerCase().includes('minilm')) return 384;
  if (name.toLowerCase().includes('bge-small')) return 512;
  if (name.toLowerCase().includes('bge-base')) return 768;
  if (name.toLowerCase().includes('bge-large')) return 1024;
  return 512; // 保守默认
}

// [P2-T1] 模型懒加载：首次 embed 触发，加载失败永久降级（再次启动才重试）
async function ensurePipeline() {
  if (pipeline) return pipeline;
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    status = 'loading';
    statusMessage = '正在加载 embedding 模型（首次需联网下载）';
    try {
      const transformers = require('@xenova/transformers');
      if (transformers.env) {
        transformers.env.cacheDir = CACHE_DIR;
        // 允许从远程拉取（首次）；之后即使断网也能从缓存加载
        transformers.env.allowRemoteModels = true;
        transformers.env.allowLocalModels = false;
      }
      modelName = currentModel();
      const extractor = await transformers.pipeline('feature-extraction', modelName);
      pipeline = extractor;
      dimension = inferDimension(modelName);
      status = 'ready';
      statusMessage = `模型 ${modelName} 已就绪（dim=${dimension}）`;
      console.log(`[AI Vault] embedder ready: ${modelName} (dim=${dimension}, cache=${CACHE_DIR})`);
      return pipeline;
    } catch (error) {
      pipeline = null;
      status = 'unavailable';
      statusMessage = `模型加载失败：${error.message || error}`;
      console.warn(`[AI Vault] embedder unavailable: ${statusMessage}`);
      return null;
    } finally {
      loadingPromise = null;
    }
  })();
  return loadingPromise;
}

// [P2-T1] 预热：服务启动后后台加载，避免首次查询等待
let isWarmedUp = false;
async function warmup() {
  if (isWarmedUp) return;
  try {
    const pipe = await ensurePipeline();
    if (pipe && status === 'ready' && !isWarmedUp) {
      const sampleText1800 = '\u8fd9\u662f\u4e00\u6bb5\u7528\u4e8e\u5d4c\u5165\u5668\u521d\u59cb\u63a8\u7406\u9884\u70ed\u7684\u6807\u51c6\u6280\u672f\u6587\u672c\u3002'.repeat(78);
      await embed([sampleText1800]);
      isWarmedUp = true;
      console.log('[AI Vault] embedder warmup complete (1800 chars pre-embedded)');
    }
  } catch (err) {
    console.warn('[AI Vault] embedder warmup failed:', err.message);
  }
}

// [P2-T1] embed(texts): 批量生成向量，mean pooling + L2 归一化由 transformers.js 内部完成
// 返回 Float32Array[]；模型不可用时返回空数组，调用方据此降级
async function embed(texts) {
  const pipe = await ensurePipeline();
  if (!pipe) return [];
  const input = Array.isArray(texts) ? texts : [texts];
  const safe = input.map(text => String(text || '').trim().slice(0, 8000)).filter(Boolean);
  if (!safe.length) return [];
  const results = [];
  // 分批处理，避免长文本 OOM
  const BATCH = 8;
  for (let i = 0; i < safe.length; i += BATCH) {
    const slice = safe.slice(i, i + BATCH);
    try {
      const output = await pipe(slice, { pooling: 'mean', normalize: true });
      // output 可能是单个 Tensor 或批量；统一为数组
      const dims = output.dims || [];
      const data = output.data || (output.tolist ? output.tolist().flat() : []);
      if (dims.length === 2) {
        // [batch, dim]
        for (let r = 0; r < dims[0]; r++) {
          const start = r * dims[1];
          results.push(Array.from(data.slice(start, start + dims[1])));
        }
      } else if (dims.length === 1) {
        results.push(Array.from(data));
      } else if (Array.isArray(output)) {
        output.forEach(item => results.push(Array.from(item.data || [])));
      } else {
        results.push(Array.from(data));
      }
    } catch (error) {
      console.warn(`[AI Vault] embed batch failed: ${error.message}`);
      // Preserve positional alignment: returning a partial array can assign a
      // later batch's vectors to the wrong chunks. Fail the whole call visibly.
      statusMessage = `embedding 推理失败：${error.message}`;
      return [];
    }
  }
  lastUsedAt = Date.now();
  return results;
}

function getStatus() {
  return { status, message: statusMessage, model: modelName, dimension, cacheDir: CACHE_DIR, lastUsedAt };
}

// [P2-T1] 余弦相似度（向量已 L2 归一化时等价于点积）
function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

module.exports = {
  embed,
  warmup,
  ensurePipeline,
  getStatus,
  cosineSimilarity,
  DEFAULT_MODEL,
  ENGLISH_MODEL
};
