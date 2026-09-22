const Database = require('better-sqlite3');
const db = new Database('D:/project/city-lord/.codegraph/codegraph.db');

const missingFileNodes = db.prepare(`
  SELECT f.path, f.language, f.size, f.node_count, f.errors
  FROM files f
  LEFT JOIN nodes n ON n.kind = 'file' AND n.file_path = f.path
  WHERE n.id IS NULL
`).all();

console.log('[REAL_ALGO_CALL] Missing file nodes count:', missingFileNodes.length);
console.log('[REAL_ALGO_CALL] Missing files list:');
console.log(JSON.stringify(missingFileNodes, null, 2));

for (const mf of missingFileNodes) {
  const innerNodes = db.prepare('SELECT id, kind, name FROM nodes WHERE file_path = ?').all(mf.path);
  console.log('[REAL_ALGO_CALL] Total nodes inside ' + mf.path + ':', innerNodes.length);
}
