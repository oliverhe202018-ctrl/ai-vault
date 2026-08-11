const assert = require('assert');
const vectorStore = require('../../vector-store');

const vector = new Float32Array(512);
vector[0] = 1;

(async () => {
  vectorStore.clear();
  vectorStore.seedFromRows([{ chunkId: 'seeded-1', docId: 'note-1', hash: 'stable', vec: vector }]);
  const seeded = vectorStore.getStatus();
  assert.strictEqual(seeded.chunkCount, 1, 'fixture must seed one persisted vector');
  assert.notStrictEqual(seeded.backend, 'none', 'fixture must retain a usable vector backend');

  const result = await vectorStore.buildIncremental([]);
  const after = vectorStore.getStatus();
  assert.strictEqual(result.changed, false, 'empty incremental update must be a no-op');
  assert.strictEqual(after.chunkCount, 1, 'empty incremental update must preserve seeded vectors');
  assert.strictEqual(after.backend, seeded.backend, 'empty incremental update must preserve the backend');
  vectorStore.clear();
  console.log('PASS seeded vectors survive an empty incremental update');
})().catch(error => {
  vectorStore.clear();
  console.error(error.stack || error);
  process.exitCode = 1;
});
