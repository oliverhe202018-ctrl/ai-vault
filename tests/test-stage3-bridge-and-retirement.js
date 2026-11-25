'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');

require('./setup-temp-env');

const {
  parseCodexSessions,
  parseTraeSessions,
  parseHermesSessions,
  parseAntigravitySessions,
  encodeTraeProjectKey
} = require('../lib/bridge-parsers');
const {
  RotatingLogger,
  acquireLock,
  releaseLock,
  loadState,
  runCycle
} = require('../bin/ai-vault-bridge');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(process.env.VAULT_TEST_TMP || 'D:\\Temp\\ai-vault', 'stage3-test-'));
const TMP_DB = path.join(TMP_ROOT, 'vault-stage3.db');
const PORT = 3497;

function encodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeProtoStringField(fieldNum, str) {
  const data = Buffer.from(str, 'utf8');
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(data.length);
  return Buffer.concat([tag, len, data]);
}

function buildFixtures(fxDir) {
  // 1. Codex fixtures (.codex/state_5.sqlite + .jsonl + .jsonl.zst + memories/rollout_summaries)
  const codexDir = path.join(fxDir, '.codex');
  const codexSessions = path.join(codexDir, 'sessions');
  const codexMem = path.join(codexDir, 'memories', 'rollout_summaries');
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.mkdirSync(codexMem, { recursive: true });

  const rolloutPlain = path.join(codexSessions, 'rollout-1.jsonl');
  fs.writeFileSync(rolloutPlain, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-sess-1', cwd: 'D:\\project\\ai-vault', git: { origin_url: 'https://example.com/ai-vault.git' } } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请帮我排查 AI Vault Bridge 的增量游标逻辑，确保 server.js 单条写入不会全量覆盖。' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已确认 server.js 的 /api/sync/bridge/ingest 使用 store.saveNote 单条精确写入，并且通过 rawContentHash 做幂等跳过，避免了并发回写吞掉旁路数据。' }] } })
  ].join('\n'), 'utf8');

  const rolloutZst = path.join(codexSessions, 'rollout-2.jsonl.zst');
  const zstPayload = [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-sess-zst', cwd: 'D:\\project\\city-lord' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请协助验证 City Lord 领地渲染中的 UUID_RE 正则匹配边界，以及 zstd 压缩会话日志的解压解析链路，确保在高并发回放和离线缓存回退场景下表现稳定。' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已在 TerritoryLayer 模块中修复 UUID_RE 正则表达式的边界误判问题，补充了离线缓存回退策略和完整回归单元测试，确认全部断言通过。' }] } })
  ].join('\n');
  fs.writeFileSync(rolloutZst, zlib.zstdCompressSync(Buffer.from(zstPayload, 'utf8')));

  fs.writeFileSync(path.join(codexMem, 'rollout-1.md'), 'thread_id: codex-sess-1\ncwd: \\\\?\\D:\\project\\ai-vault\nupdated_at: 2026-11-25T10:00:00Z\n\nSummary: Bridge ingest architecture verified.\n', 'utf8');

  const codexDb = new Database(path.join(codexDir, 'state_5.sqlite'));
  codexDb.exec(`CREATE TABLE threads (
    id TEXT PRIMARY KEY, title TEXT, cwd TEXT, rollout_path TEXT,
    created_at INTEGER, updated_at INTEGER, archived INTEGER,
    git_origin_url TEXT, git_branch TEXT, first_user_message TEXT, model TEXT, project_id TEXT
  )`);
  codexDb.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'main', ?, 'gpt-5', NULL)`)
    .run('codex-sess-1', 'AI Vault Bridge 游标排查', '\\\\?\\D:\\project\\ai-vault', '\\\\?\\' + rolloutPlain, 1795500000, 1795500600, 'https://example.com/ai-vault.git', '请帮我排查 AI Vault Bridge');
  codexDb.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 0, NULL, 'main', ?, 'gpt-5', NULL)`)
    .run('codex-sess-zst', 'City Lord ZST 压缩会话', '\\\\?\\D:\\project\\city-lord', '\\\\?\\' + rolloutZst, 1795501000, 1795501600, '验证 City Lord 领地渲染');
  codexDb.close();

  // 2. Trae CN / TRAE SOLO CN fixtures
  const traeMem = path.join(fxDir, '.trae-cn', 'memory', 'projects');
  const traeCnDir = path.join(fxDir, 'AppData', 'Trae CN');
  const traeSoloDir = path.join(fxDir, 'AppData', 'TRAE SOLO CN');
  fs.mkdirSync(path.join(traeCnDir, 'User', 'workspaceStorage', 'ws1'), { recursive: true });
  fs.writeFileSync(path.join(traeCnDir, 'User', 'workspaceStorage', 'ws1', 'workspace.json'), JSON.stringify({ folder: 'file:///d%3A/project/%E5%90%8C%E9%80%94' }), 'utf8');

  // Encrypted DB should be safely ignored
  fs.mkdirSync(path.join(traeSoloDir, 'ModularData', 'ai-agent'), { recursive: true });
  fs.writeFileSync(path.join(traeSoloDir, 'ModularData', 'ai-agent', 'database.db'), 'NOT_VALID_PLAINTEXT_SQLITE_ENCRYPTED', 'utf8');

  const soloWorkspaces = path.join(traeSoloDir, 'Workspaces', '1001');
  fs.mkdirSync(soloWorkspaces, { recursive: true });
  fs.writeFileSync(path.join(soloWorkspaces, 'workspace.json'), JSON.stringify({
    folders: [{ path: path.join(fxDir, 'workspaces', 'ai-trader') }],
    trae: { workspaceId: 'solo-ws-1' }
  }), 'utf8');
  fs.mkdirSync(path.join(traeSoloDir, 'User', 'workspaceStorage', 'ws2'), { recursive: true });
  fs.writeFileSync(path.join(traeSoloDir, 'User', 'workspaceStorage', 'ws2', 'workspace.json'), JSON.stringify({
    workspace: 'file:///' + path.join(soloWorkspaces, 'workspace.json').replace(/\\/g, '/')
  }), 'utf8');

  const tongtuKey = encodeTraeProjectKey('D:\\project\\同途') + '--p2-66e83450';
  const tongtuDay = path.join(traeMem, tongtuKey, '20261124');
  fs.mkdirSync(tongtuDay, { recursive: true });
  fs.writeFileSync(path.join(tongtuDay, 'session_memory_1.jsonl'), JSON.stringify({
    message_summary_time: '2026-11-24 20:00:00',
    intent: '同途项目路由与初始化结构核查',
    actions: ['检查 D:\\project\\同途 目录结构', '确认 Trae workspaceStorage URI 解码'],
    outcome: '成功将同途编码路径映射回 project-1787154631852 对应的项目目录。',
    learned: '中文目录编码会保留连续连字符，不可简单合并多连字符。'
  }) + '\n', 'utf8');

  // 3. Hermes Desktop fixtures (main state.db + profile state.db)
  const hermesDir = path.join(fxDir, 'LocalAppData', 'hermes');
  const hermesProfileDir = path.join(hermesDir, 'profiles', 'trader');
  fs.mkdirSync(hermesProfileDir, { recursive: true });

  const buildHermesDb = (dbFile, sid, profile, title, bodyText) => {
    const hdb = new Database(dbFile);
    hdb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, started_at REAL, ended_at REAL, message_count INTEGER, cwd TEXT, title TEXT, git_repo_root TEXT, profile_name TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_name TEXT, timestamp REAL);
    `);
    hdb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sid, 'local', 'qwen', 1795500000, 1795500500, 3, 'C:\\Users\\a2515', title, null, profile);
    hdb.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES (?, ?, ?, NULL, ?, ?)')
      .run(sid, 'user', bodyText, null, 1795500010);
    hdb.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sid, 'tool', 'raw huge output '.repeat(40), 'tc1', 'read_file', 1795500020);
    hdb.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES (?, ?, ?, NULL, ?, ?)')
      .run(sid, 'assistant', '已完成行情门禁与订单意图审计核对，确认所有实盘前检查门禁状态正常并记录变更。', null, 1795500030);
    hdb.close();
  };
  {
    const hdb = new Database(path.join(hermesDir, 'state.db'));
    hdb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, started_at REAL, ended_at REAL, message_count INTEGER, cwd TEXT, title TEXT, git_repo_root TEXT, profile_name TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_name TEXT, timestamp REAL);
    `);
    hdb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('hermes-main-1', 'local', 'qwen', 1795500000, 1795500010, 1, 'C:\\Users\\a2515', '普通问候', null, 'default');
    hdb.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES (?, ?, ?, NULL, NULL, ?)')
      .run('hermes-main-1', 'user', '你好！今天天气真不错，请问你现在在吗？我想简单打个招呼测试一下。', 1795500005);
    hdb.close();
  }
  buildHermesDb(path.join(hermesProfileDir, 'state.db'), 'hermes-trader-1', 'trader', 'QMT 盘中策略巡检', '请协助检查 QMT 实盘行情门禁和策略仓位调度日志，确保异常熔断触发准确无误。');

  // 4. Antigravity fixtures (conversation_summaries.db + conversations/<id>.db + brain/<id>/*.md)
  const agDir = path.join(fxDir, '.gemini', 'antigravity');
  fs.mkdirSync(path.join(agDir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(agDir, 'brain', 'ag-conv-1'), { recursive: true });
  fs.writeFileSync(path.join(agDir, 'brain', 'ag-conv-1', 'walkthrough.md'), '# Walkthrough\nCompleted Antigravity protobuf extraction and brain artifact merge for AI Vault.\n', 'utf8');

  const agSum = new Database(path.join(agDir, 'conversation_summaries.db'));
  agSum.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, project_id TEXT)`);
  agSum.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('ag-conv-1', 'Antigravity Protobuf 桥接测试', '解析本地 protobuf 与 brain 工件', 3, '2026-11-25 10:10:00+00:00', JSON.stringify(['file:///d%3A/project/ai-vault']), 'IDLE', 'proj-1');
  agSum.close();

  const agConv = new Database(path.join(agDir, 'conversations', 'ag-conv-1.db'));
  agConv.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status TEXT, metadata TEXT, step_payload BLOB)`);
  const userBlob = Buffer.concat([
    encodeProtoStringField(1, 'c40c83fe-7a57-4b5c-8127-90b465f92056'),
    encodeProtoStringField(2, '请设计并验证 Antigravity conversation_summaries.db 与 protobuf step_payload 的稳定解析器。')
  ]);
  const assistantBlob = Buffer.concat([
    encodeProtoStringField(1, 'bot-e12c0c8c-d149-4bc4-bacc-e5b2632472d9'),
    encodeProtoStringField(2, '已实现纯 JS Protobuf Wire Reader 并过滤 UUID、sessionID 与系统模板噪音，同时合并 brain/walkthrough.md。')
  ]);
  const toolBlob = Buffer.concat([
    encodeProtoStringField(1, 'call_12345'),
    encodeProtoStringField(2, 'run_command'),
    encodeProtoStringField(3, 'node tests/test-stage3-bridge-and-retirement.js executed successfully')
  ]);
  const insStep = agConv.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
  insStep.run(0, 14, 'DONE', '{}', userBlob);
  insStep.run(1, 15, 'DONE', '{}', assistantBlob);
  insStep.run(2, 132, 'DONE', '{}', toolBlob);
  agConv.close();

  return {
    codexDir,
    traeMemoryDir: traeMem,
    traeAppDataDirs: [traeCnDir, traeSoloDir],
    hermesDirs: [hermesDir],
    antigravityDir: agDir
  };
}

