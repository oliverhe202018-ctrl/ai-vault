const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { CodeGraph } = require('@colbymchenry/codegraph');

const KNOWN_PATHS = {
  'by': 'D:\\project\\by',
  'city-lord': 'D:\\project\\city-lord',
  'city-lord-app': 'D:\\project\\city-lord-app',
  'earthgame': 'D:\\project\\earthgame',
  'Sanya-project': 'D:\\project\\Sanya-project',
  'wwtp-ai-copilot': 'D:\\project\\wwtp-ai-copilot',
  'eth-ol': 'D:\\project\\eth-ol'
};

const projectName = process.argv[2];
if (!projectName || !KNOWN_PATHS[projectName]) {
  console.error(`Usage: node index-project-executor.js <${Object.keys(KNOWN_PATHS).join('|')}>`);
  process.exit(1);
}

const projectRoot = KNOWN_PATHS[projectName];
const vaultDbPath = path.join(__dirname, '..', 'vault.db');

async function execute() {
  console.log(`[REAL_ALGO_CALL] START_INDEX_PROJECT: ${projectName}`);
  console.log(`[REAL_ALGO_CALL] Project root path: ${projectRoot}`);

  const vaultDb = new Database(vaultDbPath);
  const projectRow = vaultDb.prepare('SELECT * FROM projects WHERE name = ?').get(projectName);
  if (!projectRow) {
    throw new Error(`Project row not found in vault.db for ${projectName}`);
  }

  // Ensure rootPath is saved in settings_json if missing
  let settings = {};
  try { settings = JSON.parse(projectRow.settings_json || '{}'); } catch (e) {}
  if (!settings.projectRoot) {
    settings.projectRoot = projectRoot;
    vaultDb.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify(settings), projectRow.id);
  }

  const codegraphDir = path.join(projectRoot, '.codegraph');
  const dbFile = path.join(codegraphDir, 'codegraph.db');

  let cg;
  const initStart = performance.now();
  if (!CodeGraph.isInitialized(projectRoot)) {
    console.log(`[REAL_ALGO_CALL] Initializing CodeGraph in ${projectRoot}...`);
    cg = await CodeGraph.init(projectRoot, { index: false });
  } else {
    console.log(`[REAL_ALGO_CALL] Opening existing CodeGraph in ${projectRoot}...`);
    cg = await CodeGraph.open(projectRoot);
  }
  const initTimeMs = (performance.now() - initStart).toFixed(2);

  console.log(`[REAL_ALGO_CALL] Running indexAll() for ${projectName}...`);
  const indexStart = performance.now();
  let indexResult;
  try {
    indexResult = await cg.indexAll();
  } catch (err) {
    const durationMs = (performance.now() - indexStart).toFixed(2);
    console.error(`[REAL_ALGO_CALL] Indexing failed for ${projectName}:`, err.message);
    vaultDb.prepare(`
      UPDATE projects 
      SET code_index_status = 'failed',
          code_index_last_synced_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), projectRow.id);
    vaultDb.close();
    if (cg) cg.close();
    process.exit(1);
  }
  const indexWallDurationMs = (performance.now() - indexStart).toFixed(2);

  // Measure filesystem footprint
  let totalSizeBytes = 0;
  const filesList = [];
  if (fs.existsSync(codegraphDir)) {
    const entries = fs.readdirSync(codegraphDir);
    for (const entry of entries) {
      const full = path.join(codegraphDir, entry);
      const stat = fs.statSync(full);
      totalSizeBytes += stat.size;
      filesList.push({
        fileName: entry,
        sizeBytes: stat.size,
        sizeKB: (stat.size / 1024).toFixed(2),
        sizeMB: (stat.size / (1024 * 1024)).toFixed(2)
      });
    }
  }

  const stats = cg.getStats();
  const frameworks = cg.getDetectedFrameworks();
  const syncedAt = new Date().toISOString();

  // Update vault.db
  vaultDb.prepare(`
    UPDATE projects 
    SET code_index_status = 'success',
        code_index_last_synced_at = ?,
        code_index_node_count = ?,
        code_index_edge_count = ?
    WHERE id = ?
  `).run(syncedAt, stats.nodeCount, stats.edgeCount, projectRow.id);

  cg.close();
  vaultDb.close();

  const report = {
    projectName,
    projectId: projectRow.id,
    projectRoot,
    status: indexResult.success ? 'success' : 'failed',
    initTimeMs: Number(initTimeMs),
    indexWallDurationMs: Number(indexWallDurationMs),
    engineDurationMs: indexResult.durationMs,
    filesIndexed: indexResult.filesIndexed,
    filesSkipped: indexResult.filesSkipped,
    filesErrored: indexResult.filesErrored,
    nodesCreated: stats.nodeCount,
    edgesCreated: stats.edgeCount,
    filesByLanguage: stats.filesByLanguage,
    detectedFrameworks: frameworks,
    footprint: {
      directory: codegraphDir,
      files: filesList,
      totalSizeBytes,
      totalSizeMB: Number((totalSizeBytes / (1024 * 1024)).toFixed(2))
    },
    syncedAt
  };

  console.log(`[REAL_ALGO_CALL] PROJECT_INDEX_REPORT_JSON:`);
  console.log(JSON.stringify(report, null, 2));
  console.log(`[REAL_ALGO_CALL] END_INDEX_PROJECT: ${projectName}`);
}

execute().catch(err => {
  console.error(`[REAL_ALGO_CALL] UNCAUGHT_ERROR for ${projectName}:`, err);
  process.exit(1);
});
