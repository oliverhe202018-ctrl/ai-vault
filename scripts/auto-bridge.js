#!/usr/bin/env node
/**
 * [P3-auto-bridge] 自动桥接：扫描 Codex / Trae / Hermes 本地存储，
 * 解析会话数据并写入 session-inbox/{source}/，供现有同步管道入库。
 *
 * 用法：
 *   node scripts/auto-bridge.js [--dry-run] [--source codex|trae|hermes]
 *   或在 server.js 中通过 POST /api/sync/auto-bridge 触发
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const VAULT_DIR = path.resolve(__dirname, '..');
const INBOX_DIR = path.join(VAULT_DIR, 'session-inbox');

// [debug] 受 AI_VAULT_DEBUG 控制
const DEBUG = process.env.AI_VAULT_DEBUG === '1' || process.env.DEBUG === '1';
const log = (...args) => DEBUG && console.log('[bridge]', ...args);

// ─── 工具路径配置 ───────────────────────────────────────────────────────────

const SOURCES = {
  codex: {
    label: 'Codex CLI',
    sessionsDir: path.join(HOME, '.codex', 'sessions'),
    memoriesDir: path.join(HOME, '.codex', 'memories'),
    extensions: ['.jsonl', '.md'],
  },
  trae: {
    label: 'Trae CN / TRAE SOLO CN',
    memoryDir: path.join(HOME, '.trae-cn', 'memory'),
    soloDbPath: path.join(APPDATA, 'TRAE SOLO CN', 'ModularData', 'ai-agent', 'database.db'),
    extensions: ['.jsonl', '.md'],
  },
  hermes: {
    label: 'Hermes Desktop',
    sessionsDir: path.join(LOCALAPPDATA, 'hermes', 'sessions'),
    dumpPattern: /^request_dump_.*\.json$/,
    extensions: ['.json'],
  },
};

// ─── 工具函数 ────────────────────────────────────────────────────────────────

function contentHash(value) {
  return crypto.createHash('sha1').update(String(value || ''), 'utf8').digest('hex').slice(0, 12);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function safeRead(filePath, maxBytes = 500000) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8').replace(/\0/g, '');
  } catch { return null; }
}

// ─── Codex CLI 解析 ─────────────────────────────────────────────────────────

function parseCodexSession(filePath) {
  const content = safeRead(filePath, 2000000);
  if (!content) return null;

  const lines = content.split(/\r?\n/).filter(Boolean);
  const events = [];
  let sessionId = '';
  let timestamp = '';
  let cwd = '';
  let model = '';

  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      const type = event.type;
      const payload = event.payload || {};

      if (type === 'session_meta') {
        sessionId = payload.session_id || '';
        timestamp = payload.timestamp || '';
        cwd = payload.cwd || '';
        model = payload.model || '';
      } else if (type === 'event_msg') {
        const msgType = payload.message_type || payload.type || '';
        if (msgType === 'user_message' || msgType === 'human') {
          events.push({ role: 'user', content: payload.content || payload.message || '', ts: payload.timestamp || '' });
        } else if (msgType === 'agent_message' || msgType === 'assistant') {
          events.push({ role: 'assistant', content: payload.content || payload.message || '', ts: payload.timestamp || '' });
        }
      } else if (type === 'response_item') {
        const item = payload.item || payload;
        if (item.type === 'message' && item.role) {
          events.push({ role: item.role, content: typeof item.content === 'string' ? item.content : JSON.stringify(item.content), ts: '' });
        }
      }
    } catch { /* skip malformed lines */ }
  }

  if (!events.length) return null;

  // 构建 Markdown 输出
  const sessionName = path.basename(filePath, '.jsonl');
  const lines_out = [`# Codex 会话：${sessionName}`, ''];
  if (sessionId) lines_out.push(`- Session ID: \`${sessionId}\``);
  if (timestamp) lines_out.push(`- 时间: ${timestamp}`);
  if (cwd) lines_out.push(`- 工作目录: \`${cwd}\``);
  if (model) lines_out.push(`- 模型: ${model}`);
  lines_out.push('', '---', '');

  for (const ev of events) {
    const roleLabel = ev.role === 'user' ? ' 用户' : ev.role === 'assistant' ? '🤖 助手' : ev.role;
    lines_out.push(`### ${roleLabel}`);
    lines_out.push(ev.content);
    lines_out.push('');
  }

  return {
    title: sessionName,
    source: 'codex',
    content: lines_out.join('\n').slice(0, 120000),
    hash: contentHash(lines_out.join('\n')),
    meta: { sessionId, timestamp, cwd, model, eventCount: events.length },
  };
}

