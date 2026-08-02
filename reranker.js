// [P1-T2] reranker.js — Cross-encoder 精排层
// 使用 @xenova/transformers 加载 bge-reranker-base，对 (query, chunk) 对打分
// 粗排 Top 20 → 精排 Top 5，保留规则重排为降级路径
// 模型不可用时自动降级到 multiSignalRerank

const path = require('path');
const fs = require('fs');

const CACHE_DIR = process.env.AI_VAULT_CACHE_DIR || path.join(__dirname, '.cache', 'transformers');
try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch {}

const RERANKER_MODEL = process.env.AI_VAULT_RERANK_MODEL || 'Xenova/bge-reranker-base';

let pipeline = null;
let status = 'unavailable';
let loadingPromise = null;

async function ensurePipeline() {
  if (pipeline) return pipeline;
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    status = 'loading';
    try {
      const transformers = require('@xenova/transformers');
      if (transformers.env) {
        transformers.env.cacheDir = CACHE_DIR;
        transformers.env.allowRemoteModels = true;
        transformers.env.allowLocalModels = false;
      }
      pipeline = await transformers.pipeline('text-classification', RERANKER_MODEL);
      status = 'ready';
      console.log(`[AI Vault] reranker ready: ${RERANKER_MODEL}`);
      return pipeline;
    } catch (error) {
      pipeline = null;
      status = 'unavailable';
      console.warn(`[AI Vault] reranker unavailable: ${error.message}`);
      return null;
    } finally {
      loadingPromise = null;
    }
  })();
  return loadingPromise;
}

function warmup() {
  if (status === 'ready' || loadingPromise) return;
  ensurePipeline().catch(() => {});
}

function getStatus() {
  return { status, model: RERANKER_MODEL };
}

// 对 (query, text) 对批量打分，返回 sigmoid 校准后的分数
async function score(query, texts) {
  const pipe = await ensurePipeline();
  if (!pipe || !texts.length) return texts.map(() => 0);
  const results = [];
  const BATCH = 8;
  for (let i = 0; i < texts.length; i += BATCH) {
    const slice = texts.slice(i, i + BATCH);
    const pairs = slice.map(text => ({ text: `query: ${query} passage: ${String(text || '').slice(0, 512)}` }));
    try {
      const output = await pipe(pairs);
      const arr = Array.isArray(output) ? output : [output];
      arr.forEach(item => {
        // bge-reranker 输出 label: LABEL_0/LABEL_1, score 为置信度
        const rawScore = item.label === 'LABEL_1' ? item.score : 1 - item.score;
        // sigmoid 校准：将 logit 映射到 0-1
        results.push(1 / (1 + Math.exp(-rawScore * 5 + 2.5)));
      });
    } catch {
      slice.forEach(() => results.push(0));
    }
  }
  return results;
}

module.exports = { score, warmup, getStatus, ensurePipeline };
