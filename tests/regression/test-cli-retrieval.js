const { spawnSync } = require("child_process");
const assert = require("assert");

console.log("=== Testing CLI Retrieve (Positive & Negative Control) ===");

// 1. Negative Control
const neg = spawnSync(process.execPath, [
  "scripts/vault-save.js",
  "retrieve",
  "--project", "majiang-copilot",
  "--query", "xz89qj2m3klzp9w"
], { encoding: "utf8" });

console.log("Negative query stdout:\n" + neg.stdout.trim());
assert.strictEqual(neg.status, 0, "Negative query should exit with 0");
assert.ok(neg.stdout.includes("found=false"), "Negative query must report found=false");
assert.ok(neg.stdout.includes("置信度: 0.0000"), "Negative query must report 0.0000 confidence");
assert.ok(!neg.stdout.includes("相关度:"), "Negative query must not output document hits");
console.log("[PASS] Negative control query correctly reported found=false without fake hits");

// 2. Positive Control
const pos = spawnSync(process.execPath, [
  "scripts/vault-save.js",
  "retrieve",
  "--project", "majiang-copilot",
  "--query", "推理运行时优化"
], { encoding: "utf8" });

console.log("Positive query first 3 lines:\n" + pos.stdout.split("\n").slice(0, 3).join("\n"));
assert.strictEqual(pos.status, 0, "Positive query should exit with 0");
assert.ok(pos.stdout.includes("found=true"), "Positive query must report found=true");
assert.ok(pos.stdout.includes("相关度:"), "Positive query must output document hits with 相关度");
console.log("[PASS] Positive control query correctly reported found=true with valid chunks");

console.log("=== ALL CLI RETRIEVAL TESTS PASSED ===");
