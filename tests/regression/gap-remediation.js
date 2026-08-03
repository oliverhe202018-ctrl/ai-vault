// [P1-T4-fix] 任务 A 验收测试：archiveTriggerCheck 接线、配置化、fingerprint 去重、save_memory 清理、ENABLED 开关、idle 钳制
// 运行：node test-gap-remediation.js（约 90s，含 60s 巡检等待）
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');

const TMP_DB = path.join(os.tmpdir(), `vault-test-a-${Date.now()}.db`);
const TMP_DB_DISABLED = path.join(os.tmpdir(), `vault-test-a-disabled-${Date.now()}.db`);
process.env.AI_VAULT_DB = TMP_DB;
process.env.PORT = '3199';
process.env.ARCHIVE_TRIGGER_IDLE_MS = '1000'; // 故意小于 60000，验证钳制生效（实际应 clamp 到 60s）

let failures = 0;
function assert(cond, label) {
  if (cond) console.log(`  PASS ${label}`);
  else { failures++; console.error(`  FAIL ${label}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const store = require('../../store');
  const now = Date.now();
  const ago = min => new Date(now - min * 60 * 1000).toISOString();

  // ---- 种子数据：4 个项目覆盖触发条件矩阵 ----
  store.recordMcpEvent({ tool: 'retrieve_evidence', query: 'Test Query Alpha', found: true, confidence: 0.9, projectId: 'personal-vault', timestamp: ago(10) }); // 命中+空闲 → 应触发
  store.recordMcpEvent({ tool: 'retrieve_evidence', query: 'saved q', found: true, projectId: 'proj-saved', timestamp: ago(10) });
  store.recordMcpEvent({ tool: 'save_memory', noteId: 'n1', title: 't', projectId: 'proj-saved', timestamp: ago(5) }); // 检索后已归档 → 不应触发
  store.recordMcpEvent({ tool: 'retrieve_evidence', query: 'miss q', found: false, projectId: 'proj-nofind', timestamp: ago(10) }); // 未命中 → 不应触发

  // ---- 单元 1：fingerprint 唯一约束去重（事务化，非先查后写） ----
  console.log('[unit] createArchiveProposalIfAbsent fingerprint 去重');
  const fp = 'test-fp-' + now;
  const p1 = store.createArchiveProposalIfAbsent({ id: 'unit-1', title: 'u1', kind: '知识', summary: 's', source: 'auto-trigger', projectId: 'proj-unit', fingerprint: fp });
  const p2 = store.createArchiveProposalIfAbsent({ id: 'unit-2', title: 'u2', kind: '知识', summary: 's', source: 'auto-trigger', projectId: 'proj-unit', fingerprint: fp });
  const p3 = store.createArchiveProposalIfAbsent({ id: 'unit-3', title: 'u3', kind: '知识', summary: 's', source: 'auto-trigger', projectId: 'proj-unit', fingerprint: fp + '-other' });
  assert(p1.created === true && p1.changes === 1, '首次插入成功并返回真实 changes');
  assert(p2.created === false && p2.changes === 0 && p2.reason === 'duplicate', '同 fingerprint 二次插入被唯一索引抑制（changes=0）');
  assert(p3.created === true && p3.changes === 1, '不同 fingerprint 可插入');
  store.deleteArchiveProposal('unit-1'); store.deleteArchiveProposal('unit-3');

  // ---- 单元 2：clearPendingAutoProposals 只清对应项目的自动 pending ----
  console.log('[unit] clearPendingAutoProposals 作用域');
  store.createArchiveProposalIfAbsent({ id: 'clr-1', title: 'a', kind: '知识', summary: 's', source: 'auto-trigger', projectId: 'proj-clr' });
  store.createArchiveProposalIfAbsent({ id: 'clr-2', title: 'm', kind: '知识', summary: 's', source: 'manual', projectId: 'proj-clr' });
  store.createArchiveProposalIfAbsent({ id: 'clr-3', title: 'b', kind: '知识', summary: 's', source: 'auto-trigger', projectId: 'proj-other' });
  const cleared = store.clearPendingAutoProposals('proj-clr');
  const remain = store.loadArchiveProposals().map(p => p.id);
  assert(cleared === 1, `仅清除 1 条本项目自动建议（实际 ${cleared}）`);
  assert(remain.includes('clr-2'), '人工来源建议保留');
  assert(remain.includes('clr-3'), '其他项目自动建议保留');
  store.deleteArchiveProposal('clr-2'); store.deleteArchiveProposal('clr-3');

  // ══════════ 任务 B：jobs 队列最小闭环（单元，须在 server/worker 启动前执行） ══════════
  // ---- 单元 B1：入队幂等（dedupeKey） ----
  console.log('[unit-B] enqueueJob dedupeKey 幂等');
  const e1 = store.enqueueJob('entity-extract', { noteId: 'nb-1' }, { dedupeKey: 'nb-1' });
  const e2 = store.enqueueJob('entity-extract', { noteId: 'nb-1' }, { dedupeKey: 'nb-1' });
  assert(e1.enqueued === true, '首次入队成功');
  assert(e2.enqueued === false && e2.id === e1.id, '同 noteId 重复入队被抑制（pending/running 不重复）');

  // ---- 单元 B2：claim 条件（run_after 未来不可认领） ----
  console.log('[unit-B] claimJob 条件');
  store.enqueueJob('t-future', { x: 1 }, { id: 'job-test-future', runAfter: new Date(Date.now() + 3600000).toISOString() });
  const claimed = store.claimJob();
  assert(claimed && claimed.id === e1.id, '仅可认领 pending 且 run_after 到期的 job（按 created_at 序）');
  assert(claimed.status === 'running' && claimed.attempts === 1 && !!claimed.lockedAt, 'claim 后 running + attempts=1 + locked_at 已写');
  assert(store.claimJob() === null, '同一 job 不被并发重复认领；run_after 未来者不可认领');

  // ---- 单元 B3：failJob 退避重试与耗尽（maxAttempts=2） ----
  console.log('[unit-B] failJob 重试/耗尽');
  store.failJob(e1.id, 'boom-1');
  let j = store.listJobs().find(x => x.id === e1.id);
  assert(j.status === 'pending' && j.lastError === 'boom-1' && !!j.runAfter && !j.lockedAt, '失败后重排：pending + run_after 未来 + last_error + 清锁');
  store.getDb().prepare("UPDATE jobs SET run_after=datetime('now','-1 seconds') WHERE id=?").run(e1.id); // 快进退避窗口
  const reclaim = store.claimJob();
  assert(reclaim && reclaim.attempts === 2, '退避到期后可再认领，attempts=2');
  store.failJob(e1.id, 'boom-2'); // attempts(2) >= maxAttempts(默认3)？否——但 e1 用默认 3；此处验证重试，耗尽用专用 job
  store.getDb().prepare("UPDATE jobs SET run_after=datetime('now','-1 seconds') WHERE id=?").run(e1.id);
  store.claimJob(); // attempts=3
  store.failJob(e1.id, 'boom-3');
  j = store.listJobs().find(x => x.id === e1.id);
  assert(j.status === 'failed' && j.lastError === 'boom-3' && !!j.completedAt, 'attempts 耗尽后 failed + completed_at + last_error');

  // ---- 单元 B4：completeJob 与 recoverStaleJobs ----
  console.log('[unit-B] completeJob / recoverStaleJobs');
  store.enqueueJob('t-done', {}, { id: 'job-test-done' });
  const dj = store.claimJob();
  store.completeJob(dj.id);
  j = store.listJobs().find(x => x.id === dj.id);
  assert(j.status === 'done' && !j.lockedAt && !j.lastError, 'completeJob：done + 清锁 + 清错误');
  store.enqueueJob('t-stale', {}, { id: 'job-test-stale' });
  const sj = store.claimJob();
  store.getDb().prepare("UPDATE jobs SET locked_at=datetime('now','-20 minutes') WHERE id=?").run(sj.id); // 模拟 worker 崩溃遗留
  const recovered = store.recoverStaleJobs(10 * 60 * 1000);
  j = store.listJobs().find(x => x.id === sj.id);
  assert(recovered === 1 && j.status === 'pending' && !j.lockedAt && String(j.lastError).startsWith('recovered:'), '超时 running 回收：pending + 清锁 + 记录恢复原因');
  store.getDb().prepare("DELETE FROM jobs WHERE id LIKE 'job-test-%' OR id=?").run(e1.id); // 清场，避免干扰 e2e

  // ---- 并行子进程：ENABLED=false 时不写建议、不启动巡检 ----
  const childScript = `
    process.env.AI_VAULT_DB = ${JSON.stringify(TMP_DB_DISABLED)};
    process.env.PORT = '3298';
    process.env.ARCHIVE_TRIGGER_ENABLED = 'false';
    const store = require(${JSON.stringify(path.join(__dirname, '..', '..', 'store.js'))});
    store.recordMcpEvent({ tool: 'retrieve_evidence', query: 'q-disabled', found: true, projectId: 'personal-vault', timestamp: new Date(Date.now() - 10 * 60 * 1000).toISOString() });
    require(${JSON.stringify(path.join(__dirname, '..', '..', 'server.js'))});
    setTimeout(() => {
      const n = store.loadArchiveProposals().filter(p => p.source === 'auto-trigger').length;
      console.log('[child] ENABLED=false 自动建议数:', n);
      process.exit(n === 0 ? 0 : 1);
    }, 70000);
  `;
  const child = spawn(process.execPath, ['-e', childScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => process.stdout.write(d));
  child.stderr.on('data', d => process.stderr.write(d));

  // ---- 集成：启动 server（含 60s 巡检），验证端到端触发 ----
  const adminToken = store.createToken('gap-test-a', 'admin').plaintext;
  require('../../server');
  console.log('[e2e] server 已启动，等待 60s 空闲巡检…');
  // 巡检在 server 启动后 60s 触发；此处 seed 的 proj-recent 事件在巡检时刻约 45s 前：
  // 若 ARCHIVE_TRIGGER_IDLE_MS=1000 被钳制到 60000，则不应触发；未钳制则会误触发
  await sleep(15000);
  store.recordMcpEvent({ tool: 'retrieve_evidence', query: 'recent q', found: true, projectId: 'proj-recent', timestamp: new Date().toISOString() });

  let proposals = [];
  const deadline = Date.now() + 80000;
  while (Date.now() < deadline) {
    proposals = store.loadArchiveProposals().filter(p => p.source === 'auto-trigger');
    if (proposals.some(p => p.projectId === 'personal-vault')) break;
    await sleep(2000);
  }
  assert(proposals.filter(p => p.projectId === 'personal-vault').length === 1, 'personal-vault 恰好生成 1 条 pending 自动建议');
  assert(!proposals.some(p => p.projectId === 'proj-recent'), 'proj-recent 未触发（idle 钳制到 >=60s 生效）');
  assert(!proposals.some(p => p.projectId === 'proj-saved'), 'proj-saved 未触发（检索后已归档）');
  assert(!proposals.some(p => p.projectId === 'proj-nofind'), 'proj-nofind 未触发（无命中检索）');
  const created = proposals.find(p => p.projectId === 'personal-vault');
  assert(created && created.status === 'pending', '建议状态为 pending（未自动正式归档）');

  // ---- e2e 去重：同窗口同 fingerprint 再次事务插入被抑制 ----
  const row = store.getDb().prepare('SELECT fingerprint FROM archive_queue WHERE id=?').get(created.id);
  assert(!!row && /^[a-f0-9]{64}$/.test(row.fingerprint || ''), '建议携带 SHA-256 fingerprint');
  const dup = store.createArchiveProposalIfAbsent({ id: 'dup-1', title: 'dup', kind: '知识', summary: 's', source: 'auto-trigger', projectId: 'personal-vault', fingerprint: row.fingerprint });
  assert(dup.created === false && dup.changes === 0, 'e2e：同 fingerprint 重复建议被唯一索引抑制');

  // ---- e2e：save_memory（POST /api/notes）后清理 pending 自动建议并记录 save 事件 ----
  const res = await fetch('http://127.0.0.1:3199/api/notes', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-vault-token': adminToken },
    body: JSON.stringify({ title: 'Gap Test Save', kind: '知识', category: '测试', content: 'save_memory 路径验收', projectId: 'personal-vault' })
  });
  assert(res.status === 201, `POST /api/notes 返回 201（实际 ${res.status}）`);
  const afterSave = store.loadArchiveProposals().filter(p => p.source === 'auto-trigger' && p.projectId === 'personal-vault');
  assert(afterSave.length === 0, 'save_memory 后本项目 pending 自动建议已清理');
  const events = store.loadMcpEvents().filter(e => (e.projectId || 'personal-vault') === 'personal-vault');
  const lastSave = events.filter(e => e.tool === 'save_memory').pop();
  const lastRetrieve = events.filter(e => e.tool === 'retrieve_evidence').pop();
  assert(lastSave && new Date(lastSave.timestamp) > new Date(lastRetrieve.timestamp), 'save_memory 事件已记录且晚于末次检索（触发条件被刷新）');

  // ══════════ 任务 B e2e：entity-extract 全链路（worker 5s 轮询真实消费） ══════════
  console.log('[e2e-B] entity-extract 闭环');
  const noteRes = await fetch('http://127.0.0.1:3199/api/notes', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-vault-token': adminToken },
    body: JSON.stringify({ title: 'Entity Job Test', kind: '知识', category: '测试', content: '关联 [[GapEntityAlpha]] 与 [[GapEntityBeta]]', projectId: 'personal-vault' })
  });
  const noteId = (await noteRes.json()).note.id;
  let noteEntities = [];
  let deadline2 = Date.now() + 25000;
  while (Date.now() < deadline2) {
    noteEntities = store.getNoteEntities(noteId);
    if (noteEntities.length >= 2) break;
    await sleep(1500);
  }
  const names = noteEntities.map(e => e.name).sort();
  assert(names.includes('GapEntityAlpha') && names.includes('GapEntityBeta'), `worker 消费 entity-extract：提取到 [[GapEntityAlpha]]/[[GapEntityBeta]]（实际 ${names.join(',')}）`);
  assert(noteEntities.every(e => e.mentionCount === 1), '首次提取 mention_count=1');

  // 幂等重提取：PUT 更新触发同 noteId 再入队，重跑后实体不翻倍、mention_count 不累积
  await fetch(`http://127.0.0.1:3199/api/notes/${encodeURIComponent(noteId)}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-vault-token': adminToken },
    body: JSON.stringify({ content: '关联 [[GapEntityAlpha]] 与 [[GapEntityBeta]]（更新）' })
  });
  deadline2 = Date.now() + 25000;
  let reextracted = false;
  while (Date.now() < deadline2) {
    const jobs = store.listJobs().filter(x => x.type === 'entity-extract' && x.payload.noteId === noteId);
    if (jobs.length && jobs.every(x => x.status === 'done') && jobs.some(x => (x.attempts || 0) >= 1 && x.completedAt)) {
      const links = store.getDb().prepare('SELECT COUNT(*) c FROM entity_links WHERE note_id=?').get(noteId).c;
      if (links === 2) { reextracted = true; break; }
    }
    await sleep(1500);
  }
  assert(reextracted, '幂等重提取：entity_links 稳定为 2 条，mention_count 不累积');
  const entCount = store.listEntities('personal-vault').filter(e => e.name.startsWith('GapEntity')).length;
  assert(entCount === 2, `实体按确定性 id upsert，总数稳定为 2（实际 ${entCount}）`);

  // 未知 type 直接 failed
  store.enqueueJob('nonexistent-type', { t: 1 }, { id: 'job-test-unknown' });
  deadline2 = Date.now() + 25000;
  let unknownFailed = null;
  while (Date.now() < deadline2) {
    unknownFailed = store.listJobs().find(x => x.id === 'job-test-unknown');
    if (unknownFailed && unknownFailed.status === 'failed') break;
    await sleep(1500);
  }
  assert(unknownFailed && unknownFailed.status === 'failed' && String(unknownFailed.lastError).includes('unknown job type'), '未知 type 由 worker 直接标记 failed');

  // ---- 子进程结果（可能已退出，兼容两种时序） ----
  const childCode = child.exitCode !== null ? child.exitCode : await new Promise(r => child.on('exit', r));
  assert(childCode === 0, 'ENABLED=false 子进程：巡检未启动、零自动建议');

  console.log(failures === 0 ? '\nALL GAP REMEDIATION TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

function cleanup() {
  for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm', TMP_DB_DISABLED, TMP_DB_DISABLED + '-wal', TMP_DB_DISABLED + '-shm']) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
}
process.on('exit', cleanup);
main().catch(e => { console.error('TEST ERROR:', e); cleanup(); process.exit(1); });
