const path = require("path");
const fs = require("fs");
const assert = require("assert");

const testDir = path.resolve("tmp-scratch/test-empty-project-id");
if (!fs.existsSync(testDir)) fs.mkdirSync(testDir, { recursive: true });
process.env.AI_VAULT_DATA_DIR = testDir;
process.env.AI_VAULT_DB = path.join(testDir, "vault.db");
process.env.ARCHIVE_TRIGGER_ENABLED = "true";

const { archiveTriggerCheck } = require("../../server.js");

console.log("=== Testing archiveTriggerCheck with Empty/Null/Invalid project_id ===");

// 1. null / undefined / empty string should return early cleanly without throwing
assert.doesNotThrow(() => {
  const r1 = archiveTriggerCheck(null);
  assert.strictEqual(r1, undefined);
}, "archiveTriggerCheck(null) must not throw");

assert.doesNotThrow(() => {
  const r2 = archiveTriggerCheck("");
  assert.strictEqual(r2, undefined);
}, "archiveTriggerCheck(empty) must not throw");

assert.doesNotThrow(() => {
  const r3 = archiveTriggerCheck("   ");
  assert.strictEqual(r3, undefined);
}, "archiveTriggerCheck(spaces) must not throw");

assert.doesNotThrow(() => {
  const r4 = archiveTriggerCheck(undefined);
  assert.strictEqual(r4, undefined);
}, "archiveTriggerCheck(undefined) must not throw");

// 2. Non-existent project hint should gracefully fallback and not throw
assert.doesNotThrow(() => {
  archiveTriggerCheck("non-existent-project-random-12345");
}, "archiveTriggerCheck with unregistered project must not throw");

// 3. Explicit personal-vault should run without resolveProjectId argument error
assert.doesNotThrow(() => {
  archiveTriggerCheck("personal-vault");
}, "archiveTriggerCheck(personal-vault) must not throw");

console.log("[PASS] All archiveTriggerCheck empty/invalid project_id tests passed cleanly!");
try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
process.exit(0);