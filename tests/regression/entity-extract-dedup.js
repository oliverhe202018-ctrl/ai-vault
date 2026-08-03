// [专项测试] entity-extract dedupeKey 漏更新验证
// 场景：同一 noteId 多次编辑保存，dedupeKey 导致入队跳过时，handler 是否仍处理最新内容
// 验证点：handler 通过 store.getNote(noteId) 读最新内容，而非 payload 快照
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_DB = path.join(os.tmpdir(), `vault-test-dedup-${Date.now()}.db`);
process.env.AI_VAULT_DB = TMP_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');

let failures = 0;
function assert(cond, label) {
  if (cond) console.log(`  PASS ${label}`);
  else { failures++; console.error(`  FAIL ${label}`); }
}

// 复制 server.js 中 entity-extract handler 的核心逻辑（不启动 server/worker）
function entityExtractHandler(payload) {
  const noteId = String(payload?.noteId || '');
  if (!noteId) throw new Error('entity-extract: missing noteId');
  const note = store.getNote(noteId);
  if (!note) return { entities: 0 };
  const names = [...new Set([...String(note.content || '').matchAll(/\[\[([^\[\]]+)\]\]/g)]
    .map(m => m[1].trim()).filter(n => n && n.length <= 80))];
  const conn = store.getDb();
  const tx = conn.transaction(() => {
    store.deleteEntityLinksForNote(noteId);
    for (const name of names) {
      const id = 'ent-' + crypto.createHash('sha256').update(`${note.projectId || 'personal-vault'}|${name.toLowerCase()}`).digest('hex').slice(0, 20);
      store.saveEntity({ id, name, type: 'concept', projectId: note.projectId || 'personal-vault' });
      store.saveEntityLink(id, noteId, 1);
    }
  });
  tx();
  return { entities: names.length };
}

