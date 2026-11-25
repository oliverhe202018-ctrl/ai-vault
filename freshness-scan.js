// [P1-B] 新鲜度扫描：基于 updated_at 和 last_hit_at 评估 permanent 层笔记的新鲜度
// 生成"新鲜度复核"类型提案，与低价值候选提案区分（建议更新内容而非归档）
const store = require('./store');

const PERMANENT_STALE_DAYS = 90;       // permanent 层默认阈值
const CORE_BACKGROUND_STALE_DAYS = 60; // [项目背景-核心] 缩短至 60 天
const CORE_BACKGROUND_PREFIX = '[项目背景-核心]';

function scanFreshnessCandidates(options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const permanentStaleMs = (Number(options.permanentDays) || PERMANENT_STALE_DAYS) * 24 * 60 * 60 * 1000;
  const coreStaleMs = (Number(options.coreDays) || CORE_BACKGROUND_STALE_DAYS) * 24 * 60 * 60 * 1000;
  const db = store.getDb();
  const rows = db.prepare(`
    SELECT id, project_id, title, kind, content, created_at, updated_at,
           COALESCE(hit_count, 0) AS hit_count, last_hit_at,
           COALESCE(kind_tier, 'literature') AS kind_tier
    FROM notes
    WHERE COALESCE(kind_tier, 'literature') = 'permanent'
      AND COALESCE(merged_to, '') = ''
  `).all();

  const candidates = rows.map(row => {
    const updatedDate = row.updated_at ? new Date(row.updated_at) : new Date(row.created_at || now);
    const isCoreBackground = String(row.title || '').startsWith(CORE_BACKGROUND_PREFIX);
    const thresholdMs = isCoreBackground ? coreStaleMs : permanentStaleMs;
    const ageMs = now.getTime() - updatedDate.getTime();
    const isStale = ageMs > thresholdMs;
    if (!isStale) return null;

    const hitCount = Number(row.hit_count || 0);
    const lastHitDate = row.last_hit_at ? new Date(row.last_hit_at) : null;
    const recentlyHit = lastHitDate && (now.getTime() - lastHitDate.getTime()) < (14 * 24 * 60 * 60 * 1000);
    // 高频检索但内容过时 → 最高优先级
    const highFreqStale = hitCount >= 5 && recentlyHit;
    const ageDays = Math.floor(ageMs / (24 * 60 * 60 * 1000));

    return {
      id: row.id,
      projectId: row.project_id || 'personal-vault',
      title: row.title,
      kind: row.kind || '知识',
      updatedAt: row.updated_at,
      hitCount,
      lastHitAt: row.last_hit_at || null,
      ageDays,
      isCoreBackground,
      thresholdDays: isCoreBackground ? CORE_BACKGROUND_STALE_DAYS : PERMANENT_STALE_DAYS,
      priority: highFreqStale ? 'high' : 'normal',
      reason: highFreqStale
        ? `高频检索(hit=${hitCount}, 最近命中=${row.last_hit_at})但内容 ${ageDays} 天未更新`
        : `内容 ${ageDays} 天未更新（阈值 ${isCoreBackground ? CORE_BACKGROUND_STALE_DAYS : PERMANENT_STALE_DAYS} 天）`
    };
  }).filter(Boolean);

  return {
    scannedAt: now.toISOString(),
    permanentStaleDays: PERMANENT_STALE_DAYS,
    coreBackgroundStaleDays: CORE_BACKGROUND_STALE_DAYS,
    candidateCount: candidates.length,
    highPriorityCount: candidates.filter(c => c.priority === 'high').length,
    candidates
  };
}

function createFreshnessProposals(scan, now = new Date(), options = {}) {
  const grouped = new Map();
  scan.candidates.forEach(candidate => {
    if (!grouped.has(candidate.projectId)) grouped.set(candidate.projectId, []);
    grouped.get(candidate.projectId).push(candidate);
  });
  const proposals = [];
  for (const [projectId, candidates] of grouped) {
    const sorted = candidates.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority === 'high' ? -1 : 1;
      return b.ageDays - a.ageDays;
    });
    const summary = [
      `新鲜度复核候选共 ${candidates.length} 条（其中高优先级 ${scan.highPriorityCount} 条）。`,
      '此扫描建议更新内容而非归档。请逐条确认是否需要刷新笔记内容。',
      '',
      ...sorted.map(item => {
        const priority = item.priority === 'high' ? '[高优先级]' : '[常规]';
        return `- ${priority} ${item.title} | ${item.projectId} | updated_at=${item.updatedAt} | hit_count=${item.hitCount} | ${item.reason}`;
      })
    ].join('\n');
    const fingerprint = `freshness-scan:${projectId}:${scan.scannedAt.slice(0, 10)}:${sorted.map(c => c.id).join(',')}`;
    const result = store.createArchiveProposalIfAbsent({
      id: `freshness-${Date.now()}-${projectId}`,
      title: `[新鲜度复核] ${projectId} (${scan.scannedAt.slice(0, 10)})`,
      kind: '研究',
      category: '新鲜度复核',
      summary,
      suggestedTags: ['新鲜度复核', '内容更新', `项目:${projectId}`],
      projectId,
      source: 'auto-freshness-scan',
      triggerEvent: options.triggerEvent || 'scheduled-freshness-scan',
      queries: sorted.map(item => item.id),
      shouldArchive: false,
      fingerprint,
      createdAt: now.toISOString()
    });
    proposals.push({
      projectId,
      candidateCount: candidates.length,
      highPriorityCount: candidates.filter(c => c.priority === 'high').length,
      inserted: result.changes === 1,
      proposalId: result.proposal?.id || `freshness-${Date.now()}-${projectId}`
    });
  }
  return proposals;
}

function runFreshnessScan(options = {}) {
  const scan = scanFreshnessCandidates(options);
  if (options.createProposals !== true) {
    return { ...scan, proposals: [], retired: true, proposalsRetired: true };
  }
  const proposals = createFreshnessProposals(scan, options.now ? new Date(options.now) : new Date(), options);
  return { ...scan, proposals };
}

module.exports = {
  PERMANENT_STALE_DAYS,
  CORE_BACKGROUND_STALE_DAYS,
  CORE_BACKGROUND_PREFIX,
  scanFreshnessCandidates,
  createFreshnessProposals,
  runFreshnessScan
};
