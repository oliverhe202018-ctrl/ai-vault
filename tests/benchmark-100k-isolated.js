const assert = require("assert");
const path = require("path");
const os = require("os");
const fs = require("fs");
const Database = require("better-sqlite3");

const perfDbPath = path.join(os.tmpdir(), "ai-vault-perf-100k-isolated-" + process.pid + ".db");
process.env.AI_VAULT_DB = perfDbPath;
process.env.AI_VAULT_DATA_DIR = os.tmpdir();
process.env.NODE_ENV = "test";

const store = require("../store");
const db = store.getDb();
store.migrateSchema(db);

db.pragma("journal_mode = WAL");
db.pragma("synchronous = OFF");

for (let i = 1; i <= 5; i++) {
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, datetime('now'))").run("proj-" + i, "项目 " + i);
}

const sources = ["idle", "no-save", "auto-trigger", "agent-propose", "auto-low-value-scan", "auto-freshness-scan", "custom"];
const statuses = ["pending", "pending", "pending", "accepted", "superseded"];
const projects = ["proj-1", "proj-2", "proj-3", "proj-4", "proj-5", "", null];

const insert = db.prepare(
  "INSERT INTO archive_queue (id, title, summary, project_id, source, should_archive, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
);

console.log("[100k Benchmark] Generating 100,000 synthetic rows in transaction...");
const genT0 = Date.now();
let expectedPending = 0;
let expectedArchive = 0;
let expectedMaintenance = 0;
let expectedOther = 0;

const insertMany = db.transaction(() => {
  for (let i = 1; i <= 100000; i++) {
    const src = sources[i % sources.length];
    const stat = statuses[i % statuses.length];
    const pid = projects[i % projects.length];
    const shouldArch = (src === "auto-low-value-scan" || src === "auto-freshness-scan") ? 0 : 1;
    
    insert.run(
      "perf-" + i,
      "Title " + i,
      "Summary text for performance testing " + i,
      pid,
      src,
      shouldArch,
      stat,
      "2026-11-" + String((i % 28) + 1).padStart(2, "0") + "T10:00:00Z"
    );

    if (stat === "pending") {
      expectedPending++;
      const isMaint = (src === "auto-low-value-scan" || src === "auto-freshness-scan" || (src && src.startsWith("auto-") && src.endsWith("-scan")));
      const isArch = !isMaint && (shouldArch === 1 || ["idle", "no-save", "auto-trigger", "agent-propose", "onboarding-check", "session-sync", "distilled-sop"].includes(src));
      if (isMaint) expectedMaintenance++;
      else if (isArch) expectedArchive++;
      else expectedOther++;
    }
  }
});
insertMany();
console.log("[100k Benchmark] 100,000 rows generated in", Date.now() - genT0, "ms");

const actualTotal = db.prepare("SELECT COUNT(*) AS c FROM archive_queue").get().c;
const actualPending = db.prepare("SELECT COUNT(*) AS c FROM archive_queue WHERE status = 'pending'").get().c;
console.log("[100k Benchmark] Verification count in DB: total =", actualTotal, ", pending =", actualPending);
assert.strictEqual(actualTotal, 100000);
assert.strictEqual(actualPending, expectedPending);

const t0 = performance.now();
const summary = store.getArchiveProposalsSummary();
const t1 = performance.now();
const elapsedMs = Number((t1 - t0).toFixed(2));
const jsonBuf = Buffer.from(JSON.stringify(summary), "utf8");

console.log("[REAL_ALGO_CALL] 100,000 Rows SQL Aggregation Results:");
console.log("  - Database actual rows in archive_queue:", actualTotal);
console.log("  - Total Pending in summary:", summary.total, "(expected:", expectedPending, ")");
console.log("  - Archive Proposals in summary:", summary.archiveTotal, "(expected:", expectedArchive, ")");
console.log("  - Maintenance Proposals in summary:", summary.maintenanceTotal, "(expected:", expectedMaintenance, ")");
console.log("  - Other Proposals in summary:", summary.otherTotal, "(expected:", expectedOther, ")");
console.log("  - Aggregation Elapsed Time:", elapsedMs, "ms");
console.log("  - UTF-8 Response Size:", jsonBuf.length, "bytes");

assert.strictEqual(summary.total, expectedPending, "Summary total must match expected pending rows");
assert.strictEqual(summary.archiveTotal, expectedArchive, "Archive total must match expected archive rows");
assert.strictEqual(summary.maintenanceTotal, expectedMaintenance, "Maintenance total must match expected maintenance rows");
assert.strictEqual(summary.otherTotal, expectedOther, "Other total must match expected other rows");
assert.strictEqual(summary.total, summary.archiveTotal + summary.maintenanceTotal + summary.otherTotal, "Mathematical conservation must strictly hold");

console.log(">>> 100K ISOLATED PROCESS REAL SQL AGGREGATION VERIFIED! <<<");
try { db.close(); } catch (_) {}
for (const suffix of ["", "-wal", "-shm"]) { try { fs.unlinkSync(perfDbPath + suffix); } catch (_) {} }
process.exit(0);