const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const archiveFilter = require('../../public/archive-filter.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-location-api-'));
const localRoot = path.join(root, 'projects');
const localProject = path.join(localRoot, 'sample');
const dbFile = path.join(root, 'vault.db');
const remoteHostsFile = path.join(root, 'remote-hosts.json');
const instanceFile = path.join(root, 'instance-id');
const sshMock = path.join(root, 'ssh-mock.js');
const sshMockCommand = path.join(root, 'ssh-mock.cmd');
const port = 3721;
const scaleNotes = Array.from({ length: 3800 }, (_, index) => ({
  id: `scale-note-${index}`,
  projectId: 'legacy',
  title: `Scale note ${index}`,
  content: `scale fixture ${index}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}));

fs.mkdirSync(localProject, { recursive: true });
fs.writeFileSync(path.join(localProject, 'README.md'), '# Local sample\n', 'utf8');
fs.writeFileSync(path.join(localProject, '.env'), 'SECRET=never-archive', 'utf8');
fs.mkdirSync(path.join(localProject, '.venv-cosyvoice', 'Lib', 'site-packages'), { recursive: true });
fs.writeFileSync(path.join(localProject, '.venv-cosyvoice', 'Lib', 'site-packages', 'xxx.py'), 'THIRD_PARTY = True\n', 'utf8');
fs.mkdirSync(path.join(localProject, 'venv_prod', 'site-packages'), { recursive: true });
fs.writeFileSync(path.join(localProject, 'venv_prod', 'site-packages', 'yyy.py'), 'THIRD_PARTY = True\n', 'utf8');
fs.mkdirSync(path.join(localProject, 'custom-runtime', 'site-packages'), { recursive: true });
fs.writeFileSync(path.join(localProject, 'custom-runtime', 'site-packages', 'zzz.py'), 'THIRD_PARTY = True\n', 'utf8');
fs.mkdirSync(path.join(localProject, 'my-vendor-tools'), { recursive: true });
fs.writeFileSync(path.join(localProject, 'my-vendor-tools', 'README.md'), '# Project-owned tooling\n', 'utf8');
fs.writeFileSync(remoteHostsFile, JSON.stringify({ hosts: [
  { id: 'remote-a', label: 'Remote A', sshTarget: 'ubuntu@mock-a', allowedRoots: ['/same'] },
  { id: 'remote-b', label: 'Remote B', sshTarget: 'ubuntu@mock-b', allowedRoots: ['/same'] }
] }), 'utf8');
fs.writeFileSync(sshMock, `
const fs=require('fs');
const args=process.argv.slice(2); const target=args[2] || ''; const remotePath=args.at(-1);
fs.readFileSync(0,'utf8');
if(remotePath==='/same') process.stdout.write(JSON.stringify({directories:['sample']}));
else process.stdout.write(JSON.stringify({files:[
  {relativePath:'README.md',extension:'.md',bytes:16,modifiedAt:'2026-01-01T00:00:00.000Z',text:'# Remote sample\\n'},
  {relativePath:'web/README.md',extension:'.md',bytes:1,modifiedAt:'2026-01-01T00:00:00.000Z',text:'# 远程说明\\n\\n处理较晚的中文 Markdown 也不能中断扫描。\\n'},
  {relativePath:'.env',extension:'',bytes:20,modifiedAt:'2026-01-01T00:00:00.000Z',text:'SECRET=blocked'},
  {relativePath:'node_modules/x.js',extension:'.js',bytes:20,modifiedAt:'2026-01-01T00:00:00.000Z',text:'blocked'},
  {relativePath:'.venv-cosyvoice/Lib/site-packages/xxx.py',extension:'.py',bytes:20,modifiedAt:'2026-01-01T00:00:00.000Z',text:'blocked'},
  {relativePath:'venv_prod/site-packages/yyy.py',extension:'.py',bytes:20,modifiedAt:'2026-01-01T00:00:00.000Z',text:'blocked'},
  {relativePath:'custom-runtime/site-packages/zzz.py',extension:'.py',bytes:20,modifiedAt:'2026-01-01T00:00:00.000Z',text:'blocked'},
  {relativePath:'my-vendor-tools/README.md',extension:'.md',bytes:20,modifiedAt:'2026-01-01T00:00:00.000Z',text:'# Project-owned tooling\\n'}
]}));
`, 'utf8');
fs.writeFileSync(sshMockCommand, `@echo off\r\n"${process.execPath}" "${sshMock}" %*\r\n`, 'utf8');

process.env.AI_VAULT_DB = dbFile;
process.env.AI_VAULT_PROJECTS_ROOT = localRoot;
process.env.AI_VAULT_REMOTE_HOSTS_FILE = remoteHostsFile;
process.env.AI_VAULT_INSTANCE_ID_FILE = instanceFile;
process.env.AI_VAULT_SSH_BIN = sshMockCommand;
process.env.PORT = String(port);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
store.saveData({
  projects: [
    { id: 'legacy', name: 'Legacy', settings: { projectRoot: '/legacy-root' }, createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'legacy-import', name: 'Legacy browser import', settings: { projectRoot: 'browser:old-folder' }, createdAt: '2026-01-01T00:00:00.000Z' }
  ],
  notes: [
    { id: 'legacy-note', projectId: 'legacy', title: 'Legacy note', content: 'old', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'legacy-import-note', projectId: 'legacy-import', title: 'Legacy import note', content: 'old', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    ...scaleNotes
  ],
  categories: []
});
const token = store.createToken('location-fs-test', 'admin').plaintext;
const app = require('../../server');

function request(method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: route, headers: { 'x-vault-token': token, 'content-type': 'application/json' } }, response => {
      let raw = '';
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: raw ? JSON.parse(raw) : {} }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function run() {
  await new Promise(resolve => app.server.listening ? resolve() : app.server.once('listening', resolve));
  const projects = store.loadData();
  const legacy = projects.projects.find(project => project.id === 'legacy');
  const legacyNote = projects.notes.find(note => note.id === 'legacy-note');
  assert.equal(legacy.location.type, 'local');
  assert.ok(legacy.location.hostId);
  assert.deepEqual(legacyNote.sourceLocation, { hostId: legacy.location.hostId, type: 'local' });
  const legacyImport = projects.projects.find(project => project.id === 'legacy-import');
  const legacyImportNote = projects.notes.find(note => note.id === 'legacy-import-note');
  assert.equal(legacyImport.location, null);
  assert.equal(legacyImport.settings.locationMigration.status, 'unresolved');
  assert.equal(legacyImportNote.sourceLocation, null);

  let response = await request('GET', '/api/fs/roots');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.roots.length, 3);
  assert.equal(response.body.roots[1].type, 'remote');

  response = await request('POST', '/api/fs/scan', { rootId: 'local', subPath: 'sample' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.scan.candidates.map(file => file.relativePath).sort(), ['README.md', 'my-vendor-tools/README.md']);

  response = await request('GET', '/api/fs/browse?rootId=remote%3Aremote-a%3A0&subPath=');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.directories, ['sample']);

  response = await request('POST', '/api/fs/scan', { rootId: 'remote:remote-a:0', subPath: 'sample' });
  assert.equal(response.status, 200);
  assert.equal(response.body.scan.fileCount, 3);
  assert.deepEqual(response.body.scan.candidates.map(file => file.relativePath).sort(), ['README.md', 'my-vendor-tools/README.md', 'web/README.md']);

  response = await request('POST', '/api/fs/archive', { rootId: 'remote:remote-a:0', subPath: 'sample' });
  assert.equal(response.status, 201);
  const remoteAId = response.body.project.id;
  assert.equal(response.body.project.location.hostId, 'remote-a');
  assert.equal(store.loadData().notes.filter(note => note.projectId === remoteAId).every(note => note.sourceLocation?.hostId === 'remote-a' && note.sourceLocation?.type === 'remote'), true);

  response = await request('POST', '/api/fs/archive', { rootId: 'remote:remote-b:0', subPath: 'sample' });
  assert.equal(response.status, 201);
  assert.notEqual(response.body.project.id, remoteAId);

  response = await request('GET', '/api/fs/browse?rootId=remote%3Aremote-a%3A0&subPath=..');
  assert.equal(response.status, 400);

  response = await request('GET', '/api/archive-config');
  assert.equal(response.status, 200);
  const browserCases = [
    [{ relativePath: 'README.md', bytes: 20 }, true],
    [{ relativePath: '.env', bytes: 20 }, false],
    [{ relativePath: 'node_modules/x.js', bytes: 20 }, false],
    [{ relativePath: '.venv-cosyvoice/Lib/site-packages/xxx.py', bytes: 20 }, false],
    [{ relativePath: 'venv_prod/site-packages/yyy.py', bytes: 20 }, false],
    [{ relativePath: 'custom-runtime/site-packages/zzz.py', bytes: 20 }, false],
    [{ relativePath: 'my-vendor-tools/README.md', bytes: 20 }, true],
    [{ relativePath: '../escape.js', bytes: 20 }, false],
    [{ relativePath: 'keys/server.pem', bytes: 20 }, false]
  ];
  for (const [file, expected] of browserCases) assert.equal(archiveFilter.isArchivableFile(file, response.body), expected, file.relativePath);

  const client = { hostId: '4e7e1247-2072-4c4c-9c0d-2f1de5b6d88e', hostLabel: 'Test Laptop' };
  const pickedFiles = [
    { relativePath: 'README.md', content: '# Browser sample\n', bytes: Buffer.byteLength('# Browser sample\n'), extension: '.md', modifiedAt: '2026-01-01T00:00:00.000Z' },
    { relativePath: '.env', content: 'SECRET=never-upload', bytes: Buffer.byteLength('SECRET=never-upload'), extension: '', modifiedAt: '2026-01-01T00:00:00.000Z' },
    { relativePath: 'node_modules/x.js', content: 'blocked', bytes: Buffer.byteLength('blocked'), extension: '.js', modifiedAt: '2026-01-01T00:00:00.000Z' }
  ];
  const browserFiltered = pickedFiles.filter(file => archiveFilter.isArchivableFile(file, response.body));
  assert.deepEqual(browserFiltered.map(file => file.relativePath), ['README.md']);
  response = await request('POST', '/api/fs/scan-client', { folderName: 'browser-sample', client, files: browserFiltered });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.body.project.location.type, 'client-local');
  assert.equal(response.body.project.location.hostId, client.hostId);
  assert.equal(response.body.project.continuousArchive, false);
  assert.equal(store.loadData().notes.filter(note => note.projectId === response.body.project.id).every(note => note.sourceLocation?.type === 'client-local' && note.sourceLocation?.hostId === client.hostId), true);
  assert.deepEqual(response.body.archivedFiles.map(file => file.relativePath), ['README.md'], 'client-local response declares only candidates that created source notes');
  assert.ok(response.body.archivedFiles[0].noteId && response.body.archivedFiles[0].hash, 'archived file response has a note id and content hash');

  response = await request('POST', '/api/fs/scan-client', {
    folderName: 'browser-sample',
    client,
    files: [{ relativePath: 'docs/new-guide.md', content: '# New guide\n', bytes: Buffer.byteLength('# New guide\n'), extension: '.md' }]
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const incrementalTitles = store.loadData().notes.filter(note => note.projectId === response.body.project.id).map(note => note.title);
  assert.ok(incrementalTitles.some(title => title.endsWith(' · README.md')), 'incremental client-local archive retains earlier source notes');
  assert.ok(incrementalTitles.some(title => title.endsWith(' · docs/new-guide.md')), 'incremental client-local archive adds newly selected source notes');

  // A stale browser can report JavaScript string.length for a UTF-8 Markdown file.
  // Content is valid, so metadata must not turn this file (or the following README)
  // into an all-or-nothing 400 response.
  const chineseMarkdown = '# 语音自学报告\n\n这是包含中文内容的 Markdown 文档。\n';
  response = await request('POST', '/api/fs/scan-client', {
    folderName: 'chinese-size-metadata',
    client,
    files: [
      { relativePath: 'docs/voice_vocu_self_learning_report.md', content: chineseMarkdown, bytes: chineseMarkdown.length, extension: '.md' },
      { relativePath: 'web/README.md', content: '# Later file\n', bytes: Buffer.byteLength('# Later file\n'), extension: '.md' }
    ]
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.deepEqual(response.body.scan.candidates.map(file => file.relativePath).sort(), ['docs/voice_vocu_self_learning_report.md', 'web/README.md']);

  response = await request('POST', '/api/fs/scan-client', { folderName: 'mixed-malicious-upload', client, files: pickedFiles });
  assert.equal(response.status, 400, '同一 HTTP 上传中的 .env 和 node_modules 必须使请求整体失败');
  assert.equal(store.loadData().projects.some(project => project.name === 'mixed-malicious-upload'), false);

  const invalidClientFile = async relativePath => request('POST', '/api/fs/scan-client', { folderName: 'invalid', client, files: [{ relativePath, content: 'x', bytes: 1, extension: '.js' }] });
  response = await invalidClientFile('../escape.js');
  assert.equal(response.status, 400);
  response = await invalidClientFile('.env');
  assert.equal(response.status, 400);
  response = await invalidClientFile('keys/private.key');
  assert.equal(response.status, 400);
  response = await request('POST', '/api/fs/scan-client', { folderName: 'too-many', client, files: Array.from({ length: 1201 }, (_, index) => ({ relativePath: `src/${index}.txt`, content: 'x', bytes: 1, extension: '.txt' })) });
  assert.equal(response.status, 400);
  response = await request('POST', '/api/fs/scan-client', { folderName: 'too-large', client, files: [{ relativePath: 'huge.txt', content: 'x'.repeat(180001), bytes: 180001, extension: '.txt' }] });
  assert.equal(response.status, 400);
  const curationCandidates = Array.from({ length: 40 }, (_, index) => {
    const content = `// curation candidate ${index}\n`;
    return { relativePath: `src/curation-${String(index).padStart(2, '0')}.js`, content, bytes: Buffer.byteLength(content), extension: '.js' };
  });
  response = await request('POST', '/api/fs/scan-client', { folderName: 'curation-selection', client, files: curationCandidates });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.body.archivedFiles.length, response.body.scan.candidates.length, 'only the curation-selected candidates are reported as archived');
  assert.equal(response.body.archivedFiles.length, 36, 'unselected candidates must not be misreported as archived');
  // Regression: b5ed3a7 introduced a 3MiB application-level cumulative upload
  // guard (alongside an 8MiB parser guard), not a Cloudflare or Node limit.
  // Every file stays within maxFileBytes, so transport must retain this set.
  const fullCandidateSet = Array.from({ length: 18 }, (_, index) => {
    const content = `// candidate ${index}\n${'x'.repeat(179980)}`;
    return { relativePath: `src/candidate-${index}.js`, content, bytes: Buffer.byteLength(content), extension: '.js' };
  });
  response = await request('POST', '/api/fs/scan-client', { folderName: 'over-three-megabytes', client, files: fullCandidateSet });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.ok(response.body.timing && Number.isFinite(response.body.timing.bodyReadMs) && Number.isFinite(response.body.timing.saveMs), 'client-local response exposes server-stage timing for diagnosis');
  console.log(`[perf] client-local 3800-note baseline ${JSON.stringify(response.body.timing)}`);
  const expectedFingerprint = crypto.createHash('sha256');
  fullCandidateSet.slice().sort((left, right) => left.relativePath.localeCompare(right.relativePath)).forEach(file => {
    expectedFingerprint.update(file.relativePath, 'utf8');
    expectedFingerprint.update('\0');
    expectedFingerprint.update(file.content.replace(/\0/g, '').slice(0, 30000), 'utf8');
    expectedFingerprint.update('\0');
  });
  assert.equal(response.body.project.settings.workspaceArchiveFingerprint, expectedFingerprint.digest('hex'), 'transport must preserve the complete candidate set for the existing curation path');
  const notesAfterFirstArchive = store.loadData().notes.filter(note => note.projectId === response.body.project.id).length;
  const repeated = await request('POST', '/api/fs/scan-client', { folderName: 'over-three-megabytes', client, files: fullCandidateSet });
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  assert.equal(repeated.body.duplicate, true, 'a retry of an already archived candidate set is idempotent');
  assert.equal(store.loadData().notes.filter(note => note.projectId === response.body.project.id).length, notesAfterFirstArchive, 'idempotent retry does not duplicate automatic archive notes');
  console.log('PASS location/fs API migration, remote filtering, client-local upload validation and host identity');
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => {
  app.server.close(() => {
    for (const file of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) { try { fs.rmSync(file, { force: true }); } catch {} }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });
});
