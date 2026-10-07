// Windows Git Bash regression: SQLite CLI and flock are explicit test boundaries.
// The SQLite adapter performs an actual better-sqlite3 backup; no VPS writes.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),zlib=require('zlib');
const Database=require('better-sqlite3'),root=path.resolve(__dirname,'../..');
const bash='C:/Program Files/Git/bin/bash.exe';
const posix=p=>p.replace(/\\/g,'/').replace(/^([A-Za-z]):/,(m,d)=>'/'+d.toLowerCase());
test('backup succeeds before retention; failures preserve archives and newest three survive age',()=>{
  const dir=fs.mkdtempSync(path.join(root,'artifacts/2026-10-07/followup/backup-unit-'));
  const bin=path.join(dir,'bin');fs.mkdirSync(bin);
  const adapter=path.join(dir,'sqlite-adapter.js');
  fs.writeFileSync(adapter,`const Database=require(${JSON.stringify(require.resolve('better-sqlite3'))}); const win=p=>p.replace(/^\\/([a-z])\\//i,(m,d)=>d.toUpperCase()+':/');if(process.env.FAIL_SQLITE)process.exit(1);const dest=process.argv[3].match(/^\\.backup '(.+)'$/)[1];const db=new Database(win(process.argv[2]),{readonly:true,fileMustExist:true});db.backup(win(dest)).then(()=>db.close()).catch(e=>{console.error(e.message);process.exitCode=1;});`);
  fs.writeFileSync(path.join(bin,'sqlite3'),'#!/bin/bash\nnode "$BACKUP_ADAPTER" "$@"\n');
  fs.writeFileSync(path.join(bin,'flock'),'#!/bin/bash\n# Explicit lock boundary for Windows Git Bash.\n[ "$FAIL_FLOCK" != 1 ]\n');
  fs.writeFileSync(path.join(bin,'gzip'),'#!/bin/bash\n[ "$FAIL_GZIP" != 1 ] || exit 1\nexec /usr/bin/gzip "$@"\n');
  const bashEnv=path.join(dir,'boundaries.sh');
  fs.writeFileSync(bashEnv,'sqlite3() { node "$BACKUP_ADAPTER" "$@"; }\nflock() { [ "$FAIL_FLOCK" != 1 ]; }\ngzip() { [ "$FAIL_GZIP" != 1 ] || return 1; /usr/bin/gzip "$@"; }\n');
  const source=path.join(dir,'source.db');const db=new Database(source);db.exec('CREATE TABLE sample(id TEXT PRIMARY KEY); INSERT INTO sample VALUES (\'retained\')');db.close();
  const cases=['missing','sqlite-failure','gzip-failure','low-disk','lock-failure','dry-run','success'];
  for(const name of cases){
    const bd=path.join(dir,name);fs.mkdirSync(bd);const old=[];
    for(let i=0;i<5;i++){const file=path.join(bd,`vault_old_${i}.db.gz`);fs.writeFileSync(file,zlib.gzipSync(Buffer.from('isolated fixture')));const when=new Date(Date.now()-(40+i)*86400000);fs.utimesSync(file,when,when);old.push(file);}
    const logfile=path.join(bd,'log');fs.writeFileSync(logfile,'prior\n');
    const env={...process.env,BASH_ENV:posix(bashEnv),PATH:posix(bin)+':'+posix(path.dirname(process.execPath))+':/usr/bin:/bin',BACKUP_ADAPTER:posix(adapter),DATA_FILE:posix(name==='missing'?path.join(dir,'absent.db'):source),BACKUP_DIR:posix(bd),LOG_FILE:posix(logfile),MIN_AVAIL_PERCENT:'0',MIN_AVAIL_MB:name==='low-disk'?'999999999':'0',FAIL_SQLITE:name==='sqlite-failure'?'1':'',FAIL_GZIP:name==='gzip-failure'?'1':'',FAIL_FLOCK:name==='lock-failure'?'1':''};
    const result=cp.spawnSync(bash,[posix(path.join(root,'scripts/backup-vault.sh')),...(name==='dry-run'?['--dry-run']:[])],{cwd:root,env,encoding:'utf8',timeout:20000});
    fs.writeFileSync(path.join(bd,'stdout.txt'),result.stdout+result.stderr);
    if(name==='success'){
      assert.equal(result.status,0,result.stdout+result.stderr);assert.ok(result.stdout.indexOf('Backup successful:')<result.stdout.indexOf('Scanning for expired backups'));
      assert.ok(fs.existsSync(old[0])&&fs.existsSync(old[1]));assert.equal(old.filter(x=>fs.existsSync(x)).length,2);
      const archives=fs.readdirSync(bd).filter(x=>x.endsWith('.gz'));assert.equal(archives.length,3);const latest=archives.find(x=>!x.includes('_old_'));const uncompressed=path.join(bd,'verified.db');fs.writeFileSync(uncompressed,zlib.gunzipSync(fs.readFileSync(path.join(bd,latest))));const copy=new Database(uncompressed,{readonly:true});assert.equal(copy.prepare('select id from sample').get().id,'retained');copy.close();
    }else{assert.equal(result.status,name==='dry-run'?0:1,result.stdout+result.stderr);assert.equal(old.filter(x=>fs.existsSync(x)).length,5);if(name==='dry-run')assert.equal(fs.readFileSync(logfile,'utf8'),'prior\n');}
    console.log('[BACKUP_REGRESSION_BOUNDARY]',JSON.stringify({case:name,status:result.status,passed:true,sqliteCli:'adapter',flock:'mock',gzip:'real'}));
  }
});
