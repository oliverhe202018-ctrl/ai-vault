/**
 * tests/regression/test-p0-p1-permission-matrix.js
 * 
 * Batch 1 (P0/P1) 权限分权治理专项回归测试：
 * - 验证 read / write / admin token 在 P0/P1 API 上的严格权限分权
 * - 验证 POST /api/export/markdown 显式 opt-in 开关与 admin 权限要求
 * - 验证 POST /api/notes/:id/supersede 强制要求 admin 权限
 * - 验证 GET /api/notes/:id/version-chain 允许 read / write / admin 访问
 * - 验证安全审计日志写入与防敏感信息泄漏
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const fs = require('fs');

const timestamp = Date.now();
const testDir = path.resolve(__dirname, '../../artifacts/openknowledge-integration', `perm-b1-${timestamp}`);
fs.mkdirSync(testDir, { recursive: true });

const testDbPath = path.join(testDir, 'vault.test.db');
process.env.AI_VAULT_DB = testDbPath;
process.env.NODE_ENV = 'test';
process.env.PORT = '3299';
delete process.env.AI_VAULT_ENABLE_MARKDOWN_EXPORT_API;

const store = require('../../store');
const { server } = require('../../server');

function requestJson(method, urlPath, token, body = null) {
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['x-vault-token'] = token;
    
    const req = http.request(`http://127.0.0.1:3299${urlPath}`, { method, headers }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (e) {
          resolve({ status: res.statusCode, raw: data });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

(async () => {
  console.log('='.repeat(70));
  console.log('[BATCH1-PERM-TEST] 开始 Batch 1 (P0/P1) 权限分权与导出开关专项测试');
  console.log(`[BATCH1-PERM-TEST] 临时测试库路径: ${testDbPath}`);
  console.log('='.repeat(70));

  const db = store.getDb();
  const now = new Date().toISOString();

  // 1. 准备夹具数据
  db.prepare(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('p-b1', 'Batch1测试项目', ?)`).run(now);
  
  const insertNote = db.prepare(`
    INSERT INTO notes (id, project_id, title, kind, category, content, tags_json, source, created_at, updated_at, kind_tier)
    VALUES (@id, 'p-b1', @title, 'SOP', '运维', @content, '["deploy"]', 'test', ?, ?, 'permanent')
  `);
  insertNote.run({ id: 'sop-b1-v1', title: '部署规范 V1', content: '# 规范 1\n物理机发布。' }, now, now);
  insertNote.run({ id: 'sop-b1-v2', title: '部署规范 V2', content: '# 规范 2\n容器化发布。' }, now, now);

  // 2. 创建 3 种 Scope 的测试 Token (避免同毫秒 Date.now() 冲突)
  const readTokenObj = store.createToken('read-user', 'read');
  await new Promise(r => setTimeout(r, 10));
  const writeTokenObj = store.createToken('write-user', 'write');
  await new Promise(r => setTimeout(r, 10));
  const adminTokenObj = store.createToken('admin-user', 'admin');

  const readToken = readTokenObj.plaintext;
  const writeToken = writeTokenObj.plaintext;
  const adminToken = adminTokenObj.plaintext;

  console.log('[BATCH1-PERM-TEST] Token 创建完成: read, write, admin');

  // 启动服务
  if (!server.listening) {
    await new Promise(resolve => server.listen(3299, '127.0.0.1', resolve));
  }
  console.log('[BATCH1-PERM-TEST] 服务已就绪于端口 3299');

  try {
    // ===================================================================
    // 3. 验证 read token 权限
    // ===================================================================
    console.log('\n--- 3. 验证 read token 权限 ---');
    
    // 3.1 可 GET version-chain
    const r1 = await requestJson('GET', '/api/notes/sop-b1-v1/version-chain', readToken);
    assert.strictEqual(r1.status, 200, 'read token 必须可查看 version-chain');
    assert.strictEqual(r1.body.requestedId, 'sop-b1-v1');
    console.log('✓ read token 可正常 GET version-chain');

    // 3.2 不可 supersede
    const r2 = await requestJson('POST', '/api/notes/sop-b1-v1/supersede', readToken, { newNoteId: 'sop-b1-v2' });
    assert.strictEqual(r2.status, 403, 'read token 不可 supersede');
    console.log('✓ read token 执行 supersede 被 403 严格拦截');

    // 3.3 不可 export
    const r3 = await requestJson('POST', '/api/export/markdown', readToken);
    assert.strictEqual(r3.status, 403, 'read token 不可 export');
    console.log('✓ read token 执行 export 被 403 严格拦截');

    // ===================================================================
    // 4. 验证 write token 权限
    // ===================================================================
    console.log('\n--- 4. 验证 write token 权限 ---');

    // 4.1 可 GET version-chain
    const w1 = await requestJson('GET', '/api/notes/sop-b1-v1/version-chain', writeToken);
    assert.strictEqual(w1.status, 200, 'write token 可查看 version-chain');
    console.log('✓ write token 可正常 GET version-chain');

    // 4.2 不可 supersede (需 admin)
    const w2 = await requestJson('POST', '/api/notes/sop-b1-v1/supersede', writeToken, { newNoteId: 'sop-b1-v2' });
    assert.strictEqual(w2.status, 403, 'write token 不可执行 supersede');
    assert.ok(w2.body.error.includes('admin scope required'));
    console.log('✓ write token 执行 supersede 被 route-level 拦截返回 403 (admin scope required)');

    // 4.3 不可 export (即使开关打开也需要 admin)
    process.env.AI_VAULT_ENABLE_MARKDOWN_EXPORT_API = 'true';
    const w3 = await requestJson('POST', '/api/export/markdown', writeToken, { outDir: 'artifacts/export-test' });
    assert.strictEqual(w3.status, 403, '开关为 true 时 write token 仍须被拦截返回 403');
    assert.ok(w3.body.error.includes('admin scope required'));
    console.log('✓ 开关为 true 时: write token 执行 export 依然被 route-level 403 拦截 (admin scope required)');

    // ===================================================================
    // 5. 验证 export API opt-in 开关与权限矩阵
    // ===================================================================
    console.log('\n--- 5. 验证 export API opt-in 开关与权限矩阵 ---');

    // 5.1 无开关 (undefined) 时，即使 admin token 也返回 403
    delete process.env.AI_VAULT_ENABLE_MARKDOWN_EXPORT_API;
    const exp1 = await requestJson('POST', '/api/export/markdown', adminToken, { outDir: 'artifacts/export-test' });
    assert.strictEqual(exp1.status, 403, '无环境变量时 export API 必须返回 403');
    assert.ok(exp1.body.error.includes('disabled by default'));
    console.log('✓ 环境变量未设置时: admin token 调用被 403 禁用拦截');

    // 5.2 开关为 'false' 时，admin token 也返回 403
    process.env.AI_VAULT_ENABLE_MARKDOWN_EXPORT_API = 'false';
    const exp2 = await requestJson('POST', '/api/export/markdown', adminToken, { outDir: 'artifacts/export-test' });
    assert.strictEqual(exp2.status, 403, '环境变量为 false 时 export API 必须返回 403');
    assert.ok(exp2.body.error.includes('disabled by default'));
    console.log('✓ 环境变量为 false 时: admin token 调用被 403 禁用拦截');

    // 5.3 开关为 'true' + admin token 时，允许正常导出到 artifacts/ 白名单目录
    process.env.AI_VAULT_ENABLE_MARKDOWN_EXPORT_API = 'true';
    const expTargetDir = path.relative(path.resolve(__dirname, '../..'), path.join(testDir, 'export-out'));
    const exp3 = await requestJson('POST', '/api/export/markdown', adminToken, {
      outDir: expTargetDir,
      dryRun: true
    });
    assert.strictEqual(exp3.status, 200, '开关为 true + admin token 必须允许执行导出');
    assert.strictEqual(exp3.body.dryRun, true);
    console.log('✓ 环境变量为 true + admin token: 成功执行导出');

    delete process.env.AI_VAULT_ENABLE_MARKDOWN_EXPORT_API;

    // ===================================================================
    // 6. 验证 admin token 执行 supersede 取代流转
    // ===================================================================
    console.log('\n--- 6. 验证 admin token 执行 supersede 取代流转 ---');
    const admSup = await requestJson('POST', '/api/notes/sop-b1-v1/supersede', adminToken, {
      newNoteId: 'sop-b1-v2',
      reason: '由容器化规范取代物理机部署'
    });
    assert.strictEqual(admSup.status, 200, 'admin token 必须允许 supersede');
    assert.strictEqual(admSup.body.oldId, 'sop-b1-v1');
    assert.strictEqual(admSup.body.newNoteId, 'sop-b1-v2');
    console.log('✓ admin token 成功执行 supersede 取代动作');

    // 验证版本链已建立
    const chainRes = await requestJson('GET', '/api/notes/sop-b1-v2/version-chain', readToken);
    assert.strictEqual(chainRes.status, 200);
    assert.strictEqual(chainRes.body.currentVersionId, 'sop-b1-v2');
    console.log('✓ 版本链回溯确认: sop-b1-v2 为当前版本');

    // ===================================================================
    // 7. 验证安全审计日志无敏感泄露
    // ===================================================================
    console.log('\n--- 7. 验证安全审计日志无敏感泄漏 ---');
    const forbiddenAudits = db.prepare(`
      SELECT action, token_name, detail 
      FROM audit_log 
      WHERE action IN ('forbidden_admin', 'forbidden_export_disabled', 'forbidden_write')
    `).all();

    console.log(`[BATCH1-PERM-TEST] 捕获拦截审计记录总数: ${forbiddenAudits.length}`);
    assert.ok(forbiddenAudits.length >= 4, '所有被拦截的写操作必须均有审计记录');
    
    for (const record of forbiddenAudits) {
      assert.ok(!record.detail.includes(readToken), '审计日志严禁泄露 read token 明文');
      assert.ok(!record.detail.includes(writeToken), '审计日志严禁泄露 write token 明文');
      assert.ok(!record.detail.includes('物理机发布'), '审计日志严禁泄露请求体正文');
    }
    console.log('✓ 审计日志全部经受安全检验：零 Token 泄漏、零请求体内容泄漏');

    console.log('\n' + '='.repeat(70));
    console.log('🎉 Batch 1 (P0/P1) 权限分权治理与导出开关专项测试全部 100% 通过！');
    console.log('='.repeat(70));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})();
