const fs=require('fs'),path=require('path'),crypto=require('crypto'),zlib=require('zlib'),http=require('http');
const {pipeline}=require('stream/promises'),{fork}=require('child_process'),{once}=require('events');
const Database=require('better-sqlite3'),sqliteVec=require('sqlite-vec');
if(process.argv[2]==='--boot'){
 const app=require(path.join(process.argv[3],'server.js'));
 app.server.on('listening',()=>process.send?.({port:app.server.address().port}));
}else if(process.argv[2]==='--migrate'){
 const store=require(path.join(process.argv[3],'store.js'));
 const started=performance.now();
 require(path.join(process.argv[3],'client-archive-jobs.js')).createClientArchiveJobs({store});
 const ms=performance.now()-started;store.getDb().pragma('wal_checkpoint(TRUNCATE)');
 console.log('[REAL_MIGRATION]',JSON.stringify({ms,bytes:fs.statSync(process.env.AI_VAULT_DB).size}));
 setImmediate(()=>{store.getDb().close();process.exit(0)});
}else main().catch(e=>{console.error(e);process.exitCode=1});
async function hashFile(p){const h=crypto.createHash('sha256');for await(const c of fs.createReadStream(p))h.update(c);return h.digest('hex')}
function inspect(p){const db=new Database(p,{readonly:true});sqliteVec.load(db);try{return {bytes:fs.statSync(p).size,integrity:db.pragma('integrity_check'),tables:db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all(),notes:db.prepare('SELECT COUNT(*) n FROM notes').get().n,chunks:db.prepare('SELECT COUNT(*) n FROM chunks').get().n}}finally{db.close()}}
function clientTableDigest(p){const db=new Database(p,{readonly:true});try{return crypto.createHash('sha256').update(JSON.stringify(['client_archive_jobs','client_archive_files','client_archive_batches','client_archive_sources'].map(name=>({name,sql:db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name).sql,rows:db.prepare(`SELECT * FROM ${name} ORDER BY 1,2`).all()})))).digest('hex')}finally{db.close()}}
async function main(){
 const [gzip,expected,baseline,candidate,outArg]=process.argv.slice(2);if(!outArg)throw Error('Usage: GZIP SHA256 BASELINE CANDIDATE OUTPUT');
 const out=path.resolve(outArg);fs.mkdirSync(out,{recursive:true});
 if(await hashFile(gzip)!==expected)throw Error('Backup hash mismatch');
 const pristine=path.join(out,'pristine.db'),replica=path.join(out,'migration.db');
 if(!fs.existsSync(pristine))await pipeline(fs.createReadStream(gzip),zlib.createGunzip(),fs.createWriteStream(pristine,{flags:'wx'}));
 if(fs.existsSync(replica))throw Error('Refusing to overwrite a previous rehearsal');fs.copyFileSync(pristine,replica);
 const before=inspect(replica);if(before.integrity.some(r=>r.integrity_check!=='ok'))throw Error('Invalid backup');
 const env={...process.env,NODE_ENV:'test',AI_VAULT_DATA_DIR:out,AI_VAULT_DB:replica,AI_VAULT_TOKEN:crypto.randomBytes(32).toString('hex'),AI_VAULT_CACHE_DIR:path.resolve(__dirname,'../.cache/transformers'),ARCHIVE_TRIGGER_ENABLED:'false',PORT:'0',NODE_OPTIONS:'--max-old-space-size=8192'};
 async function forkWait(args){const cp=fork(__filename,args,{env,silent:true});let stdout='';cp.stdout.on('data',b=>stdout+=b);cp.stderr.pipe(fs.createWriteStream(path.join(out,'migration.stderr.txt')));const [code]=await once(cp,'exit');if(code!==0)throw Error(stdout);return stdout;}
 const migrationStdout=await forkWait(['--migrate',candidate]);process.stdout.write(migrationStdout);
 const after=inspect(replica);const names=new Set(before.tables.map(t=>t.name));const added=after.tables.filter(t=>!names.has(t.name)).map(t=>t.name);
 if(before.notes!==after.notes||before.chunks!==after.chunks)throw Error('Migration changed existing row counts');
 const startups=[];
 async function boot(code,label,canary){
  const t0=performance.now(),cp=fork(__filename,['--boot',code],{env,silent:true});cp.stdout.pipe(fs.createWriteStream(path.join(out,label+'.stdout.txt')));cp.stderr.pipe(fs.createWriteStream(path.join(out,label+'.stderr.txt')));
  let timer;try{
   const ready=await Promise.race([once(cp,'message'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' startup timeout')),180000);cp.once('exit',code=>reject(Error(label+' exited '+code)));})]);
   const port=ready[0].port;const r=await fetch(`http://127.0.0.1:${port}/api/health`),health=await r.json();if(!r.ok)throw Error('Unhealthy startup');
   startups.push({label,startupMs:performance.now()-t0,health});
   if(canary){
    async function req(route,body){const r=await fetch(`http://127.0.0.1:${port}${route}`,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-vault-token':env.AI_VAULT_TOKEN},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();if(!r.ok)throw Error(JSON.stringify(data));return data;}
    const id=crypto.randomBytes(32).toString('hex'),content='# Migration rollback A sentinel\n';
    await req('/api/fs/client-jobs',{id,folderName:'migration-rollback-sentinel',client:{hostId:'4e7e1247-2072-4c4c-9c0d-2f1de5b6d88e',hostLabel:'isolated'},manifest:[{relativePath:'docs/sentinel.md',bytes:Buffer.byteLength(content),hash:crypto.createHash('sha256').update(content).digest('hex')}]});
    await req(`/api/fs/client-jobs/${id}/batches/one`,{files:[{relativePath:'docs/sentinel.md',content}]});await req(`/api/fs/client-jobs/${id}/seal`,{});
    let done=false;for(let i=0;i<90;i++){const state=await req('/api/fs/client-jobs/'+id);if(state.state==='completed'){done=true;break}if(state.state==='failed')throw Error(JSON.stringify(state));await new Promise(r=>setTimeout(r,2000))}if(!done)throw Error('Sentinel incomplete');
   }
  }finally{clearTimeout(timer);const ended=once(cp,'exit');cp.kill();await ended;}
 }
 await boot(candidate,'candidate',true);
 const sentinelBefore=clientTableDigest(replica);await boot(baseline,'rollback-A',false);const sentinelAfter=clientTableDigest(replica);
 if(sentinelBefore!==sentinelAfter)throw Error('Rollback A changed client archive tables');
 const final=inspect(replica);if(final.integrity.some(r=>r.integrity_check!=='ok'))throw Error('Post-rollback integrity failed');
 const result={backup:gzip,backupSha256:expected,beforeBytes:before.bytes,afterMigrationBytes:after.bytes,byteDelta:after.bytes-before.bytes,addedTables:added,notesBefore:before.notes,notesAfterMigration:after.notes,chunksBefore:before.chunks,chunksAfterMigration:after.chunks,startups,rollbackANewTablesUnchanged:sentinelBefore===sentinelAfter,sentinelDigest:sentinelBefore,integrity:final.integrity};
 fs.writeFileSync(path.join(out,'result.json'),JSON.stringify(result,null,2));console.log('[REAL_PRODUCTION_COPY_REHEARSAL]',JSON.stringify(result));
 if(await hashFile(gzip)!==expected)throw Error('Original archive changed');console.log('PASS latest production backup migration and rollback A');
}
