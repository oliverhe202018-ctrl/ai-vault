const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { CodeGraph } = require('@colbymchenry/codegraph');

const PROJECT_ROOT = 'D:\\project\\city-lord';
const CODEGRAPH_DB = path.join(PROJECT_ROOT, '.codegraph', 'codegraph.db');
const VAULT_DB = path.join(__dirname, '..', 'vault.db');

async function run() {
  console.log('[REAL_ALGO_CALL] START_POC_DETAILS');

  const cg = await CodeGraph.open(PROJECT_ROOT);
  const stats = cg.getStats();
  const frameworks = cg.getDetectedFrameworks();
  
  console.log('[REAL_ALGO_CALL] CODEGRAPH_STATS:');
  console.log(JSON.stringify(stats, null, 2));

  console.log('[REAL_ALGO_CALL] DETECTED_FRAMEWORKS:');
  console.log(JSON.stringify(frameworks, null, 2));

  // Open codegraph.db directly
  const cgDb = new Database(CODEGRAPH_DB, { readonly: true });

  // Subproject city-lord-app breakdown
  const subprojectSummary = cgDb.prepare(`
    SELECT 
      CASE 
        WHEN file_path LIKE 'city-lord-app/%' THEN 'city-lord-app (subproject)'
        ELSE 'city-lord (root project)'
      END as module,
      count(*) as total_nodes,
      count(DISTINCT file_path) as total_files
    FROM nodes
    GROUP BY module
  `).all();
  console.log('[REAL_ALGO_CALL] SUBPROJECT_BREAKDOWN:');
  console.log(JSON.stringify(subprojectSummary, null, 2));

  // Subproject languages
  const subprojectLanguages = cgDb.prepare(`
    SELECT language, count(*) as nodes_count
    FROM nodes
    WHERE file_path LIKE 'city-lord-app/%'
    GROUP BY language
    ORDER BY nodes_count DESC
  `).all();
  console.log('[REAL_ALGO_CALL] SUBPROJECT_LANGUAGES:');
  console.log(JSON.stringify(subprojectLanguages, null, 2));

  // Root project languages
  const rootLanguages = cgDb.prepare(`
    SELECT language, count(*) as nodes_count
    FROM nodes
    WHERE file_path NOT LIKE 'city-lord-app/%'
    GROUP BY language
    ORDER BY nodes_count DESC
  `).all();
  console.log('[REAL_ALGO_CALL] ROOT_PROJECT_LANGUAGES:');
  console.log(JSON.stringify(rootLanguages, null, 2));

  // Sample nodes by kinds
  const sampleFunction = cgDb.prepare(`
    SELECT * FROM nodes WHERE kind = 'function' AND file_path LIKE 'lib/%' LIMIT 1
  `).get();
  console.log('[REAL_ALGO_CALL] SAMPLE_BACKEND_FUNCTION_NODE (raw SQLite row):');
  console.log(JSON.stringify(sampleFunction, null, 2));

  const sampleRoute = cgDb.prepare(`
    SELECT * FROM nodes WHERE kind = 'route' LIMIT 1
  `).get();
  console.log('[REAL_ALGO_CALL] SAMPLE_ROUTE_NODE (raw SQLite row):');
  console.log(JSON.stringify(sampleRoute, null, 2));

  const sampleComponent = cgDb.prepare(`
    SELECT * FROM nodes WHERE kind = 'component' LIMIT 1
  `).get();
  console.log('[REAL_ALGO_CALL] SAMPLE_COMPONENT_NODE (raw SQLite row):');
  console.log(JSON.stringify(sampleComponent, null, 2));

  const sampleSubprojectNode = cgDb.prepare(`
    SELECT * FROM nodes WHERE file_path LIKE 'city-lord-app/%' AND kind = 'function' LIMIT 1
  `).get();
  console.log('[REAL_ALGO_CALL] SAMPLE_SUBPROJECT_NODE (raw SQLite row):');
  console.log(JSON.stringify(sampleSubprojectNode, null, 2));

  // Sample call edge with source and target
  const sampleCallEdge = cgDb.prepare(`
    SELECT e.id, e.source, e.target, e.kind, e.metadata, e.line, e.col,
           sn.name as source_name, sn.file_path as source_file,
           tn.name as target_name, tn.file_path as target_file
    FROM edges e
    JOIN nodes sn ON sn.id = e.source
    JOIN nodes tn ON tn.id = e.target
    WHERE e.kind = 'calls'
    LIMIT 1
  `).get();
  console.log('[REAL_ALGO_CALL] SAMPLE_CALL_EDGE_WITH_SYMBOLS:');
  console.log(JSON.stringify(sampleCallEdge, null, 2));

  // Programmatic API search sample
  const apiSearch = cg.searchNodes('Faction', { limit: 3 });
  console.log('[REAL_ALGO_CALL] PROGRAMMATIC_SEARCH_NODES_SAMPLE:');
  console.log(JSON.stringify(apiSearch, null, 2));

  // Cross-Database ATTACH query with vault.db
  console.log('[REAL_ALGO_CALL] TESTING_CROSS_DB_ATTACH:');
  const vDb = new Database(VAULT_DB, { readonly: true });
  vDb.prepare("ATTACH DATABASE ? AS cl_cg").run(CODEGRAPH_DB);

  const crossDbResult = vDb.prepare(`
    SELECT 
      p.id as vault_project_id,
      p.name as vault_project_name,
      json_extract(p.settings_json, '$.projectRoot') as configured_root,
      (SELECT count(*) FROM cl_cg.nodes) as cg_total_nodes,
      (SELECT count(*) FROM cl_cg.edges) as cg_total_edges,
      (SELECT count(*) FROM cl_cg.files) as cg_total_files
    FROM projects p
    WHERE p.name = 'city-lord'
  `).get();
  console.log('[REAL_ALGO_CALL] CROSS_DB_ATTACH_RESULT:');
  console.log(JSON.stringify(crossDbResult, null, 2));

  // Test checking a note or keyword match against CodeGraph symbols
  const testSymbolCheck = vDb.prepare(`
    SELECT 
      cgn.name as matched_symbol,
      cgn.kind,
      cgn.file_path,
      cgn.language,
      cgn.start_line
    FROM cl_cg.nodes cgn
    WHERE cgn.name IN ('calculateFactionChangeEligibility', 'Territory', 'FogLayer', 'ClubChatView')
    ORDER BY cgn.name
  `).all();
  console.log('[REAL_ALGO_CALL] SYMBOL_RESOLUTION_IN_CROSS_DB:');
  console.log(JSON.stringify(testSymbolCheck, null, 2));

  vDb.close();
  cgDb.close();
  cg.close();

  console.log('[REAL_ALGO_CALL] END_POC_DETAILS');
}

run().catch(err => {
  console.error('[REAL_ALGO_CALL] ERROR:', err);
  process.exit(1);
});
