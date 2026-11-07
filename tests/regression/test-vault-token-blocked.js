/**
 * Regression test for P0 security hotfix:
 * 1. Verify /api/vault-token is completely removed from pre-auth routes in server.js.
 * 2. Verify anonymous requests to /api/vault-token are rejected with 401 Unauthorized (and not 200, no token leaked).
 * 3. Verify authenticated requests to /api/vault-token return 404 Not Found (route completely deleted).
 * 4. Verify unauthenticated health/ping remain functional without leaking tokens.
 */
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

async function run() {
  console.log("=== Running Security Hotfix Negative Test: Block /api/vault-token ===");

  // --- Part 1: Static Route Inventory Check before Auth Middleware ---
  const serverSource = fs.readFileSync(path.resolve(__dirname, "../../server.js"), "utf8");
  const createServerIndex = serverSource.indexOf("http.createServer(async (req, res) =>");
  assert.ok(createServerIndex > 0, "server.js must contain http.createServer handler");
  const authMiddlewareIndex = serverSource.indexOf("store.findTokenByValue(token)", createServerIndex);
  assert.ok(authMiddlewareIndex > 0, "server.js must contain auth check store.findTokenByValue(token)");
  
  const preAuthSection = serverSource.slice(createServerIndex, authMiddlewareIndex);
  
  // Assert /api/vault-token is NOT in pre-auth routes
  assert.strictEqual(
    preAuthSection.includes("/api/vault-token"),
    false,
    "CRITICAL: /api/vault-token must NOT appear before auth middleware!"
  );
  console.log("  [PASS] Static Check: /api/vault-token is absent from pre-auth route handlers.");

  // Extract all API route declarations before auth
  const preAuthRoutes = [];
  const routeRegex = /pathname\s*===\s*['"](\/api\/[a-zA-Z0-9_\-\.]+)['"]/g;
  let match;
  while ((match = routeRegex.exec(preAuthSection)) !== null) {
    preAuthRoutes.push(match[1]);
  }
  console.log("  [INFO] Pre-auth API routes found:", preAuthRoutes);
  assert.deepStrictEqual(
    preAuthRoutes.sort(),
    ["/api/health", "/api/ping"].sort(),
    "Only /api/health and /api/ping are permitted before auth middleware"
  );
  console.log("  [PASS] Static Check: Exactly [\x27/api/health', '/api/ping'] allowed pre-auth.");

  // --- Part 2: Live HTTP Server Behavior ---
  const PORT = 39800 + Math.floor(Math.random() * 150);
  const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vault-hotfix-test-"));
  const TEST_DB = path.join(TEST_DIR, "test.db");
  const TEST_TOKEN = "test-admin-token-" + "a".repeat(32);
  
  process.env.PORT = String(PORT);
  process.env.AI_VAULT_DB = TEST_DB;
  process.env.AI_VAULT_DATA_DIR = TEST_DIR;
  process.env.AI_VAULT_TOKEN = TEST_TOKEN;
  process.env.ARCHIVE_TRIGGER_ENABLED = "false";
  process.env.AI_VAULT_PROJECTS_ROOT = TEST_DIR;

  const store = require("../../store");
  const { server } = require("../../server");

  function httpRequest(pathname, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: PORT,
        path: pathname,
        method: "GET",
        headers
      }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => {
          let body = null;
          try { body = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body, text });
        });
      });
      req.on("error", reject);
      req.end();
    });
  }

  try {
    // 1. Anonymous request to /api/vault-token
    const anonRes = await httpRequest("/api/vault-token");
    console.log("  [TEST] Anonymous GET /api/vault-token -> Status:", anonRes.status);
    assert.notStrictEqual(anonRes.status, 200, "Anonymous request MUST NOT return 200 OK");
    assert.strictEqual(anonRes.status, 401, "Anonymous request must be intercepted with 401 Unauthorized by auth middleware");
    assert.strictEqual(anonRes.body?.token, undefined, "Anonymous response must not contain token");
    console.log("  [PASS] Anonymous request safely blocked with 401 (no token leaked).");

    // 2. Authenticated request to /api/vault-token
    const authRes = await httpRequest("/api/vault-token", { "x-vault-token": TEST_TOKEN });
    console.log("  [TEST] Authenticated GET /api/vault-token -> Status:", authRes.status);
    assert.strictEqual(authRes.status, 404, "Authenticated request to deleted endpoint must return 404 Not Found");
    assert.strictEqual(authRes.body?.token, undefined, "Authenticated 404 must not contain token");
    console.log("  [PASS] Authenticated request confirms route is deleted (404 Not Found).");

    // 3. Health & ping remain operational without token
    const healthRes = await httpRequest("/api/health");
    assert.strictEqual(healthRes.status, 200, "GET /api/health must still return 200");
    assert.strictEqual(healthRes.body?.ok, true, "Health payload must be ok: true");

    const pingRes = await httpRequest("/api/ping");
    assert.strictEqual(pingRes.status, 200, "GET /api/ping must still return 200");
    assert.strictEqual(pingRes.body?.ok, true, "Ping payload must be ok: true");
    console.log("  [PASS] /api/health and /api/ping remain functional without auth.");

    // 4. Verify audit log recorded auth_failed
    const db = store.getDb();
    const auditRows = db.prepare("SELECT * FROM audit_log WHERE action = 'auth_failed'").all();
    assert.ok(auditRows.length > 0, "audit_log must contain auth_failed record");
    const vaultTokenAudit = auditRows.find(r => r.detail && r.detail.includes("/api/vault-token"));
    assert.ok(vaultTokenAudit, "audit_log must record auth_failed for /api/vault-token access attempt");
    console.log("  [PASS] Audit log verified: auth_failed event recorded for /api/vault-token attempt.");

    console.log("\n>>> ALL NEGATIVE REGRESSION TESTS PASSED! <<<");
    process.exit(0);
  } finally {
    if (server && server.listening) {
      await new Promise(resolve => server.close(resolve));
    }
    if (store.closeDb) store.closeDb();
    try { fs.rmSync(TEST_DIR, { recursive: true, force: true }); } catch {}
  }
}

run().catch(err => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
