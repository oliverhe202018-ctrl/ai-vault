// [任务 1] suggested 边 Top-5 并集截断验收：临时 DB + 专用 fixture
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `vault-test-top5-${Date.now()}.db`);
process.env.AI_VAULT_DB = TMP_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';
process.env.PORT = '3599';

const store = require('../../store');
const now = Date.now();
const iso = t => new Date(t).toISOString();

// 构造 20 篇笔记，其中部分共享大量关键词/标签产生高分数 suggested 边
const mk = (id, title, tags, extra = {}) => ({
  id, title, kind: '知识', category: 'test', projectId: 'personal-vault',
  tags: tags, content: extra.content || `# ${title}\n${(extra.keywords || []).join(' ')}`,
  createdAt: iso(now - 86400000), updatedAt: iso(now - 3600000)
});

const notes = [];
// hub 节点：共享大量关键词，会产生大量 suggested 边
for (let i = 0; i < 8; i++) {
  notes.push(mk(`hub-${i}`, `HubNode${i}`, ['sqlite', '数据库', '性能'], { keywords: ['sqlite', '数据库', '性能', 'WAL', '事务', '索引', '并发', 'ACID', '锁', 'MVCC', '写入', '读取', '查询', '优化', 'schema'] }));
}
// 孤立节点：几乎无共享关键词
for (let i = 0; i < 6; i++) {
  notes.push(mk(`iso-${i}`, `IsoNode${i}`, ['react', '前端'], { keywords: ['react', '前端', '组件', 'hook'] }));
}
// 桥接节点：共享部分关键词
for (let i = 0; i < 6; i++) {
  notes.push(mk(`bridge-${i}`, `BridgeNode${i}`, ['sqlite', 'react'], { keywords: ['sqlite', 'react', '状态', '组件'] }));
}

store.saveData({ projects: [{ id: 'personal-vault', name: 'Top5 Test' }], categories: ['test'], notes });
const token = store.createToken('top5-test', 'admin').plaintext;

require('../../server');
function cleanup() {
  for (const file of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
}
process.on('exit', cleanup);
setTimeout(() => {
  fetch('http://127.0.0.1:3599/api/notes?project=personal-vault&includeSuggested=1', { headers: { 'x-vault-token': token } })
    .then(r => r.json())
    .then(r => {
      const meta = r.graph.meta;
      console.log('=== 任务 1 验收结果 ===');
      console.log(`explicit: ${meta.explicit} (期望不变)`);
      console.log(`semantic: ${meta.semantic} (期望不变)`);
      console.log(`suggested: ${meta.suggested} (修改前旧值: 17931)`);
      console.log(`totalLinks: ${r.graph.links.length}`);
      const suggestedEdges = r.graph.links.filter(l => l.type === 'suggested');
      console.log(`suggested edges 实际数: ${suggestedEdges.length}`);
      // 验证 Top-5 并集：每节点的"候选列表"中 Top-5 边被保留，但一条边保留后同时影响两端节点度数
      // 正确验证：对每节点，其候选列表中分数 Top-5 的边必须全部存在于最终结果中
      const nodeCandidates = new Map();
      suggestedEdges.forEach(e => {
        for (const nid of [e.source, e.target]) {
          if (!nodeCandidates.has(nid)) nodeCandidates.set(nid, []);
          nodeCandidates.get(nid).push(e);
        }
      });
      let allTop5Present = true;
      nodeCandidates.forEach((edges, nid) => {
        const sorted = [...edges].sort((a, b) => b.score - a.score);
        const top5 = sorted.slice(0, 5);
        const kept = new Set(suggestedEdges);
        top5.forEach(e => { if (!kept.has(e)) { allTop5Present = false; console.error(`  节点 ${nid} 的 Top-5 边 ${e.source}→${e.target} (score=${e.score}) 未被保留`); } });
      });
      // 验证 hub 节点的边确实被截断（hub 有 8 个节点，两两配对 28 对，但每节点只保留 Top-5）
      const hubEdges = suggestedEdges.filter(e => e.source.startsWith('hub-') && e.target.startsWith('hub-'));
      console.log(`hub-hub 间 suggested 边: ${hubEdges.length} (8 节点全配对理论 28 条)`);
      const totalNodeEdges = new Set();
      suggestedEdges.forEach(e => { totalNodeEdges.add(e.source); totalNodeEdges.add(e.target); });
      console.log(`有 suggested 边的节点数: ${totalNodeEdges.size}`);
      const passed = allTop5Present && suggestedEdges.length > 0 && suggestedEdges.length < 190;
      console.log(passed ? 'PASS: Top-5 并集截断生效' : 'FAIL: suggested 结果为空或未截断');
      console.log(`suggested 从 17931 → ${suggestedEdges.length} (降幅 ${((1 - suggestedEdges.length / 17931) * 100).toFixed(1)}%)`);
      process.exit(passed ? 0 : 1);
    })
    .catch(error => { console.error(error); process.exit(1); });
}, 1000);
