/**
 * [C6] gzip + 静态缓存头 + summary merged_to 过滤回归：
 * 1) 大 JSON 响应在客户端声明 Accept-Encoding: gzip 时返回 gzip（且可解压还原）
 * 2) 未声明 Accept-Encoding 的原始请求拿到明文 JSON（回退路径可用）
 * 3) 静态 .js 资源带 ETag + Cache-Control: no-cache，If-None-Match 命中返回 304
 * 4) /api/notes?summary=1 不返回已归并（merged_to 非空）的笔记
 * 使用独立临时 DB，不影响 vault.db。
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const PORT = 40300 + Math.floor(Math.random() * 80);
const TEST_DB = path.join(os.tmpdir(), `ai-vault-gzip-${process.pid}-${Date.now()}.db`);
process.env.PORT = String(PORT);
process.env.AI_VAULT_DB = TEST_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';

const store = require('../../store');
const token = store.createToken('gzip-static-cache', 'admin').plaintext;
const { server } = require('../../server');

function rawRequest(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: PORT, path: pathname, method: 'GET', headers: { 'x-vault-token': token, ...headers } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, buffer: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end();
  });
}

async function postNote(body) {
  const response = await fetch(`http://127.0.0.1:${PORT}/api/notes`, {
    method: 'POST',
    headers: { 'x-vault-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return response.status;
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
    await rawRequest('/api/projects');
    for (let i = 0; i < 40; i++) {
      const status = await postNote({ projectId: 'personal-vault', kind: '知识', title: `压缩测试 ${i}`, category: '测试', tags: '压缩', content: '长内容'.repeat(400) + i });
      assert.ok(status === 200 || status === 201, `seed note ${i}: ${status}`);
    }

    // 1) gzip 路径
    const gz = await rawRequest('/api/notes?project=personal-vault&limit=40', { 'accept-encoding': 'gzip' });
    assert.strictEqual(gz.status, 200);
    assert.strictEqual(gz.headers['content-encoding'], 'gzip', 'gzip response header');
    const inflated = zlib.gunzipSync(gz.buffer).toString('utf8');
    const parsed = JSON.parse(inflated);
    assert.ok(Array.isArray(parsed.notes) && parsed.notes.length === 40, 'gunzipped payload parses');
    assert.ok(gz.buffer.length < inflated.length, 'compressed smaller than plain');
    console.log(`  PASS gzip path (${inflated.length} -> ${gz.buffer.length} bytes)`);

    // 2) 明文回退（无 Accept-Encoding）
    const plain = await rawRequest('/api/notes?project=personal-vault&limit=40');
    assert.strictEqual(plain.status, 200);
    assert.strictEqual(plain.headers['content-encoding'], undefined, 'no content-encoding without Accept-Encoding');
    assert.deepStrictEqual(JSON.parse(plain.buffer.toString('utf8')).notes.map(n => n.id), parsed.notes.map(n => n.id), 'plain fallback identical content');
    console.log('  PASS plain fallback without Accept-Encoding');

    // 3) 静态资源 ETag / 304 + 内容哈希 URL
    const first = await rawRequest('/usage-panel.js');
    assert.strictEqual(first.status, 200);
    assert.ok(first.headers.etag, 'static js has ETag');
    assert.ok(String(first.headers['cache-control']).includes('no-cache'), 'static js revalidates');
    const second = await rawRequest('/usage-panel.js', { 'if-none-match': first.headers.etag });
    assert.strictEqual(second.status, 304, 'If-None-Match returns 304');
    const html = await rawRequest('/index.html');
    assert.ok(String(html.headers['cache-control']).includes('no-store'), 'index.html keeps no-store');
    const htmlText = html.buffer.toString('utf8');
    for (const asset of ['archive-filter.js', 'client-directory-scan.js', 'client-local-upload.js', 'usage-panel.js']) {
      const match = htmlText.match(new RegExp(`src="/${asset.replace('.', '\\.') }\\?v=([a-f0-9]{12})"`));
      assert.ok(match, `${asset} URL contains a 12-character content hash`);
      const expectedVersion = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', '..', 'public', asset))).digest('hex').slice(0, 12);
      assert.strictEqual(match[1], expectedVersion, `${asset} URL hash matches its file content`);
      const versioned = await rawRequest(`/${asset}?v=${match[1]}`);
      assert.strictEqual(versioned.status, 200);
      assert.ok(String(versioned.headers['cache-control']).includes('immutable'), `${asset} content-hash URL is immutable`);
    }
    console.log('  PASS static ETag 304 + content-hash asset URLs + html no-store');

    // 4) summary 过滤 merged_to（mergeNote 要求 target 为 permanent 层，直接走 store 造数）
    const targetId = 'gzip-merge-target';
    const mergedId = 'gzip-merged-source';
    store.saveNote({ id: targetId, projectId: 'personal-vault', kind: '知识', title: '归并目标', category: '测试', tags: [], content: '目标内容', kindTier: 'permanent' });
    store.saveNote({ id: mergedId, projectId: 'personal-vault', kind: '知识', title: '被归并的笔记', category: '测试', tags: [], content: '待归并' });
    store.mergeNote(mergedId, targetId);
    const summary = await (await fetch(`http://127.0.0.1:${PORT}/api/notes?summary=1&project=personal-vault`, { headers: { 'x-vault-token': token } })).json();
    assert.ok(!summary.notes.some(n => n.id === mergedId), 'summary excludes merged note');
    assert.ok(summary.notes.some(n => n.id === targetId), 'summary keeps merge target');
    console.log('  PASS summary merged_to filter');

    console.log('PASS gzip + static cache + summary merged filter contract');
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();
