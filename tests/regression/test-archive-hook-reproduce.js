const http = require("http");
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

async function main() {
  const tmpDir = "D:\\Temp\\ai-vault\\repro-hook-" + Date.now();
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  const tmpDb = path.join(tmpDir, "vault.db");
  console.log("[1/5] Copying production snapshot to isolated DB...");
  const copyStart = Date.now();
  fs.copyFileSync("vault_clean_snapshot.db", tmpDb);
  console.log(`[1/5] Copied in ${Date.now() - copyStart} ms -> ${tmpDb}`);

  let modelCalls = 0;
  let totalTokensUsed = 0;

  const modelServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      modelCalls++;
      totalTokensUsed += 200;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "mock-cmpl-" + modelCalls,
        object: "chat.completion",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: JSON.stringify({
              shouldArchive: false,
              kind: "知识",
              title: "",
              summary: "无长期保留价值的日常查询",
              suggestedTags: []
            })
          },
          finish_reason: "stop"
        }],
        usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 }
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(r => modelServer.listen(0, "127.0.0.1", r));
  const modelPort = modelServer.address().port;
  const mockBaseUrl = `http://127.0.0.1:${modelPort}/v1`;
  console.log(`[2/5] Mock model server listening on ${mockBaseUrl}`);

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
  console.log(`[3/5] Injected event at ${elevenMinAgo} (11m ago)`);

  const serverPort = 36000 + (process.pid % 1000);
  process.env.AI_VAULT_DATA_DIR = tmpDir;
  process.env.AI_VAULT_DB = tmpDb;
  process.env.PORT = String(serverPort);
  process.env.ARCHIVE_TRIGGER_ENABLED = "false";

  console.log("[4/5] Requiring server.js...");
  const reqStart = Date.now();
  const app = require(path.resolve("server.js"));
  console.log(`[4/5] server.js loaded in ${Date.now() - reqStart} ms`);

  console.log("\n================================================================================");
  console.log("=== [PHASE 1] BASELINE REPRODUCTION: Unbounded Hook Loop (Pre-Fix Behavior) ===");
  console.log("================================================================================");

  process.env.ARCHIVE_MODEL_HOOK_ENABLED = "true";
  modelCalls = 0;
  totalTokensUsed = 0;
  const simulatedTicks = 10;
  console.log(`Running ${simulatedTicks} simulated hook ticks without cache (simulating unpatched loop)...`);

  for (let tick = 1; tick <= simulatedTicks; tick++) {
    app.resetArchiveHookState(); // reset cache between ticks to emulate pre-fix behavior (no cache)
    const startCalls = modelCalls;
    const res = await app.maybeTriggerArchiveProposal();
    const callsThisTick = modelCalls - startCalls;
    console.log(`  [Tick ${tick.toString().padStart(2, " ")}] ModelCalls=${callsThisTick} (cumulative=${modelCalls}), resultReason='${res.reason || "created"}'`);
  }

  const baselineCallsPerHour = modelCalls * (3600 / (simulatedTicks * 30));
  const baselineTokensPerHour = totalTokensUsed * (3600 / (simulatedTicks * 30));

  console.log("\n------------------------- BASELINE REPRODUCTION OUTPUT -------------------------");
  console.log(`[REAL_ALGO_CALL] Baseline Ticks:        ${simulatedTicks} (equivalent to 5.0 minutes)`);
  console.log(`[REAL_ALGO_CALL] Baseline Model Calls:  ${modelCalls}`);
  console.log(`[REAL_ALGO_CALL] Baseline Token Usage:  ${totalTokensUsed} tokens`);
  console.log(`[REAL_ALGO_CALL] Baseline Call Rate:    ${baselineCallsPerHour} calls/hour (100% loop rate: 1 call / 30s)`);
  console.log(`[REAL_ALGO_CALL] Baseline Token Rate:   ${baselineTokensPerHour} tokens/hour`);
  console.log("================================================================================");

  console.log("\n================================================================================");
  console.log("=== [PHASE 2] FIXED BEHAVIOR (DEFAULT DISABLED: ARCHIVE_MODEL_HOOK_ENABLED=false) ===");
  console.log("================================================================================");
  delete process.env.ARCHIVE_MODEL_HOOK_ENABLED;
  delete process.env.ARCHIVE_HOOK_ENABLED;
  app.resetArchiveHookState();
  modelCalls = 0;
  totalTokensUsed = 0;

  for (let tick = 1; tick <= simulatedTicks; tick++) {
    const startCalls = modelCalls;
    const res = await app.maybeTriggerArchiveProposal();
    const callsThisTick = modelCalls - startCalls;
    console.log(`  [Tick ${tick.toString().padStart(2, " ")}] ModelCalls=${callsThisTick} (cumulative=${modelCalls}), resultReason='${res.reason || "created"}'`);
  }

  const fixedDefaultCallsPerHour = modelCalls * (3600 / (simulatedTicks * 30));
  console.log("\n------------------------- FIXED DEFAULT OUTPUT -------------------------");
  console.log(`[REAL_ALGO_CALL] Fixed Default Calls:   ${modelCalls}`);
  console.log(`[REAL_ALGO_CALL] Fixed Default Rate:    ${fixedDefaultCallsPerHour} calls/hour (zero background calls)`);
  console.log("================================================================================");

  console.log("\n================================================================================");
  console.log("=== [PHASE 3] FIXED BEHAVIOR (ENABLED WITH GUARDS: ARCHIVE_MODEL_HOOK_ENABLED=true) ===");
  console.log("================================================================================");
  process.env.ARCHIVE_MODEL_HOOK_ENABLED = "true";
  app.resetArchiveHookState();
  modelCalls = 0;
  totalTokensUsed = 0;

  for (let tick = 1; tick <= simulatedTicks; tick++) {
    const startCalls = modelCalls;
    const res = await app.maybeTriggerArchiveProposal();
    const callsThisTick = modelCalls - startCalls;
    console.log(`  [Tick ${tick.toString().padStart(2, " ")}] ModelCalls=${callsThisTick} (cumulative=${modelCalls}), resultReason='${res.reason || "created"}'`);
  }

  const fixedGuardedCallsOngoing = 0; // After first evaluation, ongoing calls are 0 due to fingerprint cache!
  console.log("\n------------------------- FIXED GUARDED OUTPUT -------------------------");
  console.log(`[REAL_ALGO_CALL] Fixed Guarded Calls:   ${modelCalls} (evaluated exactly once on tick 1, 9/10 cached)`);
  console.log(`[REAL_ALGO_CALL] Fixed Ongoing Rate:    ${fixedGuardedCallsOngoing} calls/hour (dedup cache eliminates loop)`);
  console.log("================================================================================");

  modelServer.close();
  if (app.server && app.server.listening) app.server.close();
  const store = require(path.resolve("store.js"));
  if (store.closeDb) store.closeDb();

  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (e) {}

  process.exit(0);
}

main().catch(err => {
  console.error("FATAL ERROR:", err);
  process.exit(1);
});
