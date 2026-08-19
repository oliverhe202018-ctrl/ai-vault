// [P1] 堆预算回归标准：10 万级 chunks 下，检索路径禁止全量物化
// 背景：vectorRank 曾用 listChunks(projectId) 全量物化 17 万行 chunks（约 500MB）只为建
//       chunkId→docId 映射，是 2026-08-17 V8 堆 OOM 的高频瞬时物化源（2026-08-19 P1 修复）。
// 回归标准（回归线）：
//   R1 检索路径（DISTINCT note_id + searchVecKnn note_id 映射）20 轮循环 heapUsed 峰值 ≤ 20MB（实测约 4MB，5 倍余量）
//   R2 循环结束 GC 后 heapUsed 回落基线 ±10MB（无泄漏）
//   R3 对照组：旧路径 listChunks 全量物化 heapUsed 增量 ≥ 50MB（证明对照差异真实存在；2026-08-19 实测 71MB）
// 运行：node scripts/test-heap-budget.js（脚本自动以 --expose-gc 重启自身，无需额外参数）
const path = require('path');
const fs = require('fs');

const PROJECT_ROOT = path.join(__dirname, '..');
const TEST_ROOT = path.join(PROJECT_ROOT, `.tmp-heap-budget-${process.pid}`);
process.env.AI_VAULT_DATA_DIR = TEST_ROOT;

if (!global.gc) {
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, ['--expose-gc', __filename], { stdio: 'inherit' });
  process.exit(r.status == null ? 1 : r.status);
}

const PROJECT = 'heap-p1';
const NOTES = 1000;
const PER_NOTE = 100; // 1000 × 100 = 100,000 chunks（10 万级）
const DIM = 512;

