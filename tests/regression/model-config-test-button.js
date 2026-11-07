const { spawn } = require("child_process");
const http = require("http");

// Historical snapshot startup can exceed 10 seconds; keep readiness bounded
// without changing any upstream-response assertions.
async function waitReady(url, maxRetries = 150) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch (e) {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error("Server not ready after retries: " + url);
}

async function run() {
  console.log("[REAL_ALGO_CALL] Starting regression test for Model Test Button...");
  const TEST_TOKEN = "test-model-config-secret-token-32chars";
  const child = spawn(process.execPath, ["server.js"], {
    env: { ...process.env, PORT: "3456", AI_VAULT_TOKEN: TEST_TOKEN },
    stdio: ["ignore", "pipe", "pipe"]
  });

  child.stdout.on("data", d => {
    // console.log("[SERVER]", d.toString().trim());
  });
  child.stderr.on("data", d => {
    // console.error("[SERVER ERR]", d.toString().trim());
  });

  try {
    await waitReady("http://127.0.0.1:3456/api/health");
    console.log("[REAL_ALGO_CALL] Server ready on port 3456");

    const token = TEST_TOKEN;
    console.log("[REAL_ALGO_CALL] Vault token configured via test environment (length: " + token.length + ")");

    const headers = {
      "Content-Type": "application/json",
      "x-vault-token": token
    };

    // Case 1: Real successful call to active model agnes-2.5-flash
    console.log("[REAL_ALGO_CALL] Case 1: Testing valid model (agnes-2.5-flash)...");
    const res1 = await fetch("http://127.0.0.1:3456/api/model-config/test", {
      method: "POST",
      headers,
      body: JSON.stringify({
        connectionId: "model-1785522827550",
        model: "agnes-2.5-flash"
      })
    });
    const body1 = await res1.json();
    console.log("[REAL_ALGO_CALL] Case 1 response:", {
      status: res1.status,
      success: body1.success,
      durationMs: body1.durationMs,
      reply: body1.reply
    });
    if (res1.status !== 200 || !body1.success || typeof body1.durationMs !== "number") {
      throw new Error("Case 1 assertion failed: " + JSON.stringify(body1));
    }

    // Case 2: Non-existent model name with upstream transparent error
    console.log("[REAL_ALGO_CALL] Case 2: Testing invalid model name (non-existent-model-xyz)...");
    const res2 = await fetch("http://127.0.0.1:3456/api/model-config/test", {
      method: "POST",
      headers,
      body: JSON.stringify({
        connectionId: "model-1785522827550",
        model: "non-existent-model-xyz"
      })
    });
    const body2 = await res2.json();
    console.log("[REAL_ALGO_CALL] Case 2 response:", {
      status: res2.status,
      error: body2.error
    });
    if (res2.status !== 400 || !body2.error || !body2.error.includes("No available channel for model")) {
      throw new Error("Case 2 assertion failed: " + JSON.stringify(body2));
    }

    // Case 3: Invalid API Key with upstream transparent auth error
    console.log("[REAL_ALGO_CALL] Case 3: Testing invalid API Key...");
    const res3 = await fetch("http://127.0.0.1:3456/api/model-config/test", {
      method: "POST",
      headers,
      body: JSON.stringify({
        connectionId: "model-1785522827550",
        model: "agnes-2.5-flash",
        apiKey: "sk-invalid-auth-token-12345"
      })
    });
    const body3 = await res3.json();
    console.log("[REAL_ALGO_CALL] Case 3 response:", {
      status: res3.status,
      error: body3.error
    });
    if (res3.status !== 400 || !body3.error || !body3.error.toLowerCase().includes("token")) {
      throw new Error("Case 3 assertion failed: " + JSON.stringify(body3));
    }

    // Case 4: Empty model name
    console.log("[REAL_ALGO_CALL] Case 4: Testing empty model name...");
    const res4 = await fetch("http://127.0.0.1:3456/api/model-config/test", {
      method: "POST",
      headers,
      body: JSON.stringify({
        connectionId: "model-1785522827550",
        model: ""
      })
    });
    const body4 = await res4.json();
    console.log("[REAL_ALGO_CALL] Case 4 response:", {
      status: res4.status,
      error: body4.error
    });
    if (res4.status !== 400 || !body4.error) {
      throw new Error("Case 4 assertion failed: " + JSON.stringify(body4));
    }

    console.log("[REAL_ALGO_CALL] ALL 4 MODEL TEST BUTTON SCENARIOS VERIFIED SUCCESSFULLY!");
  } finally {
    child.kill();
  }
}

run().catch(err => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
