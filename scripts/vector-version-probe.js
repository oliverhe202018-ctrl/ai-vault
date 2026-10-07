// Isolated historical differential probe. Fetch rejection is an explicitly
// injected network boundary failure; its output is never a real embedding run.
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const os = require('os');
const root = path.resolve(__dirname, '..');
if (process.argv[2] === '--child') {
  (async () => {
    const dir = process.argv[3];
    process.env.AI_VAULT_DB = path.join(dir, 'probe.db');
    process.env.AI_VAULT_DATA_DIR = dir;
    process.env.AI_VAULT_CACHE_DIR = path.join(dir, 'empty-cache');
    const real = process.env.VECTOR_PROBE_REAL === '1';
    if(real) fs.cpSync(path.join(root,'.cache','transformers'),process.env.AI_VAULT_CACHE_DIR,{recursive:true});
    process.env.AI_VAULT_INSTANCE_ID_FILE = path.join(dir, '.instance');
    process.env.AI_VAULT_REMOTE_HOSTS_FILE = path.join(dir, 'hosts.json');
    // Dependency reuse is intentional: compares application commits, not ABI builds.
    require('module').Module._initPaths();
    if(!fs.existsSync(path.join(dir,'vector-store.js'))) { console.log('[VERSION_FEATURE_ABSENT]',JSON.stringify({vectorStore:false,store:fs.existsSync(path.join(dir,'store.js')),routePresent:fs.readFileSync(path.join(dir,'server.js'),'utf8').includes('/api/index/rebuild-vectors')}));return; }
    if(!real) global.fetch = async () => { throw new Error('PROBE_INJECTED_NETWORK_UNAVAILABLE'); };
    const store = require(path.join(dir, 'store.js'));
    const vectors = require(path.join(dir, 'vector-store.js'));
    const embedding = require(path.join(dir, 'embedder.js'));
    const id = 'probe-vector-version-note';
    store.getDb().prepare("INSERT INTO projects(id,name,created_at) VALUES (?,?,?)").run('ai-vault','版本差分隔离项目',new Date().toISOString());
    store.saveNote({ id, projectId: 'ai-vault', title: '版本差分隔离样本', content: '向量索引创建诊断', kind: '知识', tags: [] });
    store.replaceChunks(id, [{ id: id + '#0', heading: '正文', text: '向量索引创建诊断', hash: 'probe-hash' }]);
    let result;
    try { result = await vectors.buildIncremental([{ chunkId: id+'#0', docId: id, hash: 'probe-hash', text: '向量索引创建诊断' }], { persist: false }); }
    catch(error) { result = { error: error.message }; }
    const read = sql=>{try{return store.getDb().prepare(sql).get();}catch(error){return {error:error.message};}};
    console.log(real?'[REAL_HISTORICAL_EMBED_CALL]':'[HISTORICAL_PATH_NETWORK_FAULT_INJECTION]', JSON.stringify({ result, embedderStatus: embedding.getStatus(), extension: read('SELECT vec_version() version'), vectorRows: read('SELECT count(*) count FROM chunk_embeddings_rowids') }));
    process.env.PORT = '0';
    const originalLog = console.log;
    console.log = (...args) => { if (!args.some(arg => /token/i.test(String(arg)))) originalLog(...args); };
    const http = require('http'); const originalCreateServer = http.createServer; let capturedServer;
    http.createServer = (...args)=>{capturedServer=originalCreateServer(...args);return capturedServer;};
    const oldToken = !store.getTokenPlaintext ? store.initTokens() : null;
    const app = require(path.join(dir,'server.js'));
    const appServer = app.server || capturedServer;
    if (!appServer.listening) await new Promise(resolve=>appServer.once('listening',resolve));
    const response = await new Promise((resolve,reject)=> {
      const req = http.request({host:'127.0.0.1',port:appServer.address().port,path:'/api/index/rebuild-vectors',method:'POST',headers:{'Content-Type':'application/json','x-vault-token':store.getTokenPlaintext?store.getTokenPlaintext():oldToken}},res=>{
        let body=''; res.on('data',part=>body+=part); res.on('end',()=>resolve({status:res.statusCode,body}));
      }); req.on('error',reject);req.end('{}');
    });
    console.log(real?'[REAL_HISTORICAL_HTTP_CALL]':'[HISTORICAL_HTTP_NETWORK_FAULT_INJECTION]', JSON.stringify({...response,vectorRowsAfter:read('SELECT count(*) count FROM chunk_embeddings_rowids'),latestFailure:read('SELECT * FROM vector_sync_failures ORDER BY id DESC LIMIT 1')}));
    if(real && process.env.VECTOR_PROBE_MISSING === '1') {
      // Isolated database only: remove vector rows, retaining every note/chunk and
      // their hashes. This reproduces coverage loss while content is unchanged.
      const chunk = store.getDb().prepare('SELECT id FROM chunks WHERE note_id=? LIMIT 1').get(id);
      store.getDb().prepare('DELETE FROM chunk_embeddings WHERE chunk_id=?').run(chunk.id);
      store.getDb().prepare('UPDATE chunks SET embedding=NULL WHERE id=?').run(chunk.id);
      const reply = await new Promise((resolve,reject)=> {
        const req=http.request({host:'127.0.0.1',port:appServer.address().port,path:'/api/index/rebuild-vectors',method:'POST',headers:{'Content-Type':'application/json','x-vault-token':store.getTokenPlaintext()}},res=>{
          let body='';res.on('data',part=>body+=part);res.on('end',()=>resolve({status:res.statusCode,body}));
        });req.on('error',reject);req.end('{}');
      });
      console.log('[REAL_HTTP_EXISTING_HASH_MISSING_VECTOR]',JSON.stringify({...reply,vectorRowsAfter:read('SELECT count(*) count FROM chunk_embeddings_rowids')}));
    }
    appServer.close();store.getDb().close();process.exit(0);
  })().catch(error => { console.error(error.stack); process.exitCode = 1; });
} else {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-version-probe-'));
  const refs = process.env.VECTOR_PROBE_REFS ? process.env.VECTOR_PROBE_REFS.split(',') : ['3f01de9^', '3f01de9', '64a0012^', '64a0012', '511b07e^', '511b07e', 'f0d753f^', 'f0d753f'];
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    const dir = path.join(work, String(i)); fs.mkdirSync(dir);
    const archive = path.join(work, i+'.tar');
    cp.execFileSync('git', ['archive', '--format=tar', '--output='+archive, ref==='WORKTREE'?'HEAD':ref], { cwd: root });
    cp.execFileSync('tar', ['-xf', archive, '-C', dir]);
    if(ref==='WORKTREE') for(const name of fs.readdirSync(root).filter(name=>name.endsWith('.js'))) fs.copyFileSync(path.join(root,name),path.join(dir,name));
    console.log('[VERSION_PROBE]', JSON.stringify({ ref, commit: cp.execFileSync('git',['rev-parse',ref==='WORKTREE'?'HEAD':ref],{cwd:root,encoding:'utf8'}).trim(), directory:dir }));
    const run = cp.spawnSync(process.execPath, [__filename, '--child', dir], { env: {...process.env, NODE_PATH:path.join(root,'node_modules')}, encoding: 'utf8', timeout: 60000 });
    process.stdout.write(run.stdout || ''); process.stdout.write(run.stderr || '');
    console.log('[VERSION_PROBE_EXIT]', JSON.stringify({ref, status:run.status, error:run.error?.message}));
  }
}
