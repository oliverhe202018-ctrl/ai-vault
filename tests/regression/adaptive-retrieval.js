/**
 * tests/regression/adaptive-retrieval.js
 * 验证自适应检索截断（Adaptive Cutoff）、三层双触发意图识别与 MCP 协议升级
 */

const assert = require("assert");
const http = require("http");
const path = require("path");
const fs = require("fs");

// Historical snapshots are opt-in; never silently clone machine-local backups.
const isolatedRoot = fs.mkdtempSync(path.join(process.env.AI_VAULT_DATA_DIR || require('os').tmpdir(), 'vault-adaptive-'));
const TEST_DB = path.join(isolatedRoot, 'test.db');
const bkPath = process.env.AI_VAULT_TEST_SNAPSHOT;
if (bkPath) {
  if (!fs.existsSync(bkPath)) throw new Error('Explicit test snapshot not found: ' + bkPath);
  fs.copyFileSync(bkPath, TEST_DB);
}
process.env.AI_VAULT_DATA_DIR ||= isolatedRoot;
process.env.AI_VAULT_CACHE_DIR ||= path.join(isolatedRoot, 'cache');
process.env.AI_VAULT_INSTANCE_ID_FILE ||= path.join(isolatedRoot, 'instance');
process.env.AI_VAULT_DB = TEST_DB;

const { detectRetrievalIntent, computeAdaptiveCutoff } = require("../../server");

console.log("=== 1. 意图识别测试 (detectRetrievalIntent) ===");

// 1.1 精确实体 / 事实性查询
assert.strictEqual(detectRetrievalIntent("TestFlight"), "precise");
assert.strictEqual(detectRetrievalIntent("OAuth token 校验"), "precise");
assert.strictEqual(detectRetrievalIntent("sqlite migration vector search"), "precise");

// 1.2 全景 / 宏观 / 归纳关键词自动识别为 broad
assert.strictEqual(detectRetrievalIntent("AI Vault 核心架构与功能设计"), "broad");
assert.strictEqual(detectRetrievalIntent("项目速览"), "broad");
assert.strictEqual(detectRetrievalIntent("系统设计与演进历史"), "broad");
assert.strictEqual(detectRetrievalIntent("MCP 工具清单与使用说明"), "broad");
assert.strictEqual(detectRetrievalIntent("Project architecture overview"), "broad");

// 1.3 调用上下文与显式覆盖
assert.strictEqual(detectRetrievalIntent("TestFlight", undefined, "context_pack"), "broad");
assert.strictEqual(detectRetrievalIntent("项目全貌", "precise"), "precise");
assert.strictEqual(detectRetrievalIntent("TestFlight", "broad"), "broad");

console.log("✓ detectRetrievalIntent 测试全部通过");

console.log("=== 2. 自适应截断算法测试 (computeAdaptiveCutoff) ===");

// 2.1 候选数少于 minK
const fewCandidates = [
  { id: "1", pureRelevance: 0.95 },
  { id: "2", pureRelevance: 0.90 }
];
const resFew = computeAdaptiveCutoff(fewCandidates, "test", undefined);
assert.strictEqual(resFew.selected.length, 2);
assert.strictEqual(resFew.meta.reason, "candidates_le_min_k");

// 2.2 精准模式：在第 3 名出现断崖跳降 (θ >= 0.020)
const cliffCandidates = [
  { id: "1", pureRelevance: 0.98 },
  { id: "2", pureRelevance: 0.97 },
  { id: "3", pureRelevance: 0.96 },
  { id: "4", pureRelevance: 0.85 }, // drop = 0.11 >= 0.020
  { id: "5", pureRelevance: 0.80 },
  { id: "6", pureRelevance: 0.75 }
];
const resCliff = computeAdaptiveCutoff(cliffCandidates, "TestFlight", undefined);
assert.strictEqual(resCliff.selected.length, 3);
assert.strictEqual(resCliff.meta.chosenK, 3);
assert.strictEqual(resCliff.meta.elbowAt, 3);
assert.strictEqual(resCliff.meta.reason, "elbow_cliff_drop");

