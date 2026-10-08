const assert = require("assert");
const path = require("path");
const fs = require("fs");

// Set isolated test environment before requiring store/server
const testDir = path.join(__dirname, "..", ".tmp-session-unit-test-" + Date.now());
fs.mkdirSync(testDir, { recursive: true });
process.env.AI_VAULT_DATA_DIR = testDir;
process.env.AI_VAULT_DB = path.join(testDir, "vault-test.db");
delete process.env.AI_VAULT_SESSION_RERANK_WEIGHT;

const serverModule = require("../../server");
const multiSignalRerank = serverModule.multiSignalRerank;
const humanizeHitReason = serverModule.humanizeHitReason;
const buildCitationItem = serverModule.buildCitationItem;

console.log("=== RUNNING SESSION DOWNWEIGHTING UNIT TESTS ===");

// Mock notes
const now = new Date().toISOString();
const mockNotes = [
  {
    id: "note-doc-1",
    title: "标准系统架构与数据库设计规范",
    kind: "决策",
    category: "架构",
    updatedAt: now,
    tokens: ["架构", "数据库", "设计"]
  },
  {
    id: "session-chat-1",
    title: "会话 · hermes · 2026-08-01 调试记录",
    kind: "研究",
    category: "调试",
    updatedAt: now,
    tokens: ["架构", "数据库", "设计"]
  },
  {
    id: "note-session-id-prefix",
    title: "一些普通标题",
    kind: "知识",
    category: "测试",
    updatedAt: now,
    tokens: ["架构"]
  },
  {
    id: "note-doc-title-session-prefix",
    title: "会话 · codex · 历史记录",
    kind: "知识",
    category: "测试",
    updatedAt: now,
    tokens: ["架构"]
  }
];

// Test 1: Tie-breaking when session and non-session have identical raw score
console.log("\n[TEST 1] Session vs non-session tie-breaking with default weight (0.85)...");
delete process.env.AI_VAULT_SESSION_RERANK_WEIGHT;

const candidates1 = [
  { id: "session-chat-1", title: "会话 · hermes · 2026-08-01 调试记录", bm25Score: 1.0, vectorScore: 0.8 },
  { id: "note-doc-1", title: "标准系统架构与数据库设计规范", bm25Score: 1.0, vectorScore: 0.8 }
];
const scores1 = new Map([["session-chat-1", 1.0], ["note-doc-1", 1.0]]);

const reranked1 = multiSignalRerank(candidates1, mockNotes, scores1, "hybrid");
reranked1.sort((a, b) => b.score - a.score);

console.log("Reranked order:", reranked1.map(c => ({ id: c.id, score: c.score, sessionWeight: c.sessionWeight })));
assert.strictEqual(reranked1[0].id, "note-doc-1", "Non-session document must rank above session chunk with same raw scores");
assert.strictEqual(reranked1[1].id, "session-chat-1", "Session document must be downweighted");
assert.strictEqual(reranked1[1].sessionWeight, 0.85, "Session document must have sessionWeight = 0.85");
assert(reranked1[1].score < reranked1[0].score, "Session score must be strictly less than doc score");
console.log("✓ TEST 1 PASSED");

// Test 2: When weight is 1.0, recovers baseline behavior
console.log("\n[TEST 2] When AI_VAULT_SESSION_RERANK_WEIGHT=1.0, recovers baseline behavior...");
process.env.AI_VAULT_SESSION_RERANK_WEIGHT = "1.0";

const reranked2 = multiSignalRerank(candidates1, mockNotes, scores1, "hybrid");
const sessionItem = reranked2.find(c => c.id === "session-chat-1");
assert.strictEqual(sessionItem.sessionWeight, 1.0, "Session weight should be 1.0 when env is set to 1.0");

// Check hitReason when weight is 1.0 (should not append downweight tag)
const citationItemWeight1 = buildCitationItem({
  id: "session-chat-1",
  title: "会话 · hermes · 2026-08-01 调试记录",
  sessionWeight: 1.0,
  bm25Score: 0.9
}, "架构", ["架构"]);
assert(!citationItemWeight1.hitReason.includes("会话类降权"), "When weight=1.0, hitReason should NOT include downweight reason");
console.log("✓ TEST 2 PASSED");

// Test 3: Environment variable override works (e.g. 0.70)
console.log("\n[TEST 3] Environment variable override works (e.g. AI_VAULT_SESSION_RERANK_WEIGHT=0.70)...");
process.env.AI_VAULT_SESSION_RERANK_WEIGHT = "0.70";

const reranked3 = multiSignalRerank(candidates1, mockNotes, scores1, "hybrid");
const sessionItem070 = reranked3.find(c => c.id === "session-chat-1");
assert.strictEqual(sessionItem070.sessionWeight, 0.70, "Session weight should match environment variable 0.70");

// Test 4: citationTrace and hitReason explainability
console.log("\n[TEST 4] citationTrace & hitReason explainability displays '会话类降权 ×0.85'...");
process.env.AI_VAULT_SESSION_RERANK_WEIGHT = "0.85";

const citationItemDefault = buildCitationItem({
  id: "session-chat-1",
  title: "会话 · hermes · 2026-08-01 调试记录",
  sessionWeight: 0.85,
  bm25Score: 0.95
}, "架构", ["架构"], "hybrid", "broad");

console.log("Raw hitReason:", citationItemDefault.hitReason);
assert(citationItemDefault.hitReason.includes("会话类降权 ×0.85"), "hitReason must contain '会话类降权 ×0.85'");

const humanized = humanizeHitReason(citationItemDefault.hitReason, ["架构"], "宽泛探索召回", 0.85);
console.log("Humanized hitReason:", humanized);
assert(humanized.includes("（会话类降权 ×0.85）"), "humanizedHitReason must contain '（会话类降权 ×0.85）'");
console.log("✓ TEST 4 PASSED");

// Test 5: Identification by session- ID prefix or 会话 · title prefix
console.log("\n[TEST 5] Identification by session- ID prefix and 会话 · title prefix...");
const candidatesPref = [
  { id: "session-abc", title: "无前缀标题", bm25Score: 0.5 },
  { id: "note-xyz", title: "会话 · trae · 标题", bm25Score: 0.5 },
  { id: "note-regular", title: "正常笔记", bm25Score: 0.5 }
];
const scoresPref = new Map([["session-abc", 0.5], ["note-xyz", 0.5], ["note-regular", 0.5]]);
const rerankedPref = multiSignalRerank(candidatesPref, mockNotes, scoresPref, "hybrid");

assert.strictEqual(rerankedPref.find(c => c.id === "session-abc").isSession, true, "session- ID prefix must be detected as session");
assert.strictEqual(rerankedPref.find(c => c.id === "note-xyz").isSession, true, "会话 · title prefix must be detected as session");
assert.strictEqual(rerankedPref.find(c => c.id === "note-regular").isSession, false, "Regular note must not be detected as session");
console.log("✓ TEST 5 PASSED");

// Clean up env
delete process.env.AI_VAULT_SESSION_RERANK_WEIGHT;

console.log("\n=================================================");
console.log("ALL SESSION DOWNWEIGHTING UNIT TESTS PASSED!");
console.log("=================================================");

if (serverModule.server && serverModule.server.listening) {
  serverModule.server.close(() => {
    try {
      const store = require("../../store");
      store.getDb().close();
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch (e) {}
    process.exit(0);
  });
} else {
  try {
    const store = require("../../store");
    store.getDb().close();
    fs.rmSync(testDir, { recursive: true, force: true });
  } catch (e) {}
  process.exit(0);
}
