// [P0-3] 标题簇分级折叠
// 背景：实测约 77.8% 的重复笔记是"同标题簇"而非精确内容重复，contentHash 幂等挡不住这一大头。
// 分级策略（用户已批准）：
//   高置信（"会话 · …"/"会话归档 · …"快照类标题）→ 自动折叠：簇内保留 updated_at 最新一条（pin 优先），
//     其余标记 supersedes_id=保留笔记 + valid_until=now。复用 markNoteSuperseded 既有语义
//     （supersedes_id 指向取代本条的新笔记，getCurrentNotes/摘要查询自动排除）。
//     原文不删除；回滚 = UPDATE 清空该笔记的 supersedes_id 与 valid_until。
//   其他同名簇 → "同名不同义"误伤风险高，仅生成人工复核提案，不改任何笔记。
// 写入合规（AGENTS.md）：逐条带 WHERE id 的 UPDATE，不触碰 content/updated_at（避免污染新鲜度扫描基线）。
const store = require('./store');

const CONFIDENT_TITLE_PATTERN = /^会话(归档)?\s*[·•･]/;

function scanTitleClusters(options = {}) {
  const minSize = Math.max(2, Number(options.minClusterSize) || 2);
  const db = store.getDb();
  const clusterRows = db.prepare(`
    SELECT project_id, title, COUNT(*) AS size
    FROM notes
    WHERE COALESCE(merged_to,'')='' AND COALESCE(supersedes_id,'')=''
    GROUP BY project_id, title
    HAVING COUNT(*) >= ?
    ORDER BY size DESC
  `).all(minSize);
  const clusters = clusterRows.map(row => {
    const members = db.prepare(`
      SELECT id, COALESCE(pin,0) AS pin, COALESCE(hit_count,0) AS hit_count,
             COALESCE(kind_tier,'literature') AS kind_tier, created_at, updated_at
      FROM notes
      WHERE project_id=? AND title=? AND COALESCE(merged_to,'')='' AND COALESCE(supersedes_id,'')=''
      ORDER BY pin DESC, datetime(updated_at) DESC, datetime(created_at) DESC
    `).all(row.project_id, row.title);
    return {
      projectId: row.project_id || 'personal-vault',
      title: row.title,
      size: members.length,
      confident: CONFIDENT_TITLE_PATTERN.test(String(row.title || '')),
      members
    };
  });
  return {
    scannedAt: new Date().toISOString(),
    minSize,
    clusterCount: clusters.length,
    confidentClusterCount: clusters.filter(c => c.confident).length,
    reviewOnlyClusterCount: clusters.filter(c => !c.confident).length,
    clusteredNoteCount: clusters.reduce((sum, c) => sum + c.size, 0),
    clusters
  };
}

function runTitleClusterCollapse(options = {}) {
  const dryRun = options.dryRun !== false;
  const autoConfident = options.autoConfident !== false;
  const scan = scanTitleClusters(options);
  const confidentActions = scan.clusters
    .filter(c => c.confident)
    .map(c => ({ projectId: c.projectId, title: c.title, retainedId: c.members[0].id, collapsedIds: c.members.slice(1).map(m => m.id) }));
  const wouldCollapseCount = confidentActions.reduce((sum, a) => sum + a.collapsedIds.length, 0);

  let executed = null;
  if (!dryRun && autoConfident) {
    const db = store.getDb();
    const now = new Date().toISOString();
    const collapsedNotes = [];
    const tx = db.transaction(() => {
      const stmt = db.prepare("UPDATE notes SET supersedes_id=?, valid_until=? WHERE id=? AND COALESCE(supersedes_id,'')=''");
      for (const action of confidentActions) {
        for (const noteId of action.collapsedIds) {
          const res = stmt.run(action.retainedId, now, noteId);
          if (res.changes) collapsedNotes.push({ noteId, retainedId: action.retainedId });
        }
      }
    });
    tx();
    executed = { clusters: confidentActions.filter(a => a.collapsedIds.length).length, collapsedCount: collapsedNotes.length, collapsedNotes };
  }

  // 非高置信簇（以及关闭自动折叠时的高置信簇）→ 每项目一条人工复核提案，按日指纹幂等
  const proposals = [];
  const reviewSources = scan.clusters.filter(c => !c.confident || !autoConfident);
  if (reviewSources.length && options.createProposals !== false) {
    const grouped = new Map();
    reviewSources.forEach(c => {
      if (!grouped.has(c.projectId)) grouped.set(c.projectId, []);
      grouped.get(c.projectId).push(c);
    });
    const today = scan.scannedAt.slice(0, 10);
    const cap = Math.min(Math.max(Number(options.proposalCap) || 60, 10), 200);
    for (const [projectId, list] of grouped) {
      const fingerprint = `title-cluster-review:${projectId}:${today}`;
      const summary = [
        `同名标题簇共 ${list.length} 组（涉及 ${list.reduce((s, c) => s + c.size, 0)} 条笔记）。`,
        '同名不同义笔记自动折叠有误伤风险，本提案仅提示不折叠；请逐簇确认后再执行合并或折叠操作。',
        '',
        ...list.slice(0, cap).map(c => `- [${c.size}条] ${c.title} | 建议保留 updated_at 最新一条`),
        ...(list.length > cap ? [`（仅列出前 ${cap} 组，共 ${list.length} 组）`] : [])
      ].join('\n');
      const result = store.createArchiveProposalIfAbsent({
        id: `title-cluster-${Date.now()}-${projectId}`,
        title: `[标题簇复核] ${projectId} (${today})`,
        kind: '研究',
        category: '标题簇复核',
        summary,
        suggestedTags: ['标题簇', '人工复核', '重复治理'],
        projectId,
        source: 'auto-title-cluster-scan',
        triggerEvent: 'title-cluster-scan',
        queries: list.slice(0, cap).flatMap(c => c.members.map(m => m.id)),
        shouldArchive: false,
        fingerprint,
        createdAt: scan.scannedAt
      });
      proposals.push({ projectId, clusterCount: list.length, inserted: result.changes === 1 });
    }
  }

  return {
    dryRun,
    autoConfident,
    scannedAt: scan.scannedAt,
    clusterCount: scan.clusterCount,
    confidentClusterCount: scan.confidentClusterCount,
    reviewOnlyClusterCount: scan.reviewOnlyClusterCount,
    clusteredNoteCount: scan.clusteredNoteCount,
    wouldCollapseCount,
    plan: confidentActions.slice(0, 20).map(a => ({ projectId: a.projectId, title: a.title, retainedId: a.retainedId, collapsedIds: a.collapsedIds })),
    executed,
    proposals
  };
}

module.exports = { CONFIDENT_TITLE_PATTERN, scanTitleClusters, runTitleClusterCollapse };
