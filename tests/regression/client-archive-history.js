const assert = require('assert');
const history = require('../../public/client-archive-history.js');

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, value)
  };
}

;(async () => {
const storage = memoryStorage();
const projectName = 'wangsheng-monorepo';
const candidates = [
  { relativePath: 'README.md', hash: 'readme-v1' },
  { relativePath: 'docs/guide.md', hash: 'guide-v1' },
  { relativePath: 'src/app.js', hash: 'app-v1' }
];

let state = history.load(storage, projectName);
assert.deepEqual(candidates.map(candidate => history.classify(candidate, state)), ['new', 'new', 'new'], 'first scan has no local history');

state = history.recordScanned(storage, projectName, candidates);
assert.deepEqual(candidates.map(candidate => history.classify(candidate, state)), ['scanned-not-selected', 'scanned-not-selected', 'scanned-not-selected'], 'a scanned candidate is not falsely marked archived');

state = history.recordArchived(storage, projectName, [{ relativePath: 'README.md', hash: 'readme-v1', noteId: 'note-readme' }]);
assert.deepEqual(candidates.map(candidate => history.classify(candidate, state)), ['archived', 'scanned-not-selected', 'scanned-not-selected'], 'only response-declared archived files become archived');
assert.deepEqual(history.selectForUpload(candidates.map(candidate => ({ ...candidate, archiveStatus: history.classify(candidate, state) })), false).map(candidate => candidate.relativePath), ['docs/guide.md', 'src/app.js'], 'unchanged archived files are omitted by default');
assert.deepEqual(history.selectForUpload(candidates.map(candidate => ({ ...candidate, archiveStatus: history.classify(candidate, state) })), true).map(candidate => candidate.relativePath), ['README.md', 'docs/guide.md', 'src/app.js'], 'force include restores archived files');
assert.equal(history.classify({ relativePath: 'README.md', hash: 'readme-v2' }, state), 'archived-changed', 'changed content is eligible for re-archive');

const unavailableStorage = { getItem() { throw new Error('private mode'); }, setItem() { throw new Error('private mode'); } };
assert.deepEqual(history.load(unavailableStorage, projectName), { archived: {}, scanned: {} }, 'unavailable localStorage degrades to an empty history');
assert.doesNotThrow(() => history.recordScanned(unavailableStorage, projectName, candidates));
const chineseHash = await history.hashContent('# 中文文档\n');
assert.match(chineseHash, /^(?:[a-f0-9]{64}|fnv1a-[a-f0-9]{8})$/, 'Chinese content is hashed from UTF-8 bytes');
console.log('PASS client archive history distinguishes archived, scanned-not-selected, new, and changed files');
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
