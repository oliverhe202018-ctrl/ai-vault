const path = require("path");
const fs = require("fs");
const http = require("http");
const assert = require("assert");

const testDir = path.resolve("tmp-scratch/test-accept-single-ids");
try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
fs.mkdirSync(testDir, { recursive: true });

process.env.AI_VAULT_DATA_DIR = testDir;
process.env.AI_VAULT_DB = path.join(testDir, "vault.db");
process.env.PORT = "39124";
process.env.BIND_HOST = "127.0.0.1";
process.env.NODE_ENV = "test";

const store = require("../../store");
const { server } = require("../../server");

async function run() {
  console.log("=== Testing single accept noteIds parameter passing ===");
  store.getDb();
  const ts = Date.now();
  const p1 = {
    id: "prop-single-" + ts,
    source: "test",
    projectId: "personal-vault",
    queries: ["q1"],
    createdAt: new Date().toISOString(),
    status: "pending",
    shouldArchive: true,
    kind: "知识",
    title: "Test Single Proposal " + ts,
    summary: "Single Summary",
    suggestedTags: ["t1"]
  };
  const r1 = store.createOrReuseArchiveProposal(p1);
  assert(r1.proposal && r1.proposal.id, "r1.proposal must be created");
  const propId = r1.proposal.id;

  const token = await new Promise((resolve, reject) => {
    http.get("http://127.0.0.1:39124/api/vault-token", r => {
      let d = "";
      r.on("data", chunk => d += chunk);
      r.on("end", () => resolve(JSON.parse(d).token));
    }).on("error", reject);
  });

  const payload = JSON.stringify({
    proposalId: propId,
    projectId: "personal-vault"
  });

  const res = await new Promise((resolve, reject) => {
    const req = http.request("http://127.0.0.1:39124/api/archive/proposals/accept", {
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

  assert.strictEqual(res.status, 201, "accept should return 201");
  const body = JSON.parse(res.body);
  assert.strictEqual(body.success, true, "success should be true");
  assert.strictEqual(body.changes, 1, "changes should be 1");
  assert(body.note && body.note.id, "note object should be returned with id");
  console.log("[PASS] accept succeeded for note:", body.note.id);

  server.close();
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  console.log("=== ALL SINGLE ACCEPT TESTS PASSED ===");
  process.exit(0);
}

run().catch(e => { console.error("FAILURE:", e); process.exit(1); });
