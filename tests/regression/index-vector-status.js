const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const store = fs.readFileSync(path.join(root, 'store.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');

const checks = [
  ['index panel uses the lightweight summary endpoint', html.includes("vaultJson('/api/index?summary=1')")],
  ['persisted sqlite-vec is reported separately from memory backend', /function effectiveVectorStatus\([\s\S]*status: embedding\.status === 'ready' \? 'ready' : 'deferred'[\s\S]*backend: 'sqlite-vec'/.test(server)],
  ['vector query lazily loads the embedding model', /async function vectorRank[\s\S]*await embedder\.ensurePipeline\(\)/.test(server)],
  ['vector repair no longer forces a full re-embed', !/rebuild-vectors[\s\S]{0,1800}force: Boolean\(body\.force\)/.test(server)],
  ['vector repair reconciles sqlite rows precisely', /function reconcileVectorIndex\([\s\S]*DELETE FROM chunk_embeddings WHERE chunk_id=\?[\s\S]*INSERT INTO chunk_embeddings\(chunk_id, embedding\)/.test(store)],
  ['UI describes deferred persisted vectors without an error state', html.includes('向量已持久化') && html.includes('检查/修复向量')]
];

let failures = 0;
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}: ${name}`);
  if (!pass) failures++;
}
if (failures) process.exit(1);
