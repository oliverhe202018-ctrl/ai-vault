'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const {
  loadRoutingConfig,
  buildProjectIndex,
  getMergedTarget,
  ProjectProfileCache,
  isLowValueInput,
  routeItem,
  generateBatchId
} = require('../routing-engine');

function parseArgs(argv) {
  const args = {
    dryRun: true,
    execute: false,
    snapshot: '',
    db: '',
    batchSize: 25,
    useVector: false,
    out: '',
    reportOut: '',
    sampleSize: 15,
    aliases: ''
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--execute') {
      args.execute = true;
      args.dryRun = false;
    } else if (a === '--dry-run') {
      args.dryRun = true;
      args.execute = false;
    } else if (a === '--use-vector') {
      args.useVector = true;
    } else if (a === '--snapshot' && argv[i + 1]) {
      args.snapshot = argv[++i];
    } else if (a === '--db' && argv[i + 1]) {
      args.db = argv[++i];
    } else if (a === '--batch-size' && argv[i + 1]) {
      args.batchSize = Math.max(1, Number(argv[++i]) || 25);
    } else if (a === '--out' && argv[i + 1]) {
      args.out = argv[++i];
    } else if (a === '--report-out' && argv[i + 1]) {
      args.reportOut = argv[++i];
    } else if (a === '--sample-size' && argv[i + 1]) {
      args.sampleSize = Math.max(1, Number(argv[++i]) || 15);
    } else if (a === '--aliases' && argv[i + 1]) {
      args.aliases = argv[++i];
    }
  }
  return args;
}

function computeContentHash(content) {
  return crypto.createHash('sha256').update(String(content == null ? '' : content), 'utf8').digest('hex');
}

function safeParseJson(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function isClassAProposal(proposal) {
  if (!proposal) return false;
  if (Number(proposal.should_archive) === 1 || proposal.should_archive === true) return true;
  if (String(proposal.source || '').trim().toLowerCase() === 'ai-agent-archive') return true;
  return false;
}

function buildProposalNoteContent(proposal) {
  const summary = String(proposal.summary || '').trim();
  if (summary) return summary.slice(0, 120000);
  const title = String(proposal.title || '未命名归档').trim();
  const tags = safeParseJson(proposal.suggested_tags_json, []);
  const tagLine = Array.isArray(tags) && tags.length ? tags.join(', ') : '无';
  return [
    `# ${title}`,
    '',
    '> 来源：历史归档草稿转正（原草稿无正文摘要，保留标题与标签元数据）',
    `> 原草稿 ID：${proposal.id}`,
    `> 原来源：${proposal.source || 'agent-propose'}`,
    `> 标签：${tagLine}`,
    `> 创建时间：${proposal.created_at || ''}`
  ].join('\n');
}

function loadInputData(args) {
  if (args.snapshot) {
    const abs = path.resolve(args.snapshot);
    const snap = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return {
      mode: 'snapshot',
      sourcePath: abs,
      projects: snap.projects || [],
      notes: snap.notes || [],
      proposals: (snap.proposals || []).filter(p => p.status === 'pending' || p.status === 'confirmed')
    };
  }

  const dbPath = path.resolve(args.db || process.env.AI_VAULT_DB || path.join(__dirname, '..', 'vault.db'));
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }
  const roDb = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const projects = roDb.prepare('SELECT id, name, description, color, brain_enabled, continuous_archive, model_preference, settings_json, created_at, location_json, merged_into FROM projects').all();
    const notes = roDb.prepare("SELECT id, project_id, title, kind, category, tags_json, source, hash, pin, hit_count, merged_to, supersedes_id, created_at, updated_at, CASE WHEN kind='项目背景' OR pin=1 THEN substr(content, 1, 600) ELSE '' END AS core_excerpt FROM notes").all();
    const proposals = roDb.prepare("SELECT * FROM archive_queue WHERE status IN ('pending', 'confirmed') ORDER BY datetime(created_at) ASC").all();
    return {
      mode: 'sqlite-readonly',
      sourcePath: dbPath,
      projects,
      notes,
      proposals
    };
  } finally {
    roDb.close();
  }
}

