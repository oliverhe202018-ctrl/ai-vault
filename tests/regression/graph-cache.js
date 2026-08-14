/**
 * [C4] buildGraph 指纹缓存回归：
 * 1) 模块级：set 后 get 返回同一对象引用（不是重算的新对象）
 * 2) 连续两次 GET /api/graph（中间无写入）响应逐字段一致，且 stats().hits 增加（证明缓存命中而非重算）
 * 3) 写入新笔记后缓存失效：再次 GET 必须包含新节点
 * 4) linkCount 度数修复正确性：含 [[双链]] 的节点 linkCount >= 1
 * 使用独立临时 DB，不影响 vault.db。
 */
const assert = require('assert');
const os = require('os');
const path = require('path');

const PORT = 40200 + Math.floor(Math.random() * 80);
const TEST_DB = path.join(os.tmpdir(), `ai-vault-graph-cache-${process.pid}-${Date.now()}.db`);
process.env.PORT = String(PORT);
process.env.AI_VAULT_DB = TEST_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const graphCache = require('../../graph-cache');
const token = store.createToken('graph-cache', 'admin').plaintext;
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  try {
    // 1) 模块级引用同一性
    const marker = { nodes: [1], links: [] };
    graphCache.set('unit', 'fp1', marker);
    assert.strictEqual(graphCache.get('unit', 'fp1'), marker, 'module get returns identical reference');
    assert.strictEqual(graphCache.get('unit', 'fp2'), undefined, 'fingerprint mismatch misses');
    console.log('  PASS module reference identity + fingerprint miss');

    await new Promise(resolve => server.listening ? resolve() : server.once('listening', resolve));
    await request('/api/projects');
    for (const [i, body] of [
      { projectId: 'personal-vault', kind: '知识', title: '缓存甲', category: '测试', tags: '缓存', content: '甲内容 [[缓存乙]]' },
      { projectId: 'personal-vault', kind: '知识', title: '缓存乙', category: '测试', tags: '缓存', content: '乙内容' }
    ].entries()) {
      const res = await request('/api/notes', { method: 'POST', body: JSON.stringify(body) });
      assert.ok(res.status === 200 || res.status === 201, `seed note ${i}: ${res.status}`);
    }
    await sleep(1000); // 等背景向量/链接任务落定，避免指纹抖动造成偶发 miss

    // 2) 连续两次读：内容一致 + hits 计数增加
    const first = await request('/api/graph?project=personal-vault');
    assert.strictEqual(first.status, 200);
    const hitsBefore = graphCache.stats().hits;
    const second = await request('/api/graph?project=personal-vault');
    assert.deepStrictEqual(second.body, first.body, 'two reads without write return identical payload');
    assert.ok(graphCache.stats().hits > hitsBefore, 'second read served from cache (hits increased)');
    console.log('  PASS consecutive reads identical + cache hit confirmed');

    // 4) linkCount 度数
    const nodeA = second.body.nodes.find(n => n.title === '缓存甲');
    assert.ok(nodeA && nodeA.linkCount >= 1, `node with [[link]] has linkCount >= 1 (got ${nodeA && nodeA.linkCount})`);
    console.log('  PASS linkCount degree map correctness');

    // 3) 写入后失效
    const add = await request('/api/notes', {
      method: 'POST',
      body: JSON.stringify({ projectId: 'personal-vault', kind: '知识', title: '缓存丙', category: '测试', tags: '缓存', content: '丙内容 [[缓存甲]]' })
    });
    assert.ok(add.status === 200 || add.status === 201, `add third note: ${add.status}`);
    const third = await request('/api/graph?project=personal-vault');
    assert.ok(third.body.nodes.some(n => n.title === '缓存丙'), 'write invalidates cache: new node visible');
    console.log('  PASS write invalidates cache');

    console.log('PASS graph-cache fingerprint contract');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();
