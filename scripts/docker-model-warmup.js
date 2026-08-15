// [任务C] Docker 构建期模型预热 + 完整性校验
// 用法：node scripts/docker-model-warmup.js
// 语义：通过 embedder 下载默认嵌入模型到 AI_VAULT_CACHE_DIR，做一次真实 embed 探测，
// 然后逐文件 sha256 校验。任何一步失败都以非零退出码终止——不允许构建静默改用未校验的模型版本。
//
// 锁定版本：Xenova/bge-small-zh-v1.5 @ HuggingFace commit 75c43b069aac4d136ba6bc1122f995fedcfd2781（lastModified 2025-07-22）
// 哈希清单来自该版本的已知良好缓存（2026-08-15 本机 .cache 实测）。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const EXPECTED_SHA256 = {
  'Xenova/bge-small-zh-v1.5/config.json': 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
  'Xenova/bge-small-zh-v1.5/tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  'Xenova/bge-small-zh-v1.5/tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
  'Xenova/bge-small-zh-v1.5/onnx/model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc'
};

async function main() {
  const embedder = require('../embedder');
  const pipe = await embedder.ensurePipeline();
  if (!pipe) {
    console.error('[warmup] 模型加载失败（需联网下载 Xenova/bge-small-zh-v1.5）');
    process.exit(1);
  }
  const vec = await embedder.embed(['预热校验 probe']);
  if (!vec.length) {
    console.error('[warmup] embed 探测返回空向量');
    process.exit(1);
  }
  const cacheDir = process.env.AI_VAULT_CACHE_DIR || path.join(__dirname, '..', '.cache', 'transformers');
  let bad = 0;
  for (const [rel, expected] of Object.entries(EXPECTED_SHA256)) {
    const fp = path.join(cacheDir, ...rel.split('/'));
    if (!fs.existsSync(fp)) {
      console.error(`[warmup] 缺失文件 ${rel}`);
      bad++;
      continue;
    }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
    if (actual !== expected) {
      console.error(`[warmup] 哈希不匹配 ${rel}: 期望 ${expected.slice(0, 12)}… 实际 ${actual.slice(0, 12)}…`);
      bad++;
    }
  }
  if (bad) {
    console.error(`[warmup] ${bad} 个模型文件未通过完整性校验，构建终止`);
    process.exit(1);
  }
  console.log('[warmup] 模型预热完成，4 个文件通过 sha256 完整性校验');
}

main().catch(e => { console.error('[warmup] 失败:', e && e.message ? e.message : e); process.exit(1); });