function buildClassBReportMarkdown({ batchId, classBItems, projectMap, dryRun }) {
  const bySource = new Map();
  const byProject = new Map();
  let minDate = '';
  let maxDate = '';

  for (const item of classBItems) {
    const src = String(item.source || 'unknown');
    bySource.set(src, (bySource.get(src) || 0) + 1);

    const rawPid = item.project_id || 'personal-vault';
    const canonicalPid = getMergedTarget(projectMap, rawPid) || rawPid;
    const proj = projectMap.get(canonicalPid);
    const label = proj ? `${proj.name} (${canonicalPid})` : canonicalPid;
    if (!byProject.has(label)) {
      byProject.set(label, { count: 0, sources: new Map(), mergedFrom: new Set() });
    }
    const entry = byProject.get(label);
    entry.count++;
    entry.sources.set(src, (entry.sources.get(src) || 0) + 1);
    if (rawPid !== canonicalPid) entry.mergedFrom.add(rawPid);

    const dt = String(item.created_at || '');
    if (dt && (!minDate || dt < minDate)) minDate = dt;
    if (dt && (!maxDate || dt > maxDate)) maxDate = dt;
  }

  const lines = [
    '# 历史运维巡检类归档提案只读体检报告',
    '',
    `- 批次 ID：\`${batchId}\``,
    `- 模式：${dryRun ? 'DRY-RUN（只读预演）' : 'EXECUTED（已标记 superseded，不转正文笔记）'}`,
    `- 巡检建议总数：**${classBItems.length}**`,
    `- 时间跨度：\`${minDate || 'N/A'}\` ~ \`${maxDate || 'N/A'}\``,
    '',
    '## 按来源分布',
    '',
    '| 来源 (`source`) | 数量 | 处置方式 |',
    '| --- | ---: | --- |'
  ];
  for (const [src, cnt] of [...bySource.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`| \`${src}\` | ${cnt} | 标记 \`superseded\` (\`maintenance-retired\`) |`);
  }

  lines.push('', '## 按规范项目分布（已透传 `merged_into`）', '', '| 目标项目 | 总数 | 细分来源 | 备注 |', '| --- | ---: | --- | --- |');
  for (const [label, info] of [...byProject.entries()].sort((a, b) => b[1].count - a[1].count)) {
    const srcDetail = [...info.sources.entries()].map(([s, c]) => `${s}:${c}`).join(', ');
    const mergedNote = info.mergedFrom.size ? `含已合并项目透传: ${[...info.mergedFrom].join(', ')}` : '-';
    lines.push(`| ${label} | ${info.count} | ${srcDetail} | ${mergedNote} |`);
  }

  return lines.join('\n') + '\n';
}

