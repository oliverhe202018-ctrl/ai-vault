/**
 * Project Digest: HTTP contract for generation, idempotency, history, audit,
 * and coexistence with MOC.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const tmpDb = path.join(os.tmpdir(), `ai-vault-project-digest-${process.pid}-${Date.now()}.db`);
const appPort = 37000 + (process.pid % 1000);
process.env.AI_VAULT_DB = tmpDb;
process.env.PORT = String(appPort);
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
store.loadSecrets = () => ({ apiKeys: { 'digest-stub': 'test-key' } });
store.saveSecrets = () => { throw new Error('test must not write vault_secrets.json'); };
const token = store.createToken('project-digest-test', 'admin').plaintext;

let modelCalls = 0;
const modelStub = http.createServer((req, res) => {
  modelCalls++;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{ message: { content: '# 项目现状概览\n项目已完成基础归档。\n\n## 近期关键决策及背后原因\n- 采用 SQLite WAL，保证并发稳定。\n\n## 已解决的问题与经验教训\n- 修复了重复归档。\n\n## 尚未解决/悬而未决的事项\n- 需要观察线上指标。\n\n## 建议关注的下一步方向\n- 完成回归验证。' } }],
    usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 }
  }));
});

function note(id, kind, updatedAt) {
  return { id, projectId: 'digest-project', title: `${kind} ${id}`, kind, category: '项目资料', tags: [kind], content: `${kind} 的可验证历史内容。`, source: 'manual', kindTier: kind === '项目背景' || kind === '决策' ? 'permanent' : 'literature', createdAt: updatedAt, updatedAt };
}

async function request(pathname, options = {}) {
  const response = await fetch(`http://127.0.0.1:${appPort}${pathname}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', 'x-vault-token': token },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  return { status: response.status, body: await response.json() };
}

async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${appPort}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('server did not start');
}

async function main() {
  await new Promise(resolve => modelStub.listen(0, '127.0.0.1', resolve));
  const modelPort = modelStub.address().port;
  const data = store.loadData();
  data.projects = [{ id: 'digest-project', name: 'Digest project', description: '静态项目说明', color: '#000', createdAt: '2026-08-01T00:00:00.000Z' }];
  data.notes = [
    note('background', '项目背景', '2026-08-01T00:00:00.000Z'),
    note('decision', '决策', '2026-08-02T00:00:00.000Z'),
    note('sop', 'SOP', '2026-08-03T00:00:00.000Z'),
    note('research', '研究', '2026-08-04T00:00:00.000Z'),
    note('knowledge', '知识', '2026-08-05T00:00:00.000Z')
  ];
  data.categories = ['项目资料'];
  data.modelSettings = { activeConnectionId: 'digest-stub', connections: [{ id: 'digest-stub', name: 'Digest stub', baseUrl: `http://127.0.0.1:${modelPort}/v1`, model: 'stub-model', enabled: true, updatedAt: new Date().toISOString() }] };
  store.saveData(data);

  const app = require('../../server');
  try {
    await waitForServer();

    const first = await request('/api/project-digest/generate', { method: 'POST', body: { projectId: 'digest-project' } });
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    assert.strictEqual(first.body.generated, true);
    assert.strictEqual(first.body.baseCount, 4, 'only narrative source kinds are included');
    assert.strictEqual(modelCalls, 1, 'first generation must call the configured model once');

    const latest = await request('/api/project-digest?project=digest-project');
    assert.strictEqual(latest.status, 200);
    assert.strictEqual(latest.body.digest.id, first.body.digestId);
    assert.match(latest.body.digest.content, /项目现状概览/);
    assert.strictEqual(latest.body.history.length, 1, 'generated digest is retained as history');
    assert.strictEqual(latest.body.digest.projectId, 'digest-project');

    const second = await request('/api/project-digest/generate', { method: 'POST', body: { projectId: 'digest-project' } });
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.body.generated, false, 'unchanged source set must reuse the latest digest');
    assert.strictEqual(second.body.reason, 'unchanged');
    assert.strictEqual(second.body.digestId, first.body.digestId);
    assert.strictEqual(modelCalls, 1, 'idempotent generation must not call the model again');

    const moc = await request('/api/moc/generate', { method: 'POST', body: { projectId: 'digest-project' } });
    assert.strictEqual(moc.status, 200, JSON.stringify(moc.body));
    assert.strictEqual(moc.body.generated, true);
    assert.strictEqual(modelCalls, 2, 'MOC has its own model call');
    const afterMoc = await request('/api/project-digest/generate', { method: 'POST', body: { projectId: 'digest-project' } });
    assert.strictEqual(afterMoc.body.generated, false, 'MOC must not invalidate or enter the digest source set');
    assert.strictEqual(modelCalls, 2, 'MOC coexistence must not trigger a digest model call');

    const changedDecision = note('decision', '决策', '2026-08-06T00:00:00.000Z');
    changedDecision.content = '决策内容已更新，新增线上验证结论。';
    store.saveNote(changedDecision);
    const refreshed = await request('/api/project-digest/generate', { method: 'POST', body: { projectId: 'digest-project' } });
    assert.strictEqual(refreshed.body.generated, true, 'a changed source note must create a new digest version');
    assert.notStrictEqual(refreshed.body.digestId, first.body.digestId);
    assert.strictEqual(modelCalls, 3);
    const withHistory = await request('/api/project-digest?project=digest-project');
    assert.strictEqual(withHistory.body.history.length, 2, 'changed source set must retain the previous digest version');
    assert.strictEqual(withHistory.body.digest.id, refreshed.body.digestId, 'latest digest must be presented first');
    const index = await request('/api/index');
    const indexedDigestIds = index.body.documents
      .filter(document => [first.body.digestId, refreshed.body.digestId].includes(document.id))
      .map(document => document.id);
    assert.deepStrictEqual(indexedDigestIds, [refreshed.body.digestId], 'only the latest project digest may enter the retrieval index; historical versions remain UI-only');

    const audit = await request('/api/audit?limit=30');
    const digestAudit = audit.body.entries.filter(entry => entry.action === 'project_digest_generate');
    assert.strictEqual(digestAudit.length, 4, 'every manual generation request must be audited, including idempotent reuse');
    assert(digestAudit.every(entry => JSON.parse(entry.detail).projectId === 'digest-project'));
    const generatedAudit = digestAudit.map(entry => JSON.parse(entry.detail)).filter(detail => detail.generated);
    assert(generatedAudit.every(detail => detail.model?.connectionId === 'digest-stub' && detail.model?.name === 'stub-model'), 'generated digest audit must retain the configured model call identity');

    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
    assert.match(html, /生成\/刷新项目速览/);
    assert.match(html, /速览是叙事总结，MOC 是结构导航/);
    console.log('✅ project digest regression passed');
  } finally {
    await new Promise(resolve => app.server.close(resolve));
    modelStub.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tmpDb + suffix); } catch {}
    }
  }
}

main().catch(error => { console.error('❌ project digest regression failed:', error); process.exitCode = 1; });
