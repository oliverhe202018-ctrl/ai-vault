const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { CodeGraph } = require('@colbymchenry/codegraph');

const PROJECT_ROOT = 'D:\\project\\city-lord';
const CODEGRAPH_DIR = path.join(PROJECT_ROOT, '.codegraph');
const DB_PATH = path.join(CODEGRAPH_DIR, 'codegraph.db');

async function main() {
  console.log('[REAL_ALGO_CALL] START_POC_CODEGRAPH');
  console.log(`[REAL_ALGO_CALL] Target project root: ${PROJECT_ROOT}`);

  // 1. Initial State Check
  const alreadyInitialized = CodeGraph.isInitialized(PROJECT_ROOT);
  console.log(`[REAL_ALGO_CALL] Is initialized beforehand: ${alreadyInitialized}`);

  let cg;
  if (!alreadyInitialized) {
    console.log('[REAL_ALGO_CALL] Initializing CodeGraph (without immediate indexing)...');
    const initStart = performance.now();
    cg = await CodeGraph.init(PROJECT_ROOT, { index: false });
    const initDuration = (performance.now() - initStart).toFixed(2);
    console.log(`[REAL_ALGO_CALL] CodeGraph.init completed in ${initDuration}ms`);
  } else {
    console.log('[REAL_ALGO_CALL] Opening existing CodeGraph instance...');
    cg = await CodeGraph.open(PROJECT_ROOT);
  }

  // 2. Perform Full Indexing (indexAll)
  console.log('[REAL_ALGO_CALL] Executing indexAll()...');
  const indexStartTime = performance.now();
  let progressCount = 0;
  const indexResult = await cg.indexAll({
    onProgress: (p) => {
      progressCount++;
      if (progressCount % 500 === 0 || p.current === p.total) {
        console.log(`[REAL_ALGO_CALL] Progress: ${p.phase} - ${p.current}/${p.total} (${p.file || ''})`);
      }
    }
  });
  const indexEndTime = performance.now();
  const totalIndexDurationMs = (indexEndTime - indexStartTime).toFixed(2);

  console.log(`[REAL_ALGO_CALL] indexAll finished. Total elapsed time: ${totalIndexDurationMs}ms`);
  console.log('[REAL_ALGO_CALL] RAW_INDEX_RESULT:');
  console.log(JSON.stringify(indexResult, null, 2));

  // 3. Filesystem Footprint Measurement
  console.log('[REAL_ALGO_CALL] Measuring .codegraph filesystem footprint...');
  const filesInDir = fs.readdirSync(CODEGRAPH_DIR);
  let totalSizeBytes = 0;
  const fileFootprint = [];

  for (const file of filesInDir) {
    const fullPath = path.join(CODEGRAPH_DIR, file);
    const stat = fs.statSync(fullPath);
    totalSizeBytes += stat.size;
    fileFootprint.push({
      fileName: file,
      sizeBytes: stat.size,
      sizeKB: (stat.size / 1024).toFixed(2),
      sizeMB: (stat.size / (1024 * 1024)).toFixed(2)
    });
  }

  console.log('[REAL_ALGO_CALL] RAW_FILE_FOOTPRINT:');
  console.log(JSON.stringify({
    directory: CODEGRAPH_DIR,
    files: fileFootprint,
    totalSizeBytes,
    totalSizeMB: (totalSizeBytes / (1024 * 1024)).toFixed(2)
  }, null, 2));

  // 4. Test Incremental Sync
  console.log('[REAL_ALGO_CALL] Testing incremental sync()...');
  const syncStartTime = performance.now();
  const syncResult = await cg.sync();
  const syncEndTime = performance.now();
  const syncDurationMs = (syncEndTime - syncStartTime).toFixed(2);

  console.log(`[REAL_ALGO_CALL] sync finished in ${syncDurationMs}ms`);
  console.log('[REAL_ALGO_CALL] RAW_SYNC_RESULT:');
  console.log(JSON.stringify(syncResult, null, 2));

  // 5. Graph Statistics and Detected Frameworks
  console.log('[REAL_ALGO_CALL] Retrieving getStats() and frameworks...');
  const stats = cg.getStats();
  const frameworks = cg.getDetectedFrameworks();
  console.log('[REAL_ALGO_CALL] RAW_GRAPH_STATS:');
  console.log(JSON.stringify(stats, null, 2));
  console.log('[REAL_ALGO_CALL] RAW_DETECTED_FRAMEWORKS:');
  console.log(JSON.stringify(frameworks, null, 2));

  // 6. Direct SQLite Inspection & Cross-Query Check
  console.log('[REAL_ALGO_CALL] Inspecting SQLite database directly via better-sqlite3...');
  const db = new Database(DB_PATH, { readonly: true });
  
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  console.log('[REAL_ALGO_CALL] SQLite Tables:');
  console.log(JSON.stringify(tables, null, 2));

  const nodesTableInfo = db.prepare("PRAGMA table_info(nodes)").all();
  const edgesTableInfo = db.prepare("PRAGMA table_info(edges)").all();
  const filesTableInfo = db.prepare("PRAGMA table_info(files)").all();

  console.log('[REAL_ALGO_CALL] Nodes schema:');
  console.log(JSON.stringify(nodesTableInfo.map(c => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk })), null, 2));

  // Breakdown by language and path prefix in nodes
  const nodesByLang = db.prepare("SELECT language, count(*) as count FROM nodes GROUP BY language ORDER BY count DESC").all();
  console.log('[REAL_ALGO_CALL] Nodes count by language in SQLite:');
  console.log(JSON.stringify(nodesByLang, null, 2));

  // Subproject check: city-lord-app
  const cityLordAppNodesCount = db.prepare("SELECT count(*) as count FROM nodes WHERE file_path LIKE 'city-lord-app/%'").get();
  console.log(`[REAL_ALGO_CALL] Subproject city-lord-app nodes count: ${cityLordAppNodesCount.count}`);

  const cityLordAppSample = db.prepare("SELECT id, kind, name, file_path, language, start_line FROM nodes WHERE file_path LIKE 'city-lord-app/%' LIMIT 5").all();
  console.log('[REAL_ALGO_CALL] city-lord-app sample nodes:');
  console.log(JSON.stringify(cityLordAppSample, null, 2));

  // Frontend vs Backend breakdown
  const frontendCount = db.prepare(`
    SELECT count(*) as count FROM nodes 
    WHERE file_path LIKE 'components/%' 
       OR file_path LIKE 'app/(%)' 
       OR file_path LIKE 'hooks/%'
       OR file_path LIKE 'styles/%'
  `).get();

  const backendCount = db.prepare(`
    SELECT count(*) as count FROM nodes 
    WHERE file_path LIKE 'app/api/%' 
       OR file_path LIKE 'lib/%' 
       OR file_path LIKE 'vps-worker/%'
       OR file_path LIKE 'scripts/%'
       OR file_path LIKE 'prisma/%'
  `).get();

  console.log(`[REAL_ALGO_CALL] Frontend nodes estimate: ${frontendCount.count}, Backend nodes estimate: ${backendCount.count}`);

  // 7. Symbol API Sampling
  console.log('[REAL_ALGO_CALL] Sampling symbols via programmatic API...');

  // Sample function node
  const functionNodes = cg.getNodesByKind('function');
  const sampleFunction = functionNodes.length > 0 ? functionNodes[0] : null;
  console.log('[REAL_ALGO_CALL] SAMPLE_FUNCTION_NODE:');
  console.log(JSON.stringify(sampleFunction, null, 2));

  // Sample class or interface node
  const classNodes = cg.getNodesByKind('class');
  const interfaceNodes = cg.getNodesByKind('interface');
  const sampleClassOrInterface = classNodes.length > 0 ? classNodes[0] : (interfaceNodes.length > 0 ? interfaceNodes[0] : null);
  console.log('[REAL_ALGO_CALL] SAMPLE_CLASS_OR_INTERFACE_NODE:');
  console.log(JSON.stringify(sampleClassOrInterface, null, 2));

  // Sample route or component node
  const componentNodes = cg.getNodesByKind('component');
  const routeNodes = cg.getNodesByKind('route');
  console.log(`[REAL_ALGO_CALL] Total components: ${componentNodes.length}, Total routes: ${routeNodes.length}`);
  console.log('[REAL_ALGO_CALL] SAMPLE_COMPONENT_NODE:');
  console.log(JSON.stringify(componentNodes.length > 0 ? componentNodes[0] : null, null, 2));
  console.log('[REAL_ALGO_CALL] SAMPLE_ROUTE_NODE:');
  console.log(JSON.stringify(routeNodes.length > 0 ? routeNodes[0] : null, null, 2));

  // Sample Callers / Callees / Impact
  if (sampleFunction) {
    const callers = cg.getCallers(sampleFunction.id);
    const callees = cg.getCallees(sampleFunction.id);
    console.log(`[REAL_ALGO_CALL] Callers for ${sampleFunction.name}: ${callers.length}`);
    console.log('[REAL_ALGO_CALL] SAMPLE_CALLERS:');
    console.log(JSON.stringify(callers.slice(0, 3), null, 2));
    console.log(`[REAL_ALGO_CALL] Callees for ${sampleFunction.name}: ${callees.length}`);
    console.log('[REAL_ALGO_CALL] SAMPLE_CALLEES:');
    console.log(JSON.stringify(callees.slice(0, 3), null, 2));
  }

  // Find a function with non-zero callers
  const nodeWithCallers = db.prepare(`
    SELECT source, target, kind FROM edges WHERE kind = 'calls' LIMIT 1
  `).get();
  if (nodeWithCallers) {
    console.log('[REAL_ALGO_CALL] SAMPLE_CALL_EDGE:');
    console.log(JSON.stringify(nodeWithCallers, null, 2));
    const callerNode = cg.getNode(nodeWithCallers.source);
    const calleeNode = cg.getNode(nodeWithCallers.target);
    console.log('[REAL_ALGO_CALL] Edge Source Node:');
    console.log(JSON.stringify(callerNode, null, 2));
    console.log('[REAL_ALGO_CALL] Edge Target Node:');
    console.log(JSON.stringify(calleeNode, null, 2));

    const impact = cg.getImpactRadius(nodeWithCallers.target, 2);
    console.log(`[REAL_ALGO_CALL] Impact radius nodes for target ${nodeWithCallers.target}: ${impact.nodes ? impact.nodes.length : 0}`);
  }

  // 8. Search and Segment match test
  console.log('[REAL_ALGO_CALL] Testing searchNodes and getSegmentMatches...');
  const searchResults = cg.searchNodes('territory', { limit: 5 });
  console.log('[REAL_ALGO_CALL] SAMPLE_SEARCH_RESULTS for "territory":');
  console.log(JSON.stringify(searchResults.map(r => ({
    nodeId: r.node.id,
    name: r.node.name,
    kind: r.node.kind,
    filePath: r.node.filePath,
    score: r.score
  })), null, 2));

  const segmentMatches = cg.getSegmentMatches(['territory', 'battle', 'user', 'city']);
  console.log('[REAL_ALGO_CALL] SAMPLE_SEGMENT_MATCHES:');
  console.log(JSON.stringify(segmentMatches.slice(0, 8), null, 2));

  // 9. AI Vault SQL Interoperability Test
  console.log('[REAL_ALGO_CALL] Testing SQL cross-query capability between AI Vault and CodeGraph...');
  const vaultDbPath = path.join(__dirname, '..', 'data', 'vault.db');
  if (fs.existsSync(vaultDbPath)) {
    const testVaultDb = new Database(vaultDbPath, { readonly: true });
    testVaultDb.prepare(`ATTACH DATABASE ? AS cg`).run(DB_PATH);
    const joinedTest = testVaultDb.prepare(`
      SELECT p.id as project_id, p.name as project_name, count(cgn.id) as cg_node_count
      FROM projects p
      LEFT JOIN cg.nodes cgn ON 1=1
      WHERE p.name = 'city-lord'
      GROUP BY p.id
    `).get();
    console.log('[REAL_ALGO_CALL] Cross-database query result (vault.db + city-lord.codegraph):');
    console.log(JSON.stringify(joinedTest, null, 2));
    testVaultDb.close();
  } else {
    console.log(`[REAL_ALGO_CALL] vault.db not found at ${vaultDbPath}, skipped attach test.`);
  }

  db.close();
  cg.close();
  console.log('[REAL_ALGO_CALL] CodeGraph connection closed successfully.');
  console.log('[REAL_ALGO_CALL] END_POC_CODEGRAPH');
}

main().catch(err => {
  console.error('[REAL_ALGO_CALL] ERROR in POC execution:', err);
  process.exit(1);
});
