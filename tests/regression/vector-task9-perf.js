const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(ROOT, 'store.js'), 'utf8');
let failures = 0;
let checks = 0;

function check(name, condition) {
  checks += 1;
  if (condition) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.error(`FAIL ${name}`);
  }
}

check('Task 9 vector rebuild skips legacy full persist', /buildIncremental\(chunksToIndex,\s*\{\s*persist:\s*false\s*\}\)/.test(server));
check('Task 9 vector writeback is limited to changed chunks', server.includes('updatedChunkIds.has(chunk.chunkId)'));
check('Task 9 semantic refresh is limited to changed notes', server.includes('updatedDocIds.has(note.id)') && server.includes("deleteLinksForNotes([...updatedDocIds], 'semantic')"));
check('Task 9 SQLite vector seed runs in background batches', server.includes('store.listChunksBatch(batchSize, offset)') && server.includes('setImmediate(resolve)'));
check('Task 9 SQLite embedding BLOB restores Float32 dimensions', storeSource.includes('embedding.byteOffset + embedding.byteLength') && storeSource.includes('new Float32Array'));

console.log(`SUMMARY passed=${checks - failures} failed=${failures}`);
process.exitCode = failures ? 1 : 0;