function parseCodexMemory(filePath) {
  const content = safeRead(filePath);
  if (!content) return null;

  // rollout summary 格式：thread_id + updated_at + markdown body
  const headerMatch = content.match(/^thread_id:\s*(.+)$/m);
  const threadId = headerMatch ? headerMatch[1].trim() : '';
  const updatedMatch = content.match(/^updated_at:\s*(.+)$/m);
  const updatedAt = updatedMatch ? updatedMatch[1].trim() : '';

  const body = content.replace(/^thread_id:.*\n?/m, '').replace(/^updated_at:.*\n?/m, '').replace(/^rollout_path:.*\n?/m, '').replace(/^cwd:.*\n?/m, '').trim();
  if (!body) return null;

  const title = path.basename(filePath, '.md');
  return {
    title: `Codex 记忆：${title}`,
    source: 'codex',
    content: `# Codex 记忆摘要：${title}\n\n${threadId ? `- Thread: \`${threadId}\`\n` : ''}${updatedAt ? `- 更新: ${updatedAt}\n` : ''}\n---\n\n${body}`.slice(0, 120000),
    hash: contentHash(content),
    meta: { threadId, updatedAt, type: 'rollout_summary' },
  };
}

function scanCodex() {
  const results = [];
  const src = SOURCES.codex;

  // 1. 扫描 sessions/
  if (fs.existsSync(src.sessionsDir)) {
    log('scanning codex sessions:', src.sessionsDir);
    const sessionFiles = walkDir(src.sessionsDir, ['.jsonl'], 50);
    for (const f of sessionFiles) {
      const parsed = parseCodexSession(f);
      if (parsed) results.push(parsed);
    }
    log(`codex sessions: ${sessionFiles.length} files, ${results.length} parsed`);
  }

  // 2. 扫描 memories/rollout_summaries/
  const rolloutDir = src.memoriesDir ? path.join(src.memoriesDir, 'rollout_summaries') : '';
  if (rolloutDir && fs.existsSync(rolloutDir)) {
    log('scanning codex rollout_summaries:', rolloutDir);
    const memFiles = walkDir(rolloutDir, ['.md'], 50);
    for (const f of memFiles) {
      const parsed = parseCodexMemory(f);
      if (parsed) results.push(parsed);
    }
    log(`codex memories: ${memFiles.length} files`);
  }

  return results;
}

// ─── Trae CN / TRAE SOLO CN 解析 ───────────────────────────────────────────

function parseTraeSessionMemory(filePath) {
  const content = safeRead(filePath);
  if (!content) return null;

  const lines = content.split(/\r?\n/).filter(Boolean);
  const entries = [];
  for (const line of lines) {
    try { entries.push(JSON.parse(line)); } catch { /* skip */ }
  }
  if (!entries.length) return null;

  // 从路径推断项目名和日期
  const rel = path.relative(SOURCES.trae.memoryDir, filePath).replace(/\\/g, '/');
  const parts = rel.split('/');
  const projectDir = parts[0] || 'unknown';
  const dateDir = parts[1] || '';
  const fileName = path.basename(filePath, '.jsonl');

  // 聚合为结构化 Markdown
  const lines_out = [`# Trae 会话：${fileName}`, ''];
  if (projectDir) lines_out.push(`- 项目: \`${projectDir}\``);
  if (dateDir) lines_out.push(`- 日期: ${dateDir}`);
  lines_out.push('');

  for (const entry of entries) {
    if (entry.intent) lines_out.push(`### 意图`);
    if (entry.intent) lines_out.push(entry.intent);
    if (entry.actions?.length) {
      lines_out.push(`### 动作`);
      for (const a of entry.actions) lines_out.push(`- ${a}`);
    }
    if (entry.outcome) {
      lines_out.push(`### 结果`);
      lines_out.push(entry.outcome);
    }
    if (entry.learned?.length) {
      lines_out.push(`### 经验`);
      for (const l of entry.learned) lines_out.push(`- ${l}`);
    }
    if (entry.message_summary_time) lines_out.push(`\n> 时间: ${entry.message_summary_time}`);
    lines_out.push('');
  }

  return {
    title: `Trae · ${projectDir} · ${fileName}`,
    source: 'trae',
    content: lines_out.join('\n').slice(0, 120000),
    hash: contentHash(lines_out.join('\n')),
    meta: { projectDir, dateDir, entryCount: entries.length },
  };
}