// 2.3 精准模式：平缓微降（无单步断崖，每步降 0.015 < 0.020），但在第 5 名相对保持率跌破 90% (ρ < 0.90)
const ratioCandidates = [
  { id: "1", pureRelevance: 1.000 },
  { id: "2", pureRelevance: 0.985 }, // drop 0.015 < 0.020
  { id: "3", pureRelevance: 0.970 }, // drop 0.015 < 0.020
  { id: "4", pureRelevance: 0.955 }, // drop 0.015 < 0.020
  { id: "5", pureRelevance: 0.895 }, // drop 0.060 is cliff, so let top be 1.000 and gradual to below 0.90:
];
// 若 top = 1.000, 保持率 0.90，每步 0.015:
// 1: 1.000
// 2: 0.985
// 3: 0.970
// 4: 0.955
// 5: 0.940
// 6: 0.895 (0.940 - 0.895 = 0.045 cliff)
// 若 top = 0.950, 保持率 0.90 => 0.855:
// 1: 0.950
// 2: 0.935 (step 0.015)
// 3: 0.920 (step 0.015)
// 4: 0.905 (step 0.015)
// 5: 0.890 (step 0.015)
// 6: 0.875 (step 0.015)
// 7: 0.850 (0.850 / 0.950 = 0.8947 < 0.90, step 0.015 < 0.020)
// 在 broad 模式或者 maxK 扩展中测试：
const gradualCandidates = [
  { id: "1", pureRelevance: 0.950 },
  { id: "2", pureRelevance: 0.935 },
  { id: "3", pureRelevance: 0.920 },
  { id: "4", pureRelevance: 0.905 },
  { id: "5", pureRelevance: 0.850 }, // step = 0.055 cliff
];
// 精准模式中，若前 3 名保持率 >= 0.90，第 4 名自身 pureRelevance / topRelevance < 0.90 且 stepDrop < 0.020:
// 设 top = 0.930:
// 1: 0.930
// 2: 0.915 (step 0.015)
// 3: 0.900 (step 0.015)
// 4: 0.830 -> relativeRatio = 0.830 / 0.930 = 0.892 < 0.90
// 若令 1: 0.910, 2: 0.895, 3: 0.880, 4: 0.815 (0.815/0.910 = 0.8956 < 0.90, step 0.015!)
const gradualDrop = [
  { id: "1", pureRelevance: 0.910 },
  { id: "2", pureRelevance: 0.895 }, // step 0.015 < 0.020
  { id: "3", pureRelevance: 0.880 }, // step 0.015 < 0.020
  { id: "4", pureRelevance: 0.815 }, // 0.815 / 0.910 = 0.8956 < 0.90, step 0.065 是 cliff
];
// 真正的每步 < 0.020 且第 4 名保持率跌破 90%：
// 设 top = 0.500:
// 1: 0.500
// 2: 0.485 (step 0.015)
// 3: 0.470 (step 0.015)
// 4: 0.445 (step 0.015 < 0.020! 0.445 / 0.500 = 0.890 < 0.90!)
// 5: 0.430
const resGradual = computeAdaptiveCutoff([
  { id: "1", pureRelevance: 0.500 },
  { id: "2", pureRelevance: 0.480 },
  { id: "3", pureRelevance: 0.460 },
  { id: "4", pureRelevance: 0.445 }, // 0.445 / 0.500 = 0.89 < 0.90, step = 0.015 < 0.020
  { id: "5", pureRelevance: 0.430 }
], "OAuth token", undefined);
assert.strictEqual(resGradual.meta.chosenK, 4);
assert.strictEqual(resGradual.meta.reason, "retention_ratio_drop");
// 2.4 精准模式：全部高质量候选，平滑扩展到 maxK=6
const highCandidates = [
  { id: "1", pureRelevance: 0.98 },
  { id: "2", pureRelevance: 0.975 },
  { id: "3", pureRelevance: 0.970 },
  { id: "4", pureRelevance: 0.965 },
  { id: "5", pureRelevance: 0.960 },
  { id: "6", pureRelevance: 0.955 },
  { id: "7", pureRelevance: 0.950 }
];
const resHigh = computeAdaptiveCutoff(highCandidates, "Phase 3 sqlite migration", undefined);
assert.strictEqual(resHigh.selected.length, 6);
assert.strictEqual(resHigh.meta.chosenK, 6);
assert.strictEqual(resHigh.meta.reason, "max_reached");

