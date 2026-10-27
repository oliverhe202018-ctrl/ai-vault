const http = require("http");
const net = require("net");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const Database = require("better-sqlite3");
const assert = require("assert");

const TEST_PORT = 37500 + Math.floor(Math.random() * 500);
const TEST_DIR = path.resolve("tmp-scratch/test-utf8-split-regression");
const TEST_DB = path.join(TEST_DIR, "vault.db");

if (!fs.existsSync(TEST_DIR)) fs.mkdirSync(TEST_DIR, { recursive: true });

async function waitHealth(port, maxTries = 120) {
  for (let i = 0; i < maxTries; i++) {
    try {
      const res = await new Promise((resolve, reject) => {
        http.get("http://127.0.0.1:" + port + "/api/health", r => {
          let d = "";
          r.on("data", c => d += c);
          r.on("end", () => resolve({ status: r.statusCode, body: d }));
        }).on("error", reject);
      });
      if (res.status === 200) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

async function getToken(port) {
  return new Promise((resolve, reject) => {
    http.get("http://127.0.0.1:" + port + "/api/vault-token", r => {
      let d = "";
      r.on("data", c => d += c);
      r.on("end", () => {
        try { resolve(JSON.parse(d).token); } catch(e) { reject(e); }
      });
    }).on("error", reject);
  });
}

function sendSplitTcp(port, token, payloadBuf, splitPositions) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      const headers = 
        "POST /api/notes HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + port + "\r\n" +
        "Authorization: Bearer " + token + "\r\n" +
        "Content-Type: application/json; charset=utf-8\r\n" +
        "Content-Length: " + payloadBuf.length + "\r\n" +
        "Connection: close\r\n\r\n";
      
      socket.write(Buffer.from(headers, "latin1"));

      const cuts = [0, ...splitPositions, payloadBuf.length].sort((a, b) => a - b);
      let step = 0;
      function sendNext() {
        if (step >= cuts.length - 1) {
          socket.end();
          return;
        }
        const slice = payloadBuf.slice(cuts[step], cuts[step + 1]);
        step++;
        socket.write(slice);
        setTimeout(sendNext, 25);
      }
      sendNext();
    });

    let resData = "";
    socket.on("data", d => resData += d.toString("latin1"));
    socket.on("end", () => resolve(resData));
    socket.on("error", reject);
  });
}

function sendChunkedHttp(port, token, payloadBuf, chunkSizes) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/notes",
      method: "POST",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json; charset=utf-8"
        // Notice: NO Content-Length header! Node automatically uses Transfer-Encoding: chunked!
      }
    }, res => {
      let d = "";
      res.on("data", c => d += c);
      res.on("end", () => resolve({ status: res.statusCode, body: d }));
    });

    req.on("error", reject);

    let offset = 0;
    let i = 0;
    function sendNext() {
      if (offset >= payloadBuf.length) {
        req.end();
        return;
      }
      const sz = chunkSizes[i % chunkSizes.length];
      i++;
      const nextOffset = Math.min(offset + sz, payloadBuf.length);
      const chunkSlice = payloadBuf.slice(offset, nextOffset);
      offset = nextOffset;
      req.write(chunkSlice);
      setTimeout(sendNext, 20);
    }
    sendNext();
  });
}