function parseTraeTopics(filePath) {
  const content = safeRead(filePath);
  if (!content) return null;

  // topics.md 格式：[session_id: xxx | topic_summary_time: yyy] 摘要文本
  const sessions = [];
  const blocks = content.split(/\n(?=\[session_id:)/);
  for (const block of blocks) {
    const headerMatch = block.match(/^\[session_id:\s*([^\]|]+)\s*\|\s*topic_summary_time:\s*([^\]]+)\]/);
    if (!headerMatch) continue;
    const sessionId = headerMatch[1].trim();
    const summaryTime = headerMatch[2].trim();
    const body = block.replace(/^\[session_id:[^\]]+\]\s*/m, '').trim();
    if (body) sessions.push({ sessionId, summaryTime, body });
  }

  if (!sessions.length) return null;

  const rel = path.relative(SOURCES.trae.memoryDir, filePath).replace(/\\/g, '/');
  const projectDir = rel.split('/')[0] || 'unknown';
  const lines_out = [`# Trae 主题摘要：${projectDir}`, ''];

  for (const s of sessions) {
    lines_out.push(`### Session \`${s.sessionId}\` (${s.summaryTime})`);
    lines_out.push(s.body);
    lines_out.push('');
  }

  return {
    title: `Trae 主题 · ${projectDir}`,
    source: 'trae',
    content: lines_out.join('\n').slice(0, 120000),
    hash: contentHash(lines_out.join('\n')),
    meta: { projectDir, sessionCount: sessions.length, type: 'topics' },
  };
}

function scanTrae() {
  const results = [];
  const src = SOURCES.trae;

  if (!fs.existsSync(src.memoryDir)) {
    log('trae memory dir not found:', src.memoryDir);
    return results;
  }

  log('scanning trae memory:', src.memoryDir);

  // 项目目录在 memory/projects/ 下
  const projectsRoot = path.join(src.memoryDir, 'projects');
  if (!fs.existsSync(projectsRoot)) {
    log('trae projects dir not found:', projectsRoot);
    return results;
  }

  // 遍历 projects 子目录
  const projectDirs = safeReaddir(projectsRoot).filter(e => e.isDirectory() && !e.name.startsWith('.'));
  for (const proj of projectDirs) {
    const projDir = path.join(projectsRoot, proj.name);
    const dateDirs = safeReaddir(projDir).filter(e => e.isDirectory() && /^\d{8}$/.test(e.name));

    for (const date of dateDirs) {
      const dateDir = path.join(projDir, date.name);
      const files = safeReaddir(dateDir);

      // session_memory_*.jsonl
      for (const f of files.filter(e => e.isFile() && e.name.startsWith('session_memory_') && e.name.endsWith('.jsonl'))) {
        const parsed = parseTraeSessionMemory(path.join(dateDir, f.name));
        if (parsed) results.push(parsed);
      }

      // topics.md
      const topicsFile = files.find(e => e.isFile() && e.name === 'topics.md');
      if (topicsFile) {
        const parsed = parseTraeTopics(path.join(dateDir, topicsFile.name));
        if (parsed) results.push(parsed);
      }
    }

    // project_memory.md
    const pmFile = path.join(projDir, 'project_memory.md');
    if (fs.existsSync(pmFile)) {
      const content = safeRead(pmFile);
      if (content) {
        results.push({
          title: `Trae 项目记忆 · ${proj.name}`,
          source: 'trae',
          content: `# Trae 项目记忆：${proj.name}\n\n> 来源: ${pmFile}\n\n${content}`.slice(0, 120000),
          hash: contentHash(content),
          meta: { projectDir: proj.name, type: 'project_memory' },
        });
      }
    }
  }

  log(`trae total: ${results.length} parsed`);
  return results;
}

// ─── Hermes Desktop 解析 ────────────────────────────────────────────────────

function parseHermesDump(filePath) {
  const content = safeRead(filePath, 2000000);
  if (!content) return null;

  let dump;
  try { dump = JSON.parse(content); } catch { return null; }

  const messages = dump.request?.body?.messages || dump.messages || [];
  if (!messages.length) return null;

  const sessionId = dump.session_id || dump.request?.body?.session_id || path.basename(filePath, '.json').replace(/^request_dump_/, '').split('_').slice(0, 3).join('_');
  const timestamp = dump.timestamp || '';
  const model = dump.request?.body?.model || '';
  const reason = dump.reason || '';

  const lines_out = [`# Hermes 会话：${sessionId}`, ''];
  if (timestamp) lines_out.push(`- 时间: ${timestamp}`);
  if (model) lines_out.push(`- 模型: ${model}`);
  if (reason) lines_out.push(`- 结束原因: ${reason}`);
  lines_out.push('', '---', '');

  for (const msg of messages) {
    const role = msg.role || 'unknown';
    const roleLabel = role === 'system' ? '⚙️ 系统' : role === 'user' ? '👤 用户' : role === 'assistant' ? '🤖 助手' : role === 'tool' ? ' 工具' : role;
    let text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content, null, 2);

    // 截断过长的工具结果
    if (role === 'tool' && text.length > 3000) text = text.slice(0, 3000) + '\n\n... (truncated)';

    lines_out.push(`### ${roleLabel}`);
    lines_out.push(text);
    lines_out.push('');
  }

  return {
    title: `Hermes · ${sessionId}`,
    source: 'hermes',
    content: lines_out.join('\n').slice(0, 120000),
    hash: contentHash(lines_out.join('\n')),
    meta: { sessionId, timestamp, model, reason, messageCount: messages.length },
  };
}

