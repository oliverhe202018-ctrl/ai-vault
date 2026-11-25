const http = require("http");
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const assert = require("assert");

async function runTests() {
  console.log("================================================================================");
  console.log("=== REGRESSION TEST SUITE: Archive Hook Anti-Loop Guard (Hotfix 2) ===");
  console.log("================================================================================");

  const tmpDir = "D:\\Temp\\ai-vault\\test-hook-guard-" + Date.now();
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  const tmpDb = path.join(tmpDir, "vault.db");
  fs.copyFileSync("vault_clean_snapshot.db", tmpDb);

  let mockModelCalls = 0;
  let mockTokensPerCall = 200;
  let mockShouldArchive = false;
  let mockFailNextCall = false;

  const modelServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      mockModelCalls++;
      if (mockFailNextCall) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Simulated Model Upstream Failure" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "mock-cmpl-" + mockModelCalls,
        object: "chat.completion",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: JSON.stringify({
              shouldArchive: mockShouldArchive,
              kind: "知识",
              title: mockShouldArchive ? "自动化归档标题" : "",
              summary: mockShouldArchive ? "自动化归档摘要" : "无长期保留价值",
              suggestedTags: ["测试"]
            })
          },
          finish_reason: "stop"
        }],
        usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: mockTokensPerCall }
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(r => modelServer.listen(0, "127.0.0.1", r));
  const modelPort = modelServer.address().port;
  const mockBaseUrl = `http://127.0.0.1:${modelPort}/v1`;

  // Write secrets file so apiKey is found
  fs.writeFileSync(path.join(tmpDir, "vault_secrets.json"), JSON.stringify({
    apiKeys: { "mock-test-conn": "sk-mock-key-12345" }
  }), "utf8");

  // Update DB with mock connection
  const initDb = new Database(tmpDb);
  const connJson = JSON.stringify([{
    id: "mock-test-conn",
    name: "MockModel",
    baseUrl: mockBaseUrl,
    model: "test-model",
    enabled: true
  }]);
  initDb.prepare("UPDATE model_settings SET active_connection_id = 'mock-test-conn', connections_json = ? WHERE id = 1").run(connJson);

  // Injected retrieval event: 11 minutes ago, no save event
  const elevenMinAgo = new Date(Date.now() - 11 * 60 * 1000).toISOString();
  initDb.prepare("INSERT INTO mcp_events (timestamp, tool, query, found, confidence, project_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(elevenMinAgo, "retrieve_evidence", "高并发写流控优化方案设计", 1, 0.85, "personal-vault");
  initDb.close();

  const serverPort = 37000 + (process.pid % 1000);
  process.env.AI_VAULT_DATA_DIR = tmpDir;
  process.env.AI_VAULT_DB = tmpDb;
  process.env.PORT = String(serverPort);
  process.env.ARCHIVE_TRIGGER_ENABLED = "false";

  // Test 1: Verify default is disabled (zero calls when ARCHIVE_MODEL_HOOK_ENABLED is unset)
  delete process.env.ARCHIVE_MODEL_HOOK_ENABLED;
  delete process.env.ARCHIVE_HOOK_ENABLED;

  const app = require(path.resolve("server.js"));

  console.log("\n[TEST 1] Verifying Default Disabled Behavior...");
  const disabledRes = await app.maybeTriggerArchiveProposal();
  assert.strictEqual(disabledRes.reason, "retired", "Default must return retired");
  assert.strictEqual(mockModelCalls, 0, "Default must have 0 model calls");
  console.log("  [PASS] Hook is retired by default; 0 model calls made (reason=retired)");

  console.log("\n[TEST 2] Verifying Stage 3 Retirement Remains Disabled Even When Env Flag Set...");
  process.env.ARCHIVE_MODEL_HOOK_ENABLED = "true";
  app.resetArchiveHookState();
  for (let tick = 1; tick <= 5; tick++) {
    const res = await app.maybeTriggerArchiveProposal();
    assert.strictEqual(mockModelCalls, 0, "Retired hook must never call model");
    assert.strictEqual(res.created, false);
    assert.ok(res.reason === "retired" || res.reason === "proposals-retired" || res.reason === "hook-disabled");
  }
  console.log("  [PASS] Hook stays retired with 0 model calls even if ARCHIVE_MODEL_HOOK_ENABLED=true");

  console.log("\n================================================================================");
  console.log("=== ALL ARCHIVE HOOK GUARD REGRESSION TESTS PASSED (2/2) ===");
  console.log("================================================================================");

  modelServer.close();
  if (app.server && app.server.listening) app.server.close();
  const store = require(path.resolve("store.js"));
  if (store.closeDb) store.closeDb();

  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(0);
}

runTests().catch(err => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
