const fs = require('fs');
const path = require('path');
const store = require('./store');

function readRetainedIds(reviewFile) {
  if (!reviewFile || !fs.existsSync(reviewFile)) return new Set();
  const ids = new Set();
  for (const line of fs.readFileSync(reviewFile, 'utf8').split(/\r?\n/).slice(1)) {
    const match = line.match(/^\s*"?([^",]+)"?,/);
    if (match?.[1] && match[1] !== 'id') ids.add(match[1]);
  }
  return ids;
}

function scanLowValueCandidates(options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const cutoff = new Date(now.getTime() - (Number(options.days) || 30) * 24 * 60 * 60 * 1000).toISOString();
  const maxHitCount = Number.isFinite(Number(options.maxHitCount)) ? Number(options.maxHitCount) : 1;
  const reviewFile = options.reviewFile || path.join(__dirname, 'reports', 'personal-vault-review.csv');
  const retained = readRetainedIds(reviewFile);
  const rows = store.getDb().prepare(`
    SELECT id, project_id, title, kind, content, created_at, COALESCE(hit_count,0) AS hit_count, pin, COALESCE(kind_tier,'literature') AS kind_tier
    FROM notes
    WHERE datetime(created_at) < datetime(?) AND COALESCE(hit_count,0) <= ? AND COALESCE(pin,0)=0 AND COALESCE(kind_tier,'literature') != 'permanent'
    ORDER BY datetime(created_at) ASC
  `).all(cutoff, maxHitCount);
  const candidates = rows.filter(row => !(row.project_id === 'personal-vault' && retained.has(row.id))).map(row => ({
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    kind: row.kind,
    createdAt: row.created_at,
    hitCount: row.hit_count,
    summary: String(row.content || '').replace(/\s+/g, ' ').slice(0, 280)
  }));
  return { cutoff, maxHitCount, retainedCount: retained.size, candidates };
}

function createLowValueProposals(scan, now = new Date(), options = {}) {
  const grouped = new Map();
  scan.candidates.forEach(candidate => {
    if (!grouped.has(candidate.projectId)) grouped.set(candidate.projectId, []);
    grouped.get(candidate.projectId).push(candidate);
  });
  const proposals = [];
  for (const [projectId, candidates] of grouped) {
    const fingerprint = `low-value-scan:${projectId}:${String(scan.cutoff).slice(0, 10)}:${candidates.map(item => item.id).join(',')}`; // [P0-1] 按日粒度：同日重跑（含重启补跑）幂等复用，不再每秒生成新指纹
    const summaryCap = Number.isFinite(Number(options.summaryCap)) ? Number(options.summaryCap) : Infinity;
    const listed = candidates.slice(0, summaryCap);
    const summary = [
      `低价值候选共 ${candidates.length} 条（创建时间早于 ${scan.cutoff}，hit_count ≤ ${scan.maxHitCount}）。`,
      '扫描不会自动删除或修改笔记；请逐条选择：archive 归档、保留、或合并到某条 pin 核心背景笔记。',
      '',
      ...listed.map(item => `- ${item.title} | ${item.projectId} | created_at=${item.createdAt} | hit_count=${item.hitCount}\n  摘要：${item.summary}`),
      ...(candidates.length > listed.length ? [`（仅列出前 ${listed.length} 条，共 ${candidates.length} 条候选）`] : [])
    ].join('\n');
    const result = store.createArchiveProposalIfAbsent({
      id: `low-value-${Date.now()}-${projectId}`,
      title: `[低价值候选复核] ${projectId}`,
      kind: '研究',
      category: '低价值候选复核',
      summary,
      suggestedTags: ['低价值候选', '人工复核', '可归档'],
      projectId,
      source: 'auto-low-value-scan',
      triggerEvent: options.triggerEvent || 'scheduled-scan',
      queries: candidates.map(item => item.id),
      shouldArchive: false,
      fingerprint,
      createdAt: now.toISOString()
    });
    proposals.push({ projectId, candidateCount: candidates.length, inserted: result.changes === 1, proposalId: result.proposal?.id || `low-value-${Date.now()}-${projectId}` });
  }
  return proposals;
}

function runLowValueScan(options = {}) {
  const scan = scanLowValueCandidates(options);
  if (options.createProposals !== true) {
    return { ...scan, proposals: [], retired: true, proposalsRetired: true };
  }
  const proposals = createLowValueProposals(scan, options.now ? new Date(options.now) : new Date(), options);
  return { ...scan, proposals };
}

module.exports = { readRetainedIds, scanLowValueCandidates, createLowValueProposals, runLowValueScan };
