const path = require('node:path');
const fs = require('node:fs');
// [环境坑] rmSync 对旧测试目录静默失败（2026-08-19 实证残留 8-16 数据导致 S0 误判），改用 pid 唯一目录
const TEST_ROOT = path.join(__dirname, '..', `.tmp-savedata-test-${process.pid}`);
process.env.AI_VAULT_DATA_DIR = TEST_ROOT;
const PROJECT_ROOT = path.join(__dirname, '..');
for (const e of fs.readdirSync(PROJECT_ROOT, { withFileTypes: true })) {
  if (e.isDirectory() && e.name.startsWith('.tmp-savedata-test')) { try { fs.rmSync(path.join(PROJECT_ROOT, e.name), { recursive: true, force: true }); } catch {} }
}
fs.mkdirSync(TEST_ROOT, { recursive: true });
const store = require('../store');
let pass = 0, fail = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`); ok ? pass++ : fail++; };
const count = () => store.loadData().notes.length;

store.saveData({ projects: [{ id: 'personal-vault', name: 'p0-integrity-test' }] });
store.saveNote({ id: 'note-A', title: 'A', content: 'alpha', projectId: 'personal-vault' });
store.saveNote({ id: 'note-B', title: 'B', content: 'beta', projectId: 'personal-vault' });
check('S0 setup 2 notes', count() === 2, `count=${count()}`);

const stale = store.loadData();
stale.notes = stale.notes.filter(n => n.id !== 'note-B');
store.saveData(stale);
check('S1 过时快照 saveData 不再物理吞行（核心回归）', count() === 2, `count=${count()}`);

const fresh = store.loadData();
const noteC = { id: 'note-C', title: 'C', content: 'gamma', projectId: 'personal-vault' };
fresh.notes.push(noteC);
store.saveData(fresh);
check('S2 快照内新增行正常 UPSERT', count() === 3, `count=${count()}`);

store.getDb().prepare("INSERT INTO chunks (id,note_id,project_id,heading,text,hash,seq) VALUES ('chk-1','note-B','personal-vault','h','t','x',0)").run();
store.deleteNote('note-B');
check('S3 显式 deleteNote 生效', count() === 2, `count=${count()}`);
const chunkLeft = store.getDb().prepare('SELECT COUNT(*) c FROM chunks WHERE note_id=?').get('note-B').c;
check('S4 deleteNote 连带清理 chunks', chunkLeft === 0, `chunks=${chunkLeft}`);

store.saveNote({ id: 'note-A', title: 'A2', content: 'alpha-v2', projectId: 'personal-vault' });
const a2 = store.loadData().notes.find(n => n.id === 'note-A');
check('S5 UPSERT 更新不重复不丢', count() === 2 && a2.title === 'A2', `count=${count()} title=${a2?.title}`);

const db2 = store.getDb();
db2.prepare("INSERT INTO projects (id,name,created_at) VALUES ('proj-bypass','BypassProject','2026-08-17T00:00:00Z')").run();
const staleP = store.loadData();
store.saveData({ projects: staleP.projects.filter(p => p.id === 'personal-vault') });
const projAlive = db2.prepare("SELECT COUNT(*) c FROM projects WHERE id='proj-bypass'").get().c;
check('S6 过时快照不吞旁路新建项目行', projAlive === 1, `alive=${projAlive}`);

db2.prepare("INSERT OR IGNORE INTO categories (project_id,name) VALUES ('personal-vault','cat-bypass')").run();
store.saveData({ categories: ['cat-A'] });
const catAlive = db2.prepare("SELECT COUNT(*) c FROM categories WHERE name='cat-bypass'").get().c;
check('S7 过时快照不吞旁路新增分类', catAlive === 1, `alive=${catAlive}`);

const now = Date.now();
store.saveData({ rejectedLinks: [1, 2, 3].map(i => ({ from: `old-${i}`, to: `t-${i}`, at: new Date(now - 3000 + i).toISOString() })) });
const insR = db2.prepare("INSERT OR IGNORE INTO rejected_links (source_id,target_id,created_at) VALUES (?,?,?)");
for (let i = 0; i < 199; i++) insR.run(`byp-${i}`, `bt-${i}`, new Date(now + i).toISOString());
store.saveData({ rejectedLinks: [{ from: 'old-1', to: 't-1', at: new Date(now - 3000).toISOString() }] });
const rlTotal = db2.prepare('SELECT COUNT(*) c FROM rejected_links').get().c;
const rlBypLast = db2.prepare("SELECT COUNT(*) c FROM rejected_links WHERE source_id='byp-198'").get().c;
check('S8 rejected_links 不吞新行且 200 窗口修剪生效', rlTotal === 200 && rlBypLast === 1, `total=${rlTotal} bypLast=${rlBypLast}`);

console.log(`\nresult: ${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
