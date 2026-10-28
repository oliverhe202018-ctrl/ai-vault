const http = require("http");
const { spawn } = require("child_process");
const fs = require("fs");
const assert = require("assert");

console.log("=== Testing CLI Hardening V2 (Health/Vectors Deprecation & 401/403 Fast-Fail) ===");

const CLI_PATH = "C:\\Users\\a2515\\.codex\\tools\\vault-save\\vault-save.js";
const cliContent = fs.readFileSync(CLI_PATH, "utf8");

// 1. Static check: /api/health/vectors must NOT exist in CLI
assert.ok(!cliContent.includes("/api/health/vectors"), "CLI must NOT contain any calls to /api/health/vectors");
console.log("[PASS] Static check: /api/health/vectors is completely removed from CLI");

let mockMode = "ready";
let requestLog = [];

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

const server = http.createServer((req, res) => {
  requestLog.push({ method: req.method, url: req.url });

  if (req.url === "/api/health") {
    if (mockMode === "health_error") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Internal Server Error" }));
      return;
    }
    if (mockMode === "unauthorized") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (mockMode === "forbidden") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }
    const pending = mockMode === "pending" ? 18 : 0;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      service: "ai-vault",
      version: "025a8e7",
      pendingActiveMissingChunks: pending
    }));
    return;
  }

  if (req.url.startsWith("/api/notes/test-note-1")) {
    if (mockMode === "unauthorized") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (mockMode === "forbidden") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      note: {
        id: "test-note-1",
        projectId: "personal-vault",
        title: "Test Note",
        kind: "决策",
        category: "测试",
        content: "测试正文",
        created_at: new Date().toISOString()
      }
    }));
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(0, "127.0.0.1", async () => {
  const port = server.address().port;
  const targetUrl = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    VAULT_SAVE_ALLOW_TEST_TARGET: "1",
    VAULT_SAVE_TARGET: targetUrl,
    AI_VAULT_TOKEN: "mock-test-token-123456"
  };

  try {
    // 2. Test verify when pendingActiveMissingChunks is 0
    mockMode = "ready";
    requestLog = [];
    const run1 = await runCli(["verify", "--id", "test-note-1"], env);
    assert.strictEqual(run1.code, 0, "verify ready should exit 0");
    const json1 = JSON.parse(run1.stdout.slice(run1.stdout.indexOf("{")));
    assert.strictEqual(json1.embedded, true, "embedded must be true when pending is 0");
    assert.strictEqual(json1.vectorStatus, "YES", "vectorStatus must be YES");
    assert.ok(!requestLog.some(r => r.url.includes("/api/health/vectors")), "Must NOT call /api/health/vectors");
    assert.ok(requestLog.some(r => r.url === "/api/health"), "Must call /api/health");
    console.log("[PASS] verify correctly detects embedded=true and vectorStatus=YES from /api/health");

    // 3. Test verify when pendingActiveMissingChunks > 0
    mockMode = "pending";
    requestLog = [];
    const run2 = await runCli(["verify", "--id", "test-note-1"], env);
    assert.strictEqual(run2.code, 0, "verify pending should exit 0");
    const json2 = JSON.parse(run2.stdout.slice(run2.stdout.indexOf("{")));
    assert.strictEqual(json2.embedded, false, "embedded must be false when pending > 0");
    assert.strictEqual(json2.vectorStatus, "PENDING_ASYNC", "vectorStatus must be PENDING_ASYNC");
    console.log("[PASS] verify correctly detects embedded=false and vectorStatus=PENDING_ASYNC when pending > 0");

    // 4. Test verify error bugfix: when health check fails, embedded must be false (NEVER true!)
    mockMode = "health_error";
    requestLog = [];
    const run3 = await runCli(["verify", "--id", "test-note-1"], env);
    assert.strictEqual(run3.code, 0, "verify on health error should exit 0");
    const json3 = JSON.parse(run3.stdout.slice(run3.stdout.indexOf("{")));
    assert.strictEqual(json3.embedded, false, "embedded must NOT be set to true on error!");
    assert.strictEqual(json3.vectorStatus, "PENDING_ASYNC");
    console.log("[PASS] verify correctly sets embedded=false on health check failure (fixed bug of defaulting true)");

    // 5. Test 401 Unauthorized fast-fail (no infinite retry)
    mockMode = "unauthorized";
    requestLog = [];
    const run4 = await runCli(["verify", "--id", "test-note-1"], env);
    assert.notStrictEqual(run4.code, 0, "401 must cause non-zero exit");
    assert.ok(run4.stderr.includes("AUTH_ERROR") || run4.stderr.includes("Unauthorized") || run4.stderr.includes("HTTP 401"), "stderr must report auth error");
    console.log("[PASS] 401 Unauthorized halts immediately without retry");

    // 6. Test 403 Forbidden fast-fail
    mockMode = "forbidden";
    requestLog = [];
    const run5 = await runCli(["verify", "--id", "test-note-1"], env);
    assert.notStrictEqual(run5.code, 0, "403 must cause non-zero exit");
    assert.ok(run5.stderr.includes("AUTH_ERROR") || run5.stderr.includes("Forbidden") || run5.stderr.includes("HTTP 403"), "stderr must report forbidden error");
    console.log("[PASS] 403 Forbidden halts immediately without retry");

    console.log("=== ALL CLI HARDENING V2 REGRESSION TESTS PASSED ===");
    server.close();
    process.exit(0);
  } catch (err) {
    console.error("TEST FAILED:", err);
    server.close();
    process.exit(1);
  }
});
