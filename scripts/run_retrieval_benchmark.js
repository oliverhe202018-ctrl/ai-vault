const fs = require('fs');
const path = require('path');
const store = require('../store');

// We can require server.js to get retrieval functions
const {
  hybridRetrieve,
  detectRetrievalIntent
} = require('../server');

const QUERIES = [
  { id: 'Q1',  query: 'city-lord 项目架构与决策全景', projectId: 'workspace-3a79b2006565', mode: 'hybrid', intent: 'precise' },
  { id: 'Q2',  query: 'by 项目架构与决策全景', projectId: 'workspace-6ebdb4125c4d', mode: 'hybrid', intent: 'precise' },
  { id: 'Q3',  query: 'WWTP 平台架构与部署关键技术决策', projectId: 'personal-vault', mode: 'hybrid', intent: 'precise' },
  { id: 'Q4',  query: 'SOP：DSH Web UI 开机自启动配置与后台部署', projectId: 'personal-vault', mode: 'hybrid', intent: 'precise' },
  { id: 'Q5',  query: 'OAuth token 校验', projectId: 'personal-vault', mode: 'hybrid', intent: 'precise' },
  { id: 'Q6',  query: 'city-lord 核心架构与功能设计', projectId: 'workspace-3a79b2006565', mode: 'hybrid', intent: 'broad' },
  { id: 'Q7',  query: 'AI Vault 系统设计与演进历史', projectId: 'personal-vault', mode: 'hybrid', intent: 'broad' },
  { id: 'Q8',  query: 'WWTP 系统通知与报表部署', projectId: 'workspace-298cae6fea9c', mode: 'hybrid', intent: 'broad' },
  { id: 'Q9',  query: '会话同步与会话归档处理', projectId: 'personal-vault', mode: 'hybrid', intent: 'broad' },
  { id: 'Q10', query: 'Onboarding遇到疑似真实交易处理流程', projectId: 'personal-vault', mode: 'hybrid', intent: 'broad' }
];

async function runBenchmark(stage = 'before') {
  console.log(`=== RUNNING RETRIEVAL BENCHMARK [STAGE: ${stage.toUpperCase()}] ===`);
  const data = store.loadData();
  const nowIso = new Date().toISOString();
  
  // Check total notes in DB and how many are expired
  const totalNotes = data.notes.length;
  const expiredInDb = data.notes.filter(n => n.validUntil && n.validUntil <= nowIso).length;
  console.log(`[DB State] Total notes: ${totalNotes}, Expired in DB (validUntil <= now): ${expiredInDb}`);

  const results = [];
  let totalHits = 0;
  let totalExpiredHits = 0;

  for (const q of QUERIES) {
    const t0 = Date.now();
    const retrieved = await hybridRetrieve(data, q.query, q.projectId, 10, q.mode, { intent: q.intent });
    const elapsed = Date.now() - t0;
    
    const hits = (retrieved.excerpts || retrieved.candidates || []).map(h => {
      const note = data.notes.find(n => n.id === h.id);
      const validUntil = note?.validUntil || null;
      const isExpired = !!(validUntil && validUntil <= nowIso);
      return {
        id: h.id,
        title: note?.title || h.title || '无标题',
        kind: note?.kind || h.kind || '未知',
        score: Number((h.score || 0).toFixed(4)),
        validUntil,
        isExpired
      };
    });

    const expiredHits = hits.filter(h => h.isExpired);
    totalHits += hits.length;
    totalExpiredHits += expiredHits.length;

    console.log(`[${q.id}] [${q.intent.toUpperCase()}] "${q.query}" (proj: ${q.projectId}) -> hits: ${hits.length}, expiredHits: ${expiredHits.length} (${elapsed}ms)`);
    if (expiredHits.length > 0) {
      console.log(`     ⚠️ Contaminated by expired notes:`);
      expiredHits.forEach(e => console.log(`        - [${e.id}] "${e.title}" (validUntil: ${e.validUntil})`));
    }

    results.push({
      id: q.id,
      query: q.query,
      projectId: q.projectId,
      intent: q.intent,
      mode: q.mode,
      durationMs: elapsed,
      hitCount: hits.length,
      expiredHitCount: expiredHits.length,
      adaptive: retrieved.adaptive || null,
      hits
    });
  }

  const summary = {
    stage,
    timestamp: nowIso,
    totalNotesInDb: totalNotes,
    expiredInDb,
    queryCount: QUERIES.length,
    totalHits,
    totalExpiredHits,
    results
  };

  const outFile = path.resolve(__dirname, '..', `retrieval_benchmark_${stage}.json`);
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\n[Summary ${stage}] Total hits across 10 queries: ${totalHits}, Expired hits returned: ${totalExpiredHits}`);
  console.log(`Saved output to: ${outFile}\n`);
  return summary;
}

const stageArg = process.argv[2] || 'before';
runBenchmark(stageArg).then(() => {
  process.exit(0);
}).catch(err => {
  console.error('[ERROR]', err);
  process.exit(1);
});
