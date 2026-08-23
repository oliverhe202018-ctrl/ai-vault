const assert = require('assert');
const { uploadClientLocal } = require('../../public/client-local-upload.js');
const archiveFilter = require('../../public/archive-filter.js');

const config = { maxClientUploadBytes: 2 * 1024 * 1024 };
const filter = archiveFilter;
const candidate = index => ({ relativePath: `src/${index}.js`, file: { lastModified: 0, async text() { return `export default ${index};`; } } });

async function run(options = {}) {
  const progress = [];
  const result = await uploadClientLocal({
    candidates: options.candidates || Array.from({ length: 483 }, (_, index) => candidate(index)),
    config,
    filter,
    folderName: 'wangsheng',
    client: { hostId: 'test-host', hostLabel: 'Test laptop' },
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs || 1000,
    slowAfterMs: options.slowAfterMs || 500,
    onProgress: event => progress.push(event),
    onSuccess: options.onSuccess,
    now: () => new Date(0)
  });
  return { result, progress };
}

(async () => {
  let captured;
  let dashboardRefreshes = 0;
  const success = await run({ fetchImpl: async (_url, options) => { captured = JSON.parse(options.body); return { ok: true, status: 201, async json() { return { imported: 32, project: { id: 'wangsheng-id', name: 'wangsheng' } }; } }; }, onSuccess: async data => { assert.equal(data.project.id, 'wangsheng-id'); dashboardRefreshes += 1; } });
  const reads = success.progress.filter(event => event.phase === 'reading');
  assert.equal(reads.length, 484, 'reports initial state and every one of 483 reads');
  assert.deepEqual(reads.slice(1).map(event => event.done), Array.from({ length: 483 }, (_, index) => index + 1), 'read progress increments without gaps');
  assert.equal(captured.files.length, archiveFilter.defaults.maxNotes, 'only the high-signal upload subset is sent');
  assert.equal(dashboardRefreshes, 1, 'success callback refreshes the selected project and dashboard statistics');
  assert.ok(success.progress.some(event => event.phase === 'uploading'));
  assert.deepEqual(success.progress.at(-1), { phase: 'success', total: 483, accepted: archiveFilter.defaults.maxNotes, imported: 32, projectName: 'wangsheng' });
  console.log('PASS client upload reports reading, uploading, and success for 483 files');

  const largeCandidate = index => ({ relativePath: `src/${index}.js`, file: { lastModified: 0, async text() { return `export const value${index} = '${'x'.repeat(100000)}';`; } } });
  const largeCandidates = Array.from({ length: 21 }, (_, index) => largeCandidate(index));
  const packed = await run({
    candidates: largeCandidates,
    fetchImpl: async (_url, options) => {
      captured = JSON.parse(options.body);
      return { ok: true, status: 201, async json() { return { imported: 20, project: { id: 'large-id', name: 'wangsheng' } }; } };
    }
  });
  const packedBytes = packed.result ? captured.files.reduce((total, file) => total + file.bytes, 0) : Infinity;
  assert.ok(packedBytes <= config.maxClientUploadBytes, 'large candidate sets are packed within the server upload limit');
  assert.ok(captured.files.length < largeCandidates.length, 'lower-priority files beyond the upload budget are not sent');
  assert.equal(packed.progress.filter(event => event.phase === 'reading').length, 22, 'all files still report reading progress before upload selection');
  console.log('PASS client upload selects a high-signal subset instead of rejecting a folder over the upload budget');

  const assertFailure = async (fetchImpl, expected) => {
    const progress = [];
    await assert.rejects(() => uploadClientLocal({ candidates: [candidate(1)], config, filter, folderName: 'wangsheng', client: { hostId: 'test-host', hostLabel: 'Test laptop' }, fetchImpl, onProgress: event => progress.push(event) }), expected);
    assert.equal(progress.at(-1).phase, 'error', 'failure is surfaced to the UI state instead of silently closing');
  };
  await assertFailure(async () => ({ ok: false, status: 400, async json() { return { error: '上传内容超过限制' }; } }), /上传内容超过限制/);
  await assertFailure(async () => { throw new TypeError('Failed to fetch'); }, /Failed to fetch/);
  console.log('PASS client upload surfaces HTTP and network failures for retry');

  await assert.rejects(() => run({ candidates: [candidate(1)], fetchImpl: () => new Promise(() => {}), timeoutMs: 20, slowAfterMs: 5 }), /上传超时/);
  console.log('PASS client upload times out instead of waiting indefinitely');
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
