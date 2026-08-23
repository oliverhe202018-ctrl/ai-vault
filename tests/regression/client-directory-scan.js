const assert = require('assert');
const { walkDirectory } = require('../../public/client-directory-scan.js');
const archiveFilter = require('../../public/archive-filter.js');

function file(name, bytes = 10) {
  return { kind: 'file', async getFile() { return { name, size: bytes, lastModified: 0 }; } };
}

function unreadableFile(error = new Error('NoModificationAllowedError')) {
  return { kind: 'file', async getFile() { throw error; } };
}

function directory(entries, onRead) {
  return {
    kind: 'directory',
    async *entries() {
      if (onRead) onRead();
      for (const entry of entries) yield entry;
    }
  };
}

function scanOptions(overrides = {}) {
  const config = archiveFilter.publicConfig();
  for (const name of ['node_modules', '.git', '.cache', '.npm', '.ssh', '.venv-cosyvoice', 'venv_prod', 'env-py39', 'site-packages', 'dist-packages']) assert.ok(archiveFilter.isIgnoredDirectory(name, config), `${name} must be ignored`);
  for (const name of ['myvenv', 'my-vendor-tools', 'environment-config']) assert.equal(archiveFilter.isIgnoredDirectory(name, config), false, `${name} must not be ignored`);
  return {
    maxFiles: config.maxScannedFiles,
    yieldEvery: 2,
    shouldIgnoreDirectory: name => archiveFilter.isIgnoredDirectory(name, config),
    shouldReadFile: relativePath => archiveFilter.isArchivableFile({ relativePath, bytes: 0 }, config),
    acceptFile: ({ relativePath, file }) => archiveFilter.isArchivableFile({ relativePath, bytes: file.size }, config),
    ...overrides
  };
}

(async () => {
  let ignoredReads = 0;
  const root = directory([
    ['node_modules', directory(Array.from({ length: 5000 }, (_, index) => [`package-${index}.js`, file(`package-${index}.js`)]), () => { ignoredReads += 1; throw new Error('node_modules must never be traversed'); })],
    ['.git', directory(Array.from({ length: 5000 }, (_, index) => [`object-${index}`, file(`object-${index}`)]), () => { ignoredReads += 1; throw new Error('.git must never be traversed'); })],
    ['src', directory([['app.js', file('app.js')]])],
    ['README.md', file('README.md')]
  ]);
  const result = await walkDirectory(root, scanOptions());
  assert.equal(ignoredReads, 0);
  assert.deepEqual(result.files.map(item => item.relativePath).sort(), ['README.md', 'src/app.js']);
  assert.equal(result.stats.ignoredDirectories, 2);
  assert.equal(result.stats.skippedIgnoredDirs, 2, 'ignored directories must have their own explicit counter');
  assert.equal(result.stats.entries, 5, 'ignored directory contents must not contribute to traversal work');

  let virtualEnvReads = 0;
  const virtualEnvRoot = directory([
    ['.venv-cosyvoice', directory([['Lib', directory([['site-packages', directory([['xxx.py', file('xxx.py')]])]])]], () => { virtualEnvReads += 1; throw new Error('.venv variant must never be traversed'); })],
    ['venv_prod', directory([['site-packages', directory([['yyy.py', file('yyy.py')]])]], () => { virtualEnvReads += 1; throw new Error('venv variant must never be traversed'); })],
    ['my-vendor-tools', directory([['README.md', file('README.md')]])],
    ['custom-runtime', directory([['site-packages', directory([['zzz.py', file('zzz.py')]])]])]
  ]);
  const virtualEnvResult = await walkDirectory(virtualEnvRoot, scanOptions());
  assert.equal(virtualEnvReads, 0);
  assert.deepEqual(virtualEnvResult.files.map(item => item.relativePath).sort(), ['my-vendor-tools/README.md']);
  assert.equal(virtualEnvResult.stats.ignoredDirectories, 3, 'virtual environment variants and nested site-packages must be skipped before traversal');

  const resilientRoot = directory([
    ['good.js', file('good.js')],
    ['onedrive-placeholder.js', unreadableFile(Object.assign(new Error('The file is not available locally'), { name: 'NoModificationAllowedError' }))],
    ['restricted', directory([], () => { throw new Error('directory entries are unavailable'); })],
    ['still-readable', directory([['after-error.js', file('after-error.js')]])]
  ]);
  const resilient = await walkDirectory(resilientRoot, scanOptions());
  assert.deepEqual(resilient.files.map(item => item.relativePath).sort(), ['good.js', 'still-readable/after-error.js']);
  assert.equal(resilient.stats.skippedUnreadable, 2, 'unreadable files and directories must be counted separately from ignored directories');
  assert.equal(resilient.stats.ignoredDirectories, 0);
  assert.equal(resilient.stopped, false, 'an unreadable entry must not be reported as a max-files early stop');

  let remainingReads = 0;
  const cappedRoot = directory([
    ['first', directory([['a.js', file('a.js')], ['b.js', file('b.js')], ['c.js', file('c.js')]])],
    ['remaining', directory([], () => { remainingReads += 1; throw new Error('traversal must stop at maxFiles'); })]
  ]);
  const capped = await walkDirectory(cappedRoot, scanOptions({ maxFiles: 2 }));
  assert.equal(capped.files.length, 2);
  assert.equal(capped.stopped, true);
  assert.equal(remainingReads, 0);

  let yields = 0;
  const yieldingRoot = directory(Array.from({ length: 5 }, (_, index) => [`${index}.js`, file(`${index}.js`)]));
  const yielding = await walkDirectory(yieldingRoot, scanOptions({ yieldEvery: 2, yieldFn: async () => { yields += 1; } }));
  assert.equal(yielding.files.length, 5);
  assert.ok(yields >= 2);
  console.log('PASS client directory scan skips ignored directories, stops early, and yields progress');
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
