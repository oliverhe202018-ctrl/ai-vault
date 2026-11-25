const assert=require('assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto'),{fork}=require('child_process'),{once}=require('events');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vault-client-auth-')),token=crypto.randomBytes(32).toString('hex');
const child=fork(path.join(__dirname,'../fixtures/client-archive-server.js'),[],{env:{...process.env,PORT:'0',AI_VAULT_DATA_DIR:root,AI_VAULT_DB:path.join(root,'test.db'),AI_VAULT_TOKEN:token,NODE_ENV:'test'},silent:true});
child.stdout.pipe(fs.createWriteStream(path.join(root,'server.log')));child.stderr.pipe(fs.createWriteStream(path.join(root,'stderr.log')));
(async()=>{
 const [{port}]=await once(child,'message');
 async function req(url,body,auth=token){const r=await fetch(`http://127.0.0.1:${port}${url}`,{method:body?'POST':'GET',headers:{'x-vault-token':auth,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()};}
 const file={relativePath:'docs/a.md',bytes:5,hash:crypto.createHash('sha256').update('hello').digest('hex')};
 const make=()=>({id:crypto.randomBytes(32).toString('hex'),folderName:'auth',client:{hostId:'4e7e1247-2072-4c4c-9c0d-2f1de5b6d88e',hostLabel:'fixture'},manifest:[file]});
 const a=make(),b=make();assert.equal((await req('/api/fs/client-jobs',a)).status,202);assert.equal((await req('/api/fs/client-jobs',b)).status,202);
 const quota=await req('/api/fs/client-jobs',make());assert.equal(quota.status,409);
 const reader=await req('/api/tokens',{name:'isolated-reader',scope:'read'}),writer=await req('/api/tokens',{name:'isolated-writer',scope:'write'});
 const read=await req('/api/fs/client-jobs/'+a.id,undefined,reader.body.plaintext);assert.equal(read.status,403);
 const foreign=await req('/api/fs/client-jobs/'+a.id,undefined,writer.body.plaintext);assert.equal(foreign.status,404);
 const owned=await req('/api/fs/client-jobs',make(),writer.body.plaintext);assert.equal(owned.status,202);
 console.log('[REAL_HTTP_POLICY]',JSON.stringify({quotaStatus:quota.status,readScopeStatus:read.status,foreignTokenStatus:foreign.status,otherTokenAdmissionStatus:owned.status}));
 console.log('PASS actual HTTP token scope, ownership and admission quota');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>child.kill());
