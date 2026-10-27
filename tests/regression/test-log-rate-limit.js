const path = require("path");
const fs = require("fs");
const assert = require("assert");

const testDir = path.resolve("tmp-scratch/test-log-ratelimit");
if (!fs.existsSync(testDir)) fs.mkdirSync(testDir, { recursive: true });
process.env.AI_VAULT_DATA_DIR = testDir;
process.env.AI_VAULT_DB = path.join(testDir, "vault.db");

const { rateLimitedWarn, rateLimitedError, resetLogRateLimitState } = require("../../server.js");

console.log("=== Testing Log Rate Limiter (Folding & Suppression) ===");
resetLogRateLimitState();

// 1. Initial warn emits
const emitted1 = rateLimitedWarn("test_key_1", "First warning", 100);
assert.strictEqual(emitted1, true, "First warn must emit");

// 2. Immediate duplicate warn should be suppressed
const emitted2 = rateLimitedWarn("test_key_1", "Second warning (suppressed)", 100);
assert.strictEqual(emitted2, false, "Immediate duplicate must be suppressed");

const emitted3 = rateLimitedWarn("test_key_1", "Third warning (suppressed)", 100);
assert.strictEqual(emitted3, false, "Second duplicate must also be suppressed");

// 3. Different key emits immediately
const emittedOther = rateLimitedWarn("test_key_other", "Other key warning", 100);
assert.strictEqual(emittedOther, true, "Different key must emit");

// 4. After intervalMs elapses, next warn emits and folds suppressed count
setTimeout(() => {
  const emittedAfter = rateLimitedWarn("test_key_1", "Fourth warning (after interval)", 100);
  assert.strictEqual(emittedAfter, true, "Warn after interval must emit");

  // 5. Test error rate limiting
  const err1 = rateLimitedError("err_key_1", "First error", 100);
  assert.strictEqual(err1, true, "First error must emit");
  const err2 = rateLimitedError("err_key_1", "Second error (suppressed)", 100);
  assert.strictEqual(err2, false, "Duplicate error must be suppressed");

  // 6. Test reset
  resetLogRateLimitState();
  const afterReset = rateLimitedWarn("test_key_1", "Warning after reset", 100);
  assert.strictEqual(afterReset, true, "Warn after reset must emit");

  console.log("[PASS] All log rate limiter assertions passed successfully!");
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
}, 150);
