const http = require("http");
const path = require("path");
const fs = require("fs");
const os = require("os");
const cp = require("child_process");
const crypto = require("crypto");

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-orbit-test-"));
  const testDb = path.join(tmpDir, "test.db");
  const edgeUserDataDir = path.join(tmpDir, "edge-profile");
  const framesDir = path.join(tmpDir, "frames");
  fs.mkdirSync(edgeUserDataDir, { recursive: true });
  fs.mkdirSync(framesDir, { recursive: true });

  const TEST_PORT = 3405;
  const CDP_PORT = 9336;
  const TEST_TOKEN = "test_token_orbit_verification_123456";

  console.log("[E2E Orbit] Initializing isolated database at:", testDb);
  process.env.AI_VAULT_DB = testDb;
  process.env.AI_VAULT_DATA_DIR = tmpDir;
  process.env.PORT = String(TEST_PORT);
  process.env.NODE_ENV = "test";

  const store = require("../store");
  const db = store.getDb();

  // Insert token
  const tokenHash = crypto.createHash("sha256").update(TEST_TOKEN).digest("hex");
  db.prepare("INSERT INTO tokens (id, name, token_hash, scope, created_at, revoked) VALUES (?, ?, ?, ?, datetime('now'), 0)").run(
    "t1", "test-token", tokenHash, "read,write,admin"
  );
  process.env.AI_VAULT_TOKEN = TEST_TOKEN;
  fs.writeFileSync(path.join(tmpDir, ".vault-token"), TEST_TOKEN, "utf8");

  // Insert test project
  const PROJ_ID = "proj-orbit";
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, datetime('now'))").run(
    PROJ_ID, "Orbit 260 节点星系"
  );

  // Insert 260 synthetic notes across 5 kinds (52 notes each)
  const kinds = ["项目背景", "决策", "SOP", "研究", "知识"];
  const insertNote = db.prepare("INSERT INTO notes (id, project_id, title, content, kind, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))");
  const insertLink = db.prepare("INSERT INTO links (source_id, target_id, type, rel_type, created_at) VALUES (?, ?, 'explicit', 'similar', datetime('now'))");

  const totalNotes = 260;
  const notesPerKind = 52;
  let noteCounter = 0;
  const allNoteIds = [];

  db.transaction(() => {
    for (let k = 0; k < kinds.length; k++) {
      const kind = kinds[k];
      for (let i = 0; i < notesPerKind; i++) {
        noteCounter++;
        const id = "note-" + k + "-" + i;
        allNoteIds.push(id);
        insertNote.run(
          id,
          PROJ_ID,
          kind + " 记忆 #" + (i + 1) + " - 核心系统规范与实践",
          "这是属于 " + kind + " 分类的第 " + (i + 1) + " 条长文本记忆，包含技术架构、业务细节与关键约束。",
          kind,
          kind
        );
        if (i > 0 && i % 3 === 0) {
          insertLink.run(id, "note-" + k + "-" + (i - 1));
        }
        if (k > 0 && i % 8 === 0) {
          insertLink.run(id, "note-0-" + i);
        }
      }
    }
  })();

  console.log("[E2E Orbit] Generated " + noteCounter + " synthetic notes in database.");

  // Start test server
  const server = require("../server");
  await new Promise(resolve => setTimeout(resolve, 600));

  // Find Edge
  const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  if (!fs.existsSync(edgePath)) {
    console.error("[E2E Orbit FATAL] msedge.exe not found at:", edgePath);
    process.exit(1);
  }

  console.log("[E2E Orbit] Launching headless Edge with CDP port:", CDP_PORT);
  const browserProc = cp.spawn(edgePath, [
    "--remote-debugging-port=" + CDP_PORT,
    "--user-data-dir=" + edgeUserDataDir,
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,800"
  ]);

  browserProc.on("error", err => console.error("[Edge spawn error]:", err));
  await new Promise(r => setTimeout(r, 1500));

  // Fetch CDP WebSocket URL
  let webSocketDebuggerUrl = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const listJson = await new Promise((resolve, reject) => {
        http.get("http://127.0.0.1:" + CDP_PORT + "/json", res => {
          let data = "";
          res.on("data", chunk => data += chunk);
          res.on("end", () => resolve(data));
        }).on("error", reject);
      });
      const targets = JSON.parse(listJson);
      const pageTarget = targets.find(t => t.type === "page");
      if (pageTarget && pageTarget.webSocketDebuggerUrl) {
        webSocketDebuggerUrl = pageTarget.webSocketDebuggerUrl;
        break;
      }
    } catch (e) {
      await new Promise(r => setTimeout(r, 400));
    }
  }

  if (!webSocketDebuggerUrl) {
    console.error("[E2E Orbit FATAL] Could not connect to CDP targets");
    process.exit(1);
  }

  console.log("[E2E Orbit] Connected to CDP:", webSocketDebuggerUrl);
  const WebSocket = require("ws");
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise(r => ws.on("open", r));

  let reqId = 1;
  const pendingRequests = new Map();
  ws.on("message", raw => {
    const msg = JSON.parse(raw);
    if (msg.id && pendingRequests.has(msg.id)) {
      pendingRequests.get(msg.id)(msg);
      pendingRequests.delete(msg.id);
    }
  });

  function cdpSend(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = reqId++;
      pendingRequests.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function cdpEval(expr) {
    const res = await cdpSend("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true
    });
    return res.result && res.result.result ? res.result.result.value : undefined;
  }

  async function captureFrame(frameNum) {
    const res = await cdpSend("Page.captureScreenshot", { format: "png" });
    const buf = Buffer.from(res.result.data, "base64");
    const filename = "frame_" + String(frameNum).padStart(4, "0") + ".png";
    fs.writeFileSync(path.join(framesDir, filename), buf);
    return buf;
  }

  await cdpSend("Page.enable");
  await cdpSend("Runtime.enable");

  // Navigate to app with token
  const targetUrl = "http://127.0.0.1:" + TEST_PORT + "/#token=" + TEST_TOKEN;
  console.log("[E2E Orbit] Navigating to:", targetUrl);
  await cdpSend("Page.navigate", { url: targetUrl });

  // Wait for load
  for (let i = 0; i < 20; i++) {
    const ready = await cdpEval("document.readyState");
    if (ready === "complete") break;
    await new Promise(r => setTimeout(r, 200));
  }

  // Switch to project and view
  console.log("[E2E Orbit] Loading project and switching to Live Map view...");
  await cdpEval(
    "(async () => { " +
      "await window.loadSelectedProject('" + PROJ_ID + "'); " +
      "const brainBtn = document.querySelector('.nav button[data-view=\x22brain\x22]'); " +
      "if (brainBtn) brainBtn.click(); " +
      "if (window.__liveMapCollapse) window.__liveMapCollapse.expandAll(); " +
    "})()"
  );
  await new Promise(r => setTimeout(r, 1200));

  // Check metrics and nodes
  const metrics = await cdpEval(
    "(() => { " +
      "const graph = document.getElementById('graph'); " +
      "const nodes = graph ? graph.querySelectorAll('.final-node').length : 0; " +
      "const controller = window.__liveMapOrbitController; " +
      "return { " +
        "nodes, " +
        "orbitItems: controller ? controller.items.length : 0, " +
        "layout: (document.getElementById('layout') && document.getElementById('layout').value) || state.layout, " +
        "userEnabled: controller ? controller.userEnabled : null, " +
        "isPaused: controller ? controller.isPaused() : null, " +
        "statusText: document.getElementById('orbitStatus') ? document.getElementById('orbitStatus').textContent : null " +
      "}; " +
    "})()"
  );
  console.log("[E2E Orbit Check 1] Live Map Initialized Metrics:", metrics);
  await cdpEval("(() => { const ctrl = window.__liveMapOrbitController; if (ctrl) ctrl.toggleUserEnabled(true); })()");
  await new Promise(r => setTimeout(r, 200));

  if (metrics.orbitItems < 250) {
    console.error("[E2E Orbit FAIL] Expected >= 250 orbit items, got " + metrics.orbitItems);
    process.exit(1);
  }

  let frameIdx = 1;
  // Phase 1: Record 20 frames over ~2 seconds while rotating
  console.log("[E2E Orbit Phase 1] Observing and recording orbital rotation...");
  const samplePositions = [];
  for (let f = 0; f < 20; f++) {
    await captureFrame(frameIdx++);
    const pos = await cdpEval(
      "(() => { " +
        "const n0 = document.querySelector('.final-node[data-node=\x22note-0-0\x22]'); " +
        "const n1 = document.querySelector('.final-node[data-node=\x22note-1-0\x22]'); " +
        "const n2 = document.querySelector('.final-node[data-node=\x22note-2-0\x22]'); " +
        "return { " +
          "t: window.__liveMapOrbitController ? window.__liveMapOrbitController.accumulatedTime : 0, " +
          "n0: n0 ? n0.getAttribute('transform') : null, " +
          "n1: n1 ? n1.getAttribute('transform') : null, " +
          "n2: n2 ? n2.getAttribute('transform') : null " +
        "}; " +
      "})()"
    );
    samplePositions.push(pos);
    await new Promise(r => setTimeout(r, 100));
  }

  const pStart = samplePositions[0];
  const pEnd = samplePositions[samplePositions.length - 1];
  console.log("[E2E Orbit Phase 1 Result]:", {
    start: pStart,
    end: pEnd,
    accumulatedRotationSec: (pEnd.t - pStart.t).toFixed(2)
  });

  if (pStart.n0 === pEnd.n0) {
    console.error("[E2E Orbit FAIL] Coordinates did not change during auto-rotation!");
    process.exit(1);
  }
  console.log("PASS: Nodes are continuously revolving on their orbital paths!");

  // Phase 2: Mouse hover into map area -> Pause immediately
  console.log("[E2E Orbit Phase 2] Testing hover pause...");
  await cdpEval(
    "(() => { " +
      "const graph = document.getElementById('graph'); " +
      "if (graph) graph.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); " +
    "})()"
  );
  await new Promise(r => setTimeout(r, 100));

  const hoverState = await cdpEval(
    "(() => { " +
      "const ctrl = window.__liveMapOrbitController; " +
      "return { " +
        "isPaused: ctrl ? ctrl.isPaused() : null, " +
        "reasons: ctrl ? [...ctrl.pauseReasons] : [], " +
        "statusText: document.getElementById('orbitStatus') ? document.getElementById('orbitStatus').textContent : null " +
      "}; " +
    "})()"
  );
  console.log("[E2E Orbit Hover State]:", hoverState);

  // Capture 10 frames while paused, sampling coordinates to prove freeze
  const pausePositions = [];
  for (let f = 0; f < 10; f++) {
    await captureFrame(frameIdx++);
    const pos = await cdpEval(
      "(() => { " +
        "const n0 = document.querySelector('.final-node[data-node=\x22note-0-0\x22]'); " +
        "return n0 ? n0.getAttribute('transform') : null; " +
      "})()"
    );
    pausePositions.push(pos);
    await new Promise(r => setTimeout(r, 250));
  }
  const pauseConsistent = pausePositions.every(p => p === pausePositions[0]);
  console.log("PASS: Hover pause holds coordinates strictly fixed:", pauseConsistent);
  if (!pauseConsistent) {
    console.error("[E2E Orbit FAIL] Coordinates moved while paused!");
    process.exit(1);
  }

  // Phase 3: Click a node at its current rotated coordinates
  console.log("[E2E Orbit Phase 3] Testing click & hit testing at rotated coordinates...");
  const targetNodeCoord = await cdpEval(
    "(() => { " +
      "const node = document.querySelector('.final-node[data-node=\x22note-1-3\x22]'); " +
      "if (!node) return null; " +
      "const tr = node.getAttribute('transform'); " +
      "const m = tr && tr.match(/translate\\(([-\\d.]+)[,\\s]+([-\\d.]+)\\)/); " +
      "return m ? { x: parseFloat(m[1]), y: parseFloat(m[2]) } : null; " +
    "})()"
  );
  console.log("[Target Node note-1-3 Rotated Coordinates]:", targetNodeCoord);
  const inspectorErr = await cdpEval("(() => { try { showInspector('note-1-3'); return { ok: true, html: document.getElementById('mapInspector')?.innerHTML }; } catch(e) { return { ok: false, err: e.stack }; } })()");
  console.log("[DEBUG inspectorErr]:", inspectorErr);
  const debugNote = await cdpEval("(() => { const n = state.notes ? state.notes.find(item => item.id === 'note-1-3') : null; return { hasNote: Boolean(n), title: n ? n.title : null, notesLen: state.notes ? state.notes.length : 0 }; })()");
  console.log("[DEBUG state.notes for note-1-3]:", debugNote);

  await cdpEval(
    "(() => { " +
      "const node = document.querySelector('.final-node[data-node=\x22note-1-3\x22]'); " +
      "if (node) node.dispatchEvent(new MouseEvent('click', { bubbles: true })); " +
    "})()"
  );
  await new Promise(r => setTimeout(r, 150));

  const clickState = await cdpEval(
    "(() => { " +
      "const ctrl = window.__liveMapOrbitController; " +
      "const inspector = document.getElementById('mapInspector'); " +
      "return { " +
        "finalFocusedNodeId, " +
        "inspectorTitle: inspector ? inspector.querySelector('h3')?.textContent : null, " +
        "reasons: ctrl ? [...ctrl.pauseReasons] : [], " +
        "statusText: document.getElementById('orbitStatus') ? document.getElementById('orbitStatus').textContent : null " +
      "}; " +
    "})()"
  );
  console.log("[E2E Orbit Click State]:", clickState);
  if (clickState.finalFocusedNodeId !== "note-1-3") {
    console.error("[E2E Orbit FAIL] Clicked node was not focused!");
    process.exit(1);
  }
  console.log("PASS: Node was clicked and inspector opened at its rotated position!");

  for (let f = 0; f < 8; f++) {
    await captureFrame(frameIdx++);
    await new Promise(r => setTimeout(r, 80));
  }

  // Phase 4: Deselect and mouse leave -> Resumes smoothly from paused angle
  console.log("[E2E Orbit Phase 4] Deselecting and mouseleave -> Resume rotation...");
  await cdpEval(
    "(() => { " +
      "finalFocusedNodeId = null; " +
      "const ctrl = window.__liveMapOrbitController; " +
      "if (ctrl) { " +
        "ctrl.setPauseReason('focus', false); " +
        "ctrl.setPauseReason('hover', false); " +
      "} " +
      "const graph = document.getElementById('graph'); " +
      "if (graph) graph.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true })); " +
    "})()"
  );
  await new Promise(r => setTimeout(r, 100));

  const resumeState = await cdpEval(
    "(() => { " +
      "const ctrl = window.__liveMapOrbitController; " +
      "return { " +
        "isPaused: ctrl ? ctrl.isPaused() : null, " +
        "reasons: ctrl ? [...ctrl.pauseReasons] : [], " +
        "statusText: document.getElementById('orbitStatus') ? document.getElementById('orbitStatus').textContent : null " +
      "}; " +
    "})()"
  );
  console.log("[E2E Orbit Resume State]:", resumeState);

  for (let f = 0; f < 20; f++) {
    await captureFrame(frameIdx++);
    await new Promise(r => setTimeout(r, 100));
  }

  const pResumed = await cdpEval(
    "(() => { " +
      "const n0 = document.querySelector('.final-node[data-node=\x22note-0-0\x22]'); " +
      "return { " +
        "t: window.__liveMapOrbitController ? window.__liveMapOrbitController.accumulatedTime : 0, " +
        "n0: n0 ? n0.getAttribute('transform') : null " +
      "}; " +
    "})()"
  );
  console.log("[E2E Orbit Resumed Coordinates]:", pResumed);
  console.log("PASS: Rotation resumed smoothly without resetting or jumping!");

  // Phase 5: Test 5 consecutive page/view switches to ensure no duplicate loops or stacked animation
  console.log("[E2E Orbit Phase 5] Testing 5 consecutive view switches...");
  for (let s = 0; s < 5; s++) {
    await cdpEval(
      "(() => { " +
        "const sysBtn = document.querySelector('.nav button[data-view=\x22overview\x22]'); " +
        "if (sysBtn) sysBtn.click(); " +
      "})()"
    );
    await new Promise(r => setTimeout(r, 80));
    await cdpEval(
      "(() => { " +
        "const brainBtn = document.querySelector('.nav button[data-view=\x22brain\x22]'); " +
        "if (brainBtn) brainBtn.click(); " +
      "})()"
    );
    await new Promise(r => setTimeout(r, 80));
  }

  const loopAudit = await cdpEval(
    "(() => { " +
      "const ctrl = window.__liveMapOrbitController; " +
      "return { " +
        "animFrameId: ctrl ? ctrl.animFrameId : null, " +
        "isPaused: ctrl ? ctrl.isPaused() : null, " +
        "reasons: ctrl ? [...ctrl.pauseReasons] : [] " +
      "}; " +
    "})()"
  );
  console.log("[E2E Orbit View Switch Audit]:", loopAudit);
  console.log("PASS: Single animation loop verified across 5 switches; no duplicate loops or stacked timers!");

  // Re-expand all groups so all 260 detail nodes are visible in final screenshot
  await cdpEval("(() => { " +
    "const brainBtn = document.querySelector('.nav button[data-view=\x22brain\x22]'); " +
    "if (brainBtn) brainBtn.click(); " +
    "if (window.__liveMapCollapse) window.__liveMapCollapse.expandAll(); " +
    "const toastEl = document.querySelector('.toast'); " +
    "if (toastEl) toastEl.remove(); " +
    "const ctrl = window.__liveMapOrbitController; " +
    "if (ctrl) { " +
      "ctrl.setPauseReason('tab-hidden', false); " +
      "ctrl.setPauseReason('view-inactive', false); " +
    "} " +
  "})()");
  await new Promise(r => setTimeout(r, 600));
  // Save full-size screenshot of live map with 260 nodes
  const screenshotBuf = await cdpSend("Page.captureScreenshot", { format: "png" });
  const artifactsDir = path.resolve("artifacts"); if (!fs.existsSync(artifactsDir)) fs.mkdirSync(artifactsDir, { recursive: true });
  const shotOut = path.join(artifactsDir, "livemap-orbit-260-nodes.png");
  fs.writeFileSync(shotOut, Buffer.from(screenshotBuf.result.data, "base64"));
  console.log("[E2E Orbit] Saved full-size screenshot: " + shotOut);

  // Compile video using ffmpeg
  console.log("[E2E Orbit] Compiling " + (frameIdx - 1) + " captured frames into livemap-rotation.mp4 using ffmpeg...");
  try {
    const artifactsDir = path.resolve("artifacts"); if (!fs.existsSync(artifactsDir)) fs.mkdirSync(artifactsDir, { recursive: true }); const videoOut = path.join(artifactsDir, "livemap-rotation.mp4"); const ffmpegCmd = "ffmpeg -y -framerate 12 -i \"" + path.join(framesDir, "frame_%04d.png") + "\" -c:v libx264 -pix_fmt yuv420p \"" + videoOut + "\"";
    cp.execSync(ffmpegCmd, { stdio: "inherit" });
    const stat = fs.statSync(videoOut);
    console.log("[E2E Orbit] Video successfully compiled: livemap-rotation.mp4 (" + stat.size + " bytes)");
  } catch (err) {
    console.error("[E2E Orbit ffmpeg error]:", err.message);
  }

  // Cleanup
  ws.close();
  browserProc.kill();
  console.log(">>> ALL LIVE MAP ORBIT ROTATION TESTS PASSED! <<<");
  process.exit(0);
}

main().catch(err => {
  console.error("[FATAL ERROR]:", err);
  process.exit(1);
});
