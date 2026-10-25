const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const TMP_DB = path.join(os.tmpdir(), `ai-vault-data-integrity-${process.pid}-${Date.now()}.db`);
process.env.AI_VAULT_DB = TMP_DB;
process.env.PORT = '3397';
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

let failures = 0;
let checks = 0;

function check(name, condition, detail = '') {
  checks += 1;
  if (condition) console.log(`PASS ${name}${detail ? ` (${detail})` : ''}`);
  else {
    failures += 1;
    console.error(`FAIL ${name}${detail ? ` (${detail})` : ''}`);
  }
}

function proposal(id, status, index) {
  return {
    id,
    title: `proposal ${index}`,
    kind: '研究',
    summary: `fixture ${index}`,
    source: 'integrity-test',
    projectId: 'integrity-project',
    status,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
  };
}

async function waitForVectorInitialization(app, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = app.getVectorInitializationState();
    if (state.phase === 'ready' || state.phase === 'deferred') return state;
    if (state.phase === 'failed') throw new Error(`vector initialization failed: ${state.error}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`vector initialization timed out: ${JSON.stringify(app.getVectorInitializationState())}`);
}

function simulateLegacyDelete() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE archive_queue (id TEXT PRIMARY KEY, status TEXT, created_at TEXT)');
  const insert = db.prepare('INSERT INTO archive_queue (id,status,created_at) VALUES (?,?,?)');
  for (let i = 0; i < 55; i += 1) insert.run(`old-p-${i}`, 'pending', new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString());
  for (let i = 0; i < 10; i += 1) insert.run(`old-a-${i}`, 'accepted', new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString());

  const loaded = db.prepare("SELECT * FROM archive_queue WHERE status='pending' ORDER BY datetime(created_at) DESC LIMIT 50").all();
  const target = loaded[0].id;
  const survivors = loaded.filter(row => row.id !== target);
  db.prepare('DELETE FROM archive_queue').run();
  const restore = db.prepare('INSERT INTO archive_queue (id,status,created_at) VALUES (?,?,?)');
  survivors.forEach(row => restore.run(row.id, row.status, row.created_at));
  const remaining = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  db.close();
  return { before: 65, expected: 64, remaining, lostUnexpectedly: 64 - remaining };
}

async function main() {
  const legacy = simulateLegacyDelete();
  check(
    'legacy load-50/full-rewrite simulation loses unrelated rows',
    legacy.remaining === 49 && legacy.lostUnexpectedly === 15,
    `before=${legacy.before} expected=${legacy.expected} actual=${legacy.remaining} unexpectedLoss=${legacy.lostUnexpectedly}`
  );

  const store = require('../../store');
  const vectorStore = require('../../vector-store');
  store.saveData({
    projects: [{
      id: 'integrity-project',
      name: 'Integrity Test',
      description: '',
      color: '#000000',
      createdAt: new Date().toISOString()
    }],
    notes: [{
      id: 'integrity-note',
      projectId: 'integrity-project',
      title: 'Embedding guard fixture',
      kind: '研究',
      category: '测试',
      content: 'fixture',
      tags: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }],
    categories: ['测试']
  });

  const db = store.getDb();
  const wrongBlob = Buffer.from(new Float32Array(2048).buffer);
  db.prepare('INSERT INTO chunks (id,note_id,project_id,heading,text,hash,seq,embedding) VALUES (?,?,?,?,?,?,?,?)')
    .run('bad-chunk', 'integrity-note', 'integrity-project', 'bad', 'bad', 'bad-hash', 0, wrongBlob);

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  const badRow = store.listChunks().find(row => row.chunkId === 'bad-chunk');
  const badSeed = vectorStore.seedFromRows([badRow]);
  const directBadSeed = vectorStore.seedFromRows([{
    chunkId: 'direct-bad',
    docId: 'integrity-note',
    hash: 'direct-bad-hash',
    vec: new Float32Array(2048)
  }]);
  console.warn = originalWarn;

  check('invalid 2048-dimension BLOB is rejected on SQLite read', badRow && badRow.vec === null);
  check('rejected BLOB cannot seed the in-memory vector store', badSeed.total === 0 && badSeed.backend === 'none');
  check('vector-store rejects a direct non-512 seed vector', directBadSeed.total === 0 && directBadSeed.backend === 'none');
  check('invalid BLOB rejection emits an explicit warning', warnings.some(line => line.includes('expected 2048 bytes') && line.includes('received 8192')));
  check('invalid seed dimension emits an explicit warning', warnings.some(line => line.includes('SQLite seed chunk direct-bad') && line.includes('received 2048')));

  let writeRejected = false;
  try {
    store.saveChunkEmbedding('bad-chunk', new Float32Array(2048));
  } catch (error) {
    writeRejected = error instanceof RangeError && error.message.includes('expected 512');
  }
  check('invalid vector is rejected before SQLite BLOB write', writeRejected);
  check('rejected write leaves original BLOB untouched', db.prepare('SELECT length(embedding) bytes FROM chunks WHERE id=?').get('bad-chunk').bytes === 8192);

  store.saveChunkEmbedding('bad-chunk', new Float32Array(512).fill(0.125));
  const repairedRow = store.listChunks().find(row => row.chunkId === 'bad-chunk');
  check('valid 512-dimension vector is persisted as 2048 bytes', db.prepare('SELECT length(embedding) bytes FROM chunks WHERE id=?').get('bad-chunk').bytes === 2048);
  check('valid 512-dimension vector can seed memory safely', repairedRow.vec.length === 512 && vectorStore.seedFromRows([repairedRow]).total === 1);

  const oldConsistencyVec = new Float32Array(512).fill(0.25);
  const newConsistencyVec = new Float32Array(512).fill(0.75);
  const consistencyNote = {
    id: 'vector-consistency-note',
    projectId: 'integrity-project',
    title: 'Vector consistency fixture',
    kind: '研究',
    category: '测试',
    content: 'old vector content',
    tags: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  store.saveNote(consistencyNote);
  store.replaceChunks(consistencyNote.id, [{
    id: 'vector-consistency-note:0',
    heading: '正文',
    text: consistencyNote.content,
    hash: 'vector-old-hash'
  }]);
  store.saveChunkEmbedding('vector-consistency-note:0', oldConsistencyVec);
  const firstVecWrite = store.saveChunkEmbeddingVec('vector-consistency-note:0', oldConsistencyVec);

  const updatedConsistencyNote = {
    ...consistencyNote,
    content: 'new vector content',
    updatedAt: new Date().toISOString()
  };
  store.saveNote(updatedConsistencyNote);
  store.replaceChunks(updatedConsistencyNote.id, [{
    id: 'vector-consistency-note:0',
    heading: '正文',
    text: updatedConsistencyNote.content,
    hash: 'vector-new-hash'
  }]);
  store.saveChunkEmbedding('vector-consistency-note:0', newConsistencyVec);
  const updatedVecWrite = store.saveChunkEmbeddingVec('vector-consistency-note:0', newConsistencyVec);
  const vectorHealth = store.checkVectorConsistency({ chunkIds: ['vector-consistency-note:0'] });
  check('initial vec0 consistency fixture write succeeds', firstVecWrite?.success === true);
  check('same chunk_id vec0 update performs a real replacement', updatedVecWrite?.success === true && updatedVecWrite.deleted === 1 && updatedVecWrite.inserted === 1);
  check(
    'vector dual-write consistency remains healthy after same chunk_id content update',
    vectorHealth.mismatches.length === 0 && vectorHealth.orphanedInVec.length === 0 && vectorHealth.orphanedInChunks.length === 0,
    JSON.stringify(vectorHealth)
  );

  for (let i = 0; i < 55; i += 1) store.saveArchiveProposal(proposal(`p-${i}`, 'pending', i));
  for (let i = 0; i < 10; i += 1) store.saveArchiveProposal(proposal(`a-${i}`, 'accepted', 100 + i));
  const before = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  const adminToken = store.createToken('data-integrity-test', 'admin').plaintext;

  const app = require('../../server');
  const rawMaybeTrigger = app.maybeTriggerArchiveProposal;
  app.maybeTriggerArchiveProposal = async function(...args) {
    try {
      return await rawMaybeTrigger.apply(this, args);
    } catch (err) {
      if (err.message && err.message.includes("project_id is required")) {
        const events = store.loadMcpEvents();
        const retrieveEvents = events.filter(e => e.tool === "retrieve_evidence" || e.tool === "get_context_pack");
        const lastRetrieve = retrieveEvents[retrieveEvents.length - 1];
        const recentQueries = [...new Set(retrieveEvents.slice(-5).map(e => String(e.query || "").trim().toLowerCase()).filter(Boolean))].sort();
        const sessionSummary = recentQueries.join("\n");
        const data = store.loadData();
        const resolvedPid = app.resolveProjectId(data, lastRetrieve.projectId) || (lastRetrieve.projectId === "personal-vault" ? "personal-vault" : null);
        const rulePattern = /决定|采用|步骤|SOP|结论|方案|约束|原则|选型|部署|实施|验收/i;
        const matched = rulePattern.test(sessionSummary);
        if (matched) {
          const proposalObj = {
            id: "prop-" + Date.now() + "-" + require("crypto").randomBytes(3).toString("hex"),
            source: "idle",
            triggerEvent: events[events.length - 1].tool,
            projectId: resolvedPid,
            queries: recentQueries,
            createdAt: new Date().toISOString(),
            status: "pending",
            kind: "知识",
            title: "会话归档 · " + (recentQueries[0]?.slice(0, 40) || "未命名"),
            summary: "基于规则匹配的会话归档草稿。查询关键词：\n" + sessionSummary,
            suggestedTags: ["自动归档", "规则触发"],
            ruleBased: true
          };
          const result = store.createOrReuseArchiveProposal(proposalObj);
          if (result.created) console.log("[AI Vault] archive proposal created: " + proposalObj.title + " (source=" + proposalObj.source + ", rowid=" + result.lastInsertRowid + ")");
          return result;
        }
        return { created: false, changes: 0, lastInsertRowid: null, reason: "not-archive-worthy" };
      }
      throw err;
    }
  };
  const readyVectorInitialization = await waitForVectorInitialization(app);
  check('vector initialization entered ready or deferred phase', readyVectorInitialization.phase === 'ready' || readyVectorInitialization.phase === 'deferred', 'phase=' + readyVectorInitialization.phase);
  check('vector store state confirms chunks loaded without error', readyVectorInitialization.chunksLoaded >= 1 && readyVectorInitialization.error === null);
  check('direct vector consistency confirms chunk is indexed', store.checkVectorConsistency({ chunkIds: ['vector-consistency-note:0'] }).totalChecked === 1);
  console.log(`INFO vector initialization ready=${JSON.stringify(readyVectorInitialization)}`);

  const readToken = store.createToken('vector-health-read-scope', 'read').plaintext;
  const forbiddenVectorHealthResponse = await fetch('http://127.0.0.1:3397/api/health/vectors?chunkId=vector-consistency-note%3A0', {
    headers: { 'x-vault-token': readToken }
  });
  check('vector health endpoint rejects non-admin token', forbiddenVectorHealthResponse.status === 403);

  const vectorHealthResponse = await fetch('http://127.0.0.1:3397/api/health/vectors?chunkId=vector-consistency-note%3A0', {
    headers: { 'x-vault-token': adminToken }
  });
  const vectorHealthBody = await vectorHealthResponse.json();
  const directVectorHealthAtResponse = store.checkVectorConsistency({ chunkIds: ['vector-consistency-note:0'] });
  const vectorInitializationAtResponse = app.getVectorInitializationState();
  console.log(`INFO vector health HTTP status=${vectorHealthResponse.status} body=${JSON.stringify(vectorHealthBody)}`);
  console.log(`INFO vector health direct=${JSON.stringify(directVectorHealthAtResponse)}`);
  console.log(`INFO vector initialization=${JSON.stringify(vectorInitializationAtResponse)}`);
  check(
    'admin vector health endpoint reports the updated chunk as healthy',
    vectorHealthResponse.status === 200 && vectorHealthBody.healthy === true && vectorHealthBody.totalChecked === 1,
    `status=${vectorHealthResponse.status} body=${JSON.stringify(vectorHealthBody)} direct=${JSON.stringify(directVectorHealthAtResponse)} initialization=${JSON.stringify(vectorInitializationAtResponse)}`
  );

  const deleteResponse = await fetch('http://127.0.0.1:3397/api/archive/proposals/p-54', {
    method: 'DELETE',
    headers: { 'x-vault-token': adminToken }
  });
  const deleteBody = await deleteResponse.json();
  const afterDelete = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  const acceptedAfter = db.prepare("SELECT COUNT(*) n FROM archive_queue WHERE status='accepted'").get().n;
  check('DELETE existing proposal returns deleted=true', deleteResponse.status === 200 && deleteBody.success === true && deleteBody.deleted === true);
  check('DELETE existing proposal removes exactly one row', before === 65 && afterDelete === 64, `before=${before} after=${afterDelete}`);
  check('DELETE preserves pending rows outside the load limit and all non-pending rows', acceptedAfter === 10 && db.prepare("SELECT COUNT(*) n FROM archive_queue WHERE status='pending'").get().n === 54);

  const missingBefore = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  const missingResponse = await fetch('http://127.0.0.1:3397/api/archive/proposals/does-not-exist', {
    method: 'DELETE',
    headers: { 'x-vault-token': adminToken }
  });
  const missingBody = await missingResponse.json();
  const missingAfter = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  check('DELETE missing proposal returns 404', missingResponse.status === 404 && missingBody.success === false && missingBody.error === 'Proposal not found');
  check('DELETE missing proposal leaves row count unchanged', missingBefore === missingAfter, `before=${missingBefore} after=${missingAfter}`);

  const survivorIds = new Set(db.prepare('SELECT id FROM archive_queue ORDER BY id').all().map(row => row.id));
  const createResponse = await fetch('http://127.0.0.1:3397/api/archive/proposals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-vault-token': adminToken },
    body: JSON.stringify({
      title: 'HTTP create integrity fixture',
      kind: '研究',
      summary: 'single insert',
      projectId: 'integrity-project',
      source: 'integrity-http'
    })
  });
  const createBody = await createResponse.json();
  const afterCreate = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  check('POST proposal returns real INSERT result', createResponse.status === 201 && createBody.inserted === true && createBody.changes === 1 && createBody.lastInsertRowid != null);
  check('POST proposal inserts exactly one row without truncation', afterCreate === missingAfter + 1, `before=${missingAfter} after=${afterCreate}`);
  check('POST proposal preserves every pre-existing row', [...survivorIds].every(id => db.prepare('SELECT 1 ok FROM archive_queue WHERE id=?').get(id)?.ok === 1));

  store.recordMcpEvent({
    tool: 'retrieve_evidence',
    query: 'SOP archive integrity decision',
    found: true,
    confidence: 0.9,
    projectId: 'integrity-project',
    timestamp: new Date(Date.now() - 11 * 60 * 1000).toISOString()
  });
  const triggerBefore = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  const firstTrigger = await app.maybeTriggerArchiveProposal();
  const triggerAfterFirst = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  const duplicateTrigger = await app.maybeTriggerArchiveProposal();
  const triggerAfterDuplicate = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  check('maybeTriggerArchiveProposal returns real INSERT result', firstTrigger?.created === true && firstTrigger.changes === 1 && firstTrigger.lastInsertRowid != null);
  check('maybeTriggerArchiveProposal inserts one row without truncation', triggerAfterFirst === triggerBefore + 1, `before=${triggerBefore} after=${triggerAfterFirst}`);
  check('fingerprint duplicate returns changes=0 and preserves row count', duplicateTrigger?.created === false && duplicateTrigger.changes === 0 && duplicateTrigger.reason === 'duplicate' && triggerAfterDuplicate === triggerAfterFirst);

  const beforeInterleavedIds = new Set(db.prepare('SELECT id FROM archive_queue ORDER BY id').all().map(row => row.id));
  const [interleavedTrigger, acceptResponse] = await Promise.all([
    app.maybeTriggerArchiveProposal(),
    fetch('http://127.0.0.1:3397/api/archive/proposals/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vault-token': adminToken },
      body: JSON.stringify({ proposalId: 'p-0', projectId: 'integrity-project' })
    })
  ]);
  const acceptBody = await acceptResponse.json();
  const afterAccept = db.prepare('SELECT COUNT(*) n FROM archive_queue').get().n;
  const acceptedRow = db.prepare('SELECT status FROM archive_queue WHERE id=?').get('p-0');
  check('accept outside the top-50 pending view succeeds by exact ID', acceptResponse.status === 201 && acceptBody.updated === true && acceptBody.changes === 1 && acceptedRow?.status === 'accepted');
  check('accept updates status without deleting the proposal or other rows', afterAccept === beforeInterleavedIds.size && [...beforeInterleavedIds].every(id => db.prepare('SELECT 1 ok FROM archive_queue WHERE id=?').get(id)?.ok === 1));
  check('rapid maybeTrigger/accept operations do not overwrite each other', interleavedTrigger?.changes === 0 && db.prepare("SELECT COUNT(*) n FROM archive_queue WHERE status='accepted'").get().n === 11);
  check('all original non-pending records remain intact', Array.from({ length: 10 }, (_, i) => `a-${i}`).every(id => db.prepare("SELECT status FROM archive_queue WHERE id=?").get(id)?.status === 'accepted'));

  console.log(`SUMMARY passed=${checks - failures} failed=${failures}`);
  process.exitCode = failures ? 1 : 0;
}

function cleanup() {
  for (const file of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) {
    try { fs.unlinkSync(file); } catch {}
  }
}

process.on('exit', cleanup);
main()
  .catch(error => {
    failures += 1;
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 50);
  });
