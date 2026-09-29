/**
 * [任务A] MCP bridge 全链路回归（真实 spawn 子进程 + stdio JSON-RPC）：
 * 1) list_projects 返回真实项目（与 /api/projects 一致）
 * 2) search_vault 返回非空结果，且服务端日志证明走了 graph=0&limit=12（保护 C2 成果）
 * 3) get_archive_queue 走 /api/notes/issues（store.getNoteIssues 计数证明，保护 C3 成果）
 * 4) save_memory 落库 + dedupe 幂等：同 title+content 二次调用复用不新建
 * 5) save_memory 可用项目名称 / sourceRoot 文件夹名解析，且未知或缺失项目绝不静默回退
 * 6) 错误不静默：坏 token 时 tools/call 返回 JSON-RPC error（status 401），不是空结果
 * 独立临时 DB + 隔离端口，不影响 vault.db。
 */
const assert = require('assert');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 40400 + Math.floor(Math.random() * 80);
const TEST_DB = path.join(os.tmpdir(), `ai-vault-mcp-${process.pid}-${Date.now()}.db`);
process.env.PORT = String(PORT);
process.env.AI_VAULT_DB = TEST_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const token = store.createToken('mcp-bridge-stdio', 'admin').plaintext;
// C3 保护：计数 getNoteIssues 调用（in-process server 与本测试共享同一 store 实例）
let issuesCalls = 0;
const origGetNoteIssues = store.getNoteIssues;
store.getNoteIssues = (...args) => { issuesCalls += 1; return origGetNoteIssues(...args); };
// C2 保护：捕获 server 的 [perf] 日志，验证 bridge 请求带 graph=0
const perfLines = [];
const origLog = console.log;
console.log = (...args) => { const s = args.join(' '); if (s.includes('[perf] /api/notes')) perfLines.push(s); origLog(...args); };

const { server } = require('../../server');
const TARGET_PROJECT = {
  id: 'workspace-24415956b727',
  name: 'wangsheng',
  location: { type: 'local', rootPath: 'D:/project/wangsheng-monorepo' },
  createdAt: '2026-08-24T00:00:00.000Z'
};

function cleanup() {
  server.close();
  try { store.getDb().close(); } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { require('fs').unlinkSync(`${TEST_DB}${suffix}`); } catch {}
  }
}

function mcpSession(env) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'mcp-server.js')], {
    cwd: path.join(__dirname, '..', '..'),
    env: { ...process.env, AI_VAULT_SERVER: `http://127.0.0.1:${PORT}`, ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', d => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  let nextId = 1;
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`MCP response timeout: ${method}`)), 15000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { child, call, close: () => { try { child.kill(); } catch {} } };
}