async function run() {
  console.log("=== Starting Server UTF-8 Body Split, Chunked, & 413 Regression Tests ===");
  // Test with AI_VAULT_MAX_BODY_BYTES = 64KB (65536 bytes) to verify configurable limit & 413
  const TEST_MAX_BYTES = 65536;
  const child = spawn(process.execPath, [path.resolve("server.js")], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      BIND_HOST: "127.0.0.1",
      AI_VAULT_DATA_DIR: TEST_DIR,
      AI_VAULT_DB: TEST_DB,
      AI_VAULT_MAX_BODY_BYTES: String(TEST_MAX_BYTES),
      ARCHIVE_TRIGGER_ENABLED: "false",
      NODE_ENV: "test"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });

  child.stderr.on("data", d => console.error("[server err]", d.toString()));
  child.stdout.on("data", d => console.log("[server out]", d.toString()));

  try {
    const healthy = await waitHealth(TEST_PORT);
    if (!healthy) throw new Error("Server failed to start on test port " + TEST_PORT);
    console.log("[PASS] Server started and healthy on test port", TEST_PORT);

    const token = await getToken(TEST_PORT);

    // -------------------------------------------------------------
    // Test 1: Multi-point UTF-8 TCP packet splitting
    // -------------------------------------------------------------
    console.log("\n--- Test 1: Multi-point UTF-8 TCP Split ---");
    const testContent1 = "态基线上尝试。深入分析：算法收敛稳定。🚀 麻将牌 🀄️ 决策树 🌲 精确评估 ✨ 复合规则 🧩";
    const payloadStr1 = JSON.stringify({
      title: "TCP Multi-Split UTF-8 Test",
      kind: "知识",
      project_id: "personal-vault",
      content: testContent1
    });
    const payloadBuf1 = Buffer.from(payloadStr1, "utf8");

    // Cut inside 3 Chinese characters and 1 Emoji
    const pos1 = payloadBuf1.indexOf(Buffer.from("深", "utf8")) + 1; // split inside 深
    const pos2 = payloadBuf1.indexOf(Buffer.from("🚀", "utf8")) + 2; // split inside 🚀 (4-byte sequence)
    const pos3 = payloadBuf1.indexOf(Buffer.from("树", "utf8")) + 1; // split inside 树
    const pos4 = payloadBuf1.indexOf(Buffer.from("🧩", "utf8")) + 2; // split inside 🧩 (4-byte sequence)
    const splitPositions = [pos1, pos2, pos3, pos4];

    console.log("Sending TCP payload (" + payloadBuf1.length + " bytes) sliced across 5 packets at offsets:", splitPositions);
    const httpRes1 = await sendSplitTcp(TEST_PORT, token, payloadBuf1, splitPositions);
    const statusLine1 = httpRes1.slice(0, httpRes1.indexOf("\r\n"));
    console.log("Server response status line:", statusLine1);
    assert.ok(statusLine1.includes("201"), "Expected 201 Created for multi-split TCP payload");

    const bodyIdx1 = httpRes1.indexOf("\r\n\r\n");
    const jsonRes1 = JSON.parse(httpRes1.slice(bodyIdx1 + 4));
    const noteId1 = jsonRes1.note.id;

    let saved1;
    {
      const db = new Database(TEST_DB, { readonly: true });
      saved1 = db.prepare("SELECT * FROM notes WHERE id = ?").get(noteId1);
      db.close();
    }
    assert.ok(saved1, "Note 1 must be present in database");
    assert.strictEqual(saved1.content.includes("\uFFFD"), false, "Must not contain U+FFFD");
    assert.strictEqual(saved1.content, testContent1, "Content must equal original 100%");
    console.log("[PASS] Multi-point UTF-8 cross-packet split decoded perfectly without U+FFFD!");

    // -------------------------------------------------------------
    // Test 2: Chunked Transfer-Encoding
    // -------------------------------------------------------------
    console.log("\n--- Test 2: Chunked Transfer-Encoding with UTF-8 Slices ---");
    const testContent2 = "分块传输测试：支持 Transfer-Encoding: chunked 流式解包。汉字和标点：邵阳剥皮跑胡子，胡牌判定 🀄️。";
    const payloadStr2 = JSON.stringify({
      title: "Chunked Transfer UTF-8 Test",
      kind: "SOP",
      project_id: "personal-vault",
      content: testContent2
    });
    const payloadBuf2 = Buffer.from(payloadStr2, "utf8");
    // Use prime-sized chunks (e.g. 17, 23, 11 bytes) to naturally cut multi-byte characters
    const chunkSizes = [17, 23, 11, 29, 13];

    console.log("Sending chunked payload (" + payloadBuf2.length + " bytes) with chunk sizes:", chunkSizes);
    const httpRes2 = await sendChunkedHttp(TEST_PORT, token, payloadBuf2, chunkSizes);
    console.log("Chunked response status:", httpRes2.status);
    assert.strictEqual(httpRes2.status, 201, "Expected 201 Created for chunked payload");
    const jsonRes2 = JSON.parse(httpRes2.body);
    const noteId2 = jsonRes2.note.id;

    let saved2;
    {
      const db = new Database(TEST_DB, { readonly: true });
      saved2 = db.prepare("SELECT * FROM notes WHERE id = ?").get(noteId2);
      db.close();
    }
    assert.ok(saved2, "Note 2 must be present in database");
    assert.strictEqual(saved2.content.includes("\uFFFD"), false, "Chunked note must not contain U+FFFD");
    assert.strictEqual(saved2.content, testContent2, "Chunked note content must equal original 100%");
    console.log("[PASS] Chunked transfer encoding decoded perfectly without U+FFFD!");

    // -------------------------------------------------------------
    // Test 3: Body size limit (Near-limit 201 & Over-limit 413)
    // -------------------------------------------------------------
    console.log("\n--- Test 3: Body Size Limit & HTTP 413 ---");
    // 3a. Near-limit payload (40KB < 64KB limit)
    const nearLimitContent = "A".repeat(40 * 1024);
    const nearPayload = Buffer.from(JSON.stringify({
      title: "Near Limit Payload Test",
      kind: "知识",
      project_id: "personal-vault",
      content: nearLimitContent
    }), "utf8");
    console.log("Sending near-limit payload: " + nearPayload.length + " bytes (limit: " + TEST_MAX_BYTES + " bytes)...");
    
    const nearRes = await new Promise((resolve, reject) => {
      const req = http.request("http://127.0.0.1:" + TEST_PORT + "/api/notes", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + token,
          "Content-Type": "application/json",
          "Content-Length": nearPayload.length,
          "Connection": "close"
        }
      }, r => {
        let d = "";
        r.on("data", c => d += c);
        r.on("end", () => resolve({ status: r.statusCode, body: d }));
      });
      req.on("error", reject);
      req.write(nearPayload);
      req.end();
    });
    console.log("Near-limit response status:", nearRes.status);
    assert.strictEqual(nearRes.status, 201, "Near-limit payload must be accepted with 201");
    console.log("[PASS] Near-limit payload accepted successfully");

    // 3b. Over-limit payload (80KB > 64KB limit)
    const overLimitContent = "B".repeat(80 * 1024);
    const overPayload = Buffer.from(JSON.stringify({
      title: "Over Limit Payload Test",
      kind: "知识",
      project_id: "personal-vault",
      content: overLimitContent
    }), "utf8");
    console.log("Sending over-limit payload: " + overPayload.length + " bytes (limit: " + TEST_MAX_BYTES + " bytes)...");

    const overRes = await new Promise((resolve, reject) => {
      const req = http.request("http://127.0.0.1:" + TEST_PORT + "/api/notes", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + token,
          "Content-Type": "application/json",
          "Content-Length": overPayload.length,
          "Connection": "close"
        }
      }, r => {
        let d = "";
        r.on("data", c => d += c);
        r.on("end", () => resolve({ status: r.statusCode, body: d }));
      });
      req.on("error", reject);
      req.write(overPayload);
      req.end();
    });
    console.log("Over-limit response status:", overRes.status);
    console.log("Over-limit response body:", overRes.body);
    assert.strictEqual(overRes.status, 413, "Over-limit payload must return HTTP 413");
    const overJson = JSON.parse(overRes.body);
    assert.ok(overJson.error && overJson.error.includes("Payload Too Large"), "Error message must be clear Payload Too Large");
    console.log("[PASS] Over-limit payload returned HTTP 413 with clear error message!");

    console.log("\n=== ALL REGRESSION ASSERTIONS PASSED ===");
  } finally {
    child.kill("SIGKILL");
    await new Promise(r => setTimeout(r, 500));
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true });
    } catch {}
  }
}

run().catch(e => {
  console.error("FATAL REGRESSION FAILURE:", e);
  process.exit(1);
});