function httpJson(method, urlStr, bodyObj = null, headers = {}) {
  const url = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const raw = bodyObj != null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const reqHeaders = { ...headers };
    if (raw) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = raw.length;
    }
    const req = http.request(url, { method, headers: reqHeaders, timeout: 15000 }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(out); } catch (_) {}
        resolve({ status: res.statusCode, body: parsed, raw: out });
      });
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

async function main() {
  const fxDir = path.join(TMP_ROOT, 'fixtures');
  const parserOpts = buildFixtures(fxDir);

  // ── Part 1: 4-tool parsers ──
  const codexItems = parseCodexSessions(parserOpts);
  assert.strictEqual(codexItems.length, 2);
  const cPlain = codexItems.find(i => i.sourceSessionId === 'codex-sess-1');
  const cZst = codexItems.find(i => i.sourceSessionId === 'codex-sess-zst');
  assert.ok(cPlain && cPlain.workspacePath === 'D:\\project\\ai-vault');
  assert.ok(cPlain.rawContent.includes('Codex 记忆摘要'));
  assert.ok(cZst && cZst.workspacePath === 'D:\\project\\city-lord' && cZst.rawContent.includes('UUID_RE'));

  const traeItems = parseTraeSessions(parserOpts);
  assert.strictEqual(traeItems.length, 1);
  assert.strictEqual(traeItems[0].folderName, '同途');
  assert.ok(traeItems[0].rawContent.includes('连续连字符'));

  const hermesItems = parseHermesSessions(parserOpts);
  assert.strictEqual(hermesItems.length, 2);
  const hTrader = hermesItems.find(i => i.profileName === 'trader');
  assert.ok(hTrader && hTrader.rawContent.includes('[tool:read_file]') && hTrader.rawContent.includes('QMT'));

  const agItems = parseAntigravitySessions(parserOpts);
  assert.strictEqual(agItems.length, 1);
  assert.strictEqual(agItems[0].workspacePath, 'd:\\project\\ai-vault');
  assert.ok(agItems[0].rawContent.includes('Antigravity Brain Artifacts'));
  assert.ok(agItems[0].rawContent.includes('纯 JS Protobuf Wire Reader'));
  assert.ok(!agItems[0].rawContent.includes('c40c83fe-7a57-4b5c-8127-90b465f92056'));

  // ── Part 2: Lock, Log Rotation, and Bridge Daemon Cycle ──
  const lockFile = path.join(TMP_ROOT, 'bridge.lock');
  assert.strictEqual(acquireLock(lockFile), true);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }), 'utf8');
  assert.strictEqual(acquireLock(lockFile), true, 'stale dead PID lock should be reclaimed');
  releaseLock(lockFile);
  assert.strictEqual(fs.existsSync(lockFile), false);

  const logFile = path.join(TMP_ROOT, 'logs', 'bridge.log');
  const logger = new RotatingLogger(logFile, { maxBytes: 120, maxFiles: 2, silentConsole: true });
  for (let i = 0; i < 8; i++) logger.info(`log line ${i} payload padding for rotation check`);
  assert.ok(fs.existsSync(logFile));
  assert.ok(fs.existsSync(`${logFile}.1`), 'log rotation .1 should exist');

  // ── Part 3: Boot server.js & test /api/sync/bridge/ingest, 410 Gone, and MCP ──
  process.env.AI_VAULT_DB = TMP_DB;
  const store = require('../store');
  const db = store.getDb();
  // Seed projects needed for routing test
  db.prepare(`INSERT OR IGNORE INTO projects (id, name, description, color, brain_enabled, continuous_archive, model_preference, settings_json, location_json, merged_into, created_at)
    VALUES ('personal-vault', '个人 AI Vault', '个人默认知识库', '#55b8ff', 1, 1, '默认', '{}', NULL, NULL, '2026-08-01T00:00:00.000Z')`).run();
  db.prepare(`INSERT OR IGNORE INTO projects (id, name, description, color, brain_enabled, continuous_archive, model_preference, settings_json, location_json, merged_into, created_at)
    VALUES ('workspace-3a79b2006565', 'city-lord', 'City Lord', '#55b8ff', 1, 1, '默认', '{}', NULL, NULL, '2026-08-01T00:00:00.000Z')`).run();
  db.prepare(`INSERT OR IGNORE INTO projects (id, name, description, color, brain_enabled, continuous_archive, model_preference, settings_json, location_json, merged_into, created_at)
    VALUES ('project-1785849495736', 'ai-trader', 'AI Trading Desk', '#55b8ff', 1, 1, '默认', '{}', NULL, NULL, '2026-08-01T00:00:00.000Z')`).run();
  db.prepare(`INSERT OR IGNORE INTO projects (id, name, description, color, brain_enabled, continuous_archive, model_preference, settings_json, location_json, merged_into, created_at)
    VALUES ('project-1787154631852', 'tongtu', 'Tongtu', '#55b8ff', 1, 1, '默认', '{}', NULL, NULL, '2026-08-01T00:00:00.000Z')`).run();

  const writeToken = store.createToken('stage3-bridge-test', 'write').plaintext;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, AI_VAULT_DB: TMP_DB, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverErr = '';
  server.stderr.on('data', d => { serverErr += String(d); });
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('server start timeout: ' + serverErr)), 30000);
    server.stdout.on('data', d => {
      if (String(d).includes('running at')) { clearTimeout(to); resolve(); }
    });
  });

  try {
    const baseUrl = `http://127.0.0.1:${PORT}`;
    const stateFile = path.join(TMP_ROOT, 'state.json');
    const bridgeConfig = {
      targetServer: baseUrl,
      bridgeToken: writeToken,
      stateFile,
      logFile,
      batchSize: 10,
      maxBatchBytes: 1024 * 1024,
      batchDelayMs: 0,
      timeoutMs: 15000,
      sources: ['codex', 'trae', 'hermes', 'antigravity'],
      dryRun: false,
      force: false
    };

    // First bridge cycle pushes 4 substantive items (hermes-main-1 '你好' is filtered locally as low value)
    const cycle1 = await runCycle(bridgeConfig, { logger, parserOptions: parserOpts });
    assert.strictEqual(cycle1.scannedTotal, 6);
    assert.strictEqual(cycle1.queued, 5, JSON.stringify(cycle1)); // 2 codex + 1 trae + 1 hermes + 1 antigravity (hermes-main-1 filtered)
    assert.strictEqual(cycle1.pushResult.created, 5, JSON.stringify(cycle1.pushResult));
    assert.strictEqual(cycle1.pushResult.byTier.tier1, 5, JSON.stringify(cycle1.pushResult));
    assert.strictEqual(cycle1.pushResult.byProject['ai-vault'], 2); // codex-sess-1 + ag-conv-1
    assert.strictEqual(cycle1.pushResult.byProject['workspace-3a79b2006565'], 1); // codex-sess-zst
    assert.strictEqual(cycle1.pushResult.byProject['project-1787154631852'], 1); // trae tongtu
    assert.strictEqual(cycle1.pushResult.byProject['project-1785849495736'], 1); // hermes trader profile

    // Second cycle with unchanged fixtures should skip all via cursor
    const cycle2 = await runCycle(bridgeConfig, { logger, parserOptions: parserOpts });
    assert.strictEqual(cycle2.queued, 0);
    assert.strictEqual(cycle2.pushResult, null);
    const loadedState = loadState(stateFile);
    assert.strictEqual(Object.keys(loadedState.cursors).length, 6);

    // Direct ingest test: Tier 3 fallback & session in-place update
    const fallbackRes = await httpJson('POST', `${baseUrl}/api/sync/bridge/ingest`, {
      items: [{
        sourceTool: 'codex',
        sourceSessionId: 'fallback-sess-1',
        title: '未知主题随笔',
        rawContent: '这是一段不包含任何已知项目特征关键词的技术随记，主要探讨通用正则表达式优化思路与内存占用控制细节，长度满足过滤阈值。'.repeat(3),
        rawMessageCount: 4
      }]
    }, { 'x-vault-token': writeToken });
    assert.strictEqual(fallbackRes.status, 200);
    assert.strictEqual(fallbackRes.body.created, 1);
    assert.strictEqual(fallbackRes.body.byProject['personal-vault'], 1);
    assert.strictEqual(fallbackRes.body.byTier.tier3, 1);

    // In-place session update on same sourceSessionId
    const updateRes = await httpJson('POST', `${baseUrl}/api/sync/bridge/ingest`, {
      items: [{
        sourceTool: 'codex',
        sourceSessionId: 'fallback-sess-1',
        title: '未知主题随笔',
        rawContent: '这是一段不包含任何已知项目特征关键词的技术随记，主要探讨通用正则表达式优化思路与内存占用控制细节，长度满足过滤阈值。'.repeat(3) + '\n\n### User\n追加新的性能测试结果。',
        rawMessageCount: 5
      }]
    }, { 'x-vault-token': writeToken });
    assert.strictEqual(updateRes.status, 200);
    assert.strictEqual(updateRes.body.updated, 1, 'fallback=' + JSON.stringify(fallbackRes.body) + ' update=' + JSON.stringify(updateRes.body));
    assert.strictEqual(updateRes.body.results[0].noteId, fallbackRes.body.results[0].noteId);

    // Check bridge status endpoint
    const statusRes = await httpJson('GET', `${baseUrl}/api/sync/bridge/status`, null, { 'x-vault-token': writeToken });
    assert.strictEqual(statusRes.status, 200);
    assert.strictEqual(statusRes.body.ok, true);
    assert.ok(statusRes.body.bySource.codex && statusRes.body.bySource.codex.count >= 3);
    assert.ok(Array.isArray(statusRes.body.recentBatches) && statusRes.body.recentBatches.length >= 2);

    // Verify archive proposal retirement (410 Gone on writes, 200 retired:true on GET, table preserved)
    const postProp = await httpJson('POST', `${baseUrl}/api/archive/proposals`, { title: 'test', summary: 'test' }, { 'x-vault-token': writeToken });
    assert.strictEqual(postProp.status, 410);
    const acceptProp = await httpJson('POST', `${baseUrl}/api/archive/proposals/prop-1/accept`, {}, { 'x-vault-token': writeToken });
    assert.strictEqual(acceptProp.status, 410);
    const confirmOnboarding = await httpJson('POST', `${baseUrl}/api/onboarding/proposals/confirm`, { projectId: 'personal-vault' }, { 'x-vault-token': writeToken });
    assert.strictEqual(confirmOnboarding.status, 410);

    const getProps = await httpJson('GET', `${baseUrl}/api/archive/proposals`, null, { 'x-vault-token': writeToken });
    assert.strictEqual(getProps.status, 200);
    assert.strictEqual(getProps.body.retired, true);
    assert.deepStrictEqual(getProps.body.proposals, []);

    const getSummary = await httpJson('GET', `${baseUrl}/api/archive/proposals/summary`, null, { 'x-vault-token': writeToken });
    assert.strictEqual(getSummary.status, 200);
    assert.strictEqual(getSummary.body.retired, true);

    const distillSop = await httpJson('POST', `${baseUrl}/api/notes/distill-sop`, {
      projectId: 'ai-vault',
      title: 'SOP：Stage 3 直连归档验收',
      summary: '步骤一：扫描本地会话。\n步骤二：增量推送至 /api/sync/bridge/ingest。'
    }, { 'x-vault-token': writeToken });
    assert.strictEqual(distillSop.status, 201);
    assert.strictEqual(distillSop.body.success, true);
    assert.ok(distillSop.body.note && distillSop.body.note.kind === 'SOP');

    // Check archive_queue table still exists (not dropped)
    const tableExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='archive_queue'").get();
    assert.ok(tableExists && tableExists.name === 'archive_queue');

    // ── Part 4: MCP contract verification ──
    const mcp = spawn(process.execPath, ['mcp-server.js'], {
      cwd: ROOT,
      env: { ...process.env, AI_VAULT_SERVER: baseUrl, AI_VAULT_TOKEN: writeToken },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const pending = new Map();
    let buf = '';
    mcp.stdout.on('data', d => {
      buf += d;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && pending.has(msg.id)) {
            pending.get(msg.id)(msg);
            pending.delete(msg.id);
          }
        } catch (_) {}
      }
    });
    let nextId = 1;
    const rpc = (method, params) => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, resolve);
        setTimeout(() => reject(new Error(`MCP RPC timeout: ${method}`)), 15000);
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    };

    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'stage3-test', version: '1.0' } });
    const toolsRes = await rpc('tools/list', {});
    const toolNames = (toolsRes.result?.tools || []).map(t => t.name);
    assert.strictEqual(toolNames.includes('propose_archive'), false, 'propose_archive must be removed');
    assert.strictEqual(toolNames.includes('get_archive_queue'), true, 'get_archive_queue must remain for /api/notes/issues');

    const queueRes = await rpc('tools/call', { name: 'get_archive_queue', arguments: { project_id: 'personal-vault' } });
    const queueText = queueRes.result?.content?.[0]?.text || '';
    assert.ok(!queueText.includes('/api/archive/proposals'), 'get_archive_queue should only inspect note quality issues');

    mcp.kill();

    console.log('[REAL_ALGO_CALL] test-stage3-bridge-and-retirement PASSED:', JSON.stringify({
      parsersTested: 4,
      cycle1Created: cycle1.pushResult.created,
      cycle2Queued: cycle2.queued,
      proposalPostStatus: postProp.status,
      mcpToolsCount: toolNames.length,
      proposeArchivePresent: toolNames.includes('propose_archive')
    }));
  } finally {
    server.kill();
    await new Promise(r => setTimeout(r, 400));
    try { store.closeDb && store.closeDb(); } catch (_) {}
    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch(err => {
  console.error('STAGE3 TEST FAILED:', err);
  process.exit(1);
});
