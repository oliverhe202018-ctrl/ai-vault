process.env.AI_VAULT_DATA_DIR = require('node:path').join(__dirname, '..', '.tmp-savedata-test');
require('node:fs').rmSync(process.env.AI_VAULT_DATA_DIR, { recursive: true, force: true });
require('node:fs').mkdirSync(process.env.AI_VAULT_DATA_DIR, { recursive: true });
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

console.log(`\nresult: ${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
