// MCP stdio bridge regression:
// backend failures must be JSON-RPC errors, while successful empty queries remain valid results.
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
let failures = 0;

function assert(condition, label) {
  if (condition) console.log(`  PASS ${label}`);
  else {
    failures++;
    console.error(`  FAIL ${label}`);
  }
}

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise(resolve => server.close(resolve));
}

function startMcp(baseUrl, timeoutMs = 1000) {
  const child = spawn(process.execPath, ['mcp-server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      AI_VAULT_SERVER: baseUrl,
      AI_VAULT_TOKEN: 'regression-token',
      AI_VAULT_REQUEST_TIMEOUT_MS: String(timeoutMs),
      AI_VAULT_HEALTHCHECK_IDLE_MS: '0'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter.resolve(message);
      }
    }
  });
  function rpc(name, args = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timed out: ${name}`));
      }, 5000);
      pending.set(id, {
        resolve(message) {
          clearTimeout(timer);
          resolve(message);
        }
      });
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args }
      })}\n`);
    });
  }
  return {
    rpc,
    stop() {
      child.kill();
    }
  };
}

function assertRpcError(response, label, pattern) {
  assert(Boolean(response.error) && !response.result, `${label}: returns JSON-RPC error, not a tool result`);
  assert(pattern.test(response.error?.message || ''), `${label}: explains the backend failure`);
}

async function main() {
  const unauthorized = await listen((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid token' }));
  });
  const unauthorizedUrl = `http://127.0.0.1:${unauthorized.address().port}`;
  const unauthorizedMcp = startMcp(unauthorizedUrl);
  assertRpcError(
    await unauthorizedMcp.rpc('list_projects'),
    '401 list_projects',
    /HTTP 401.*Unauthorized/i
  );
  assertRpcError(
    await unauthorizedMcp.rpc('search_vault', { query: 'anything', project_id: 'personal-vault' }),
    '401 search_vault',
    /HTTP 401.*Unauthorized/i
  );
  unauthorizedMcp.stop();
  await closeServer(unauthorized);

  const healthy = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/health') return res.end(JSON.stringify({ healthy: true }));
    if (req.url.startsWith('/api/projects')) return res.end(JSON.stringify({ projects: [] }));
    if (req.url.startsWith('/api/notes')) {
      return res.end(JSON.stringify({ projectId: 'personal-vault', notes: [] }));
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
  const healthyUrl = `http://127.0.0.1:${healthy.address().port}`;
  const healthyMcp = startMcp(healthyUrl);
  const emptyProjects = await healthyMcp.rpc('list_projects');
  assert(!emptyProjects.error && Array.isArray(emptyProjects.result?.structuredContent?.projects),
    'successful empty list_projects remains a normal result');
  const emptySearch = await healthyMcp.rpc('search_vault', {
    query: 'no-match',
    project_id: 'personal-vault'
  });
  assert(!emptySearch.error && emptySearch.result?.structuredContent?.found === false,
    'successful empty search_vault remains a normal result');
  healthyMcp.stop();
  await closeServer(healthy);

  const unreachableProbe = await listen((req, res) => res.end());
  const unreachableUrl = `http://127.0.0.1:${unreachableProbe.address().port}`;
  await closeServer(unreachableProbe);
  const unreachableMcp = startMcp(unreachableUrl);
  assertRpcError(
    await unreachableMcp.rpc('list_projects'),
    'unreachable list_projects',
    /MCP bridge disconnected from backend.*unreachable/i
  );
  assertRpcError(
    await unreachableMcp.rpc('search_vault', { query: 'anything', project_id: 'personal-vault' }),
    'unreachable search_vault',
    /MCP bridge disconnected from backend.*unreachable/i
  );
  unreachableMcp.stop();

  const unavailable = await listen((req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'maintenance' }));
  });
  const unavailableMcp = startMcp(`http://127.0.0.1:${unavailable.address().port}`);
  assertRpcError(await unavailableMcp.rpc('list_projects'), 'HTTP 503', /HTTP 503.*maintenance/i);
  unavailableMcp.stop();
  await closeServer(unavailable);

  const hanging = await listen(() => {});
  const hangingMcp = startMcp(`http://127.0.0.1:${hanging.address().port}`, 150);
  assertRpcError(await hangingMcp.rpc('list_projects'), 'request timeout', /timed out after 150ms/i);
  hangingMcp.stop();
  await closeServer(hanging);

  console.log(failures === 0 ? '\nALL MCP BRIDGE ERROR TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
