// Phase A project isolation regression:
// - project-scoped search_vault and archive queue
// - propose_archive project_id snake_case mapping
// - legacy missing project_id remains functional and emits COMPAT-WARNING
// - sqlite-vec retrieval prefilters chunks by project before Top-K
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TMP_DB = path.join(os.tmpdir(), `ai-vault-project-isolation-${process.pid}-${Date.now()}.db`);
const PORT = 3497;
const PROJECT_A = 'phase-a-project-a';
const PROJECT_B = 'phase-a-project-b';
let failures = 0;

function assert(condition, label) {
  if (condition) console.log(`  PASS ${label}`);
  else {
    failures += 1;
    console.error(`  FAIL ${label}`);
  }
}

function note(id, projectId, title, content) {
  const now = new Date().toISOString();
  return {
    id,
    projectId,
    title,
    kind: '知识',
    category: '隔离测试',
    tags: ['phase-a'],
    content,
    createdAt: now,
    updatedAt: now
  };
}

async function waitForServer(server, stderr) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server startup timeout\n${stderr.value}`)), 30000);
    server.stdout.on('data', data => {
      if (String(data).includes('running at')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited before ready: ${code}\n${stderr.value}`));
    });
  });
}

async function main() {
  process.env.AI_VAULT_DB = TMP_DB;
  const store = require('../../store');
  const projects = [
    { id: 'personal-vault', name: 'Personal Vault', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: PROJECT_A, name: 'Project A', createdAt: '2026-01-02T00:00:00.000Z' },
    { id: PROJECT_B, name: 'Project B', createdAt: '2026-01-03T00:00:00.000Z' }
  ];
  store.saveData({
    projects,
    categories: ['隔离测试'],
    notes: [
      note('personal-note', 'personal-vault', 'Personal compat marker', 'compat-personal shared-phase-keyword'),
      note('note-a', PROJECT_A, 'Project A shared marker', 'shared-phase-keyword alpha-only'),
      note('note-b', PROJECT_B, 'Project B shared marker', 'shared-phase-keyword beta-only')
    ]
  });

  // Vector starvation fixture: A owns many globally closer vectors; B still must return its own candidate.
  const aChunks = Array.from({ length: 64 }, (_, index) => ({
    id: `chunk-a-${index}`,
    heading: `A ${index}`,
    text: `A vector ${index}`,
    hash: `hash-a-${index}`
  }));
  const bChunks = [{ id: 'chunk-b-0', heading: 'B', text: 'B vector', hash: 'hash-b-0' }];
  store.replaceChunks('note-a', aChunks);
  store.replaceChunks('note-b', bChunks);
  const queryVector = new Float32Array(512);
  const bVector = new Float32Array(512).fill(0.01);
  for (const chunk of aChunks) {
    store.saveChunkEmbedding(chunk.id, queryVector);
    const saved = store.saveChunkEmbeddingVec(chunk.id, queryVector);
    assert(saved.success, `sqlite-vec saved ${chunk.id}`);
  }
  store.saveChunkEmbedding('chunk-b-0', bVector);
  assert(store.saveChunkEmbeddingVec('chunk-b-0', bVector).success, 'sqlite-vec saved project B chunk');
  const scopedVectorHits = store.searchVecKnn(queryVector, 1, PROJECT_B);
  assert(scopedVectorHits.length === 1 && scopedVectorHits[0].chunkId === 'chunk-b-0',
    'project B vector survives Top-K despite 64 closer project A vectors');

  const token = store.createToken('phase-a-isolation', 'write').plaintext;
  const serverStderr = { value: '' };
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, AI_VAULT_DB: TMP_DB, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stderr.on('data', data => { serverStderr.value += String(data); });
  await waitForServer(server, serverStderr);

  const mcp = spawn(process.execPath, ['mcp-server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      AI_VAULT_DB: TMP_DB,
      AI_VAULT_SERVER: `http://127.0.0.1:${PORT}`,
      AI_VAULT_TOKEN: token
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  mcp.stdout.on('data', data => {
    buffer += String(data);
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const resolve = pending.get(message.id);
      if (resolve) {
        pending.delete(message.id);
        resolve(message.error ? { isError: true, error: message.error } : message.result);
      }
    }
  });
  function rpc(name, args) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout: ${name}`)), 20000);
      pending.set(id, result => {
        clearTimeout(timer);
        resolve(result);
      });
      mcp.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args }
      }) + '\n');
    });
  }

  try {
    const searchA = await rpc('search_vault', { query: 'shared-phase-keyword', project_id: PROJECT_A });
    const searchB = await rpc('search_vault', { query: 'shared-phase-keyword', project_id: PROJECT_B });
    assert(searchA.structuredContent.notes.every(item => item.id !== 'note-b'), 'search_vault A excludes project B');
    assert(searchA.structuredContent.notes.some(item => item.id === 'note-a'), 'search_vault A returns project A');
    assert(searchB.structuredContent.notes.every(item => item.id !== 'note-a'), 'search_vault B excludes project A');
    assert(searchB.structuredContent.notes.some(item => item.id === 'note-b'), 'search_vault B returns project B');
    const readB = await rpc('read_evidence', { id: 'note-b' });
    assert(readB.structuredContent.projectId === PROJECT_B, 'read_evidence structured output exposes project_id');
    assert(readB.content[0].text.includes(`project_id: ${PROJECT_B}`), 'read_evidence text visibly labels project_id');

    const proposalResult = await rpc('propose_archive', {
      project_id: PROJECT_B,
      title: 'Project B proposal',
      kind: '研究',
      summary: 'proposal isolation'
    });
    assert(proposalResult.structuredContent.proposal.projectId === PROJECT_B,
      'propose_archive preserves explicit project_id');
    const queueB = await rpc('get_archive_queue', { project_id: PROJECT_B });
    assert(queueB.structuredContent.proposals.some(item => item.title === 'Project B proposal'),
      'get_archive_queue returns current project proposal');
    assert(queueB.structuredContent.proposals.every(item => item.projectId === PROJECT_B),
      'get_archive_queue excludes other projects');
    assert(!serverStderr.value.includes('[COMPAT-WARNING]'),
      'explicit project_id calls from the known MCP caller emit no compatibility warnings');

    // 读取类历史调用仍保留兼容警告；save_memory 是写入，缺失项目必须失败，绝不回退个人 Vault。
    const legacyResults = [];
    legacyResults.push(await rpc('search_vault', { query: 'compat-personal' }));
    legacyResults.push(await rpc('retrieve_evidence', { query: 'compat-personal', mode: 'keyword' }));
    legacyResults.push(await rpc('get_context_pack', { task: 'compat-personal' }));
    legacyResults.push(await rpc('propose_archive', {
      title: 'Legacy compat proposal',
      kind: '研究',
      summary: 'missing project compatibility path'
    }));
    assert(legacyResults.every(result => !result.isError), 'legacy read/proposal calls remain functional with compatibility warnings');

    const missingSave = await rpc('save_memory', {
      title: 'Legacy compat save',
      kind: '知识',
      content: 'missing project compatibility path'
    });
    assert(missingSave.isError && /project_id/.test(missingSave.error.message),
      'save_memory without project_id is rejected instead of defaulting to personal-vault');

    await new Promise(resolve => setTimeout(resolve, 200));
    const warnings = serverStderr.value.split(/\r?\n/).filter(line => line.includes('[COMPAT-WARNING]'));
    assert(warnings.length >= 4, 'legacy missing-project read/proposal calls emit COMPAT-WARNING');
    assert(warnings.every(line => /endpoint=\/api\/(notes|retrieve|archive\/proposals)/.test(line)),
      'COMPAT-WARNING includes endpoint');
    assert(warnings.every(line => /caller_hint=ai-vault-mcp\/1\.4\.0/.test(line)),
      'COMPAT-WARNING includes caller hint');
    assert(warnings.every(line => /defaulted_to=personal-vault/.test(line)),
      'COMPAT-WARNING records personal-vault fallback');
    assert(warnings.every(line => /timestamp=\d{4}-\d{2}-\d{2}T/.test(line)),
      'COMPAT-WARNING includes timestamp');

    const personalNotes = store.loadData().notes.filter(item => item.projectId === 'personal-vault');
    assert(!personalNotes.some(item => item.title === 'Legacy compat save'),
      'missing-project save does not create a personal-vault note');
    assert(store.loadArchiveProposals('personal-vault').some(item => item.title === 'Legacy compat proposal'),
      'legacy missing-project proposal falls back to personal-vault');
  } finally {
    mcp.kill();
    server.kill();
  }

  if (failures) throw new Error(`${failures} Phase A isolation assertions failed`);
  console.log('PASS project isolation Phase A regression');
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
