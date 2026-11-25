/**
 * Regression test for frontend token bootstrap:
 * 1. Test #token= URL hash import into localStorage.vaultToken.
 * 2. Test address bar scrubbing via history.replaceState.
 * 3. Test x-vault-token header injection on window.fetch.
 * 4. Test 401 handling without infinite retry loop.
 */
const assert = require("assert");
const path = require("path");
const vm = require("vm");
const fs = require("fs");

async function run() {
  const html = fs.readFileSync(path.resolve(__dirname, "../../public/index.html"), "utf8");
  const scriptStart = html.indexOf("// [P1-T1] API token 注入");
  const scriptEnd = html.indexOf("const $=id=>document.getElementById(id);");
  const scriptCode = html.slice(scriptStart, scriptEnd);

  let localStore = {};
  let historyPushed = null;
  let toastMsg = null;

  const fakeLocalStorage = {
    getItem: k => localStore[k] || null,
    setItem: (k, v) => { localStore[k] = String(v); },
    removeItem: k => { delete localStore[k]; }
  };

  let currentHash = "#token=secret_token_48_chars_long_1234567890abcdef1234";

  const fakeLocation = {
    pathname: "/",
    search: "",
    get hash() { return currentHash; },
    set hash(v) { currentHash = v; },
    reload: () => {}
  };

  const fakeHistory = {
    replaceState: (state, title, url) => {
      historyPushed = url;
      const hashIdx = url.indexOf("#");
      currentHash = hashIdx >= 0 ? url.slice(hashIdx) : "";
    }
  };

  let fetchCalls = [];
  const baseFetch = async (input, opts = {}) => {
    fetchCalls.push({ input, opts });
    const url = typeof input === "string" ? input : input.url;
    if (url === "/api/projects") {
      return { status: 200, ok: true, json: async () => ({ projects: [] }) };
    }
    if (url === "/api/need-auth") {
      return { status: 401, ok: false, json: async () => ({ error: "Unauthorized" }) };
    }
    return { status: 200, ok: true };
  };

  const mockDoc = {
    getElementById: id => (id === "settings" ? { appendChild: () => {} } : null),
    createElement: tag => ({
      style: {},
      className: "",
      innerHTML: "",
      querySelector: () => ({ value: "", onclick: null })
    })
  };

  const sandbox = {
    window: {
      location: fakeLocation,
      history: fakeHistory,
      fetch: baseFetch
    },
    location: fakeLocation,
    history: fakeHistory,
    localStorage: fakeLocalStorage,
    document: mockDoc,
    Headers: class Headers {
      constructor(init) {
        this.map = {};
        if (init && typeof init.forEach === "function") {
          init.forEach((v, k) => { this.map[k.toLowerCase()] = v; });
        }
      }
      set(k, v) { this.map[k.toLowerCase()] = v; }
      get(k) { return this.map[k.toLowerCase()]; }
      forEach(cb) { Object.keys(this.map).forEach(k => cb(this.map[k], k)); }
    },
    Request: class Request {},
    toast: msg => { toastMsg = msg; },
    console,
    setTimeout: fn => fn()
  };

  vm.createContext(sandbox);
  vm.runInContext(scriptCode, sandbox);

  // 1. Token saved
  assert.strictEqual(sandbox.localStorage.getItem("vaultToken"), "secret_token_48_chars_long_1234567890abcdef1234");
  // 2. Hash scrubbed
  assert.strictEqual(historyPushed, "/");
  assert.strictEqual(fakeLocation.hash, "");

  // 3. Header injected
  const r200 = await sandbox.window.fetch("/api/projects");
  assert.strictEqual(r200.status, 200);
  const lastCall = fetchCalls[fetchCalls.length - 1];
  assert.strictEqual(lastCall.opts.headers.get("x-vault-token"), "secret_token_48_chars_long_1234567890abcdef1234");

  // 4. 401 no loop
  fetchCalls = [];
  const r401 = await sandbox.window.fetch("/api/need-auth");
  assert.strictEqual(r401.status, 401);
  assert.strictEqual(fetchCalls.length, 1);
  assert.ok(toastMsg && toastMsg.includes("401"));

  console.log("FRONTEND TOKEN HASH TEST: OK");
}

run().catch(err => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
