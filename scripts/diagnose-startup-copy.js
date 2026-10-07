// Measure real startup on separate, identical SQLite backup copies. Never opens the live DB.
const fs=require('fs'),path=require('path'),cp=require('child_process'),crypto=require('crypto');
const root=path.resolve(__dirname,'..'),out=path.join(root,'artifacts/2026-10-07/followup');
const baseline=path.join(root,'artifacts/2026-10-07/regression-runtime/baseline-preserved.db');
if(process.argv[2]==='--child') {
  const start=performance.now(); const log=(phase,detail={})=>console.log('[REAL_STARTUP_PHASE]',JSON.stringify({phase,ms:performance.now()-start,...detail}));
  const original=console.log;console.log=(...args)=>{if(!args.some(a=>/\[AI Vault\] token:/.test(String(a))))original(...args);};
  log('runtime',{node:process.version,abi:process.versions.modules,execPath:process.execPath});
  const Database=require(path.join(root,'node_modules/better-sqlite3'));
  if(process.env.STARTUP_TRACE_SQL!=='0') {
  const exec=Database.prototype.exec;
  Database.prototype.exec=function(sql){log('sql.exec.begin',{sql:String(sql).replace(/\s+/g,' ').slice(0,180)});try{return exec.call(this,sql);}finally{log('sql.exec.end');}};
  const prepare=Database.prototype.prepare;
  Database.prototype.prepare=function(sql){const stmt=prepare.call(this,sql);for(const op of ['run','all','get']){const fn=stmt[op];stmt[op]=function(...args){const t=performance.now();log('sql.'+op+'.begin',{sql:String(sql).replace(/\s+/g,' ').slice(0,140)});try{return fn.apply(this,args);}finally{log('sql.'+op+'.end',{durationMs:performance.now()-t});}};}return stmt;};
  }
  log('require.server.begin');
  require(path.join(process.argv[3],process.argv[4]==='validity'?'tests/regression/test-retrieval-validity-filter.js':'server.js'));
  log('require.server.end');
} else (async()=>{
  fs.mkdirSync(out,{recursive:true});const old=path.join(out,'code-64a0012');
  if(!fs.existsSync(old)){fs.mkdirSync(old);const archive=path.join(out,'code-64a0012.tar');fs.writeFileSync(archive,cp.execFileSync('git',['archive','64a0012'],{cwd:root,maxBuffer:30e6}));cp.execFileSync('tar',['-xf',archive,'-C',old]);fs.symlinkSync(path.join(root,'node_modules'),path.join(old,'node_modules'),'junction');}
  for(const [name,code,port] of [['64a0012',old,3461],['current',root,3462]]) {
    const dir=path.join(out,'startup-'+name+'-'+Date.now());fs.mkdirSync(dir);const db=path.join(dir,'copy.db');fs.copyFileSync(baseline,db);
    const sha=crypto.createHash('sha256').update(fs.readFileSync(db)).digest('hex');
    const suffix=process.env.STARTUP_TRACE_SQL==='0'?'-untraced':'';
    const stdout=fs.openSync(path.join(out,'startup-'+name+suffix+'.stdout.txt'),'w'); const started=performance.now();
    const child=cp.spawn(process.execPath,[__filename,'--child',code],{cwd:code,env:{...process.env,NODE_ENV:'test',AI_VAULT_DB:db,AI_VAULT_DATA_DIR:dir,AI_VAULT_CACHE_DIR:path.join(root,'.cache/transformers'),AI_VAULT_INSTANCE_ID_FILE:path.join(dir,'.instance'),AI_VAULT_REMOTE_HOSTS_FILE:path.join(dir,'hosts.json'),PORT:String(port)},stdio:['ignore',stdout,stdout]});
    let result={version:name,sourceHash:sha,sourceCodeHash:crypto.createHash('sha256').update(fs.readFileSync(path.join(code,'server.js'))).digest('hex'),sqlTracing:process.env.STARTUP_TRACE_SQL!=='0',node:process.version,abi:process.versions.modules};
    while(performance.now()-started<180000&&child.exitCode===null){try{const res=await fetch('http://127.0.0.1:'+port+'/api/health',{signal:AbortSignal.timeout(1500)});if(res.status===200){result={...result,status:200,healthMs:performance.now()-started,body:await res.json()};break;}}catch{}await new Promise(r=>setTimeout(r,200));}
    if(!result.healthMs)result={...result,timedOut:child.exitCode===null,exitCode:child.exitCode,elapsedMs:performance.now()-started};
    if(child.exitCode===null&&child.signalCode===null){child.kill(); await new Promise(r=>child.once('exit',r));}fs.closeSync(stdout);console.log('[REAL_STARTUP_COMPARISON]',JSON.stringify(result));
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
