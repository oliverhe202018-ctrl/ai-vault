const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { fork } = require('child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-client-jobs-'));
const token = crypto.randomBytes(32).toString('hex');
let child;
async function boot() {
  child = fork(path.join(__dirname, '../fixtures/client-archive-server.js'), [], {
    env: { ...process.env, PORT: '0', NODE_ENV: 'test', AI_VAULT_DB: path.join(root, 'test.db'), AI_VAULT_DATA_DIR: root, AI_VAULT_TOKEN: token, ARCHIVE_TRIGGER_ENABLED: 'false' },
    silent: true
  });
  child.stdout.pipe(fs.createWriteStream(path.join(root, 'server.log'), { flags: 'a' }));
  child.stderr.pipe(fs.createWriteStream(path.join(root, 'server.log'), { flags: 'a' }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server boot timeout; logs: ' + root)), 60000);
    child.once('message', msg => { clearTimeout(timer); resolve(msg.port); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('Server exit ' + code + '; logs: ' + root)); });
  });
}
const http = require('http');
const Database = require('better-sqlite3');
const { once } = require('events');
const { uploadClientLocal } = require('../../public/client-local-upload');
const filter = require('../../public/archive-filter');
const sha = text => crypto.createHash('sha256').update(text.replace(/\0/g, '').slice(0, 30000)).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const client = { hostId: '4e7e1247-2072-4c4c-9c0d-2f1de5b6d88e', hostLabel: 'isolated-test' };
const traces = [];
let proxy, port, proxyPort, lostResponse = false, batchDelay = 0, workload524 = 0, control524 = 0;
async function transport(url, opts = {}) {
  const start = performance.now();
  try {
    const response = await fetch(`http://127.0.0.1:${proxyPort}${url}`, { ...opts, headers: { ...opts.headers, 'x-vault-token': token } });
    // Consume the actual body inside the measurement (fetch alone only times headers).
    const text = await response.text();
    const ms = performance.now() - start;
    traces.push({ method: opts.method || 'GET', url, status: response.status, ms });
    assert.ok(ms < 30000, 'HTTP deadline exceeded: ' + JSON.stringify(traces.at(-1)));
    if (response.status === 524) workload524++;
    return { ok: response.ok, status: response.status, headers: response.headers, json: async () => JSON.parse(text) };
  } catch (e) {
    traces.push({ method: opts.method || 'GET', url, error: e.message, ms: performance.now() - start });
    throw e;
  }
}
async function api(url, body) {
  for (;;) {
    const res = await transport(url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (res.status === 429) { await sleep(60050); continue; }
    return { status: res.status, body: await res.json() };
  }
}
function payload(name, files) {
  return { id: 'test-' + crypto.randomBytes(16).toString('hex'), folderName: name, client,
    manifest: files.map(f => ({ relativePath: f.relativePath, bytes: Buffer.byteLength(f.content), hash: sha(f.content) })) };
}
async function create(name, files) {
  const p = payload(name, files);
  const r = await api('/api/fs/client-jobs', p);
  assert.equal(r.status, 202, JSON.stringify(r));
  return p;
}
async function upload(p, files, batchId = 'batch-1') {
  const r = await api(`/api/fs/client-jobs/${p.id}/batches/${batchId}`, { files });
  assert.equal(r.status, 202, JSON.stringify(r));
  return r;
}
async function wait(p, expected = 'completed') {
  for (let i = 0; i < 600; i++) {
    const r = await api('/api/fs/client-jobs/' + p.id);
    if (['completed', 'failed', 'interrupted'].includes(r.body.state)) {
      assert.equal(r.body.state, expected, JSON.stringify(r.body)); return r.body;
    }
    await sleep(2000);
  }
  throw new Error('Job did not finish');
}
function dbRead(fn) {
  const db = new Database(path.join(root, 'test.db'));
  try { return fn(db); } finally { db.close(); }
}
async function stop() { const old = child; const done = once(old, 'exit'); old.kill(); await done; }
async function main() {
  console.log('[ISOLATION]', root);
  port = await boot();
  proxy = http.createServer(async (req, res) => {
    // A real 100-second cutoff, including a control request proving it fires.
    const timer = setTimeout(() => {
      if (req.url === '/__cutoff_control') control524++; else workload524++;
      res.writeHead(524); res.end('100 second proxy cutoff'); upstream?.destroy();
    }, 100000);
    let upstream;
    res.on('close', () => clearTimeout(timer));
    if (req.url === '/__cutoff_control') return;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (batchDelay && req.url.includes('/batches/')) await sleep(batchDelay);
    upstream = http.request({ hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1', 'content-length': body.length } }, response => {
      const parts = [];
      response.on('data', c => parts.push(c));
      response.on('end', () => {
        if (lostResponse && req.url.includes('/batches/') && response.statusCode === 202) {
          lostResponse = false;
          console.log('[FAULT_INJECTION] severing connection AFTER real batch commit; client must GET status');
          res.destroy(); return;
        }
        res.writeHead(response.statusCode, response.headers); res.end(Buffer.concat(parts));
      });
    });
    upstream.on('error', () => { if (!res.destroyed) { res.writeHead(502); res.end('{}'); } });
    upstream.end(body);
  });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening'); proxyPort = proxy.address().port;
  const control = fetch(`http://127.0.0.1:${proxyPort}/__cutoff_control`).then(async r => { await r.text(); assert.equal(r.status, 524); });
  const fixture = path.join(root, 'files'); fs.mkdirSync(fixture);
  const candidates = Array.from({ length: 1000 }, (_, i) => {
    const relativePath = `docs/file-${String(i).padStart(4, '0')}.md`, content = `# File ${i}\n\nIsolated archive HTTP fixture ${i}.\n`;
    const full = path.join(fixture, relativePath); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content);
    return { relativePath, bytes: Buffer.byteLength(content), file: { lastModified: 0, text: () => fs.promises.readFile(full, 'utf8') } };
  });
  // Pace separate requests, not server work: total upload spans the real 100s cutoff.
  batchDelay = 2100; lostResponse = true;
  const started = performance.now();
  // Explicit stress configuration exercises 1000-file transport; the default UI
  // preselects 36 and is verified separately below.
  const result = await uploadClientLocal({ candidates, filter, config: filter.publicConfig({ maxNotes: 1000 }), folderName: 'thousand-files', client, fetchImpl: transport, pollIntervalMs: 2000 });
  batchDelay = 0;
  assert.equal(result.total, 1000); assert.equal(result.processed, 1000);
  assert.equal(result.failures.length, 0);
  const totalMs = performance.now() - started;
  assert.ok(totalMs > 100000);
  const firstJob = result.id;
  const afterLoss = traces.findIndex(t => t.error && t.url.includes('/batches/'));
  assert.ok(afterLoss >= 0); assert.equal(traces[afterLoss + 1].method, 'GET');
  const countBefore = dbRead(db => db.prepare('SELECT COUNT(*) n FROM notes WHERE project_id=?').get(result.project.id).n);
  const repeated = await uploadClientLocal({ candidates, filter, config: filter.publicConfig({ maxNotes: 1000 }), folderName: 'thousand-files', client, fetchImpl: transport });
  assert.equal(repeated.id, firstJob);
  assert.equal(dbRead(db => db.prepare('SELECT COUNT(*) n FROM notes WHERE project_id=?').get(result.project.id).n), countBefore);
  console.log('[REAL_ALGO_CALL]', JSON.stringify({ scenario: '1000_files_100s_proxy_response_loss_repeat', jobId: result.id, state: result.state, total: result.total, processed: result.processed, imported: result.imported, archivedFiles: result.archivedFiles.length, storedNotes: countBefore, totalMs, failures: result.failures }));
  const optimized = await uploadClientLocal({ candidates, filter, folderName: 'preselected-thousand', client, fetchImpl: transport });
  assert.equal(optimized.total, 36);
  const stagedBytes = dbRead(db => db.prepare('SELECT SUM(length(text)) bytes FROM client_archive_files WHERE job_id=?').get(optimized.id).bytes);
  assert.equal(stagedBytes, null);
  console.log('[REAL_ALGO_CALL]', JSON.stringify({ scenario: 'default_client_preselection_and_body_cleanup', localCandidates: candidates.length, uploaded: optimized.total, archived: optimized.archivedFiles.length, stagedBytes }));

  const files = [{ relativePath: 'docs/a.md', content: '# A\nUnique resume contents' }, { relativePath: 'docs/b.md', content: '# B\nUnique resume contents' }];
  const p = await create('resume-folder', files);
  await upload(p, files.slice(0, 1));
  await upload(p, files.slice(0, 1)); // identical batch receipt
  const conflict = await api(`/api/fs/client-jobs/${p.id}/batches/batch-1`, { files: files.slice(1) }); assert.equal(conflict.status, 409);
  const tooMany = await api(`/api/fs/client-jobs/${p.id}/batches/too-many`, { files: Array(21).fill(files[0]) }); assert.equal(tooMany.status, 400);
  // Partial TCP request body must never commit a partially decoded batch.
  await new Promise(resolve => {
    const req = http.request({ hostname: '127.0.0.1', port, path: `/api/fs/client-jobs/${p.id}/batches/partial`, method: 'POST', headers: { 'x-vault-token': token, 'content-type': 'application/json', 'content-length': 5000 } });
    req.on('error', resolve); req.write('{"files":['); setTimeout(() => req.destroy(), 30);
  });
  let status = (await api('/api/fs/client-jobs/' + p.id)).body;
  assert.equal(status.received, 1);
  await upload(p, files.slice(1), 'batch-2');
  await api('/api/fs/client-jobs/' + p.id + '/seal', {}); const resumed = await wait(p);
  console.log('[REAL_ALGO_CALL]', JSON.stringify({ scenario: 'resume_partial_body_duplicate_batch', state: resumed.state, total: resumed.total, processed: resumed.processed, imported: resumed.imported, failures: resumed.failures }));
  const duplicateJob = await create('resume-folder', files);
  await upload(duplicateJob, files); await api('/api/fs/client-jobs/' + duplicateJob.id + '/seal', {});
  const duplicateResult = await wait(duplicateJob);
  assert.equal(duplicateResult.imported, 0);
  assert.deepEqual(duplicateResult.archivedFiles.map(f => f.noteId), resumed.archivedFiles.map(f => f.noteId));
  console.log('[REAL_ALGO_CALL]', JSON.stringify({ scenario: 'new_job_same_content_hash_dedupe', state: duplicateResult.state, imported: duplicateResult.imported, duplicate: duplicateResult.duplicate, archivedFiles: duplicateResult.archivedFiles }));
  const invalid = payload('invalid', [{ relativePath: 'lib/submodule/a.js', content: 'blocked' }]);
  assert.equal((await api('/api/fs/client-jobs', invalid)).status, 400);
  invalid.manifest[0].relativePath = '../a.js';
  assert.equal((await api('/api/fs/client-jobs', invalid)).status, 400);
  invalid.manifest[0].relativePath = '.env';
  assert.equal((await api('/api/fs/client-jobs', invalid)).status, 400);

  // Real SQLite failure (not a mocked processing result), followed by retry.
  const faultFiles = [{ relativePath: 'docs/fault.md', content: '# Fault\nRecoverable SQLite failure' }, { relativePath: 'docs/good.md', content: '# Good\nSuccessful companion' }];
  dbRead(db => db.exec("CREATE TRIGGER client_test_fault BEFORE INSERT ON notes WHEN NEW.title LIKE '% · docs/fault.md' BEGIN SELECT RAISE(ABORT,'isolated injected storage failure'); END"));
  const fp = await create('fault-folder', faultFiles); await upload(fp, faultFiles); await api('/api/fs/client-jobs/' + fp.id + '/seal', {});
  const failed = await wait(fp, 'failed'); assert.equal(failed.failures.length, 1);
  dbRead(db => db.exec('DROP TRIGGER client_test_fault'));
  await api('/api/fs/client-jobs/' + fp.id + '/seal', {}); const recovered = await wait(fp);
  console.log('[REAL_ALGO_CALL]', JSON.stringify({ scenario: 'failed_file_retry', before: { state: failed.state, failures: failed.failures }, after: { state: recovered.state, processed: recovered.processed, failures: recovered.failures, imported: recovered.imported } }));

  const a = await create('concurrent-a', files), b = await create('concurrent-b', files);
  await Promise.all([upload(a, files), upload(b, files)]);
  await Promise.all([api('/api/fs/client-jobs/' + a.id + '/seal', {}), api('/api/fs/client-jobs/' + b.id + '/seal', {})]);
  const both = await Promise.all([wait(a), wait(b)]);
  const events = dbRead(db => db.prepare("SELECT action,resource_id FROM audit_log WHERE resource_id IN (?,?) AND action IN ('client_archive_started','client_archive_finished') ORDER BY id").all(a.id, b.id));
  assert.deepEqual(events.map(e => e.action), ['client_archive_started', 'client_archive_finished', 'client_archive_started', 'client_archive_finished']);
  assert.equal(events[0].resource_id, events[1].resource_id);
  console.log('[REAL_ALGO_CALL]', JSON.stringify({ scenario: 'two_concurrent_jobs_serial_worker', jobs: both.map(j => ({ id: j.id, state: j.state, processed: j.processed })), events }));

  // Persist a queued task, then kill immediately after the seal response.
  const restartFiles = candidates.slice(0, 36).map((f, i) => ({ relativePath: f.relativePath, content: '# Restart ' + i + '\n' + 'restart content '.repeat(1800) }));
  const rp = await create('restart-folder', restartFiles);
  await upload(rp, restartFiles.slice(0, 20), 'first'); await upload(rp, restartFiles.slice(20), 'second');
  // Kill from the proxy as soon as the real seal response arrives, before a poll roundtrip.
  await api('/api/fs/client-jobs/' + rp.id + '/seal', {}); await stop();
  const beforeRestart = dbRead(db => db.prepare('SELECT state FROM client_archive_jobs WHERE id=?').get(rp.id).state);
  assert.ok(['queued', 'running'].includes(beforeRestart), 'Must interrupt an actual unfinished task: ' + beforeRestart);
  port = await boot();
  const interrupted = (await api('/api/fs/client-jobs/' + rp.id)).body;
  assert.equal(interrupted.state, 'interrupted');
  await api('/api/fs/client-jobs/' + rp.id + '/seal', {}); const restarted = await wait(rp);
  const distinct = dbRead(db => db.prepare('SELECT COUNT(*) n,COUNT(DISTINCT hash) hashes FROM notes WHERE project_id=?').get(restarted.project.id));
  assert.equal(distinct.n, distinct.hashes);
  console.log('[REAL_ALGO_CALL]', JSON.stringify({ scenario: 'restart_resume', beforeRestart, afterRestart: interrupted.state, finalState: restarted.state, processed: restarted.processed, total: restarted.total, storedNotes: distinct.n, distinctHashes: distinct.hashes }));
  for (const dir of ['lib', '.github', 'vendor', 'third_party', 'third-party', 'dist', 'build']) assert.equal(filter.isArchivableFile({ relativePath: `${dir}/submodule/a.js`, bytes: 1 }), false);
  const legacy = await api('/api/fs/scan-client', { files }); assert.equal(legacy.status, 410);
  await control; assert.equal(control524, 1); assert.equal(workload524, 0);
  const maxMs = Math.max(...traces.map(t => t.ms)); assert.ok(maxMs < 30000);
  const batches = traces.filter(t => t.url.includes('/batches/') && t.status === 202);
  console.log('[REAL_HTTP_RESULT]', JSON.stringify({ requests: traces.length, maxRequestMs: maxMs, acceptedBatchRequests: batches.length, proxyCutoffMs: 100000, control524, workload524 }));
  fs.writeFileSync(path.join(root, 'http-trace.json'), JSON.stringify(traces, null, 2));
  console.log('[TRACE_FILE]', path.join(root, 'http-trace.json'));
  console.log('PASS isolated client archive jobs HTTP regression');
}
main().catch(e => { console.error(e.stack || e); process.exitCode = 1; }).finally(async () => { if (child?.exitCode === null) await stop(); proxy?.close(); });
