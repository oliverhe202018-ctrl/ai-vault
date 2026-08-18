// session-sync 去重 v2 + 互斥锁回归测试（S9-S14）
// 核心场景（2026-08-17 线上事故真实触发条件）：state.noteId 指向已被标题簇折叠的笔记、
// 但同路径存在未折叠幸存者 → 必须复用幸存者原地更新，不得新建、不得复活已折叠副本。
// 断言一律走 DB 直查（规则：调用成功≠生效，独立数据源验证）。
process.env.PORT = '0';
const fs = require('node:fs');
const path = require('node:path');
// [环境坑] 本机 Windows 上 fs.rmSync(recursive,force) 对旧测试目录存在静默失败（2026-08-19 实证：
// 上一轮残留 DB 使 S9-S14 连锁误判），改用每次运行唯一目录，断言正确性不依赖删除成功
const TEST_ROOT = path.join(__dirname, '..', `.tmp-sync-test-${process.pid}`);
process.env.AI_VAULT_DATA_DIR = TEST_ROOT;
const PROJECT_ROOT = path.join(__dirname, '..');
for (const e of fs.readdirSync(PROJECT_ROOT, { withFileTypes: true })) {
  if (e.isDirectory() && e.name.startsWith('.tmp-sync-test')) { try { fs.rmSync(path.join(PROJECT_ROOT, e.name), { recursive: true, force: true }); } catch {} }
}
fs.mkdirSync(TEST_ROOT, { recursive: true });
const store = require('../store');
store.saveData({ projects: [{ id: 'personal-vault', name: 'sync-dedup-test' }, { id: 'trae', name: 'trae' }] });
const server = require('../server');
const runSessionSync = server.runSessionSync;
let pass = 0, fail = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`); ok ? pass++ : fail++; };
if (typeof runSessionSync !== 'function') { console.log('FAIL runSessionSync 未导出'); process.exit(1); }
const db = () => store.getDb();
const noteCount = () => db().prepare('SELECT COUNT(*) c FROM notes').get().c;
const noteRow = id => db().prepare('SELECT id, content, merged_to FROM notes WHERE id=?').get(id);
const data = () => store.loadData();
const SESSION_FILE = path.join(store.DATA_DIR, 'session-inbox', 'trae', 'sess-test.jsonl');
fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });

(async () => {
  fs.writeFileSync(SESSION_FILE, 'line-1\n');
  let r = await runSessionSync(data(), {});
  check('S9 全新文件 → 新建 1 条', r.created.length === 1 && noteCount() === 1, `created=${r.created.length} notes=${noteCount()}`);

  r = await runSessionSync(data(), {});
  check('S10 hash 未变 → 跳过', r.created.length === 0 && r.updated.length === 0 && r.skipped === 1, `skipped=${r.skipped}`);

  fs.writeFileSync(SESSION_FILE, 'line-1\nline-2\n');
  r = await runSessionSync(data(), {});
  const liveId = db().prepare('SELECT id FROM notes LIMIT 1').get().id;
  check('S11 hash 变化 → 原地更新（行数不变）', r.created.length === 0 && r.updated.length === 1 && noteCount() === 1, `created=${r.created.length} updated=${r.updated.length} notes=${noteCount()}`);
  check('S11b 更新后含新内容与路径锚点', noteRow(liveId).content.includes('line-2') && noteRow(liveId).content.includes('> 来源：session-inbox/trae/sess-test.jsonl'));

  // S12 核心回归：state.noteId 指向已折叠笔记（victim），同路径存在更早批次的幸存者（survivor-N0）
  store.saveNote({ id: 'survivor-N0', title: '会话 · trae · 旧批次幸存者', kind: '研究', category: '会话归档', projectId: 'personal-vault', source: 'session-sync:trae', content: '# 会话：旧\n\n> 来源：session-inbox/trae/sess-test.jsonl\n\n## 原始会话\nline-0\n' });
  const d12 = data();
  d12.notes.find(n => n.id === liveId).mergedTo = 'survivor-N0';
  store.saveData(d12);
  fs.writeFileSync(SESSION_FILE, 'line-1\nline-2\nline-3\n');
  r = await runSessionSync(data(), {});
  const sv = noteRow('survivor-N0');
  const vt = noteRow(liveId);
  check('S12 noteId 指向已折叠笔记 → 复用幸存者原地更新', r.created.length === 0 && r.updated.length === 1 && noteCount() === 2, `created=${r.created.length} updated=${r.updated.length} notes=${noteCount()}`);
  check('S12b 幸存者吸收新内容', !!sv && sv.content.includes('line-3'), `has-line3=${!!sv && sv.content.includes('line-3')}`);
  check('S12c 已折叠笔记未被复活', !!vt && vt.merged_to === 'survivor-N0' && !vt.content.includes('line-3'), `merged_to=${vt && vt.merged_to}`);

  fs.writeFileSync(SESSION_FILE, 'line-1\nline-2\nline-3\nline-4\n');
  r = await runSessionSync(data(), {});
  check('S12d 状态重钉幸存者后走快速路径', r.created.length === 0 && r.updated.length === 1 && noteCount() === 2, `updated=${r.updated.length} notes=${noteCount()}`);

  // S13 noteId 指向已折叠且无任何幸存者 → 视同新建
  const d13 = data();
  d13.notes.find(n => n.id === 'survivor-N0').mergedTo = 'other-cluster';
  store.saveData(d13);
  fs.writeFileSync(SESSION_FILE, 'line-1\nline-5\n');
  r = await runSessionSync(data(), {});
  check('S13 无幸存者 → 视同新建', r.created.length === 1 && noteCount() === 3, `created=${r.created.length} notes=${noteCount()}`);

  // S14 互斥锁：第一轮进行中，第二轮被拒绝并留审计（8-16 17:35Z 双发竞态的防线）
  fs.writeFileSync(SESSION_FILE, 'line-1\nline-6\n');
  const first = runSessionSync(data(), {});
  const second = await runSessionSync(data(), {});
  check('S14 并发第二轮被互斥锁拒绝', second.blocked === true, `blocked=${second.blocked}`);
  const firstResult = await first;
  check('S14b 第一轮正常完成', !firstResult.blocked && firstResult.updated.length + firstResult.created.length === 1, `blocked=${firstResult.blocked} updated=${firstResult.updated.length} created=${firstResult.created.length}`);
  const blockedAudit = db().prepare("SELECT COUNT(*) c FROM audit_log WHERE action='session_sync_blocked'").get().c;
  check('S14c 拒绝留 session_sync_blocked 审计', blockedAudit >= 1, `count=${blockedAudit}`);

  console.log(`\nresult: ${pass} pass / ${fail} fail`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('TEST_ERROR', e && e.message); process.exit(1); });
