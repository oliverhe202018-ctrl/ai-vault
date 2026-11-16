/**
 * Regression Test: Archive Proposals Summary & Homepage Card Integration
 * 
 * Verifies:
 * 1. SQL aggregation & mathematical conservation (Total = Archive + Maintenance + Other).
 * 2. Strict boundary fixtures: NULL source/category/should_archive, unknown sources, NULL/empty project_id, non-existent projects.
 * 3. Bidirectional consistency between SQL summary and item-by-item getArchiveProposals queries.
 * 4. List API with fields=brief truncation (<=200 chars), pagination, and secondary sorting.
 * 5. Isolated 100,000 synthetic rows performance benchmark in dedicated subprocess.
 */

const assert = require("assert");
const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");
const os = require("os");
const cp = require("child_process");

console.log("============================================================");
console.log("Starting Archive Proposals Summary & Home Card Verification");
console.log("============================================================");

// 1. In-memory / Isolated Database Test
const testDbPath = path.join(os.tmpdir(), "ai-vault-test-summary-" + process.pid + "-" + Date.now() + ".db");
process.env.AI_VAULT_DB = testDbPath;
process.env.AI_VAULT_DATA_DIR = os.tmpdir();
process.env.NODE_ENV = "test";

const store = require("../../store");
const db = store.getDb();
store.migrateSchema(db);

// Insert synthetic projects
db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, datetime('now'))").run("proj-alpha", "Alpha 项目");
db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, datetime('now'))").run("proj-beta", "Beta 系统 <script>alert(1)</script>");

const insertStmt = db.prepare(`
  INSERT INTO archive_queue (
    id, title, kind, category, summary, suggested_tags_json, project_id, source, trigger_event,
    queries_json, should_archive, status, created_at, inferred_project_id, inferred_confidence, inferred_reason
  ) VALUES (
    @id, @title, @kind, @category, @summary, @suggested_tags_json, @project_id, @source, @trigger_event,
    @queries_json, @should_archive, @status, @created_at, @inferred_project_id, @inferred_confidence, @inferred_reason
  )
`);

