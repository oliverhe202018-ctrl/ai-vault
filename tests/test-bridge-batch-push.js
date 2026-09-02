/**
 * 回归测试：80+ 个会话批量分批推送与大数据量单批容限校验
 * 验证：
 * 1. 客户端自动引用 DEFAULT_BATCH_SIZE (默认 10) 切分多批并发起推送
 * 2. 服务端正常接收并落盘到 session-inbox，不再出现 ECONNRESET
 * 3. 最后一批正确设置 syncQueued
 * 4. 服务端单次接收上限提升至 50MB，大数据量包不被中断
 */

const assert = require("assert");
const path = require("path");
const fs = require("fs");
const http = require("http");

process.env.PORT = "0";
const store = require("../store");
const { server } = require("../server");
const { pushToBackend, DEFAULT_BATCH_SIZE, DEFAULT_MAX_BATCH_BYTES } = require("../bin/ai-vault-bridge");

const SESSION_INBOX_DIR = path.join(store.DATA_DIR, "session-inbox");

async function runTest() {
  console.log("=== Regression Test: Bridge Push 80+ Batch & Large Payload ===");
  console.log(`Using production constants: DEFAULT_BATCH_SIZE = ${DEFAULT_BATCH_SIZE}, DEFAULT_MAX_BATCH_BYTES = ${DEFAULT_MAX_BATCH_BYTES}`);

  // 等待测试服务器监听
  while (!server.listening) {
    await new Promise(r => setTimeout(r, 100));
  }
  const port = server.address().port;
  const targetServer = `http://127.0.0.1:${port}`;
  console.log(`Test server is listening at ${targetServer}`);

  // 1. 创建测试 Token
  const testTokenName = "test-batch-runner";
  const tokenRecord = store.createToken(testTokenName, "admin");
  const token = tokenRecord.plaintext;
  assert(token, "Test token must be generated");

  const createdFiles = [];

  try {
    // 2. 模拟 85 条有效会话条目 (超过 80 条)
    const mockItems = [];
    for (let i = 0; i < 85; i++) {
      const filename = `session_mock_batch_${Date.now()}_${i}.json`;
      const content = JSON.stringify({
        sessionId: `mock-session-${i}`,
        messages: [
          { role: "user", content: `User message for test session ${i}` },
          { role: "assistant", content: `Assistant response for test session ${i}. ` + "Data padding...".repeat(20) }
        ]
      });
      mockItems.push({
        source: "codex",
        filename,
        content
      });
      createdFiles.push(path.join(SESSION_INBOX_DIR, "codex", filename));
    }

    console.log(`Generated ${mockItems.length} mock sessions. Testing batch push...`);

    // 3. 执行分批推送：直接使用生产默认常量配置
    const config = {
      targetServer,
      bridgeToken: token,
      batchSize: DEFAULT_BATCH_SIZE,
      maxBatchBytes: DEFAULT_MAX_BATCH_BYTES,
      autoSync: true
    };

    const pushResult = await pushToBackend(config, mockItems);
    console.log("pushToBackend result:", pushResult);

    const expectedBatches = Math.ceil(mockItems.length / DEFAULT_BATCH_SIZE);
    assert.strictEqual(pushResult.success, true, "Push should be successful");
    assert.strictEqual(pushResult.written, 85, "All 85 items should be written");
    assert.strictEqual(pushResult.totalBatches, expectedBatches, `Total batches should be ${expectedBatches} for 85 items with DEFAULT_BATCH_SIZE=${DEFAULT_BATCH_SIZE}`);
    assert.strictEqual(pushResult.syncQueued, true, "syncQueued should be true for the final batch");

    // 验证所有 85 个文件都已实际落盘
    for (const f of createdFiles) {
      assert(fs.existsSync(f), `File ${f} should exist on disk`);
    }
    console.log(`✅ Verified all 85 files successfully persisted into ${SESSION_INBOX_DIR}/codex`);

    // 4. 验证单批大数据量 (>8MB) 的服务端容限
    console.log("Testing single payload > 8MB (9MB) to ensure parseJsonBody allows up to 50MB...");
    const largeChunk = "b".repeat(1024 * 1024);
    const largeItems = [];
    for (let i = 0; i < 9; i++) {
      largeItems.push({
        source: "codex",
        filename: `large_test_${Date.now()}_${i}.json`,
        content: largeChunk
      });
      createdFiles.push(path.join(SESSION_INBOX_DIR, "codex", `large_test_${Date.now()}_${i}.json`));
    }

    const largePayload = JSON.stringify({ items: largeItems, autoSync: false });
    console.log(`Large payload size: ${(Buffer.byteLength(largePayload) / 1024 / 1024).toFixed(2)} MB`);

    const largeResp = await new Promise((resolve, reject) => {
      const req = http.request(`${targetServer}/api/sync/bridge/push`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(largePayload),
          "Authorization": `Bearer ${token}`
        }
      }, res => {
        let b = "";
        res.on("data", c => b += c);
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(b) });
          } catch {
            resolve({ status: res.statusCode, raw: b });
          }
        });
      });
      req.on("error", reject);
      req.write(largePayload);
      req.end();
    });

    assert.strictEqual(largeResp.status, 200, `Large payload status should be 200, got ${largeResp.status}: ${JSON.stringify(largeResp)}`);
    assert.strictEqual(largeResp.body.success, true, "Large payload should succeed");
    console.log(`✅ Large payload (>8MB) accepted with 200 OK, written: ${largeResp.body.written}`);

    console.log("Testing Bridge Push Rate Limiting & Bandwidth Defense (HTTP 429)...");
    const rateLimitResp = await new Promise((resolve) => {
      const dummyReq = http.request(`http://127.0.0.1:${port}/api/sync/bridge/push`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": (105 * 1024 * 1024).toString(),
          "Authorization": `Bearer ${token}`
        }
      }, res => {
        let b = "";
        res.on("data", c => b += c);
        res.on("end", () => resolve({ status: res.statusCode, body: b }));
      });
      dummyReq.end();
    });
    assert.strictEqual(rateLimitResp.status, 429, `Over-bandwidth request should return 429, got ${rateLimitResp.status}`);
    console.log("✅ Bridge push rate limit & bandwidth defense verified (HTTP 429 returned as expected)");

    console.log("🎉 ALL 80+ BATCH AND ECONNRESET REGRESSION TESTS PASSED!");
  } finally {
    // 清理创建的测试会话文件
    for (const f of createdFiles) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
    // 吊销测试 Token
    try { store.revokeToken(tokenRecord.id); } catch {}
    server.close();
  }
}

runTest().catch(err => {
  console.error("❌ Regression test failed:", err);
  process.exit(1);
});