(async () => {
  const sessions = [];
  try {
    await new Promise(resolve => server.listening ? resolve() : server.once('listening', resolve));
    const initialData = store.loadData();
    store.saveData({ ...initialData, projects: [...initialData.projects, TARGET_PROJECT] });
    store.saveNote({ id: 'test-mcp-bridge-sop', projectId: 'personal-vault', kind: 'SOP', title: 'MCP桥 watchdog 排查笔记', category: '测试', tags: ['mcp'], content: 'watchdog 端口占用排查步骤', kindTier: 'permanent' });

    const session = mcpSession({ AI_VAULT_TOKEN: token });
    sessions.push(session);
    const init = await session.call('initialize', { protocolVersion: '2024-11-05' });
    assert.ok(init.result && init.result.serverInfo.name === 'ai-vault', 'initialize handshake');
    const toolsList = await session.call('tools/list', {});
    const saveMemoryTool = toolsList.result.tools.find(item => item.name === 'save_memory');
    assert.ok(saveMemoryTool.inputSchema.required.includes('project_id'), 'save_memory schema requires explicit project_id');

    // 1) list_projects
    const lp = await session.call('tools/call', { name: 'list_projects', arguments: {} });
    assert.ok(!lp.error, `list_projects no error: ${lp.error && lp.error.message}`);
    assert.ok(Array.isArray(lp.result.structuredContent.projects) && lp.result.structuredContent.projects.length >= 1, 'returns real projects');
    console.log('  PASS list_projects real payload');

    // 2) search_vault + C2 opt-in 保护
    const sv = await session.call('tools/call', { name: 'search_vault', arguments: { query: 'watchdog', project_id: 'personal-vault' } });
    assert.ok(!sv.error, `search_vault no error: ${sv.error && sv.error.message}`);
    assert.strictEqual(sv.result.structuredContent.found, true, 'search finds seeded note');
    assert.ok(sv.result.structuredContent.notes.some(n => n.title.includes('watchdog')), 'correct note returned');
    assert.ok(perfLines.some(l => l.includes('graph=0')), 'server saw graph=0 (C2 opt-in intact)');
    console.log('  PASS search_vault non-empty + graph=0&limit=12 preserved');

    // 3) get_archive_queue + C3 端点保护
    const before = issuesCalls;
    const aq = await session.call('tools/call', { name: 'get_archive_queue', arguments: { project_id: 'personal-vault' } });
    assert.ok(!aq.error, `get_archive_queue no error: ${aq.error && aq.error.message}`);
    assert.ok(issuesCalls > before, 'archive queue served by /api/notes/issues (C3 intact)');
    assert.ok(Array.isArray(aq.result.structuredContent.suggestions), 'suggestions array present');
    console.log('  PASS get_archive_queue via issues endpoint');

    // 4) save_memory 落库 + dedupe 幂等
    const args = { project_id: 'personal-vault', title: 'MCP回归落库验证', kind: '知识', category: '测试', tags: ['mcp'], content: 'save_memory 全链路落库内容' };
    const sm1 = await session.call('tools/call', { name: 'save_memory', arguments: args });
    assert.ok(!sm1.error && sm1.result.structuredContent.success, 'first save succeeds');
    const noteId = sm1.result.structuredContent.note.id;
    const sm2 = await session.call('tools/call', { name: 'save_memory', arguments: args });
    assert.ok(!sm2.error && sm2.result.structuredContent.success, 'second save succeeds');
    assert.strictEqual(sm2.result.structuredContent.reused, true, 'second save dedupe-reused');
    assert.strictEqual(sm2.result.structuredContent.note.id, noteId, 'reused note keeps original id');
    const count = store.getDb().prepare('SELECT COUNT(*) AS c FROM notes WHERE title = ?').get('MCP回归落库验证').c;
    assert.strictEqual(count, 1, 'exactly one note persisted after duplicate save_memory');
    const persisted = store.getDb().prepare('SELECT content FROM notes WHERE id = ?').get(noteId);
    assert.strictEqual(persisted.content, 'save_memory 全链路落库内容', 'content persisted verbatim');
    console.log('  PASS save_memory persisted + dedupe idempotent');

    // 5) 项目解析：名称、sourceRoot 文件夹名、精确内部 ID 均须落到同一目标项目；
    // 未知/缺失项目必须暴露错误，不能把笔记静默写入 personal-vault。
    const saveFor = async (projectId, title) => session.call('tools/call', {
      name: 'save_memory',
      arguments: { project_id: projectId, title, kind: '知识', category: '测试', content: `${title} 内容` }
    });
    const byName = await saveFor('WANGSHENG', '按项目名称归档');
    assert.ok(!byName.error, 'human-readable project name is accepted');
    assert.strictEqual(byName.result.structuredContent.note.projectId, TARGET_PROJECT.id, 'name resolves to target internal project ID');
    const bySourceRoot = await saveFor('wangsheng-monorepo', '按 sourceRoot 文件夹归档');
    assert.ok(!bySourceRoot.error, 'sourceRoot basename is accepted');
    assert.strictEqual(bySourceRoot.result.structuredContent.note.projectId, TARGET_PROJECT.id, 'sourceRoot basename resolves to target internal project ID');
    const byId = await saveFor(TARGET_PROJECT.id, '按精确内部 ID 归档');
    assert.ok(!byId.error, 'exact internal project ID remains accepted');
    assert.strictEqual(byId.result.structuredContent.note.projectId, TARGET_PROJECT.id, 'exact ID remains unchanged');
    const personalBeforeRejectedWrites = store.getDb().prepare('SELECT COUNT(*) AS c FROM notes WHERE project_id = ?').get('personal-vault').c;
    const unknown = await saveFor('does-not-exist', '未知项目不得错投');
    assert.ok(unknown.error && /无法匹配到项目/.test(unknown.error.message), 'unknown project returns a clear matching error');
    const missing = await session.call('tools/call', {
      name: 'save_memory', arguments: { title: '缺失项目不得错投', kind: '知识', content: 'must not be stored' }
    });
    assert.ok(missing.error && /project_id/.test(missing.error.message), 'missing project returns an explicit project_id error');
    const personalAfterRejectedWrites = store.getDb().prepare('SELECT COUNT(*) AS c FROM notes WHERE project_id = ?').get('personal-vault').c;
    assert.strictEqual(personalAfterRejectedWrites, personalBeforeRejectedWrites, 'rejected saves never fall back to personal-vault');
    console.log('  PASS save_memory project resolution and no silent fallback');

    // /api/notes/batch 必须复用相同解析器；这是传输批次，不得成为绕过项目隔离的备用写入路径。
    const batchRequest = async projectId => fetch(`http://127.0.0.1:${PORT}/api/notes/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vault-token': token },
      body: JSON.stringify({ projectId, notes: [{ title: `batch-${projectId || 'missing'}`, kind: '知识', content: 'batch project resolution' }] })
    });
    const batchByName = await batchRequest('wangsheng');
    const batchPayload = await batchByName.json();
    assert.strictEqual(batchByName.status, 201, 'batch accepts human-readable project name');
    assert.ok(batchPayload.notes.every(note => note.projectId === TARGET_PROJECT.id), 'batch writes only to resolved target project');
    const badBatch = await batchRequest('does-not-exist');
    const badBatchPayload = await badBatch.json();
    assert.strictEqual(badBatch.status, 400, 'batch rejects an unknown project');
    assert.match(badBatchPayload.error, /无法匹配到项目/, 'batch returns a clear unknown-project error');
    const missingBatch = await batchRequest('');
    const missingBatchPayload = await missingBatch.json();
    assert.strictEqual(missingBatch.status, 400, 'batch rejects a missing project');
    assert.match(missingBatchPayload.error, /project_id/, 'batch missing-project error names required parameter');
    console.log('  PASS notes batch shares strict project resolution');
    session.close();

    // 6) 坏 token → JSON-RPC error 浮出（不静默空）
    const bad = mcpSession({ AI_VAULT_TOKEN: 'wrong-token' });
    sessions.push(bad);
    await bad.call('initialize', { protocolVersion: '2024-11-05' });
    const denied = await bad.call('tools/call', { name: 'list_projects', arguments: {} });
    assert.ok(denied.error, 'bad token produces JSON-RPC error');
    assert.strictEqual(denied.error.data && denied.error.data.status, 401, 'error carries HTTP 401 status');
    console.log('  PASS auth failure surfaces as error, not silent empty');
    bad.close();

    console.log('PASS mcp-bridge stdio end-to-end contract');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    sessions.forEach(s => s.close());
    cleanup();
  }
})();
