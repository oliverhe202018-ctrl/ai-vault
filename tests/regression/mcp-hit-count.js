const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-mcp-hit-count-'));
const dbFile = path.join(root, 'fixture.db');
const port = 3721;
process.env.AI_VAULT_DB = dbFile;
process.env.PORT = String(port);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';
const store = require('../../store');
const project = { id: 'mcp-hit-project', name: 'MCP hit fixture', createdAt: '2026-01-01T00:00:00.000Z' };
const note = { id: 'mcp-hit-note', projectId: project.id, title: 'MCP hit note', kind: '知识', category: 'test', tags: [], content: 'unique-mcp-hit-term appears here', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
store.saveData({ projects: [project], notes: [note], categories: [] });
store.replaceChunks(note.id, [{ id: `${note.id}:0`, heading: note.title, text: note.content, hash: 'mcp-hit-hash' }]);
const token = store.createToken('mcp-hit-test', 'admin').plaintext;
const app = require('../../server');
let child;
let nextId = 1;
const pending = new Map();
function rpc(name, args) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
async function main() {
  await new Promise(resolve => app.server.listening ? resolve() : app.server.once('listening', resolve));
  child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'mcp-server.js')], { env: { ...process.env, AI_VAULT_SERVER: `http://127.0.0.1:${port}`, AI_VAULT_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line); const waiter = pending.get(message.id);
      if (waiter) { pending.delete(message.id); message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result); }
    }
  });
  await rpc('search_vault', { query: 'unique-mcp-hit-term', project_id: project.id, limit: 3 });
  const afterSearch = store.getNote(note.id);
  if (afterSearch.hitCount !== 1) throw new Error(`search_vault expected hit_count=1, got ${afterSearch.hitCount}`);
  await rpc('retrieve_evidence', { query: 'unique-mcp-hit-term', project_id: project.id, limit: 3, mode: 'keyword' });
  const afterRetrieve = store.getNote(note.id);
  const chunk = store.getDb().prepare('SELECT hit_count,last_hit_at FROM chunks WHERE id=?').get(`${note.id}:0`);
  if (afterRetrieve.hitCount !== 2) throw new Error(`retrieve_evidence expected hit_count=2, got ${afterRetrieve.hitCount}`);
  if (chunk.hit_count !== 1 || !chunk.last_hit_at) throw new Error('retrieve_evidence did not update chunk hit_count/last_hit_at');
  console.log('ALL MCP HIT COUNT TESTS PASSED (3 checks)');
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => {
  if (child) child.kill();
  app.server.close(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });
});
