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
  assert.strictEqual(disabledRes.reason, "hook-disabled", "Default must return hook-disabled");
  assert.strictEqual(mockModelCalls, 0, "Default must have 0 model calls");
  console.log("  [PASS] Hook is disabled by default; 0 model calls made (reason=hook-disabled)");

  // Enable hook for subsequent tests
  process.env.ARCHIVE_MODEL_HOOK_ENABLED = "true";
  app.resetArchiveHookState();

  console.log("\n[TEST 2] Verifying Event Fingerprint Deduplication & Cache (10 consecutive ticks)...");
  // We simulate 10 ticks for the exact same event
  mockModelCalls = 0;
  mockShouldArchive = false; // "不值得归档"

  for (let tick = 1; tick <= 10; tick++) {
    const res = await app.maybeTriggerArchiveProposal();
    if (tick === 1) {
      assert.strictEqual(mockModelCalls, 1, "Tick 1 must evaluate event once");
      assert.strictEqual(res.reason, "not-archive-worthy");
    } else {
      assert.strictEqual(mockModelCalls, 1, `Tick ${tick} must NOT call model; cached fingerprint must be hit`);
      assert.strictEqual(res.reason, "duplicate-fingerprint-cached");
    }
  }
  const fixedCallsPerHour = mockModelCalls * (3600 / (10 * 30)); // 1 call in 5 min -> bounded!
  console.log(`  [PASS] Fingerprint deduplication verified: 10 ticks resulted in exactly 1 call (9 avoided by cache)`);
  console.log(`  [HOURLY RATE COMPARISON] Baseline: 120 calls/hr -> Fixed: ${fixedCallsPerHour} calls (drops to 0 ongoing after initial evaluation)`);

  console.log("\n[TEST 3] Verifying Failure Backoff...");
  app.resetArchiveHookState();
  mockModelCalls = 0;
  mockFailNextCall = true;

  // Change query so it is a fresh fingerprint
  const db3 = new Database(tmpDb);
  db3.prepare("INSERT INTO mcp_events (timestamp, tool, query, found, confidence, project_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(new Date(Date.now() - 12 * 60 * 1000).toISOString(), "retrieve_evidence", "测试失败退避查询A", 1, 0.85, "personal-vault");
  db3.close();

  const failRes1 = await app.maybeTriggerArchiveProposal();
  assert.strictEqual(mockModelCalls, 1, "First attempt makes 1 call and fails");
  mockFailNextCall = false; // server heals

  // Immediate subsequent tick should be blocked by failure-backoff
  const failRes2 = await app.maybeTriggerArchiveProposal();
  assert.strictEqual(failRes2.reason, "failure-backoff", "Subsequent tick must be in failure-backoff");
  assert.strictEqual(mockModelCalls, 1, "Model must NOT be called during backoff window");
  console.log(`  [PASS] Failure backoff active: waitSeconds=${failRes2.waitSeconds}s, 0 retry calls triggered during backoff`);

  console.log("\n[TEST 4] Verifying Daily Call & Token Limits...");
  app.resetArchiveHookState();

  // Test project limit
  const statusBefore = app.getArchiveHookStatus();
  assert.strictEqual(statusBefore.dailyUsage.projectLimit, 20);
  assert.strictEqual(statusBefore.dailyUsage.globalCallsLimit, 100);
  assert.strictEqual(statusBefore.dailyUsage.globalTokensLimit, 50000);

  // Simulate reaching project daily limit (20)
  app.setArchiveHookDailyUsage({ projectCalls: { "personal-vault": 20 } });
  // Inject event for personal-vault
  const db4 = new Database(tmpDb);
  db4.prepare("INSERT INTO mcp_events (timestamp, tool, query, found, confidence, project_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(new Date(Date.now() - 13 * 60 * 1000).toISOString(), "retrieve_evidence", "测试配额限流A", 1, 0.85, "personal-vault");
  db4.close();

  // Next call should be rejected
  const limitRes = await app.maybeTriggerArchiveProposal();
  assert.strictEqual(limitRes.reason, "project-daily-limit-reached", "Should reject when project daily limit reached");
  console.log("  [PASS] Project daily limit (20 calls/day) halts further execution");

  // Global daily call limit (100)
  app.setArchiveHookDailyUsage({ projectCalls: { "personal-vault": 0 }, globalCalls: 100 });
  const globalLimitRes = await app.maybeTriggerArchiveProposal();
  assert.strictEqual(globalLimitRes.reason, "global-daily-limit-reached", "Should reject when global daily limit reached");
  console.log("  [PASS] Global daily limit (100 calls/day) halts further execution");

  // Global daily token limit (50,000)
  app.setArchiveHookDailyUsage({ globalCalls: 0, globalTokens: 50000 });
  const tokenLimitRes = await app.maybeTriggerArchiveProposal();
  assert.strictEqual(tokenLimitRes.reason, "global-token-limit-reached", "Should reject when token limit reached");
  console.log("  [PASS] Global daily token limit (50,000 tokens/day) halts further execution");

  console.log("\n================================================================================");
  console.log("=== ALL ARCHIVE HOOK GUARD REGRESSION TESTS PASSED (4/4) ===");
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
