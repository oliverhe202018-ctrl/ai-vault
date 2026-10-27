const path = require("path");
const fs = require("fs");
const http = require("http");
const assert = require("assert");

const testDir = path.resolve("tmp-scratch/test-accept-batch-ids");
try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
fs.mkdirSync(testDir, { recursive: true });

process.env.AI_VAULT_DATA_DIR = testDir;
process.env.AI_VAULT_DB = path.join(testDir, "vault.db");
process.env.PORT = "39123";
process.env.BIND_HOST = "127.0.0.1";
process.env.NODE_ENV = "test";

const store = require("../../store");
const { server } = require("../../server");

async function run() {
  console.log("=== Testing accept-batch noteIds parameter passing ===");
  store.getDb();
  const ts = Date.now();
  // create 2 proposals with unique IDs and titles
  const p1 = {
    id: "prop-test-" + ts + "-1",
    source: "test",
    projectId: "personal-vault",
    queries: ["q1"],
    createdAt: new Date().toISOString(),
    status: "pending",
    shouldArchive: true,
    kind: "知识",
    title: "Test Proposal 1 " + ts,
    summary: "Summary 1",
    suggestedTags: ["t1"]
  };
  const p2 = {
    id: "prop-test-" + ts + "-2",
    source: "test",
    projectId: "personal-vault",
    queries: ["q2"],
    createdAt: new Date().toISOString(),
    status: "pending",
    shouldArchive: true,
    kind: "知识",
    title: "Test Proposal 2 " + ts,
    summary: "Summary 2",
    suggestedTags: ["t2"]
  };
  const r1 = store.createOrReuseArchiveProposal(p1);
  const r2 = store.createOrReuseArchiveProposal(p2);
  assert(r1.proposal && r1.proposal.id, "r1.proposal must be created");
  assert(r2.proposal && r2.proposal.id, "r2.proposal must be created");
  const id1 = r1.proposal.id;
  const id2 = r2.proposal.id;

  const token = await new Promise((resolve, reject) => {
    http.get("http://127.0.0.1:39123/api/vault-token", r => {
      let d = "";
      r.on("data", chunk => d += chunk);
      r.on("end", () => resolve(JSON.parse(d).token));
    }).on("error", reject);
  });

  const payload = JSON.stringify({
    proposalIds: [id1, id2],
    projectId: "personal-vault"
  });

  const res = await new Promise((resolve, reject) => {
    const req = http.request("http://127.0.0.1:39123/api/archive/proposals/accept-batch", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload)
      }
    }, r => {
      let d = "";
      r.on("data", c => d += c);
      r.on("end", () => resolve({ status: r.statusCode, body: d }));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });

  assert.strictEqual(res.status, 200, "accept-batch should return 200");
  const body = JSON.parse(res.body);
  assert.strictEqual(body.success, true, "success should be true");
  assert.strictEqual(body.acceptedProposalIds.length, 2, "both proposals accepted");
  console.log("[PASS] accept-batch succeeded with 2 notes accepted");

  server.close();
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  console.log("=== ALL ACCEPT-BATCH TESTS PASSED ===");
  process.exit(0);
}

run().catch(e => { console.error("FAILURE:", e); process.exit(1); });
