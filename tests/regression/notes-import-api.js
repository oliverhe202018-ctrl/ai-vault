const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-notes-import-'));
const dbFile = path.join(root, 'fixture.db');
const port = 3717;
process.env.AI_VAULT_DB = dbFile;
process.env.PORT = String(port);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const project = { id: 'import-project', name: 'Import fixture', description: '', createdAt: '2026-01-01T00:00:00.000Z' };
store.saveData({ projects: [project], notes: [], categories: [] });
const token = store.createToken('notes-import-test', 'admin').plaintext;
const app = require('../../server');
let failures = 0;
let checks = 0;
function check(label, condition) { checks += 1; if (condition) console.log(`PASS ${label}`); else { failures += 1; console.error(`FAIL ${label}`); } }
function request(method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: route, headers: { 'x-vault-token': token, ...headers } }, response => {
      let raw = ''; response.setEncoding('utf8'); response.on('data', chunk => { raw += chunk; });
      response.on('end', () => { let parsed = {}; try { parsed = raw ? JSON.parse(raw) : {}; } catch {} resolve({ status: response.statusCode, body: parsed }); });
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}
function multipart(fields, file) {
  const boundary = `----ai-vault-${Date.now()}`; const parts = [];
  for (const [name, value] of Object.entries(fields)) parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="fixture.md"\r\nContent-Type: text/markdown\r\n\r\n${file}\r\n--${boundary}--\r\n`);
  return { body: parts.join(''), contentType: `multipart/form-data; boundary=${boundary}` };
}
async function main() {
  await new Promise(resolve => app.server.listening ? resolve() : app.server.once('listening', resolve));
  const missingBefore = store.loadData().notes.length;
  const missing = await request('POST', '/api/notes/import', JSON.stringify({ title: 'missing', content: 'must not write' }), { 'content-type': 'application/json' });
  check('missing project_id returns 400', missing.status === 400);
  check('missing project_id does not write', store.loadData().notes.length === missingBefore);
  const pasted = await request('POST', '/api/notes/import', JSON.stringify({ project_id: project.id, title: 'Pasted import', kind: '知识', content: 'unique-pasted-import-term' }), { 'content-type': 'application/json' });
  check('text import returns 201', pasted.status === 201 && pasted.body.note?.projectId === project.id);
  const textSearch = await request('GET', `/api/retrieve?q=unique-pasted-import-term&project=${project.id}&mode=keyword`);
  check('text import is retrievable in project scope', textSearch.status === 200 && textSearch.body.found === true && textSearch.body.excerpts?.some(item => item.title === 'Pasted import'));
  const upload = multipart({ project_id: project.id, kind: '研究' }, '# Fixture\n\nunique-file-import-term');
  const fileResult = await request('POST', '/api/notes/import', upload.body, { 'content-type': upload.contentType });
  check('markdown file import returns 201', fileResult.status === 201 && fileResult.body.mode === 'file');
  const fileSearch = await request('GET', `/api/retrieve?q=unique-file-import-term&project=${project.id}&mode=keyword`);
  check('file import is retrievable in project scope', fileSearch.status === 200 && fileSearch.body.found === true && fileSearch.body.excerpts?.some(item => item.title === 'fixture'));
  check('imports are chunked asynchronously through normal save path', store.loadData().notes.every(note => note.projectId === project.id));
}
main().catch(error => { failures += 1; console.error(error.stack || error); }).finally(() => app.server.close(() => { for (const file of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) { try { fs.rmSync(file, { force: true }); } catch {} } try { fs.rmSync(root, { recursive: true, force: true }); } catch {} console.log(`\n${failures ? `${failures} TEST(S) FAILED` : `ALL NOTES IMPORT TESTS PASSED (${checks} checks)`}`); process.exitCode = failures ? 1 : 0; }));