let pass = 0, fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`);
  ok ? pass++ : fail++;
}

function chunkVec(n, c) {
  const f = new Float32Array(DIM);
  for (let j = 0; j < DIM; j++) f[j] = (((n * 100 + c) * 7 + j * 3) % 97) / 97;
  return f;
}

// [环境坑] Windows rmSync 静默失败残留脏库：pid 唯一目录 + 启动前清理历史目录
for (const e of fs.readdirSync(PROJECT_ROOT, { withFileTypes: true })) {
  if (e.isDirectory() && e.name.startsWith('.tmp-heap-budget')) {
    try { fs.rmSync(path.join(PROJECT_ROOT, e.name), { recursive: true, force: true }); } catch {}
  }
}

const store = require('../store');
const db = store.getDb();

try {
  const iso = new Date().toISOString();
  const data = {
    projects: [{ id: PROJECT, name: 'HeapP1', createdAt: iso }],
    notes: Array.from({ length: NOTES }, (_, n) => ({
      id: `n-${n}`, projectId: PROJECT, title: `T-${n}`, kind: '知识', source: 'test:heap-budget',
      content: `content-${n}`, createdAt: iso, updatedAt: iso
    })),
    categories: [], rejectedLinks: []
  };
  store.saveData(data);

  const insChunk = db.prepare('INSERT INTO chunks (id,note_id,project_id,heading,text,hash,seq,embedding) VALUES (?,?,?,?,?,?,?,?)');
  const seedTx = db.transaction(() => {
    for (let n = 0; n < NOTES; n++) {
      for (let c = 0; c < PER_NOTE; c++) {
        const id = `c-${n}-${c}`;
        insChunk.run(id, `n-${n}`, PROJECT, `h-${c}`, `text-${id}`, `hash-${id}`, c, Buffer.from(chunkVec(n, c).buffer));
      }
    }
  });
  seedTx();
  const chunkCount = db.prepare('SELECT COUNT(*) c FROM chunks').get().c;
  check('H1 夹具就绪：10 万级 chunks', chunkCount === NOTES * PER_NOTE, `chunks=${chunkCount}`);

  const vecOk = store.hasVecSupport();
  if (vecOk) {
    let seeded = 0;
    for (let n = 0; n < 5; n++) for (let c = 0; c < 100; c++) {
      if (store.saveChunkEmbeddingVec(`c-${n}-${c}`, Array.from(chunkVec(n, c))).success) seeded++;
    }
    check('H2 vec0 播种（前 500 chunks）', seeded === 500, `seeded=${seeded}`);
  } else {
    console.log('SKIP H2 vec0 不可用（sqlite-vec 未加载），S4 等价性校验降级为 SQL 映射检查');
  }

  const heapMb = () => Math.round(process.memoryUsage().heapUsed / 1048576);
  const settle = () => { for (let i = 0; i < 3; i++) global.gc(); };

  // ── R3 对照组：旧路径全量物化 ──
  settle();
  const baseOld = heapMb();
  let full = store.listChunks(PROJECT);
  const deltaOld = heapMb() - baseOld;
  check('R3 对照：旧路径 listChunks 全量物化 heapUsed 增量 ≥ 50MB', deltaOld >= 50, `delta=${deltaOld}MB rows=${full.length}`);
  full = null;
  settle();
  const settledOld = heapMb() - baseOld;
  check('R3b 对照组释放后回落（GC 可回收，非泄漏）', settledOld <= 30, `settled=${settledOld}MB`);

  // ── R1/R2 新路径：DISTINCT note_id + searchVecKnn note_id 映射 ──
  const queryVec = Array.from(chunkVec(0, 0));
  settle();
  const baseNew = heapMb();
  let peakNew = 0;
  for (let i = 0; i < 20; i++) {
    const allowedDocIds = store.listNoteIdsWithChunks(PROJECT);
    if (vecOk) {
      const vecHits = store.searchVecKnn(queryVec, 40, PROJECT);
      const docMap = new Map();
      vecHits.forEach(h => {
        if (!h.docId) return;
        const ex = docMap.get(h.docId);
        if (!ex || h.similarity > ex.similarity) docMap.set(h.docId, { docId: h.docId, similarity: h.similarity });
      });
      [...docMap.values()].sort((a, b) => b.similarity - a.similarity).slice(0, 20);
    }
    peakNew = Math.max(peakNew, heapMb() - baseNew);
  }
  check('R1 新路径 20 轮循环 heapUsed 峰值 ≤ 20MB（10 万级 chunks 检索路径堆预算）', peakNew <= 20, `peak=${peakNew}MB`);
  settle();
  const settledNew = heapMb() - baseNew;
  check('R2 新路径循环后 GC 回落基线 ±10MB（无泄漏）', settledNew <= 10, `settled=${settledNew}MB`);

  // ── S4 等价性：searchVecKnn 返回 docId 与旧 chunkToDoc 映射一致 ──
  if (vecOk) {
    const hits = store.searchVecKnn(queryVec, 5, PROJECT);
    check('S4a 精确查询向量 top1 命中自身（distance=0）', hits.length > 0 && hits[0].chunkId === 'c-0-0', `top=${hits[0] && hits[0].chunkId}`);
    const ids = hits.map(h => h.chunkId);
    const placeholders = ids.map(() => '?').join(',');
    const oldMap = new Map(db.prepare(`SELECT id, note_id FROM chunks WHERE id IN (${placeholders})`).all(...ids).map(r => [r.id, r.note_id]));
    check('S4b 命中项 docId 与旧 chunkToDoc 映射逐一相等', hits.every(h => oldMap.get(h.chunkId) === h.docId));
  } else {
    const rows = db.prepare('SELECT id, note_id FROM chunks WHERE project_id=? LIMIT 5').all(PROJECT);
    const allowed = store.listNoteIdsWithChunks(PROJECT);
    check('S4b(降级) DISTINCT note_id 集合覆盖全部样本', rows.every(r => allowed.has(r.note_id)), `setSize=${allowed.size}`);
  }

  console.log(`\nresult: ${pass} pass / ${fail} fail`);
  process.exitCode = fail ? 1 : 0;
} finally {
  if (!process.exitCode) {
    try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); } catch {}
  } else {
    console.log(`[debug] 测试库保留于 ${TEST_ROOT}`);
  }
}
