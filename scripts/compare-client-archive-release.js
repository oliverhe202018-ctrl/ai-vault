// Same tracked suite, same isolation guard and deadlines on both trees.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),{spawn,execFileSync}=require('child_process');
const [baseline,candidate,outArg]=process.argv.slice(2);
if(!baseline||!candidate||!outArg)throw Error('Usage: node compare-client-archive-release.js BASELINE CANDIDATE OUTPUT');
const out=path.resolve(outArg);fs.mkdirSync(out,{recursive:true});
const guard=path.resolve(__dirname,'../tests/fixtures/release-isolation-guard.js');
const files=execFileSync('git',['ls-tree','-r','--name-only','HEAD','tests'],{cwd:baseline,encoding:'utf8'}).trim().split(/\r?\n/).filter(f=>/^tests\/(?:regression\/)?[^/]+\.js$/.test(f));
const results=[];
async function run(tree,file,label,index){
 const sandbox=fs.mkdtempSync(path.join('D:/Temp/',`vault-release-${label}-${index}-`));
 const started=performance.now();let timedOut=false,stdout='',stderr='';
 return new Promise(resolve=>{
  const child=spawn(process.execPath,[path.join(tree,file)],{cwd:tree,env:{...process.env,NODE_ENV:'test',NODE_OPTIONS:`--require=${guard}`,RELEASE_TEST_SANDBOX:sandbox,VAULT_TEST_TMP:sandbox,AI_VAULT_DATA_DIR:sandbox,AI_VAULT_DB:path.join(sandbox,'test.db'),AI_VAULT_TOKEN:crypto.randomBytes(32).toString('hex'),AI_VAULT_CACHE_DIR:path.resolve(__dirname,'../.cache/transformers'),PORT:String(41000+index),ARCHIVE_TRIGGER_ENABLED:'false'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
  const timer=setTimeout(()=>{timedOut=true;const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});killer.on('error',()=>child.kill());},120000);
  child.on('error',e=>stderr+=e.stack);
  child.on('close',(code,signal)=>{clearTimeout(timer);const result={file,label,status:timedOut?'TIMEOUT':code===0?'PASS':'FAIL',code,signal,ms:performance.now()-started};const stem=index+'-'+label+'-'+path.basename(file);fs.writeFileSync(path.join(out,stem+'.stdout.txt'),stdout);fs.writeFileSync(path.join(out,stem+'.stderr.txt'),stderr);resolve(result);});
 });
}
async function main(){
 console.log('[REAL_REGRESSION_BEGIN]',JSON.stringify({tests:files.length,deadlineMs:120000,baseline,candidate,guard}));
 // File pairs run serially, and groups share no fixed-port assumptions.
 let next=0;
 async function worker(){while(next<files.length){const index=next++,file=files[index];const before=await run(baseline,file,'production',index);const after=await run(candidate,file,'candidate',index);results.push({file,before,after});fs.writeFileSync(path.join(out,'results.partial.json'),JSON.stringify(results,null,2));console.log('[REAL_REGRESSION_PAIR]',JSON.stringify({file,before:before.status,after:after.status}));}}
 await Promise.all(Array.from({length:3},worker));
 const newFailures=results.filter(r=>r.before.status==='PASS'&&r.after.status==='FAIL');
 const passToTimeout=results.filter(r=>r.before.status==='PASS'&&r.after.status==='TIMEOUT');
 const summary={tests:files.length,baseline:execFileSync('git',['rev-parse','HEAD'],{cwd:baseline,encoding:'utf8'}).trim(),candidate:execFileSync('git',['rev-parse','HEAD'],{cwd:candidate,encoding:'utf8'}).trim(),newFailures,passToTimeout,results};
 fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(summary,null,2));
 console.log('[REAL_REGRESSION_DELTA]',JSON.stringify({tests:files.length,newFailures,passToTimeout}));
}
main().catch(e=>{console.error(e);process.exitCode=1});
