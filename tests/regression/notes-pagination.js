/**
 * [C2] /api/notes opt-in 传输控制回归：
 * 1) 不传新参数时响应结构与旧版一致（notes 全量 + graph.links + 无 total 字段）
 * 2) graph=0&limit=N 跳过构图并服务端截断
 * 3) page/pageSize 分页并附加 total/page/pageSize
 * 使用独立临时 DB，不影响 vault.db。
 */
const assert = require('assert');
const os = require('os');
const path = require('path');

const PORT = 40100 + Math.floor(Math.random() * 80);
const TEST_DB = path.join(os.tmpdir(), `ai-vault-notes-pagination-${process.pid}-${Date.now()}.db`);
process.env.PORT = String(PORT);
process.env.AI_VAULT_DB = TEST_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const token = store.createToken('notes-pagination', 'admin').plaintext;
const { server } = require('../../server');

async function request(pathname, options = {}) {
  const response = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    ...options,
    headers: { 'x-vault-token': token, 'content-type': 'application/json', ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json() };
}

function cleanup() {
  server.close();
  try { store.getDb().close(); } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { require('fs').unlinkSync(`${TEST_DB}${suffix}`); } catch {}
  }
}

(async () => {
  try {
    await new Promise(resolve => server.listening ? resolve() : server.once('listening', resolve));
    await request('/api/projects');
    for (let i = 0; i < 30; i++) {
      const res = await request('/api/notes', {
        method: 'POST',
        body: JSON.stringify({
          projectId: 'personal-vault', kind: '知识', title: `分页测试 ${i}`,
          category: '测试', tags: '分页', content: `分页内容 ${i} [[分页测试 ${(i + 1) % 30}]]`
        })
      });
      assert.ok(res.status === 200 || res.status === 201, `seed note ${i}: ${res.status}`);
    }

    const def = await request('/api/notes?project=personal-vault');
    const totalNotes = def.body.notes.length;
    assert.ok(Array.isArray(def.body.notes) && totalNotes >= 30, `default returns all notes (got ${totalNotes})`);
    assert.ok(def.body.graph && Array.isArray(def.body.graph.links), 'default includes graph.links');
    assert.strictEqual(def.body.total, undefined, 'default has no total field (legacy shape)');
    console.log('  PASS default response keeps legacy shape');

    const slim = await request('/api/notes?project=personal-vault&graph=0&limit=12');
    assert.strictEqual(slim.body.notes.length, 12, 'limit=12 slices server-side');
    assert.strictEqual(slim.body.graph.links.length, 0, 'graph=0 skips links');
    assert.strictEqual(slim.body.graph.meta.skipped, true, 'graph=0 sets meta.skipped');
    assert.strictEqual(slim.body.total, undefined, 'limit without page keeps legacy shape');
    console.log('  PASS graph=0&limit=12');

    const page1 = await request('/api/notes?project=personal-vault&page=1&pageSize=10&graph=0');
    assert.strictEqual(page1.body.notes.length, 10, 'page 1 has 10 notes');
    assert.strictEqual(page1.body.total, totalNotes, 'page response carries total');
    assert.strictEqual(page1.body.page, 1, 'page field');
    const lastPage = Math.ceil(totalNotes / 10);
    const page3 = await request(`/api/notes?project=personal-vault&page=${lastPage}&pageSize=10&graph=0`);
    assert.strictEqual(page3.body.notes.length, totalNotes - (lastPage - 1) * 10, 'last page has remainder notes');
    assert.notDeepStrictEqual(page1.body.notes.map(n => n.id), page3.body.notes.map(n => n.id), 'pages differ');
    console.log('  PASS page/pageSize pagination');

    const searched = await request(`/api/notes?project=personal-vault&search=${encodeURIComponent('分页测试 5')}&graph=0`);
    assert.ok(searched.body.notes.length >= 1 && searched.body.notes.length < totalNotes, 'search still filters');
    console.log('  PASS search + graph=0');

    console.log('PASS /api/notes opt-in pagination contract');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();
