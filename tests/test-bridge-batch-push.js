/**
 * 回归测试：80+ 条会话批量分批推送场景及单次大请求体校验
 * 验证：
 * 1. 客户端自动拆分成多批 (每批 <= 20) 依次推送成功
 * 2. 服务端正常接收并落盘到 session-inbox，不再出现 ECONNRESET
 * 3. 最后一批正确触发 syncQueued
 * 4. 服务端单次接收上限提升到 50MB，大单体请求不被中断
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const http = require('http');

process.env.PORT = '0';
const store = require('../store');
const { server } = require('../server');
const { pushToBackend } = require('../bin/ai-vault-bridge');

const SESSION_INBOX_DIR = path.join(store.DATA_DIR, 'session-inbox');

async function runTest() {
  console.log('=== Regression Test: Bridge Push 80+ Batch & Large Payload ===');

  // 等待服务器监听就绪
  while (!server.listening) {
    await new Promise(r => setTimeout(r, 100));
  }
  const port = server.address().port;
  const targetServer = `http://127.0.0.1:${port}`;
  console.log(`Test server is listening at ${targetServer}`);

  // 1. 创建测试 Token
  const testTokenName = 'test-batch-runner';
  const tokenRecord = store.createToken(testTokenName, 'admin');
  const token = tokenRecord.plaintext;
  assert(token, 'Test token must be generated');

  const createdFiles = [];

  try {
    // 2. 模拟 85 个有效会话条目 (超过 80 个)
    const mockItems = [];
    for (let i = 0; i < 85; i++) {
      const filename = `session_mock_batch_${Date.now()}_${i}.json`;
      const content = JSON.stringify({
        sessionId: `mock-session-${i}`,
        messages: [
          { role: 'user', content: `User message for test session ${i}` },
          { role: 'assistant', content: `Assistant response for test session ${i}. ` + 'Data padding...'.repeat(20) }
        ]
      });
      mockItems.push({
        source: 'codex',
        filename,
        content
      });
      createdFiles.push(path.join(SESSION_INBOX_DIR, 'codex', filename));
    }

    console.log(`Generated ${mockItems.length} mock sessions. Testing batch push...`);

    // 3. 执行分批推送 (batchSize = 20 -> 应该分为 5 批)
    const config = {
      targetServer,
      bridgeToken: token,
      batchSize: 20,
      autoSync: true
    };

    const pushResult = await pushToBackend(config, mockItems);
    console.log('pushToBackend result:', pushResult);

    assert.strictEqual(pushResult.written, 85, 'Total written files should be 85');
    assert.strictEqual(pushResult.totalBatches, 5, 'Total batches should be 5 for 85 items with batchSize 20');
    assert.strictEqual(pushResult.syncQueued, true, 'syncQueued should be true on last batch');

    // 4. 验证磁盘文件是否真实落盘到 SESSION_INBOX_DIR
    for (const f of createdFiles) {
      assert(fs.existsSync(f), `File should exist in inbox: ${f}`);
    }
    console.log(`✅ Verified all 85 files successfully persisted into ${SESSION_INBOX_DIR}/codex`);

    // 5. 验证服务端单次接收较大请求体 (例如 9MB > 原 8MB 阈值) 不再被破坏性切断 ECONNRESET
    console.log('Testing single payload > 8MB (9MB) to ensure parseJsonBody allows up to 50MB...');
    const largeChunk = 'x'.repeat(1024 * 1024); // 1MB
    const largeItems = [];
    for (let i = 0; i < 9; i++) {
      const fn = `session_large_mock_${Date.now()}_${i}.json`;
      largeItems.push({
        source: 'codex',
        filename: fn,
        content: largeChunk
      });
      createdFiles.push(path.join(SESSION_INBOX_DIR, 'codex', fn));
    }

    const largePayload = JSON.stringify({ items: largeItems, autoSync: false });
    const payloadBytes = Buffer.byteLength(largePayload);
    console.log(`Large payload size: ${(payloadBytes / 1024 / 1024).toFixed(2)} MB`);

    const largePushRes = await new Promise((resolve, reject) => {
      const req = http.request(`${targetServer}/api/sync/bridge/push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payloadBytes,
          'Authorization': `Bearer ${token}`
        },
        timeout: 30000
      }, res => {
        let b = '';
        res.on('data', chunk => b += chunk);
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode, data: JSON.parse(b) });
          } catch (e) {
            reject(new Error(`Failed to parse response (${res.statusCode}): ${b.slice(0, 100)}`));
          }
        });
      });
      req.on('error', reject);
      req.write(largePayload);
      req.end();
    });

    assert.strictEqual(largePushRes.statusCode, 200, 'Server should accept 9MB payload without ECONNRESET');
    assert.strictEqual(largePushRes.data.written, 9, '9 large items should be written');
    console.log('✅ Large payload (>8MB) accepted with 200 OK, written: 9');

    console.log('🎉 ALL 80+ BATCH AND ECONNRESET REGRESSION TESTS PASSED!');
  } finally {
    // 清理创建的文件
    for (const f of createdFiles) {
      if (fs.existsSync(f)) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
    // 吊销测试 token
    try {
      store.revokeToken(tokenRecord.id);
    } catch {}

    // 关闭服务器并退出
    server.close(() => {
      process.exit(0);
    });
  }
}

runTest().catch(err => {
  console.error('❌ Regression test failed:', err);
  process.exit(1);
});
