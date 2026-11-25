'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

require('./setup-temp-env');

const tempRoot = fs.mkdtempSync(path.join(process.env.VAULT_TEST_TMP || 'D:\\Temp\\ai-vault', 'routing-digest-test-'));
const tempDbPath = path.join(tempRoot, 'vault-test.db');
process.env.AI_VAULT_DB = tempDbPath;
process.env.NODE_ENV = 'test';

const store = require('../store');
const {
  loadRoutingConfig,
  ProjectProfileCache,
  DailyQuotaTracker,
  shouldRefineSession,
  isLowValueInput,
  routeItem,
  rollbackBatch
} = require('../routing-engine');
const { digestArchiveQueue } = require('../scripts/digest-archive-queue');

async function runTests() {
  const config = loadRoutingConfig();
  const db = store.getDb();

  // Seed projects
  const seedProjects = [
    { id: 'personal-vault', name: '个人 AI Vault', description: '跨 AI 共享的长期记忆', merged_into: null, location_json: null },
    { id: 'workspace-3a79b2006565', name: 'city-lord', description: 'City Lord 服务端与地图领地核心', merged_into: null, location_json: null },
    { id: 'workspace-24415956b727', name: 'city-lord-app', description: '', merged_into: 'workspace-3a79b2006565', location_json: null },
    { id: 'project-1785849495736', name: 'ai-trader', description: 'AI Trading Desk 量化交易与纸面观察', merged_into: null, location_json: null },
    { id: 'project-1792792727772', name: 'majiang-copilot', description: '', merged_into: null, location_json: null },
    { id: 'workspace-6ebdb4125c4d', name: 'by', description: '', merged_into: null, location_json: null },
    { id: 'project-1787154631852', name: 'tongtu', description: '', merged_into: null, location_json: null },
    { id: 'project-1790170722396', name: 'ai标注', description: '', merged_into: null, location_json: null },
    { id: 'project-1793708641935', name: 'Foundry', description: '', merged_into: null, location_json: null },
    { id: 'workspace-e8a7ad642a2d', name: '多agent交易桌', description: '', merged_into: null, location_json: null },
    { id: 'workspace-ac306bc59bfb', name: 'wangsheng-monorepo', description: '浏览器本地项目：wangsheng，已扫描 487 个安全文本文件。\n可用脚本：dev:web, build:web, lint', merged_into: null, location_json: JSON.stringify({ type: 'client-local', rootPath: 'wangsheng' }) }
  ];
  const upsertProj = db.prepare(`INSERT OR REPLACE INTO projects
    (id, name, description, color, brain_enabled, continuous_archive, model_preference, settings_json, location_json, merged_into, created_at)
    VALUES (@id, @name, @description, '#55b8ff', 1, 1, '默认', '{}', @location_json, @merged_into, @created_at)`);
  for (const p of seedProjects) {
    upsertProj.run({ ...p, created_at: '2026-08-01T00:00:00.000Z' });
  }

  // Seed notes for Tier 2 profile building (majiang-copilot >= 5 notes, ai-trader >= 5 notes)
  const nowIso = '2026-11-20T00:00:00.000Z';
  for (let i = 1; i <= 6; i++) {
    store.saveNote({
      id: `note-mj-${i}`,
      projectId: 'project-1792792727772',
      title: `麻将智能体 Platform-1 训练日志与特征工程 #${i}`,
      kind: i === 1 ? '项目背景' : '研究',
      category: '实验',
      content: `Platform-1 麻将强化学习训练与像素取证状态核验记录 #${i}`,
      tags: ['Platform-1', '麻将AI', '特征工程'],
      createdAt: nowIso,
      updatedAt: nowIso
    });
    store.saveNote({
      id: `note-tr-${i}`,
      projectId: 'project-1785849495736',
      title: `QMT 实盘行情门禁与订单意图审计 #${i}`,
      kind: i === 1 ? '项目背景' : 'SOP',
      category: '交易',
      content: `QMT 纸面观察与行情 provider 门禁规范 #${i}`,
      tags: ['QMT', '行情门禁', '订单意图'],
      createdAt: nowIso,
      updatedAt: nowIso
    });
  }
  // Pre-existing note for idempotent hash dedup test
  const duplicateContent = '这是一份已经在 city-lord 中归档过的历史决断文档内容，用于验证幂等去重不会重复写入。';
  store.saveNote({
    id: 'note-existing-dup',
    projectId: 'workspace-3a79b2006565',
    title: '已存在的历史笔记',
    kind: '决策',
    category: '架构',
    content: duplicateContent,
    tags: ['已有'],
    createdAt: nowIso,
    updatedAt: nowIso
  });

  const projects = db.prepare('SELECT * FROM projects').all();
  const notes = db.prepare('SELECT * FROM notes').all();
  const profileCache = new ProjectProfileCache();
  await profileCache.build({ projects: [...projects, ...config.newProjectsToEnsure.map(x => ({ ...x, location_json: JSON.stringify(x.location) }))], notes, config });

  // 1. Test Tier 1: Workspace path rules (including URI encoded, Trae suffix, short leaf guard)
  const projectsWithAiVault = [...projects, ...config.newProjectsToEnsure.map(x => ({ ...x, location_json: JSON.stringify(x.location) }))];
  const rAiVaultPath = await routeItem({ title: '桥接改造讨论', workspacePath: 'D:\\project\\ai-vault', sourceTool: 'codex' }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rAiVaultPath.projectId, 'ai-vault');
  assert.strictEqual(rAiVaultPath.tier, 'tier1');

  const rTongtuPath = await routeItem({ title: '同途初始化', workspacePath: 'D:\\project\\同途' }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rTongtuPath.projectId, 'project-1787154631852');
  assert.strictEqual(rTongtuPath.tier, 'tier1');

  const rAiLabelUri = await routeItem({ title: '标注脚本', workspaceUris: ['file:///d%3A/project/ai%E6%A0%87%E6%B3%A8'] }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rAiLabelUri.projectId, 'project-1790170722396');

  const rFoundryPath = await routeItem({ title: 'Foundry setup', workspacePath: 'd:/project/Foundry' }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rFoundryPath.projectId, 'project-1793708641935');

  // Short project name 'by' must match exact leaf folder, not unrelated path containing 'by'
  const rByExact = await routeItem({ title: 'by 首页调整', workspacePath: 'D:\\project\\by' }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rByExact.projectId, 'workspace-6ebdb4125c4d');
  const rNotBy = await routeItem({ title: 'Standby utility notes', workspacePath: 'D:\\other\\standby\\helper' }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.notStrictEqual(rNotBy.projectId, 'workspace-6ebdb4125c4d');

  // 2. Test Tier 1: Profile alias & merged_into passthrough
  const rHermesProfile = await routeItem({ title: '盘中观察', profileName: 'trader' }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rHermesProfile.projectId, 'project-1785849495736');
  assert.strictEqual(rHermesProfile.tier, 'tier1');

  const rMerged = await routeItem({ title: '移动端重构', projectId: 'workspace-24415956b727' }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rMerged.projectId, 'workspace-3a79b2006565');
  assert.ok(rMerged.routeTags.includes('auto-routed:merged-passthrough'));

  // 2b. Test Tier 1 strong-domain conflict override & excludeProjectIds protection
  const rConflictOverride = await routeItem({
    title: '市场状态（Regime）切片回测分析与状态过滤器评估报告',
    summary: '通过沪深300 MA200趋势与20日年化波动率切片回测分析。',
    projectId: 'workspace-24415956b727'
  }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rConflictOverride.projectId, 'project-1785849495736');
  assert.strictEqual(rConflictOverride.tier, 'tier1');
  assert.ok(rConflictOverride.routeTags.includes('auto-routed:conflict-override'));

  const rExcludedDesk = await routeItem({
    title: 'BLIND-V1R6.9 试运行验收与量化回测多策略对齐',
    projectId: 'workspace-e8a7ad642a2d'
  }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rExcludedDesk.projectId, 'workspace-e8a7ad642a2d');

  // 3. Test Tier 2: Cold-start protection (tongtu/Foundry/ai标注 have 0 notes -> profileEligible=false)
  for (const coldId of ['project-1787154631852', 'project-1790170722396', 'project-1793708641935']) {
    const prof = profileCache.profiles.find(p => p.id === coldId);
    assert.strictEqual(prof.isColdStart, true);
    assert.strictEqual(prof.profileEligible, false);
  }

  // 4. Test Tier 2: Direct semantic/profile hit & gray-zone LLM judge + 30/day quota cap
  const rTier2Direct = await routeItem({
    title: '像素取证与特征工程复核',
    summary: '在 Platform-1 麻将智能体 强化学习训练过程中核验了特征工程流水线。',
    tags: ['Platform-1', '麻将AI', '特征工程']
  }, { projects: projectsWithAiVault, notes, config, profileCache });
  assert.strictEqual(rTier2Direct.projectId, 'project-1792792727772');
  assert.strictEqual(rTier2Direct.tier, 'tier2');

  const quota = new DailyQuotaTracker({ tier2JudgeCap: 1, refineCap: 2 });
  const rGrayAccepted = await routeItem({
    title: '行情检查记录',
    summary: '核对行情与订单意图日志',
    tags: ['QMT', '行情门禁']
  }, {
    projects: projectsWithAiVault,
    notes,
    config,
    profileCache,
    quotaTracker: quota,
    llmJudge: async () => ({ projectId: 'project-1785849495736', confidence: 0.9, reason: 'QMT domain match' })
  });
  assert.strictEqual(rGrayAccepted.projectId, 'project-1785849495736');
  assert.strictEqual(rGrayAccepted.tier, 'tier2');
  assert.strictEqual(rGrayAccepted.llmJudged, true);

  // Second gray-zone call exceeds tier2JudgeCap=1 -> falls back to Tier 3 personal-vault
  let judgeCalledAfterCap = false;
  const rGrayCapExceeded = await routeItem({
    title: '行情检查记录 2',
    summary: '再次核对行情与订单意图日志',
    tags: ['QMT', '行情门禁']
  }, {
    projects: projectsWithAiVault,
    notes,
    config,
    profileCache,
    quotaTracker: quota,
    llmJudge: async () => { judgeCalledAfterCap = true; return { projectId: 'project-1785849495736', confidence: 0.95 }; }
  });
  assert.strictEqual(judgeCalledAfterCap, false);
  assert.strictEqual(rGrayCapExceeded.projectId, 'personal-vault');
  assert.strictEqual(rGrayCapExceeded.tier, 'tier3');
  assert.ok(rGrayCapExceeded.routeTags.includes('auto-routed:fallback'));

  // 5. Test Low-value input filter & refineSession gate
  assert.strictEqual(isLowValueInput({ content: '你好！' }, { mode: 'session' }).lowValue, true);
  assert.strictEqual(isLowValueInput({ content: '短消息' }, { mode: 'session' }).lowValue, true);
  assert.strictEqual(isLowValueInput({
    title: '修复 SQLite 并发事务',
    content: '我们在 server.js 中定位了 WAL 模式下的锁竞争问题，改为 immediate 事务并补充了单元测试与回读校验，验证全部通过。'.repeat(2),
    rawMessageCount: 4
  }, { mode: 'session' }).lowValue, false);

  assert.strictEqual(isLowValueInput({
    source: 'auto-trigger',
    title: '会话归档 · 密码',
    summary: '基于服务端兜底触发的会话归档。查询关键词：\n密码'
  }, { mode: 'proposal' }).lowValue, true);
  assert.strictEqual(isLowValueInput({
    source: 'agent-propose',
    title: '会话归档草稿',
    summary: ''
  }, { mode: 'proposal' }).lowValue, true);
  assert.strictEqual(isLowValueInput({
    source: 'agent-propose',
    title: 'TerritoryLayer中UUID_RE正则表达式缺陷与修复归档',
    summary: ''
  }, { mode: 'proposal' }).lowValue, false);

  const nowMs = Date.now();
  assert.strictEqual(shouldRefineSession({ prevContentHash: 'abc', newContentHash: 'abc', newRawLength: 1000 }).refine, false);
  assert.strictEqual(shouldRefineSession({
    prevContentHash: 'abc',
    prevRawLength: 1000,
    prevRefinedAt: new Date(nowMs - 60 * 1000).toISOString(),
    newContentHash: 'def',
    newRawLength: 1200,
    now: nowMs
  }).refine, false);
  assert.strictEqual(shouldRefineSession({
    prevContentHash: 'abc',
    prevRawLength: 1000,
    prevRefinedAt: new Date(nowMs - 60 * 1000).toISOString(),
    newContentHash: 'def',
    newRawLength: 1700,
    now: nowMs,
    quotaTracker: quota
  }).refine, true);
  quota.consumeRefineSession(nowMs);
  quota.consumeRefineSession(nowMs);
  assert.strictEqual(shouldRefineSession({
    prevContentHash: 'abc',
    prevRawLength: 1000,
    prevRefinedAt: null,
    newContentHash: 'ghi',
    newRawLength: 2000,
    now: nowMs,
    quotaTracker: quota
  }).reason, 'daily_quota_exceeded');

  // 6. Test SQLite digestion execution (Class A + Class B + confirmed + dedup + rollback)
  const insertProp = db.prepare(`INSERT INTO archive_queue
    (id, title, kind, category, summary, suggested_tags_json, project_id, source, trigger_event, queries_json, should_archive, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?, ?)`);

  // 6a: Merged city-lord-app pending -> city-lord
  insertProp.run('p-merged', 'city-lord-app 移动端包体校验记录', '知识', '构建', '记录了 APK 签名校验与热更新开关配置详情。', '["移动端"]', 'workspace-24415956b727', 'agent-propose', 1, 'pending', nowIso);
  // 6b: status='confirmed' onboarding-check -> ai-trader
  insertProp.run('p-confirmed', '[Onboarding待确认] ai-trader 补全', 'SOP', 'Onboarding', 'ai-trader 项目 Onboarding 检查两件套说明。', '["Onboarding"]', 'project-1785849495736', 'onboarding-check', 1, 'confirmed', nowIso);
  // 6c: legacy ai-agent-archive with should_archive=0 & project_id='ai-vault' -> ai-vault
  insertProp.run('p-aivault', 'SOP：AI Vault 埋点实施规范', 'SOP', '架构规范', '记录了 usage_events 表与统计埋点规范。', '["SOP"]', 'ai-vault', 'ai-agent-archive', 0, 'pending', nowIso);
  // 6d: Empty-summary substantive agent-propose -> preserved
  insertProp.run('p-title-only', 'TerritoryLayer中UUID_RE正则表达式修复纪要', '决策', '地图', '', '["修复"]', null, 'agent-propose', 1, 'pending', nowIso);
  // 6e: Duplicate hash -> dedup skipped
  insertProp.run('p-dup', '已存在的历史笔记副本', '决策', '架构', duplicateContent, '["已有"]', 'workspace-3a79b2006565', 'agent-propose', 1, 'pending', nowIso);
  // 6f: auto-trigger boilerplate -> low_value superseded
  insertProp.run('p-autotrig', '会话归档 · 密码', '知识', '会话归档', '基于服务端兜底触发的会话归档。查询关键词：\n密码', '["兜底触发"]', 'personal-vault', 'auto-trigger', 1, 'pending', nowIso);
  // 6g: Class B maintenance scan -> superseded maintenance-retired (never note)
  insertProp.run('p-maint', '[低价值候选复核] by', '知识', '知识整理', '列出 5 条候选低价值笔记', '["低价值候选"]', 'workspace-6ebdb4125c4d', 'auto-low-value-scan', 0, 'pending', nowIso);

  const { output: execOut } = await digestArchiveQueue({
    execute: true,
    dryRun: false,
    db: tempDbPath,
    batchSize: 2
  });

  assert.strictEqual(execOut.executionResult.remainingOpen, 0);
  assert.strictEqual(execOut.executionResult.insertedNotes, 4); // p-merged, p-confirmed, p-aivault, p-title-only
  assert.strictEqual(execOut.executionResult.dedupSuperseded, 1); // p-dup
  assert.strictEqual(execOut.executionResult.lowValueSuperseded, 1); // p-autotrig
  assert.strictEqual(execOut.executionResult.classBSuperseded, 1); // p-maint

  // Verify ai-vault project created & proposals routed correctly
  const aiVaultProj = db.prepare("SELECT * FROM projects WHERE id='ai-vault'").get();
  assert.ok(aiVaultProj);

  const titleOnlyNote = db.prepare("SELECT * FROM notes WHERE title LIKE '%UUID_RE%'").get();
  assert.ok(titleOnlyNote);
  assert.strictEqual(titleOnlyNote.project_id, 'workspace-3a79b2006565');

  const dupRow = db.prepare("SELECT * FROM archive_queue WHERE id='p-dup'").get();
  assert.strictEqual(dupRow.status, 'superseded');
  assert.strictEqual(dupRow.superseded_by, 'dedup:note-existing-dup');

  const maintRow = db.prepare("SELECT * FROM archive_queue WHERE id='p-maint'").get();
  assert.strictEqual(maintRow.status, 'superseded');
  assert.strictEqual(maintRow.superseded_by, 'maintenance-retired');
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM notes WHERE title LIKE '%低价值候选复核%'").get().n, 0);

  // Verify idempotent replay does not insert duplicates
  const { output: replayOut } = await digestArchiveQueue({
    execute: true,
    dryRun: false,
    db: tempDbPath
  });
  assert.strictEqual(replayOut.stats.totalPendingOrConfirmed, 0);
  assert.strictEqual(replayOut.executionResult.insertedNotes, 0);

  // Verify batchId rollback deletes ONLY batch notes and keeps pre-existing notes
  const batchId = execOut.stats.batchId;
  const rollbackRes = rollbackBatch({ store, batchId, reason: 'unit-test-rollback' });
  assert.strictEqual(rollbackRes.deletedCount, 4);
  assert.ok(db.prepare("SELECT id FROM notes WHERE id='note-existing-dup'").get());
  const auditActions = db.prepare('SELECT action FROM audit_log ORDER BY id ASC').all().map(r => r.action);
  assert.ok(auditActions.includes('project_ensure'));
  assert.ok(auditActions.includes('archive_queue_batch_digest'));
  assert.ok(auditActions.includes('archive_queue_maintenance_retire'));
  assert.ok(auditActions.includes('batch_rollback'));

  console.log('[REAL_ALGO_CALL] test-routing-and-digest PASSED:', JSON.stringify({
    tier1Tested: 7,
    tier2AndQuotaTested: 3,
    digestExecutedInserted: execOut.executionResult.insertedNotes,
    digestDedup: execOut.executionResult.dedupSuperseded,
    digestLowValue: execOut.executionResult.lowValueSuperseded,
    digestClassB: execOut.executionResult.classBSuperseded,
    rollbackDeleted: rollbackRes.deletedCount,
    auditActionsCount: auditActions.length
  }));
}

runTests()
  .then(() => {
    try { store.closeDb && store.closeDb(); } catch (_) {}
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch (_) {}
  })
  .catch(err => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
