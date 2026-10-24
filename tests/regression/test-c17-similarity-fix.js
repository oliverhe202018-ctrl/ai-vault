const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

// 隔离临时数据库路径
const tmpDbPath = path.join(os.tmpdir(), `vault-c17-sim-${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDbPath;

const store = require('../../store');
const embedder = require('../../embedder');
const db = store.getDb();

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.error(`  FAIL  ${name}  ${detail}`);
  }
}

function makeUnitVec(seed, dim = 512) {
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i++) v[i] = Math.sin(seed * (i + 1) * 0.05);
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  for (let i = 0; i < dim; i++) v[i] /= norm;
  return v;
}

(async () => {
  console.log('='.repeat(60));
  console.log('C17 findSimilarPermanent 修复能力与防护门禁测试');
  console.log('='.repeat(60));

  const now = new Date().toISOString();
  const projA = `proj-a-${Date.now()}`;
  const projB = `proj-b-${Date.now()}`;

  db.prepare('INSERT INTO projects (id, name, description, color, created_at) VALUES (?,?,?,?,?)')
    .run(projA, '项目A', 'desc', '#111', now);
  db.prepare('INSERT INTO projects (id, name, description, color, created_at) VALUES (?,?,?,?,?)')
    .run(projB, '项目B', 'desc', '#222', now);

  const vecA = makeUnitVec(1.0);
  const vecA_perturb = makeUnitVec(1.0005); // sim ~ 0.999
  const vecFar = makeUnitVec(50.0);         // sim low

  // 1. 构造现有 permanent 笔记与其 chunk & chunk_embeddings
  const noteA1 = `note-a1-${Date.now()}`;
  db.prepare(`
    INSERT INTO notes (id, project_id, title, kind, category, content, tags_json, source, bytes, hash, pin, hit_count, created_at, updated_at, kind_tier, merged_to)
    VALUES (?, ?, ?, '决策', '测试', 'Permanent 笔记 A1 核心架构内容', '[]', 'test', 100, 'hash1', 0, 0, ?, ?, 'permanent', null)
  `).run(noteA1, projA, '核心架构决策A1', now, now);

  const chunkA1 = `chunk-a1-${Date.now()}`;
  const bufA = Buffer.from(vecA.buffer, vecA.byteOffset, vecA.byteLength);
  db.prepare(`
    INSERT INTO chunks (id, note_id, project_id, heading, text, hash, seq, embedding, hit_count)
    VALUES (?, ?, ?, 'H1', '分块文本内容', 'chash1', 0, ?, 0)
  `).run(chunkA1, noteA1, projA, bufA);

  if (store.hasVecSupport()) {
    store.saveChunkEmbeddingVec(chunkA1, Array.from(vecA));
  }

  // 测试 1: 高度相似命中 + 距离换算核验
  console.log('\n--- 1. 高度相似命中 + 距离换算核验 ---');
  {
    const res = await store.findSimilarPermanent('全新保存的正文', projA, 'new-note-id', {
      queryEmbedding: vecA_perturb,
      threshold: 0.85
    });
    check('返回命中结果非 null', res !== null, `实际: ${JSON.stringify(res)}`);
    check('命中正确现有笔记 ID', res && res.existingNoteId === noteA1, `实际: ${res?.existingNoteId}`);
    check('包含现有笔记标题', res && res.existingTitle === '核心架构决策A1', `实际: ${res?.existingTitle}`);
    check('相似度 >= 0.85', res && res.similarity >= 0.85, `实际: ${res?.similarity}`);
    
    // 手工点积验证
    let dot = 0;
    for (let i = 0; i < 512; i++) dot += vecA[i] * vecA_perturb[i];
    const diff = Math.abs((res ? res.similarity : 0) - dot);
    check('相似度与点积误差 < 0.001', diff < 0.001, `dot=${dot.toFixed(4)}, res=${res?.similarity}, diff=${diff}`);
  }

  // 测试 2: 不相似内容返回 null
  console.log('\n--- 2. 不相似内容返回 null ---');
  {
    const res = await store.findSimilarPermanent('不相关的正文', projA, 'new-note-id', {
      queryEmbedding: vecFar,
      threshold: 0.85
    });
    check('低相似度返回 null', res === null, `实际: ${JSON.stringify(res)}`);
  }

  // 测试 3: 跨项目严格隔离
  console.log('\n--- 3. 跨项目严格隔离 ---');
  {
    // 在项目 B 中即使输入与项目 A 笔记高度相似的向量，也绝不能跨项目匹配
    const res = await store.findSimilarPermanent('跨项目正文', projB, 'new-note-id', {
      queryEmbedding: vecA,
      threshold: 0.85
    });
    check('跨项目不匹配（返回 null）', res === null, `实际: ${JSON.stringify(res)}`);
  }

  // 测试 4: 超时熔断 fail-open（1.5s 预算，此处设 30ms 模拟慢嵌入）
  console.log('\n--- 4. 超时熔断 fail-open ---');
  {
    const initialStats = store.getSimilarityCheckStats();
    const origGetStatus = embedder.getStatus;
    const origEmbed = embedder.embed;
    embedder.getStatus = () => ({ status: 'ready', model: 'mock' });
    embedder.embed = () => new Promise(resolve => setTimeout(() => resolve([Array.from(vecA)]), 100));
    try {
      const res = await store.findSimilarPermanent('慢正文', projA, 'new-note-id', {
        timeoutMs: 25, // 25ms 超时
        threshold: 0.85
      });
      check('超时 fail-open 返回 null', res === null, `实际: ${JSON.stringify(res)}`);
      const afterStats = store.getSimilarityCheckStats();
      check('跳过计数增加', afterStats.skipCount > initialStats.skipCount, `initial=${initialStats.skipCount}, after=${afterStats.skipCount}`);
    } finally {
      // 等待后台超时任务完成释放锁
      while (store.getSimilarityCheckStats().running) {
        await new Promise(r => setTimeout(r, 20));
      }
      embedder.getStatus = origGetStatus;
      embedder.embed = origEmbed;
    }
  }

  // 测试 5: 并发两次保存（并发上限 1 锁保护）
  console.log('\n--- 5. 并发两次保存（并发上限 1） ---');
  {
    const initialStats = store.getSimilarityCheckStats();
    let resolveFirst;
    const blocker = new Promise(resolve => { resolveFirst = resolve; });
    const origGetStatus = embedder.getStatus;
    const origEmbed = embedder.embed;
    embedder.getStatus = () => ({ status: 'ready', model: 'mock' });
    embedder.embed = async () => {
      await blocker;
      return [Array.from(vecA_perturb)];
    };

    try {
      const p1 = store.findSimilarPermanent('并发正文1', projA, 'note-conc-1', { threshold: 0.85 });
      // 让出事件循环使 p1 开始执行并置 similarityCheckRunning = true
      await new Promise(r => setTimeout(r, 10));
      const p2 = store.findSimilarPermanent('并发正文2', projA, 'note-conc-2', { threshold: 0.85 });

      // p2 遇到 p1 正在运行，应立即跳过返回 null
      const res2 = await p2;
      check('并发第二次检查立即跳过返回 null', res2 === null, `实际: ${JSON.stringify(res2)}`);

      // 释放 p1
      resolveFirst();
      const res1 = await p1;
      check('首个检查正常完成', res1 !== null && res1.existingNoteId === noteA1, `实际: ${JSON.stringify(res1)}`);
      const afterStats = store.getSimilarityCheckStats();
      check('并发跳过计数增加', afterStats.skipCount > initialStats.skipCount);
    } finally {
      while (store.getSimilarityCheckStats().running) {
        await new Promise(r => setTimeout(r, 20));
      }
      embedder.getStatus = origGetStatus;
      embedder.embed = origEmbed;
    }
  }

  // 测试 6: 嵌入器不可用时优雅跳过且不写 audit_log
  console.log('\n--- 6. 嵌入器不可用时优雅跳过且不写 audit_log ---');
  {
    const auditBefore = db.prepare('SELECT count(*) as cnt FROM audit_log').get().cnt;
    const origGetStatus = embedder.getStatus;
    embedder.getStatus = () => ({ status: 'unavailable', model: 'none' });
    try {
      const res = await store.findSimilarPermanent('正文未提供向量', projA, 'new-id', { threshold: 0.85 });
      check('嵌入器不可用返回 null', res === null, `实际: ${JSON.stringify(res)}`);
      const auditAfter = db.prepare('SELECT count(*) as cnt FROM audit_log').get().cnt;
      check('未写入 audit_log', auditBefore === auditAfter, `before=${auditBefore}, after=${auditAfter}`);
    } finally {
      embedder.getStatus = origGetStatus;
    }
  }

  // 测试 7: 审计保护与无直接 audit 写入确认
  console.log('\n--- 7. audit_log 安全门禁确认 ---');
  {
    const auditRows = db.prepare("SELECT * FROM audit_log WHERE action LIKE '%similar%'").all();
    check('findSimilarPermanent 绝不产生 similarity 相关 audit 行', auditRows.length === 0, `发现行数: ${auditRows.length}`);
  }

  console.log('\n' + '='.repeat(60));
  console.log(`C17 单元与门禁测试总结: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60));

  try { fs.unlinkSync(tmpDbPath); } catch {}
  process.exit(failed > 0 ? 1 : 0);
})();