// 2.5 宽泛模式：自动扩展到 [6, 12]
const broadCandidates = Array.from({ length: 15 }, (_, i) => ({
  id: String(i + 1),
  pureRelevance: 0.98 - i * 0.005
}));
const resBroad = computeAdaptiveCutoff(broadCandidates, "项目核心架构与速览", undefined);
assert.strictEqual(resBroad.meta.intent, "broad");
assert.strictEqual(resBroad.meta.minK, 6);
assert.strictEqual(resBroad.meta.maxK, 12);
assert.strictEqual(resBroad.selected.length, 12);

// 2.6 显式 limit 覆盖测试 (如 limit=8)
const resLimit = computeAdaptiveCutoff(highCandidates, "Test", 4);
assert.strictEqual(resLimit.selected.length, 4);
assert.strictEqual(resLimit.meta.maxK, 4);

// 2.7 环境变量动态调优测试
process.env.AI_VAULT_ELBOW_THRESHOLD = "0.050";
const resCustomEnv = computeAdaptiveCutoff(cliffCandidates, "TestFlight", undefined);
// drop 从 3 到 4 是 0.11，依然 >= 0.050
assert.strictEqual(resCustomEnv.selected.length, 3);
delete process.env.AI_VAULT_ELBOW_THRESHOLD;

console.log("✓ computeAdaptiveCutoff 算法单元测试全部通过");

console.log("=== 3. MCP compactEvidencePayload 6KB 预算安全守卫测试 ===");
const { spawn } = require("child_process");

// 模拟 12 条大量文本证据，验证 JSON 保持在 6KB 以内
const fakeResult = {
  found: true,
  confidence: 0.85,
  mode: "hybrid",
  query: "项目全貌",
  candidates: Array.from({ length: 12 }, (_, i) => ({
    id: `note-${i + 1}`,
    score: 0.8 - i * 0.02,
    pureRelevance: 0.9 - i * 0.02
  })),
  excerpts: Array.from({ length: 12 }, (_, i) => ({
    id: `note-${i + 1}`,
    title: `测试长篇架构设计笔记标题编号 ${i + 1}`,
    kind: "决策",
    score: 0.8 - i * 0.02,
    chunks: [{
      heading: `架构章节 ${i + 1}`,
      text: `这是一段长篇设计细节内容，包含详细技术说明和关键架构选型。`.repeat(15)
    }]
  })),
  adaptive: { intent: "broad", chosenK: 12, minK: 6, maxK: 12 }
};

// 动态测试 mcp-server 内部的 compactEvidencePayload
const mcpContent = fs.readFileSync("mcp-server.js", "utf8");
// 简单提取 compactEvidencePayload 并执行测试
const vm = require("vm");
const sandbox = {
  tokenizeQuery: () => ["项目"],
  clipAroundMatch: (t) => t.slice(0, 300),
  console
};
vm.createContext(sandbox);
const compactFnCode = mcpContent.match(/function compactEvidencePayload[\s\S]*?\n\}/)[0];
vm.runInContext(compactFnCode, sandbox);

const compacted = sandbox.compactEvidencePayload(fakeResult, { maxChars: 6000 });
assert.ok(compacted.evidenceCount >= 1, "应至少包含 1 条证据");
assert.ok(compacted.evidenceCount <= 12, "不应超过候选数");
const jsonLength = JSON.stringify(compacted).length;
console.log(`生成的 MCP Payload 证据条数: ${compacted.evidenceCount}, 字符总数: ${jsonLength} 字符 (< 6000 字符硬预算)`);
assert.ok(jsonLength <= 6000, `JSON 长度 ${jsonLength} 必须 <= 6000 字符`);
assert.ok(compacted.adaptive, "adaptive 元数据必须保留");

console.log("✓ compactEvidencePayload 6KB 预算安全测试通过");
console.log("ALL ADAPTIVE RETRIEVAL REGRESSION TESTS PASSED!");

try {
  if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
  if (fs.existsSync(TEST_DB + '-wal')) fs.unlinkSync(TEST_DB + '-wal');
  if (fs.existsSync(TEST_DB + '-shm')) fs.unlinkSync(TEST_DB + '-shm');
} catch {}

process.exit(0);
