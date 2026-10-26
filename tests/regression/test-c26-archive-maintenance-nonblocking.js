const assert = require("assert");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const TEST_PORT = 39187;
const TEST_TOKEN = "c26-reg-token-secret-key-32chars-ok-12345";
const tmpDbPath = path.join(__dirname, `test-c26-maint-nonblocking-${Date.now()}.db`);
process.env.AI_VAULT_DB = tmpDbPath;

const store = require("../../store");

async function main() {
  console.log("[TEST] Setting up test database...");
  store.migrateSchema();
  const db = store.getDb();

  // Create admin token
  const tokenHash = store.hashToken(TEST_TOKEN);
  db.prepare("INSERT INTO tokens (id, name, token_hash, scope, revoked, created_at) VALUES (?, ?, ?, 'admin', 0, datetime('now'))")
    .run("tok-reg-admin", "reg-admin", tokenHash);

  // Seed 80 pending proposals to create > 3000 pairs (over 60 slices of 50 pairs)
  const insertProposal = db.prepare(`INSERT INTO archive_queue
    (id, title, kind, summary, suggested_tags_json, project_id, source, status, created_at, fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, 'manual', 'pending', datetime('now'), ?)`);

  const tx = db.transaction(() => {
    for (let i = 0; i < 80; i++) {
      const pid = `prop-c26-${i}-${Date.now()}`;
      const title = `提案标题 ${i} 关于架构方案研讨`;
      const summary = `这是第 ${i % 10} 组关于 SQLite WAL 性能及归档队列切片优化的详细技术方案说明。`.repeat(3);
      const tags = JSON.stringify([`tag-${i % 5}`, "SQLite", "Performance"]);
      const fp = `fp-c26-${i}`;
      insertProposal.run(pid, title, "决策", summary, tags, "personal-vault", fp);
    }
  });
  tx();
  console.log("[TEST] Seeded 80 archive proposals.");

  // Close direct db connection before spawning server
  db.close();

  console.log(`[TEST] Spawning server on port ${TEST_PORT}...`);
  const serverProc = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      AI_VAULT_DB: tmpDbPath,
      AI_VAULT_TOKEN: TEST_TOKEN,
      AI_VAULT_EMBEDDER: "none",
      VECTOR_BACKEND: "none"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  serverProc.stderr.on("data", d => process.stderr.write(d));

  // Wait for server ready
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Server start timeout")), 30000);
    serverProc.stdout.on("data", chunk => {
      const text = chunk.toString();
      if (text.includes("running at") || text.includes(String(TEST_PORT))) {
        clearTimeout(timeout);
        resolve();
      }
    });
    serverProc.on("exit", code => {
      clearTimeout(timeout);
      reject(new Error(`Server exited prematurely with code ${code}`));
    });
  });
  console.log("[TEST] Server is ready.");

  function sendReq(method, pathname, data) {
    return new Promise((resolve, reject) => {
      const payload = data ? JSON.stringify(data) : "";
      const req = http.request({
        hostname: "127.0.0.1",
        port: TEST_PORT,
        path: pathname,
        method,
        headers: {
          "Authorization": `Bearer ${TEST_TOKEN}`,
          ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {})
        },
        timeout: 15000
      }, res => {
        let body = "";
        res.on("data", c => body += c);
        res.on("end", () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
          catch { resolve({ status: res.statusCode, raw: body }); }
        });
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(new Error("Request timeout")); });
      if (data) req.write(payload);
      req.end();
    });
  }

  try {
    console.log("[TEST] Triggering async archive queue maintenance in background...");
    const maintPromise = sendReq("POST", "/api/maintenance/archive-queue");

    // Wait 50ms so maintenance enters pairwise comparisons / transactions
    await new Promise(r => setTimeout(r, 50));

    console.log("[TEST] Dispatching concurrent POST /api/notes permanent saves...");
    const saveResults = [];
    for (let i = 1; i <= 3; i++) {
      const t0 = performance.now();
      const res = await sendReq("POST", "/api/notes", {
        title: `并发保存测试笔记 ${i} ${Date.now()}`,
        kind: "决策",
        kind_tier: "permanent",
        category: "benchmark",
        projectId: "personal-vault",
        tags: ["c26", "concurrency", `save-${i}`],
        content: `# Concurrency Test Note ${i}\n\nValidating POST /api/notes latency during running archive maintenance.`
      });
      const durationMs = performance.now() - t0;
      console.log(`[TEST] Save ${i} finished in ${durationMs.toFixed(1)}ms (HTTP ${res.status}):`, res.body || res.raw);
      saveResults.push({ i, status: res.status, durationMs });
    }

    const maintRes = await maintPromise;
    console.log(`[TEST] Maintenance finished: HTTP ${maintRes.status}, integrityOk=${maintRes.body?.result?.integrityOk}`);

    assert.strictEqual(maintRes.status, 200, "Maintenance must return HTTP 200");
    assert.strictEqual(maintRes.body?.result?.integrityOk, true, "Maintenance integrity must be ok");

    for (const s of saveResults) {
      assert.strictEqual(s.status, 201, `Save ${s.i} must return HTTP 201`);
      assert(s.durationMs <= 1000, `Save ${s.i} duration must be <= 1000ms (was ${s.durationMs.toFixed(1)}ms)`);
    }

    console.log("✅ Regression passed: All saves during running maintenance finished in <= 1000ms with HTTP 201!");
  } finally {
    serverProc.kill();
    await new Promise(r => setTimeout(r, 500));
    for (const suffix of ["", "-wal", "-shm"]) {
      try { fs.unlinkSync(tmpDbPath + suffix); } catch {}
    }
  }
}

main().catch(err => {
  console.error("❌ Regression test failed:", err);
  process.exit(1);
});
