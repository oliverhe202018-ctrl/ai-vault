// Preloaded only by the local release comparison. Never use production credentials.
const path = require('path'), fs = require('fs'), Module = require('module');
const sandbox = path.resolve(process.env.RELEASE_TEST_SANDBOX || '');
if (!process.env.RELEASE_TEST_SANDBOX) throw Error('Missing release sandbox');
const inside = p => { const full=path.resolve(String(p)); return full===sandbox || full.startsWith(sandbox+path.sep); };
require('os').tmpdir = () => sandbox;
const read = fs.readFileSync;
fs.readFileSync = function(p,...rest) {
  if (typeof p==='string' && /(?:^|[\\/])\.vault-token$/.test(p) && !inside(p)) throw Error('Release guard: external token file forbidden');
  return read.call(this,p,...rest);
};
const load = Module._load;
Module._load = function(name,...rest) {
  const value=load.call(this,name,...rest);
  if (name!=='better-sqlite3') return value;
  return new Proxy(value,{construct(target,args) {
    if (typeof args[0]==='string' && args[0]!==':memory:' && !inside(args[0])) {
      if (args[1]?.readonly!==true) throw Error('Release guard: database write outside sandbox: '+args[0]);
      if (path.basename(args[0])==='vault.db') throw Error('Release guard: installed vault.db forbidden');
    }
    return new target(...args);
  }});
};
const allowedHost = host => !host || /^(localhost|127\.0\.0\.1|::1|\[::1\])(?::\d+)?$/.test(host);
for (const name of ['http','https']) {
  const net=require(name);
  for (const method of ['request','get']) {
    const original=net[method];
    net[method]=function(options,...rest) {
      const parsed=typeof options==='string'||options instanceof URL ? new URL(options) : options;
      if (!allowedHost(parsed.hostname||parsed.host)) throw Error('Release guard: non-loopback HTTP forbidden');
      return original.call(this,options,...rest);
    };
  }
}
const originalFetch=globalThis.fetch;
globalThis.fetch=(url,...rest)=>{ if (!allowedHost(new URL(typeof url==='string'?url:url.url).hostname)) throw Error('Release guard: non-loopback fetch forbidden'); return originalFetch(url,...rest); };
const cp=require('child_process');
for (const method of ['spawn','spawnSync','execFile','execFileSync','exec','execSync']) {
  const original=cp[method];
  cp[method]=function(command,...args) {
    const text=[command,Array.isArray(args[0])?args[0].join(' '):''].join(' ');
    if (/\b(ssh|scp|sftp)(\.exe)?\b|119\.45\.19\.136|175\.178\.172\.254/i.test(text) && !/ssh-mock/i.test(text)) throw Error('Release guard: remote process forbidden');
    return original.call(this,command,...args);
  };
}