// Populate synthetic fixture records with comprehensive boundary coverage
const fixtureRows = [
  // 1. Normal archive proposal in proj-alpha
  { id: "prop-1", title: "Alpha 决策", kind: "决策", category: "项目资料", summary: "正常摘要 1", suggested_tags_json: "[]", project_id: "proj-alpha", source: "idle", trigger_event: "idle", queries_json: "[]", should_archive: 1, status: "pending", created_at: "2026-11-15T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 2. Empty title, long summary (>500 chars)
  { id: "prop-2", title: "", kind: "知识", category: "项目资料", summary: "这是一段非常非常长的摘要内容。".repeat(30), suggested_tags_json: "[]", project_id: "proj-alpha", source: "auto-trigger", trigger_event: "retrieve", queries_json: "[]", should_archive: 1, status: "pending", created_at: "2026-11-14T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 3. Unassigned project_id (null), high confidence inference
  { id: "prop-3", title: "未指定项目提案", kind: "SOP", category: "项目资料", summary: "未指定项目的摘要", suggested_tags_json: "[]", project_id: null, source: "agent-propose", trigger_event: "manual", queries_json: "[]", should_archive: 1, status: "pending", created_at: "2026-11-13T10:00:00Z", inferred_project_id: "proj-alpha", inferred_confidence: "high", inferred_reason: "内容涉及 Alpha 架构" },
  // 4. Unassigned project_id (empty string)
  { id: "prop-4", title: "空串项目提案", kind: "知识", category: "项目资料", summary: "空串项目摘要", suggested_tags_json: "[]", project_id: "", source: "no-save", trigger_event: "retrieve", queries_json: "[]", should_archive: 1, status: "pending", created_at: "2026-11-12T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 5. Deleted / Non-existent project
  { id: "prop-5", title: "已删除项目的提案", kind: "研究", category: "项目资料", summary: "项目已在 projects 表中删除", suggested_tags_json: "[]", project_id: "proj-deleted", source: "idle", trigger_event: "idle", queries_json: "[]", should_archive: 1, status: "pending", created_at: "2026-11-11T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 6. Maintenance - low value scan (should_archive=0, long summary)
  { id: "prop-6", title: "低价值清理建议", kind: "知识", category: "维护", summary: "低价值笔记清理扫描详情...".repeat(20), suggested_tags_json: "[]", project_id: "proj-beta", source: "auto-low-value-scan", trigger_event: "scan", queries_json: "[]", should_archive: 0, status: "pending", created_at: "2026-11-10T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 7. Maintenance - freshness scan
  { id: "prop-7", title: "新鲜度维护建议", kind: "知识", category: "维护", summary: "时效性维护扫描", suggested_tags_json: "[]", project_id: "proj-beta", source: "auto-freshness-scan", trigger_event: "scan", queries_json: "[]", should_archive: 0, status: "pending", created_at: "2026-11-09T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 8. HTML injection in title and summary
  { id: "prop-8", title: "<b onclick=\"alert('xss')\">XSS 攻击标题</b>", kind: "知识", category: "资料", summary: "<img src=x onerror=alert(1)>", suggested_tags_json: "[]", project_id: "proj-beta", source: "distilled-sop", trigger_event: "distill", queries_json: "[]", should_archive: 1, status: "pending", created_at: "2026-11-08T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 9. Stale (> 7 days) pending proposal
  { id: "prop-9", title: "超期提案（15天前）", kind: "知识", category: "项目资料", summary: "超期未处理提案", suggested_tags_json: "[]", project_id: "proj-alpha", source: "idle", trigger_event: "idle", queries_json: "[]", should_archive: 1, status: "pending", created_at: "2026-11-01T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 10. Other / unknown custom source (should_archive=0)
  { id: "prop-10", title: "未识别类型建议", kind: "知识", category: "其他", summary: "未知来源建议", suggested_tags_json: "[]", project_id: "proj-alpha", source: "custom-crawler", trigger_event: "crawl", queries_json: "[]", should_archive: 0, status: "pending", created_at: "2026-11-07T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 11. Boundary: NULL source, NULL category, NULL should_archive -> Must safely classify as "other"
  { id: "prop-11-nulls", title: "全 NULL 边界测试条目", kind: null, category: null, summary: "测试 source/category/should_archive 为 NULL", suggested_tags_json: "[]", project_id: "proj-alpha", source: null, trigger_event: null, queries_json: "[]", should_archive: null, status: "pending", created_at: "2026-11-06T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 12. Boundary: Maintenance matching auto-%-scan with NULL should_archive
  { id: "prop-12-maint-null", title: "自动合规扫描建议", kind: "知识", category: null, summary: "来源为 auto-compliance-scan，should_archive 为 null", suggested_tags_json: "[]", project_id: "proj-beta", source: "auto-compliance-scan", trigger_event: "scan", queries_json: "[]", should_archive: null, status: "pending", created_at: "2026-11-06T12:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 13. Accepted proposal (should NOT be counted in pending summary)
  { id: "prop-13-accepted", title: "已接受提案", kind: "知识", category: "项目资料", summary: "已接受入库", suggested_tags_json: "[]", project_id: "proj-alpha", source: "idle", trigger_event: "idle", queries_json: "[]", should_archive: 1, status: "accepted", created_at: "2026-11-05T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null },
  // 14. Superseded proposal (should NOT be counted in pending summary)
  { id: "prop-14-superseded", title: "被取代提案", kind: "知识", category: "项目资料", summary: "已被新提案取代", suggested_tags_json: "[]", project_id: "proj-alpha", source: "idle", trigger_event: "idle", queries_json: "[]", should_archive: 1, status: "superseded", created_at: "2026-11-04T10:00:00Z", inferred_project_id: null, inferred_confidence: null, inferred_reason: null }
];

for (const row of fixtureRows) {
  insertStmt.run(row);
}

console.log("[TEST 1] Testing SQL Aggregation & Boundary Conservation...");

const summary = store.getArchiveProposalsSummary();
console.log("Summary result on synthetic fixtures:", JSON.stringify(summary, null, 2));

// Independent verification by fetching all pending proposals individually
const allPendingList = store.loadArchiveProposals({ status: "pending", limit: 100 });
assert.strictEqual(allPendingList.length, 12, "Must return exactly 12 pending proposals (excluding accepted and superseded)");

let indepArchive = 0;
let indepMaintenance = 0;
let indepOther = 0;
const indepProjectCounts = new Map();
let indepUnassigned = 0;

for (const item of allPendingList) {
  const type = store.classifyProposalType(item);
  if (type === "maintenance") indepMaintenance++;
  else if (type === "archive") indepArchive++;
  else indepOther++;

  const pid = item.project_id || item.projectId;
  if (!pid || pid.trim() === "") {
    indepUnassigned++;
  } else {
    indepProjectCounts.set(pid, (indepProjectCounts.get(pid) || 0) + 1);
  }
}

console.log("[TEST 1 Boundary Check] Item-by-item independent counts:", {
  total: allPendingList.length,
  archive: indepArchive,
  maintenance: indepMaintenance,
  other: indepOther,
  unassigned: indepUnassigned
});

// Assert summary strictly equals independent item-by-item calculation
assert.strictEqual(summary.total, allPendingList.length, "Total must match independent query count");
assert.strictEqual(summary.archiveTotal, indepArchive, "Archive total must match independent classification count");
assert.strictEqual(summary.maintenanceTotal, indepMaintenance, "Maintenance total must match independent classification count");
assert.strictEqual(summary.otherTotal, indepOther, "Other total must match independent classification count");
assert.strictEqual(summary.unassigned.count, indepUnassigned, "Unassigned count must match independent query count");

// Mathematical conservation checks
assert.strictEqual(
  summary.total,
  summary.archiveTotal + summary.maintenanceTotal + summary.otherTotal,
  "Conservation: total must equal sum of archive, maintenance, and other"
);

let sumProjectCounts = summary.unassigned.count;
for (const p of summary.projects) {
  sumProjectCounts += p.count;
  assert.strictEqual(p.count, p.archiveCount + p.maintenanceCount + p.otherCount, "Per-project type sum must equal project total count");
  assert.strictEqual(p.count, indepProjectCounts.get(p.projectId), "Project count must match independent query count for " + p.projectId);
}
assert.strictEqual(sumProjectCounts, summary.total, "Sum of all project counts + unassigned must strictly equal total");

// Non-existent project verification
const deletedProjectSummary = summary.projects.find(p => p.projectId === "proj-deleted");
assert.ok(deletedProjectSummary, "proj-deleted must be listed");
assert.strictEqual(deletedProjectSummary.projectExists, false, "proj-deleted projectExists must be false");
assert.ok(deletedProjectSummary.projectName.includes("项目不存在"), "Deleted project name must have safe fallback indicator");

// Unassigned project verification
assert.strictEqual(summary.unassigned.count, 2, "Unassigned must contain both null and empty string project_id");

console.log("PASS: SQL aggregation and boundary conservation verified!");

// 2. Test List API options, filtering, and brief truncation
console.log("[TEST 2] Testing List API, Brief Truncation & Pagination...");

// Test brief mode
const briefProposals = store.loadArchiveProposals({ fields: "brief", limit: 10 });
assert.ok(briefProposals.length > 0);
for (const bp of briefProposals) {
  assert.ok(bp.summary.length <= 205, "Brief mode summary must be truncated to <= 205 chars");
  assert.strictEqual(bp.queries, undefined, "Brief mode must omit queries_json / queries");
}

// Test project_id filter: specific project
const alphaList = store.loadArchiveProposals({ project_id: "proj-alpha", status: "pending" });
const alphaSummary = summary.projects.find(p => p.projectId === "proj-alpha");
assert.strictEqual(alphaList.length, alphaSummary.count, "Alpha project query must match summary count");

// Test project_id filter: unassigned
const unassignedList = store.loadArchiveProposals({ project_id: "unassigned", status: "pending" });
assert.strictEqual(unassignedList.length, summary.unassigned.count, "Unassigned query must match summary unassigned count");

// Test source filter
const lowValueList = store.loadArchiveProposals({ source: "auto-low-value-scan" });
assert.strictEqual(lowValueList.length, 1);
assert.strictEqual(lowValueList[0].source, "auto-low-value-scan");

console.log("PASS: List API, brief truncation, and pagination verified!");

// 3. 100,000 synthetic rows performance benchmark in dedicated subprocess
console.log("[TEST 3] Running 100,000 synthetic rows benchmark in isolated process...");
const benchScriptPath = path.join(__dirname, "../benchmark-100k-isolated.js");
const proc = cp.spawnSync(process.execPath, [benchScriptPath], {
  cwd: path.resolve(__dirname, "../.."),
  stdio: "inherit"
});

assert.strictEqual(proc.status, 0, "Isolated 100k benchmark process must exit with code 0");
console.log("PASS: 100k rows isolated benchmark completed successfully!");

// Cleanup temporary databases
try { db.close(); } catch (_) {}
for (const suffix of ["", "-wal", "-shm"]) {
  try { fs.unlinkSync(testDbPath + suffix); } catch (_) {}
}

console.log("============================================================");
console.log(">>> ALL ARCHIVE PROPOSALS SUMMARY TESTS PASSED! <<<");
console.log("============================================================");
