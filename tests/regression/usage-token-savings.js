/**
 * Token-saving metrics must include both archive dedupe and retrieval context
 * reduction, and the system overview must scope the metric to the selected project.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const TEST_DB_PATH = path.join(__dirname, `temp-token-savings-${Date.now()}.db`);
process.env.AI_VAULT_DB = TEST_DB_PATH;

const store = require('../../store');

function cleanup() {
  try { store.getDb().close(); } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TEST_DB_PATH + suffix); } catch {}
  }
}

try {
  store.migrateSchema();
  store.recordUsageEvent({
    eventType: 'retrieval',
    source: '/api/retrieve',
    projectId: 'project-a',
    success: 1,
    metadata: { bytesAvoided: 401 }
  });
  store.recordUsageEvent({
    eventType: 'archive_dedupe',
    source: '/api/archive/proposals/review-candidates/resolve',
    projectId: 'project-a',
    success: 1,
    metadata: { estimatedTokensSaved: 17 }
  });
  store.recordUsageEvent({
    eventType: 'retrieval',
    source: '/api/retrieve',
    projectId: 'project-b',
    success: 1,
    metadata: { bytesAvoided: 800 }
  });

  const summaryA = store.getUsageSummary({ range: '7d', project: 'project-a' });
  assert.strictEqual(summaryA.tokens.retrievalEstimatedSaved, 101, 'retrieval bytes must be converted to estimated tokens');
  assert.strictEqual(summaryA.tokens.dedupeEstimatedSaved, 17, 'dedupe estimate must remain separately observable');
  assert.strictEqual(summaryA.tokens.estimatedSaved, 118, 'total estimate must include retrieval and dedupe savings');

  const summaryB = store.getUsageSummary({ range: '7d', project: 'project-b' });
  assert.strictEqual(summaryB.tokens.estimatedSaved, 200, 'project filtering must isolate retrieval savings');

  const event = store.getRecentUsageEvents({ project: 'project-a', limit: 10 })
    .find(item => item.eventType === 'retrieval');
  assert.strictEqual(event.metadata.bytesAvoided, 401, 'retrieval bytesAvoided must survive telemetry sanitization');

  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /usage\/summary\?range=7d&project='\+encodeURIComponent\(state\.project\.id\)/,
    'system overview token card must query the selected project, not personal-vault');
  assert.doesNotMatch(html, /usage\/summary\?range=7d&project=personal-vault/,
    'system overview must not hard-code personal-vault');
  assert.match(html, /render\(\);await window\.loadSystemOverview\?\.\(\)/,
    'switching projects must refresh the scoped system-overview statistic');

  const serverSource = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
  assert.match(serverSource, /bytesAvoided: proof\.bytesAvoided/,
    'retrieval telemetry must persist the measured proof value');

  console.log('✅ usage token savings regression passed');
} finally {
  cleanup();
}
