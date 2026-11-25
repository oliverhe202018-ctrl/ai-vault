// Isolated boundary tests. Reported HTTP acceptance metrics come from client-archive-jobs.js.
const assert = require('assert/strict');
const { uploadClientLocal, DEFAULT_UPLOAD_TIMEOUT_MS } = require('../../public/client-local-upload');
const filter = require('../../public/archive-filter');
const candidates = Array.from({length: 43}, (_, i) => ({relativePath: 'src/' + i + '.js', file: {lastModified: 0, text: async () => 'export const n = ' + i}}));
(async () => {
  let job, batches = [], calls = [], lose = true, loseBeforeCommit = false;
  const events = [];
  const fetchImpl = async (url, options) => {
    calls.push({url, method: options.method});
    const body = options.body ? JSON.parse(options.body) : null;
    let status = 200;
    if (url === '/api/fs/client-jobs') job = { id: body.id, total: body.manifest.length, received: 0, state: 'uploading', files: body.manifest.map(f => ({...f, state: 'missing'})) };
    else if (!job) status = 404;
    else if (url.includes('/batches/')) {
      batches.push(body.files);
      assert.ok(body.files.length <= 20);
      if (loseBeforeCommit) { loseBeforeCommit = false; throw Error('上传超时（25 秒）'); }
      for (const f of body.files) job.files.find(m => m.relativePath === f.relativePath).state = 'uploaded';
      job.received += body.files.length;
      if (lose === '524') { lose = false; return { ok: false, status: 524, json: async () => { throw Error('Cloudflare HTML response'); } }; }
      if (lose) { lose = false; throw Error('isolated lost response'); }
    } else if (url.endsWith('/seal')) Object.assign(job, {state: 'completed', processed: job.total, imported: 1, failures: [], project: {id: 'boundary', name: 'boundary'}, archivedFiles: []});
    return {ok: status === 200, status, json: async () => status === 404 ? {error: 'missing'} : structuredClone(job)};
  };
  const options = {candidates, filter, config: {maxNotes:43}, client: {}, folderName: 'boundary', fetchImpl, onProgress: e => events.push(e)};
  await uploadClientLocal(options);
  assert.deepEqual(batches.map(b => b.length), [20,20,3]);
  assert.equal(calls[calls.findIndex(c => c.url.includes('/batches/')) + 1].method, 'GET');
  assert.equal(events.filter(e => e.phase === 'reading').length, candidates.length + 1);
  await uploadClientLocal(options);
  assert.equal(batches.length, 3, 'completed task retry sends no files');
  job = null; batches = []; calls = []; lose = '524';
  await uploadClientLocal({...options, folderName: '524-boundary'});
  assert.equal(calls[calls.findIndex(c => c.url.includes('/batches/')) + 1].method, 'GET', '524 also reconciles before any further POST');
  assert.deepEqual(batches.map(b => b.length), [20,20,3], '524 does not duplicate its committed batch');
  job = null; batches = []; calls = []; lose = false; loseBeforeCommit = true;
  await uploadClientLocal({...options, folderName:'timeout-adaptive-boundary',sleep:async()=>{}});
  assert.equal(calls[calls.findIndex(c => c.url.includes('/batches/'))+1].method,'GET');
  assert.equal(batches[1].length,10,'confirmed missing files retry with half the batch size');
  assert.equal(batches.slice(1).flat().length,43,'adaptive retry neither loses nor repeats confirmed files');
  assert.ok(DEFAULT_UPLOAD_TIMEOUT_MS < 30000);
  const failures = [];
  await assert.rejects(uploadClientLocal({...options, candidates: candidates.slice(0,1), timeoutMs: 10, sleep: async () => {}, fetchImpl: () => new Promise(() => {}), onProgress: e => failures.push(e)}), /无法确认任务状态/);
  assert.equal(failures.at(-1).phase, 'error');
  assert.equal(filter.isArchivableFile({relativePath: 'lib/submodule/a.js', bytes: 2}), false);
  console.log('PASS client upload boundary: batch cap, lost-response status query, repeat, deadline, progress, filters');
})().catch(e => {console.error(e); process.exitCode = 1});
