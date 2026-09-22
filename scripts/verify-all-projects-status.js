const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const db = new Database('vault.db');
const projects = [
  { name: 'by', root: 'D:\\project\\by' },
  { name: 'city-lord', root: 'D:\\project\\city-lord' },
  { name: 'city-lord-app', root: 'D:\\project\\city-lord-app' },
  { name: 'earthgame', root: 'D:\\project\\earthgame' },
  { name: 'Sanya-project', root: 'D:\\project\\Sanya-project' },
  { name: 'wwtp-ai-copilot', root: 'D:\\project\\wwtp-ai-copilot' },
  { name: 'eth-ol', root: 'D:\\project\\eth-ol' }
];

const summary = [];
let totalDiskBytes = 0;
let totalNodes = 0;
let totalEdges = 0;

for (const p of projects) {
  const row = db.prepare('SELECT id, name, code_index_status, code_index_node_count, code_index_edge_count, code_index_last_synced_at FROM projects WHERE name = ?').get(p.name);
  const dbPath = path.join(p.root, '.codegraph', 'codegraph.db');
  let dbSizeBytes = 0;
  if (fs.existsSync(dbPath)) {
    dbSizeBytes = fs.statSync(dbPath).size;
  }
  totalDiskBytes += dbSizeBytes;
  totalNodes += (row.code_index_node_count || 0);
  totalEdges += (row.code_index_edge_count || 0);

  summary.push({
    name: p.name,
    id: row.id,
    status: row.code_index_status,
    nodeCount: row.code_index_node_count,
    edgeCount: row.code_index_edge_count,
    dbSizeBytes,
    dbSizeMB: Number((dbSizeBytes / (1024 * 1024)).toFixed(2)),
    lastSyncedAt: row.code_index_last_synced_at
  });
}

console.log('[REAL_ALGO_CALL] TOTAL_SUMMARY_TABLE:');
console.log(JSON.stringify({
  projects: summary,
  totals: {
    projectCount: summary.length,
    allSuccessful: summary.every(s => s.status === 'success'),
    totalNodes,
    totalEdges,
    totalDiskBytes,
    totalDiskMB: Number((totalDiskBytes / (1024 * 1024)).toFixed(2))
  }
}, null, 2));

db.close();