async function main() {
  console.log('--- entity-extract dedupeKey 漏更新专项测试 ---');

  // 种子：创建笔记，内容含 [[Alpha]]
  store.saveData({
    projects: [{ id: 'personal-vault', name: 'Dedup Test' }],
    categories: ['test'],
    notes: [{
      id: 'note-dedup-1', title: 'DedupTest', kind: '知识', category: 'test',
      tags: ['test'], projectId: 'personal-vault',
      content: '# DedupTest\n提到 [[Alpha]] 实体',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    }]
  });

  // ── 场景 1：job pending 时笔记被编辑，二次入队被跳过 ──
  console.log('\n场景 1：pending 期间编辑 → enqueueJob 跳过 → handler 读最新内容');
  const r1 = store.enqueueJob('entity-extract', { noteId: 'note-dedup-1' }, { dedupeKey: 'note-dedup-1' });
  assert(r1.enqueued === true, '首次入队成功 (enqueued=true)');

  // 模拟笔记编辑：内容从 [[Alpha]] 改为 [[Beta]]
  const data1 = store.loadData();
  const note1 = data1.notes.find(n => n.id === 'note-dedup-1');
  note1.content = '# DedupTest\n内容已改为 [[Beta]] 实体';
  note1.updatedAt = new Date().toISOString();
  store.saveData(data1);

  // 二次入队：dedupeKey 相同 + job 仍 pending → 应被跳过
  const r2 = store.enqueueJob('entity-extract', { noteId: 'note-dedup-1' }, { dedupeKey: 'note-dedup-1' });
  assert(r2.enqueued === false, 'pending 期间二次入队被跳过 (enqueued=false)');

  // worker claim 并执行 handler
  const job1 = store.claimJob();
  assert(job1 && job1.id === r1.id, 'claim 到的是首次入队的 job');
  const result1 = entityExtractHandler(job1.payload);
  store.completeJob(job1.id);

  // 验证实体是 Beta（最新内容），不是 Alpha（旧内容）
  const entities1 = store.getNoteEntities('note-dedup-1');
  const names1 = entities1.map(e => e.name);
  assert(names1.includes('Beta') && !names1.includes('Alpha'),
    `handler 处理最新内容: entities=[${names1.join(',')}] (期望 Beta, 不含 Alpha)`);
  assert(result1.entities === 1, `handler 返回 entities=1 (实际=${result1.entities})`);

  // ── 场景 2：job done 后编辑，应成功重新入队 ──
  console.log('\n场景 2：job done 后编辑 → enqueueJob 成功 → handler 处理最新内容');
  // 再次编辑：[[Beta]] → [[Gamma]] + [[Delta]]
  const data2 = store.loadData();
  const note2 = data2.notes.find(n => n.id === 'note-dedup-1');
  note2.content = '# DedupTest\n最终内容 [[Gamma]] 和 [[Delta]]';
  note2.updatedAt = new Date().toISOString();
  store.saveData(data2);

  const r3 = store.enqueueJob('entity-extract', { noteId: 'note-dedup-1' }, { dedupeKey: 'note-dedup-1' });
  assert(r3.enqueued === true, 'done 后重新入队成功 (enqueued=true)');

  const job2 = store.claimJob();
  entityExtractHandler(job2.payload);
  store.completeJob(job2.id);

  const entities2 = store.getNoteEntities('note-dedup-1');
  const names2 = entities2.map(e => e.name).sort();
  assert(names2.length === 2 && names2.includes('Delta') && names2.includes('Gamma'),
    `handler 处理最新内容: entities=[${names2.join(',')}] (期望 Delta,Gamma)`);
  // Alpha/Beta 的实体行可能仍在 entities 表（其他笔记引用），但 entity_links 应已清除
  const links2 = store.getNoteEntities('note-dedup-1');
  assert(!links2.some(e => e.name === 'Alpha') && !links2.some(e => e.name === 'Beta'),
    '旧实体关联已清除 (entity_links 不含 Alpha/Beta)');

  // ── 场景 3：job running 时编辑，入队跳过，handler 仍读最新内容 ──
  console.log('\n场景 3：running 期间编辑 → enqueueJob 跳过 → handler 读最新内容');
  const r4 = store.enqueueJob('entity-extract', { noteId: 'note-dedup-1' }, { dedupeKey: 'note-dedup-1' });
  assert(r4.enqueued === true, '入队成功');

  // 手动 claim → 模拟 running 状态
  const job3 = store.claimJob();
  assert(job3.status === 'running', 'claim 后 status=running');

  // running 期间编辑内容
  const data3 = store.loadData();
  const note3 = data3.notes.find(n => n.id === 'note-dedup-1');
  note3.content = '# DedupTest\nrunning 期间改为 [[Epsilon]]';
  note3.updatedAt = new Date().toISOString();
  store.saveData(data3);

  // running 期间二次入队 → 跳过
  const r5 = store.enqueueJob('entity-extract', { noteId: 'note-dedup-1' }, { dedupeKey: 'note-dedup-1' });
  assert(r5.enqueued === false, 'running 期间二次入队被跳过 (enqueued=false)');

  // handler 执行（此时 getNote 读到 Epsilon）
  entityExtractHandler(job3.payload);
  store.completeJob(job3.id);

  const entities3 = store.getNoteEntities('note-dedup-1');
  const names3 = entities3.map(e => e.name);
  assert(names3.includes('Epsilon') && !names3.includes('Gamma') && !names3.includes('Delta'),
    `handler 处理 running 期间最新内容: entities=[${names3.join(',')}] (期望 Epsilon)`);

  // ── 场景 4：连续多次编辑（pending 跳过多次），最终一次 job 覆盖全部 ──
  console.log('\n场景 4：连续 3 次编辑（每次入队跳过）→ 最终 handler 处理最后一次内容');
  const r6 = store.enqueueJob('entity-extract', { noteId: 'note-dedup-1' }, { dedupeKey: 'note-dedup-1' });
  assert(r6.enqueued === true, '首次入队成功');

  for (let i = 0; i < 3; i++) {
    const d = store.loadData();
    const n = d.notes.find(x => x.id === 'note-dedup-1');
    n.content = `# DedupTest\n第${i + 1}次编辑 [[Entity${i + 1}]]`;
    n.updatedAt = new Date().toISOString();
    store.saveData(d);
    const r = store.enqueueJob('entity-extract', { noteId: 'note-dedup-1' }, { dedupeKey: 'note-dedup-1' });
    assert(r.enqueued === false, `第${i + 1}次编辑入队被跳过 (enqueued=false)`);
  }

  const job4 = store.claimJob();
  entityExtractHandler(job4.payload);
  store.completeJob(job4.id);

  const entities4 = store.getNoteEntities('note-dedup-1');
  const names4 = entities4.map(e => e.name);
  assert(names4.includes('Entity3') && names4.length === 1,
    `连续编辑后 handler 处理最后一次内容: entities=[${names4.join(',')}] (期望仅 Entity3)`);

  // ── 清理 ──
  for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }

  console.log(failures === 0 ? '\nALL DEDUP TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