function scanHermes() {
  const results = [];
  const src = SOURCES.hermes;

  if (!fs.existsSync(src.sessionsDir)) {
    log('hermes sessions dir not found:', src.sessionsDir);
    return results;
  }

  log('scanning hermes sessions:', src.sessionsDir);
  const files = safeReaddir(src.sessionsDir).filter(e => e.isFile() && src.dumpPattern.test(e.name));
  log(`hermes dump files: ${files.length}`);

  for (const f of files) {
    const parsed = parseHermesDump(path.join(src.sessionsDir, f.name));
    if (parsed) results.push(parsed);
  }

  log(`hermes total: ${results.length} parsed`);
  return results;
}

// ─── 写入 session-inbox ─────────────────────────────────────────────────────

function writeInbox(results, options = {}) {
  const written = [];
  const skipped = [];

  for (const r of results) {
    const inboxSourceDir = path.join(INBOX_DIR, r.source);
    ensureDir(inboxSourceDir);

    // 文件名：{source}_{title_hash}.md
    const safeTitle = r.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const fileName = `${r.source}_${contentHash(r.title + r.hash)}__${safeTitle}.md`;
    const filePath = path.join(inboxSourceDir, fileName);

    // 去重：文件已存在且 hash 一致则跳过
    if (fs.existsSync(filePath)) {
      const existing = safeRead(filePath);
      if (existing && contentHash(existing) === r.hash) {
        skipped.push(fileName);
        continue;
      }
    }

    // 写入带 frontmatter 的 Markdown
    const frontmatter = [
      '---',
      `source: ${r.source}`,
      `title: "${r.title.replace(/"/g, '\\"')}"`,
      `hash: ${r.hash}`,
      `bridged_at: ${new Date().toISOString()}`,
      `meta: ${JSON.stringify(r.meta)}`,
      '---',
      '',
    ].join('\n');

    fs.writeFileSync(filePath, frontmatter + r.content, 'utf8');
    written.push({ fileName, source: r.source, title: r.title });
    log(`wrote: ${r.source}/${fileName}`);
  }

  return { written, skipped };
}

// ─── 目录遍历工具 ────────────────────────────────────────────────────────────

function safeReaddir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function walkDir(dir, extensions, maxFiles = 100, output = []) {
  if (output.length >= maxFiles) return output;
  const entries = safeReaddir(dir);
  for (const entry of entries) {
    if (output.length >= maxFiles) break;
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDir(fullPath, extensions, maxFiles, output);
    } else if (entry.isFile() && extensions.includes(path.extname(entry.name).toLowerCase())) {
      output.push(fullPath);
    }
  }
  return output;
}

// ─── 主入口 ──────────────────────────────────────────────────────────────────

async function runAutoBridge(options = {}) {
  const { dryRun = false, sourceFilter = null } = options;
  const startTime = Date.now();
  const report = { sources: {}, totalParsed: 0, totalWritten: 0, totalSkipped: 0, durationMs: 0 };

  const sourcesToRun = sourceFilter
    ? [sourceFilter].filter(s => SOURCES[s])
    : Object.keys(SOURCES);

  for (const sourceKey of sourcesToRun) {
    const src = SOURCES[sourceKey];
    let parsed = [];

    try {
      switch (sourceKey) {
        case 'codex': parsed = scanCodex(); break;
        case 'trae': parsed = scanTrae(); break;
        case 'hermes': parsed = scanHermes(); break;
      }
    } catch (e) {
      console.error(`[bridge] ${sourceKey} scan failed:`, e.message);
    }

    report.sources[sourceKey] = { label: src.label, parsed: parsed.length, written: 0, skipped: 0 };
    report.totalParsed += parsed.length;

    if (!dryRun && parsed.length) {
      const { written, skipped } = writeInbox(parsed);
      report.sources[sourceKey].written = written.length;
      report.sources[sourceKey].skipped = skipped.length;
      report.totalWritten += written.length;
      report.totalSkipped += skipped.length;
    }
  }

  report.durationMs = Date.now() - startTime;
  return report;
}

// CLI 入口
if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const sourceArg = args.find(a => a.startsWith('--source='));
  const sourceFilter = sourceArg ? sourceArg.split('=')[1] : null;

  console.log(`[bridge] auto-bridge ${dryRun ? '(dry-run)' : ''} ${sourceFilter ? `source=${sourceFilter}` : 'all sources'}`);

  runAutoBridge({ dryRun, sourceFilter }).then(report => {
    console.log(JSON.stringify(report, null, 2));
  }).catch(e => {
    console.error('[bridge] fatal:', e.message);
    process.exit(1);
  });
}

module.exports = { runAutoBridge, SOURCES };
