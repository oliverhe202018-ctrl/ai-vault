const assert = require('assert');
const { uploadClientLocal } = require('../../public/client-local-upload.js');

const config = { maxClientUploadBytes: 2 * 1024 * 1024 };
const filter = { isArchivableFile: () => true, extensionFor: path => path.slice(path.lastIndexOf('.')) };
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
  assert.equal(captured.files.length, 483);
  assert.equal(dashboardRefreshes, 1, 'success callback refreshes the selected project and dashboard statistics');
  assert.ok(success.progress.some(event => event.phase === 'uploading'));
  const completion = success.progress.at(-1);
  assert.deepEqual({ phase: completion.phase, total: completion.total, accepted: completion.accepted, imported: completion.imported, projectName: completion.projectName }, { phase: 'success', total: 483, accepted: 483, imported: 32, projectName: 'wangsheng' });
  assert.ok(Number.isFinite(completion.readMs) && Number.isFinite(completion.requestMs), 'client success reports read and request timings');
  console.log('PASS client upload reports reading, uploading, and success for 483 files');

  const chineseMarkdown = '# 语音自学报告\n\n这是可正常归档的中文 Markdown。\n';
  const sizeMismatchCandidates = [
    { relativePath: 'docs/voice_vocu_self_learning_report.md', bytes: Buffer.byteLength(chineseMarkdown), file: { size: Buffer.byteLength(chineseMarkdown), lastModified: 0, async text() { return chineseMarkdown; } } },
    { relativePath: 'broken/size-mismatch.md', bytes: 1, file: { size: 1, lastModified: 0, async text() { return '# 实际内容远大于声明大小\n'; } } },
    { relativePath: 'web/README.md', bytes: Buffer.byteLength('# After mismatch\n'), file: { size: Buffer.byteLength('# After mismatch\n'), lastModified: 0, async text() { return '# After mismatch\n'; } } }
  ];
  const mismatch = await run({
    candidates: sizeMismatchCandidates,
    fetchImpl: async (_url, options) => {
      captured = JSON.parse(options.body);
      return { ok: true, status: 201, async json() { return { imported: 2, project: { id: 'mismatch-id', name: 'mismatch' } }; } };
    }
  });
  assert.deepEqual(captured.files.map(file => file.relativePath), ['docs/voice_vocu_self_learning_report.md', 'web/README.md'], 'a real source/content size mismatch is skipped without discarding later candidates');
  assert.equal(captured.files[0].bytes, Buffer.byteLength(chineseMarkdown), 'Chinese Markdown uses UTF-8 byte length, not string.length');
  assert.equal(mismatch.progress.at(-1).skippedSizeMismatch, 1, 'size mismatch is visible in upload progress statistics');
  console.log('PASS client upload keeps Chinese Markdown and skips one mismatched file without aborting');

  const largeCandidate = index => ({ relativePath: `src/${index}.js`, file: { lastModified: 0, async text() { return `export const value${index} = '${'x'.repeat(100000)}';`; } } });
  const largeCandidates = Array.from({ length: 21 }, (_, index) => largeCandidate(index));
  const complete = await run({
    candidates: largeCandidates,
    fetchImpl: async (_url, options) => {
      captured = JSON.parse(options.body);
      return { ok: true, status: 201, async json() { return { imported: 20, project: { id: 'large-id', name: 'wangsheng' } }; } };
    }
  });
  const completeBytes = complete.result ? captured.files.reduce((total, file) => total + file.bytes, 0) : 0;
  assert.equal(captured.files.length, largeCandidates.length, 'transport does not apply a second content-selection rule');
  assert.ok(completeBytes > config.maxClientUploadBytes, 'the client submits complete candidates and leaves the transport guard to the server');
  assert.equal(complete.progress.filter(event => event.phase === 'reading').length, 22, 'all files still report reading progress before upload');
  console.log('PASS client upload does not silently select by byte budget');

  const originalSetTimeout = global.setTimeout;
  const scheduledDelays = [];
  global.setTimeout = (callback, delay, ...args) => {
    scheduledDelays.push(delay);
    return originalSetTimeout(callback, 0, ...args);
  };
  try {
    await uploadClientLocal({ candidates: [candidate(1)], config, filter, folderName: 'wangsheng', client: { hostId: 'test-host', hostLabel: 'Test laptop' }, fetchImpl: async () => ({ ok: true, status: 201, async json() { return { imported: 1, project: { name: 'wangsheng' } }; } }) });
  } finally {
    global.setTimeout = originalSetTimeout;
  }
  assert.ok(scheduledDelays.some(delay => delay >= 5 * 60 * 1000), 'the default client upload deadline must not abort a server that takes longer than 60 seconds');
  console.log('PASS client upload default deadline accommodates long successful server processing');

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

  // Test controlled concurrent reading and decoupled onSuccess
  let concurrentReads = 0;
  let maxConcurrentReads = 0;
  const fakeCandidates = Array.from({ length: 12 }, (_, i) => ({
    relativePath: `file-${i}.txt`,
    bytes: 10,
    file: {
      size: 10,
      lastModified: 1700000000000,
      async text() {
        concurrentReads++;
        maxConcurrentReads = Math.max(maxConcurrentReads, concurrentReads);
        await new Promise(r => setTimeout(r, 10));
        concurrentReads--;
        return `content-${i}`;
      }
    }
  }));

  let onSuccessFinished = false;
  const concurrentResult = await uploadClientLocal({
    candidates: fakeCandidates,
    filter: {
      isArchivableFile: () => true,
      extensionFor: () => 'txt'
    },
    concurrency: 4,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ imported: 12, project: { id: 'test-p', name: 'Test' } })
    }),
    onSuccess: async () => {
      await new Promise(r => setTimeout(r, 50));
      onSuccessFinished = true;
    }
  });
  assert.equal(concurrentResult.imported, 12, 'imports 12 files');
  assert.ok(maxConcurrentReads >= 2 && maxConcurrentReads <= 4, `reads run concurrently with pool max ${maxConcurrentReads}`);
  assert.equal(onSuccessFinished, false, 'uploadClientLocal returns without blocking on async onSuccess when waitForSuccess=false');
  console.log('PASS client upload reads concurrently and decouples async onSuccess');
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
