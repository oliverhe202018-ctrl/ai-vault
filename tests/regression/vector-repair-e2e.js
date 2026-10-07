// All writes are isolated; synthetic unit vectors never appear as real verification.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const mode = process.argv[2] || 'unit';
const testBase=process.env.AI_VAULT_TEST_ROOT || os.tmpdir();
fs.mkdirSync(testBase,{recursive:true});
const root = fs.mkdtempSync(path.join(testBase, 'ai-vault-vector-e2e-'));
const supplied = process.env.AI_VAULT_DB;
process.env.AI_VAULT_DB = mode === 'baseline' ? supplied : path.join(root, 'vault-test.db');
assert(process.env.AI_VAULT_DB && path.resolve(process.env.AI_VAULT_DB) !== path.resolve(__dirname, '../../vault.db'));
const isolatedPath=p=>[os.tmpdir(),root].some(base=>path.resolve(p).toLowerCase().startsWith((path.resolve(base)+path.sep).toLowerCase()));
assert(isolatedPath(process.env.AI_VAULT_DB),'Verification database must be inside the temporary directory');
process.env.AI_VAULT_DATA_DIR = root;
process.env.AI_VAULT_INSTANCE_ID_FILE = path.join(root, 'instance-id');
process.env.AI_VAULT_CACHE_DIR ||= path.join(root, 'cache');
assert(isolatedPath(process.env.AI_VAULT_CACHE_DIR),'Verification cache must be isolated in the temporary directory');
process.env.PORT = '0';
const store = require('../../store');
const embedder = require('../../embedder');
const repairer = require('../../vector-health');
const db = store.getDb();
function print(mark, data) { console.log(mark, JSON.stringify(data)); }
function seed(id, expired = false) {
  db.prepare('INSERT INTO projects(id,name,created_at) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING').run('vector-e2e','向量修复隔离回归',new Date().toISOString());
  const note = {id, projectId:'vector-e2e',title:'向量修复隔离回归',content:'## 备份与恢复\n\n向量索引修复之前需要备份，分批执行并验证检索命中。',validUntil:expired?'2000-01-01T00:00:00.000Z':null};
  store.saveNote(note);
  store.replaceChunks(id,[{id:`${id}:0`,heading:'备份与恢复',text:note.content,hash:crypto.createHash('sha256').update(note.content).digest('hex')}]);
  return note;
}
async function unit() {
  const originalLog=console.log;
  console.log=(...args)=>{if(String(args[0]).startsWith('[AI Vault] token:'))return;originalLog(...(args[0]==='[REAL_VECTOR_REPAIR]'?['[UNIT_VECTOR_REPAIR]',...args.slice(1)]:args));};
  const original = embedder.embed;
  const fixed = Array(512).fill(0); fixed[0]=1;
  let calls=0;
  embedder.embed=async()=>{calls++;return [fixed];};
  seed('a-reuse');seed('b-generate');seed('c-expired',true);seed('d-fail');
  store.saveChunkEmbedding('a-reuse:0',fixed);
  const beforeNotes=db.prepare('SELECT COUNT(*) n FROM notes').get().n;
  const dry=await repairer.repair();
  assert.strictEqual(dry.before.coverage.missing,3);
  assert.strictEqual(dry.before.coverage.reusable,1);
  const abort=new AbortController();
  const first=await repairer.repair({dryRun:false,batchSize:1,signal:abort.signal,onProgress:()=>abort.abort()});
  assert(first.interrupted);assert.strictEqual(first.processed,1);assert(fs.existsSync(first.backupPath));assert.strictEqual(calls,0);
  const resumed=await repairer.repair({dryRun:false,batchSize:1,maxBatches:1});
  assert.strictEqual(resumed.processed,1);assert.strictEqual(calls,1);
  embedder.embed=async()=>{throw new Error('isolated upstream failure');};
  await assert.rejects(repairer.repair({dryRun:false}),/isolated upstream failure/);
  assert(repairer.health().failures.some(x=>String(x.error).includes('isolated upstream failure')));
  embedder.embed=async()=>[fixed];
  await repairer.repair({dryRun:false});
  assert.strictEqual(repairer.health().coverage.missing,0);
  assert.strictEqual(db.prepare('SELECT embedding FROM chunks WHERE id=?').get('c-expired:0').embedding,null);
  assert(!store.searchVecKnn(fixed,10,'vector-e2e').some(x=>x.docId==='c-expired'));
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM notes').get().n,beforeNotes);
  assert.throws(()=>store.saveNote({id:'',title:'empty ID'}),/required/);
  assert.throws(()=>db.prepare('UPDATE audit_log SET action=?').run('illegal'),/append|UPDATE|immutable/i);
  // Production background edit path must invalidate old vectors even when IDs are unchanged.
  const {rebuildVectorsAndAutoLinks,server}=require('../../server');
  const edited=seed('e-edit');
  await rebuildVectorsAndAutoLinks(store.loadData());
  const oldSnapshot=store.loadData();
  const next=Array(512).fill(0);next[1]=1;
  embedder.embed=async()=>[next];
  store.saveNote({...edited,title:'edited',content:'编辑后的新内容，需要重新嵌入。'});
  await rebuildVectorsAndAutoLinks(store.loadData());
  const changedChunk=db.prepare('SELECT id,text,embedding FROM chunks WHERE note_id=?').get(edited.id);
  assert.strictEqual(changedChunk.id,edited.id+':0');
  assert.strictEqual(changedChunk.text,'编辑后的新内容，需要重新嵌入。');
  assert.strictEqual(store.searchVecKnn(next,1,'vector-e2e')[0].docId,edited.id);
  assert.strictEqual(store.searchVecKnn(next,1,'vector-e2e')[0].distance,0);
  const beforeStaleCalls=db.prepare('SELECT embedding FROM chunks WHERE id=?').get(changedChunk.id).embedding;
  embedder.embed=async()=>{throw new Error('stale snapshot must not reembed');};
  await rebuildVectorsAndAutoLinks(oldSnapshot);
  assert.strictEqual(db.prepare('SELECT text FROM chunks WHERE id=?').get(changedChunk.id).text,changedChunk.text);
  assert(db.prepare('SELECT embedding FROM chunks WHERE id=?').get(changedChunk.id).embedding.equals(beforeStaleCalls));
  assert.strictEqual(store.getNote(edited.id).content,changedChunk.text);
  // One lock spans chunk writes and inference; concurrent callers cannot mutate first.
  seed('g-lock-pending');
  let release;
  const locked=repairer.exclusive(()=>new Promise(resolve=>{release=resolve;}));
  await assert.rejects(repairer.exclusive(async()=>{}),/向量修复正在执行/);
  await assert.rejects(repairer.repair({dryRun:false}),/向量修复正在执行/);
  await assert.rejects(rebuildVectorsAndAutoLinks(store.loadData()),/向量修复正在执行/);
  release();await locked;assert.strictEqual(repairer.health().repair.running,false);
  embedder.embed=async()=>[next];await repairer.repair({dryRun:false});
  // Expiry during inference is checked under the write transaction.
  const midExpiry=seed('f-expire-during-inference');
  embedder.embed=async()=>{store.saveNote({...midExpiry,validUntil:'2000-01-01T00:00:00.000Z'});return [next];};
  const expiredResult=await repairer.repair({dryRun:false});
  assert.strictEqual(expiredResult.processed,0);
  assert.strictEqual(db.prepare('SELECT embedding FROM chunks WHERE note_id=?').get(midExpiry.id).embedding,null);
  assert(store.getNote(midExpiry.id));
  assert.strictEqual(expiredResult.after.repair.running,false);
  server.close();
  embedder.embed=original;
  console.log=originalLog;
  print('[UNIT_VECTOR_REPAIR_PASS]',{checks:['reuse_blob','generate_missing_blob','expiry_preserved','failure_recorded','interrupt_resume','notes_not_deleted','empty_id_guard','audit_append_only','edit_same_chunk_id_invalidates_vec','stale_snapshot_preserves_current','whole_task_exclusive_lock','expiry_during_inference','completed_running_false']});
}
async function real() {
  // Production startup prints its temporary bootstrap token; never send tokens to verification logs.
  const originalLog=console.log;
  console.log=(...args)=>{if(String(args[0]).startsWith('[AI Vault] token:'))return;originalLog(...args);};
  const {chunkNote}=require('../../server');
  assert.strictEqual(typeof chunkNote,'function');
  const note=seed('real-vector-e2e');
  const chunks=chunkNote(note).map(c=>({...c,hash:crypto.createHash('sha256').update(c.text).digest('hex')}));
  store.replaceChunks(note.id,chunks);
  const dry=await repairer.repair();print('[REAL_VECTOR_DRY_RUN]',dry);
  const result=await repairer.repair({dryRun:false,batchSize:2});
  const text=chunks[0].heading+'\n'+chunks[0].text;
  const [vec]=await embedder.embed([text]);
  assert(vec && vec.length===512);
  const hits=store.searchVecKnn(vec,5,note.projectId).map(h=>({...h,title:store.getNote(h.docId).title}));
  assert(hits.some(h=>h.docId===note.id));assert.strictEqual(result.after.coverage.missing,0);
  print('[REAL_ALGO_CALL]',{path:'store.searchVecKnn',model:embedder.getStatus(),query:text,hits,coverage:result.after.coverage,backupPath:result.backupPath,generated:result.generated});
}
async function baseline() {
  const output=process.env.VECTOR_VERIFY_OUTPUT;
  assert(output);fs.mkdirSync(output,{recursive:true});
  const now=new Date().toISOString();
  const missing=db.prepare(`SELECT c.id,c.note_id,c.project_id,n.title,c.heading,c.text,length(c.embedding) embeddingBytes FROM chunks c JOIN notes n ON n.id=c.note_id LEFT JOIN chunk_embeddings_rowids v ON v.id=c.id WHERE trim(COALESCE(n.id,''))<>'' AND (n.valid_until IS NULL OR n.valid_until>?) AND v.id IS NULL ORDER BY c.id`).all(now);
  fs.writeFileSync(path.join(output,'dry-run-missing.json'),JSON.stringify(missing.map(({text,...r})=>r),null,2));
  print('[REAL_VECTOR_DRY_RUN]',await repairer.repair());
  const samples=missing.slice(0,3);
  const queries=[];
  for(const sample of samples){const query=sample.heading+'\n'+sample.text;const [vec]=await embedder.embed([query]);assert(vec?.length===512);queries.push({sample,query,vec});}
  function benchmark(stage) {
    for(const {sample,query,vec} of queries){const started=performance.now();const hits=store.searchVecKnn(vec,5,sample.project_id).map(h=>({...h,title:store.getNote(h.docId).title}));print('[REAL_ALGO_CALL]',{stage,path:'store.searchVecKnn',query,expectedChunkId:sample.id,expectedTitle:sample.title,project_id:sample.project_id,hits,durationMs:performance.now()-started});}
  }
  benchmark('before');
  const countNotes=db.prepare('SELECT COUNT(*) n FROM notes').get().n;
  const result=await repairer.repair({dryRun:false,batchSize:32});
  assert.strictEqual(result.after.coverage.expected,result.after.coverage.actual);
  assert.strictEqual(countNotes,db.prepare('SELECT COUNT(*) n FROM notes').get().n);
  fs.writeFileSync(path.join(output,'repair-result.json'),JSON.stringify(result,null,2));
  benchmark('after');print('[REAL_VECTOR_REPAIR_COMPLETE]',result);
}
(mode==='unit'?unit():mode==='real'?real():mode==='baseline'?baseline():Promise.reject(new Error('Unknown mode')))
  .then(()=>{db.close();process.exit(0);}).catch(e=>{console.error(e.stack);process.exit(1);});
