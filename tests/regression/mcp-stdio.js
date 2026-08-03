// [任务 C] MCP 调用级验收：真实 JSON-RPC stdio framing（行分隔 JSON，与本 server 实现一致）
// 证据：initialize / tools/list / create_handoff / get_handoff 原始响应写入系统临时目录，测试后清理
// 测试产物使用独立临时 DB，验证后删除，不污染正式 Vault。
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const TMP_DB = path.join(os.tmpdir(), `vault-test-c-${Date.now()}.db`);
const EVIDENCE_DIR = path.join(os.tmpdir(), `vault-test-evidence-${Date.now()}`);
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3399;

let failures = 0;
function assert(cond, label) {
  if (cond) console.log(`  PASS ${label}`);
  else { failures++; console.error(`  FAIL ${label}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  // 预备：临时 DB + write scope token（与 server 子进程共享同一 DB 文件，WAL 支持跨进程）
  process.env.AI_VAULT_DB = TMP_DB;
  const store = require('../../store');
  const token = store.createToken('gap-test-c', 'write').plaintext;

  // 启动 server 子进程
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...process.env, AI_VAULT_DB: TMP_DB, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stderr.on('data', d => process.stderr.write(`[server-err] ${d}`));
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('server 启动超时')), 30000);
    server.stdout.on('data', d => { if (String(d).includes('running at')) { clearTimeout(to); resolve(); } });
  });
  console.log('[setup] server 就绪 :%d', PORT);

  // 启动 mcp-server 子进程（stdio JSON-RPC）
  const mcp = spawn(process.execPath, ['mcp-server.js'], {
    cwd: ROOT,
    env: { ...process.env, AI_VAULT_SERVER: `http://127.0.0.1:${PORT}`, AI_VAULT_TOKEN: token },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  mcp.stderr.on('data', () => { /* 忽略告警 */ });
  const pending = new Map();
  let buf = '';
  mcp.stdout.on('data', d => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      } catch { /* 非 JSON 行忽略 */ }
    }
  });
  let nextId = 1;
  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, resolve);
      setTimeout(() => reject(new Error(`RPC 超时: ${method}`)), 20000);
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  function saveEvidence(name, raw) {
    const file = path.join(EVIDENCE_DIR, name);
    fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');
    console.log(`  [evidence] ${name} (${fs.statSync(file).size} bytes, temporary)`);
  }

  // C1/C2：initialize —— instructions 必须含 WRAP-UP GATE
  const initRes = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gap-test', version: '0.1' } });
  saveEvidence('mcp-initialize.json', initRes);
  assert(initRes.result && typeof initRes.result.instructions === 'string', 'initialize 返回 instructions 字段');
  assert(initRes.result.instructions.includes('WRAP-UP GATE'), 'instructions 含 WRAP-UP GATE（客户端可收到）');

  // C3：tools/list 必须含 handoff 工具
  const listRes = await rpc('tools/list', {});
  saveEvidence('mcp-tools-list.json', listRes);
  const toolNames = (listRes.result?.tools || []).map(t => t.name);
  console.log('  tools:', toolNames.join(', '));
  assert(toolNames.includes('create_handoff') && toolNames.includes('get_handoff'), 'tools/list 实际出现 create_handoff / get_handoff');

  // C3：tools/call create_handoff
  const createRes = await rpc('tools/call', { name: 'create_handoff', arguments: { project_id: 'personal-vault', content: '# Handoff 验收\n\n目标：验证 MCP handoff 闭环。\n当前状态：测试 fixture。\n下一步：无。' } });
  saveEvidence('mcp-create-handoff.json', createRes);
  assert(createRes.result?.structuredContent?.success === true, 'create_handoff 调用成功（success=true）');
  const handoffId = createRes.result?.structuredContent?.handoff?.id;

  // C3：tools/call get_handoff
  const getRes = await rpc('tools/call', { name: 'get_handoff', arguments: { project_id: 'personal-vault' } });
  saveEvidence('mcp-get-handoff.json', getRes);
  const getText = getRes.result?.content?.[0]?.text || '';
  assert(getText.includes('Handoff 验收'), 'get_handoff 读回刚创建的 handoff 内容');
  assert(getRes.result?.structuredContent?.latest?.id === handoffId, 'get_handoff 返回的 latest.id 与创建一致');

  mcp.kill(); server.kill();
  await sleep(500);
  console.log(failures === 0 ? '\nALL MCP STDIO TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  cleanup();
  process.exit(failures === 0 ? 0 : 1);
}
function cleanup() {
  for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  try { fs.rmSync(EVIDENCE_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.on('exit', cleanup);
main().catch(e => { console.error('TEST ERROR:', e); cleanup(); process.exit(1); });