async function digestArchiveQueue(options = {}) {
  const args = {
    dryRun: options.dryRun !== undefined ? options.dryRun : !options.execute,
    execute: Boolean(options.execute),
    snapshot: options.snapshot || '',
    db: options.db || '',
    batchSize: options.batchSize || 25,
    useVector: Boolean(options.useVector),
    out: options.out || '',
    reportOut: options.reportOut || '',
    sampleSize: options.sampleSize || 15,
    aliases: options.aliases || ''
  };

  if (args.execute && args.snapshot) {
    throw new Error('--execute cannot be used with --snapshot; provide --db for execution');
  }

  const config = loadRoutingConfig(args.aliases || undefined);
  const input = loadInputData(args);
  const batchId = generateBatchId('digest');

  // Ensure ai-vault (and any configured newProjectsToEnsure) exist in project list for routing
  const projects = [...input.projects];
  const existingIds = new Set(projects.map(p => p.id));
  const ensuredProjects = [];
  for (const np of config.newProjectsToEnsure || []) {
    if (!np || !np.id || existingIds.has(np.id)) continue;
    const projRow = {
      id: np.id,
      name: np.name || np.id,
      description: np.description || '',
      color: np.color || '#38bdf8',
      brain_enabled: 1,
      continuous_archive: 1,
      model_preference: '默认',
      settings_json: '{}',
      location_json: np.location ? JSON.stringify(np.location) : null,
      merged_into: null,
      created_at: new Date().toISOString()
    };
    projects.push(projRow);
    existingIds.add(np.id);
    ensuredProjects.push(projRow);
  }

  const { projectMap } = buildProjectIndex(projects);
  const embedder = args.useVector ? require('../embedder') : null;
  const profileCache = new ProjectProfileCache({ embedder });
  await profileCache.build({ projects, notes: input.notes, computeCentroids: args.useVector, config });

  // Pre-build existing hash index per project for idempotent dedup
  const hashIndexByProject = new Map();
  for (const n of input.notes) {
    if (!n) continue;
    const pid = n.project_id || n.projectId || 'personal-vault';
    const h = n.hash || '';
    if (!h) continue;
    if (!hashIndexByProject.has(pid)) hashIndexByProject.set(pid, new Map());
    if (!hashIndexByProject.get(pid).has(h)) hashIndexByProject.get(pid).set(h, n.id);
  }

  const classAItems = [];
  const classBItems = [];
  for (const p of input.proposals) {
    if (isClassAProposal(p)) classAItems.push(p);
    else classBItems.push(p);
  }

  const classAPlan = [];
  const stats = {
    batchId,
    mode: args.dryRun ? 'dry-run' : 'execute',
    sourceMode: input.mode,
    totalPendingOrConfirmed: input.proposals.length,
    byStatus: {
      pending: input.proposals.filter(p => p.status === 'pending').length,
      confirmed: input.proposals.filter(p => p.status === 'confirmed').length
    },
    ensuredNewProjects: ensuredProjects.map(p => p.id),
    classA: {
      total: classAItems.length,
      shouldArchive1Count: classAItems.filter(p => Number(p.should_archive) === 1).length,
      rescuedLegacyAgentArchiveCount: classAItems.filter(p => Number(p.should_archive) !== 1).length,
      willInsert: 0,
      willSkipDedup: 0,
      willSkipLowValue: 0,
      byTier: { tier1: 0, tier2: 0, tier3: 0 },
      byTargetProject: {},
      lowValueReasons: {}
    },
    classB: {
      total: classBItems.length,
      bySource: {},
      willRetireSuperseded: classBItems.length
    }
  };

  for (const item of classBItems) {
    const src = String(item.source || 'unknown');
    stats.classB.bySource[src] = (stats.classB.bySource[src] || 0) + 1;
  }

  for (const proposal of classAItems) {
    const lowCheck = isLowValueInput(proposal, { mode: 'proposal' });
    if (lowCheck.lowValue) {
      stats.classA.willSkipLowValue++;
      stats.classA.lowValueReasons[lowCheck.reason] = (stats.classA.lowValueReasons[lowCheck.reason] || 0) + 1;
      classAPlan.push({
        proposal,
        action: 'skip_low_value',
        skipReason: lowCheck.reason,
        route: null,
        note: null
      });
      continue;
    }

    const route = await routeItem(proposal, {
      projects,
      notes: input.notes,
      config,
      profileCache,
      embedder,
      useVector: args.useVector
    });

    const content = buildProposalNoteContent(proposal);
    const contentHash = computeContentHash(content);
    const projHashes = hashIndexByProject.get(route.projectId) || new Map();
    const existingNoteId = projHashes.get(contentHash) || null;

    if (existingNoteId) {
      stats.classA.willSkipDedup++;
      classAPlan.push({
        proposal,
        action: 'skip_dedup',
        existingNoteId,
        route,
        note: null
      });
      continue;
    }

    // Reserve hash in memory to prevent intra-batch duplicates
    if (!hashIndexByProject.has(route.projectId)) hashIndexByProject.set(route.projectId, new Map());
    const kind = ['决策', 'SOP', '项目背景', '研究', '知识'].includes(proposal.kind) ? proposal.kind : '知识';
    const rawTags = safeParseJson(proposal.suggested_tags_json, []);
    const mergedTags = Array.from(new Set([
      ...(Array.isArray(rawTags) ? rawTags : []),
      'migrated-from-archive-queue',
      `batch:${batchId}`,
      ...route.routeTags
    ].map(t => String(t || '').trim()).filter(Boolean))).slice(0, 16);

    const nowIso = new Date().toISOString();
    const note = {
      id: `note-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      title: String(proposal.title || '未命名归档').slice(0, 160),
      kind,
      category: String(proposal.category || '会话归档'),
      projectId: route.projectId,
      tags: mergedTags,
      content,
      hash: contentHash,
      source: 'archive-digest',
      kindTier: ['决策', 'SOP', '项目背景'].includes(kind) ? 'permanent' : 'literature',
      derivedFrom: {
        archiveProposalId: proposal.id,
        originalSource: proposal.source || '',
        originalProjectId: proposal.project_id || null,
        batchId,
        routeTier: route.tier,
        routeSignal: route.matchedSignal
      },
      createdAt: nowIso,
      updatedAt: nowIso
    };
    hashIndexByProject.get(route.projectId).set(contentHash, note.id);

    stats.classA.willInsert++;
    stats.classA.byTier[route.tier] = (stats.classA.byTier[route.tier] || 0) + 1;
    const pKey = `${route.projectName} (${route.projectId})`;
    stats.classA.byTargetProject[pKey] = (stats.classA.byTargetProject[pKey] || 0) + 1;

    classAPlan.push({
      proposal,
      action: 'insert_note',
      route,
      note
    });
  }

  // Build representative sanitized samples (NEVER include sensitive body text)
  const samples = [];
  const pickSample = item => ({
    id: item.proposal.id,
    title: item.proposal.title,
    source: item.proposal.source,
    status: item.proposal.status,
    originalProjectId: item.proposal.project_id || null,
    action: item.action,
    tier: item.route ? item.route.tier : 'filtered',
    targetProjectId: item.route ? item.route.projectId : null,
    targetProjectName: item.route ? item.route.projectName : null,
    matchedSignal: item.route ? item.route.matchedSignal : item.skipReason
  });
  const inserted = classAPlan.filter(x => x.action === 'insert_note');
  const rescuedNull = inserted.filter(x => !x.proposal.project_id);
  const mergedPassthrough = inserted.filter(x => x.proposal.project_id === 'workspace-24415956b727');
  const tier2Items = inserted.filter(x => x.route && x.route.tier === 'tier2');
  const tier3Items = inserted.filter(x => x.route && x.route.tier === 'tier3');
  const aiVaultItems = inserted.filter(x => x.route && x.route.projectId === 'ai-vault');
  const lowValItems = classAPlan.filter(x => x.action === 'skip_low_value');

  const pushUnique = arr => {
    for (const x of arr) {
      if (samples.length >= args.sampleSize) break;
      if (!samples.some(s => s.id === x.proposal.id)) samples.push(pickSample(x));
    }
  };
  pushUnique(mergedPassthrough.slice(0, 2));
  pushUnique(aiVaultItems.slice(0, 2));
  pushUnique(rescuedNull.slice(0, 3));
  pushUnique(tier2Items.slice(0, 3));
  pushUnique(tier3Items.slice(0, 2));
  pushUnique(lowValItems.slice(0, 2));
  pushUnique(inserted);

  const classBReportMd = buildClassBReportMarkdown({
    batchId,
    classBItems,
    projectMap,
    dryRun: args.dryRun
  });

  let executionResult = null;
  if (args.execute) {
    const resolvedDbPath = path.resolve(args.db || process.env.AI_VAULT_DB || path.join(__dirname, '..', 'vault.db'));
    process.env.AI_VAULT_DB = resolvedDbPath;
    const store = require('../store');
    const db = store.getDb();

    // 1. Ensure new projects (e.g. ai-vault)
    if (ensuredProjects.length) {
      const ensureTx = db.transaction(() => {
        const upsertProj = db.prepare(`INSERT OR IGNORE INTO projects
          (id, name, description, color, brain_enabled, continuous_archive, model_preference, settings_json, location_json, merged_into, created_at)
          VALUES (@id, @name, @description, @color, @brain_enabled, @continuous_archive, @model_preference, @settings_json, @location_json, @merged_into, @created_at)`);
        for (const p of ensuredProjects) {
          upsertProj.run(p);
        }
        store.writeAudit({
          tokenName: 'digest-archive-queue',
          action: 'project_ensure',
          resourceId: batchId,
          detail: JSON.stringify({ batchId, createdProjects: ensuredProjects.map(p => p.id) })
        });
      });
      ensureTx.immediate();
    }

    const acceptStmt = db.prepare(
      "UPDATE archive_queue SET status='accepted', inferred_project_id=?, inferred_confidence=?, inferred_reason=? WHERE id=? AND status IN ('pending', 'confirmed')"
    );
    const supersedeStmt = db.prepare(
      "UPDATE archive_queue SET status='superseded', superseded_by=? WHERE id=? AND status IN ('pending', 'confirmed')"
    );
    const catStmt = db.prepare('INSERT OR IGNORE INTO categories (project_id, name) VALUES (?, ?)');
    const hasReviewTable = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='archive_review_candidates'").get()
    );
    const staleStmt = hasReviewTable
      ? db.prepare("UPDATE archive_review_candidates SET status='stale', updated_at=? WHERE status='pending' AND (proposal_a_id=? OR proposal_b_id=?)")
      : null;

    const execStats = {
      insertedNotes: 0,
      dedupSuperseded: 0,
      lowValueSuperseded: 0,
      classBSuperseded: 0,
      createdNoteIds: []
    };

    // 2. Execute Class A in batches
    for (let i = 0; i < classAPlan.length; i += args.batchSize) {
      const slice = classAPlan.slice(i, i + args.batchSize);
      const tx = db.transaction(() => {
        const batchCreatedIds = [];
        for (const item of slice) {
          const nowIso = new Date().toISOString();
          if (item.action === 'skip_low_value') {
            const ch = supersedeStmt.run(item.skipReason, item.proposal.id).changes;
            if (ch > 0) {
              execStats.lowValueSuperseded += ch;
              if (staleStmt) staleStmt.run(nowIso, item.proposal.id, item.proposal.id);
            }
          } else if (item.action === 'skip_dedup') {
            const ch = supersedeStmt.run(`dedup:${item.existingNoteId}`, item.proposal.id).changes;
            if (ch > 0) {
              execStats.dedupSuperseded += ch;
              if (staleStmt) staleStmt.run(nowIso, item.proposal.id, item.proposal.id);
            }
          } else if (item.action === 'insert_note') {
            const existingId = store.findNoteIdByHash(item.note.projectId, item.note.hash);
            if (existingId) {
              const ch = supersedeStmt.run(`dedup:${existingId}`, item.proposal.id).changes;
              if (ch > 0) execStats.dedupSuperseded += ch;
              continue;
            }
            const ch = acceptStmt.run(
              item.route.projectId,
              item.route.confidence,
              item.route.reason.slice(0, 500),
              item.proposal.id
            ).changes;
            if (ch > 0) {
              store.saveNote(item.note);
              catStmt.run(item.note.projectId, item.note.category);
              if (staleStmt) staleStmt.run(nowIso, item.proposal.id, item.proposal.id);
              execStats.insertedNotes++;
              execStats.createdNoteIds.push(item.note.id);
              batchCreatedIds.push(item.note.id);
            }
          }
        }
        store.writeAudit({
          tokenName: 'digest-archive-queue',
          action: 'archive_queue_batch_digest',
          resourceId: batchId,
          detail: JSON.stringify({
            batchId,
            sliceOffset: i,
            sliceSize: slice.length,
            createdCount: batchCreatedIds.length,
            createdNoteIds: batchCreatedIds
          })
        });
      });
      tx.immediate();
    }

    // 3. Execute Class B in batches (retire as superseded, never convert to notes)
    for (let i = 0; i < classBItems.length; i += args.batchSize) {
      const slice = classBItems.slice(i, i + args.batchSize);
      const tx = db.transaction(() => {
        let retired = 0;
        const nowIso = new Date().toISOString();
        for (const item of slice) {
          const ch = supersedeStmt.run('maintenance-retired', item.id).changes;
          if (ch > 0) {
            retired += ch;
            execStats.classBSuperseded += ch;
            if (staleStmt) staleStmt.run(nowIso, item.id, item.id);
          }
        }
        store.writeAudit({
          tokenName: 'digest-archive-queue',
          action: 'archive_queue_maintenance_retire',
          resourceId: batchId,
          detail: JSON.stringify({ batchId, sliceOffset: i, retired })
        });
      });
      tx.immediate();
    }

    const remainingOpen = db.prepare("SELECT COUNT(*) AS n FROM archive_queue WHERE status IN ('pending', 'confirmed')").get().n;
    executionResult = { ...execStats, remainingOpen };
  }

  const output = {
    generatedAt: new Date().toISOString(),
    stats,
    samples,
    executionResult
  };

  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(path.resolve(args.out), JSON.stringify(output, null, 2), 'utf8');
  }
  if (args.reportOut) {
    fs.mkdirSync(path.dirname(path.resolve(args.reportOut)), { recursive: true });
    fs.writeFileSync(path.resolve(args.reportOut), classBReportMd, 'utf8');
  }

  return { output, classBReportMd };
}

if (require.main === module) {
  const args = parseArgs(process.argv);
  digestArchiveQueue(args)
    .then(({ output }) => {
      console.log(JSON.stringify(output, null, 2));
    })
    .catch(err => {
      console.error('[digest-archive-queue] ERROR:', err.message);
      process.exit(1);
    });
}

module.exports = {
  digestArchiveQueue,
  isClassAProposal,
  buildProposalNoteContent,
  buildClassBReportMarkdown
};
