'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

let Database = null;
try {
  Database = require('better-sqlite3');
} catch (_) {
  Database = null;
}

const MAX_RAW_CONTENT_CHARS = 90000;
const MAX_CODEX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ANTIGRAVITY_STEPS = 400;
const MAX_HERMES_MESSAGES_PER_SESSION = 300;

function sha1Short(text, len = 16) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, len);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function stripWinPrefix(p) {
  return String(p || '').replace(/^\\\\\?\\/, '').trim();
}

function decodeFileUri(uri) {
  const s = String(uri || '').trim();
  if (!s) return '';
  if (!/^file:\/\//i.test(s)) return stripWinPrefix(s);
  let cleaned = s.replace(/^file:\/\/\/?/i, '');
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch (_) {}
  if (/^[a-zA-Z]:/.test(cleaned)) {
    return cleaned.replace(/\//g, path.sep);
  }
  return cleaned;
}

function extractFolderName(p) {
  const clean = stripWinPrefix(p).replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function truncateMiddle(text, maxChars = MAX_RAW_CONTENT_CHARS) {
  const s = String(text || '').replace(/\0/g, '').trim();
  if (s.length <= maxChars) return s;
  const headLen = Math.floor(maxChars * 0.45);
  const tailLen = maxChars - headLen - 64;
  return `${s.slice(0, headLen)}\n\n...[truncated ${s.length - headLen - tailLen} chars]...\n\n${s.slice(-tailLen)}`;
}

function toIsoTimestamp(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return null;
    const ms = val < 1e12 ? val * 1000 : val;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const str = String(val).trim();
  if (/^\d+(\.\d+)?$/.test(str)) {
    return toIsoTimestamp(Number(str));
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function openReadonlyDb(dbPath) {
  if (!Database || !dbPath || !fs.existsSync(dbPath)) return null;
  try {
    const stat = fs.statSync(dbPath);
    if (!stat.isFile() || stat.size === 0) return null;
    return new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch (_) {
    return null;
  }
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch (_) {
    return null;
  }
}

function walkFiles(dir, predicate, maxDepth = 4, depth = 0, out = []) {
  if (!dir || depth > maxDepth || !fs.existsSync(dir)) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, predicate, maxDepth, depth + 1, out);
    } else if (ent.isFile() && (!predicate || predicate(full, ent.name))) {
      out.push(full);
    }
  }
  return out;
}

// ─── 1. Codex Parser ────────────────────────────────────────────────────────

function extractCodexRolloutMessages(filePath) {
  const stat = safeStat(filePath);
  if (!stat || !stat.isFile() || stat.size === 0 || stat.size > MAX_CODEX_FILE_BYTES) {
    return null;
  }

  let raw = '';
  try {
    if (filePath.endsWith('.zst')) {
      if (typeof zlib.zstdDecompressSync !== 'function') return null;
      const compressed = fs.readFileSync(filePath);
      raw = zlib.zstdDecompressSync(compressed).toString('utf8');
    } else {
      raw = fs.readFileSync(filePath, 'utf8');
    }
  } catch (_) {
    return null;
  }

  const lines = raw.split(/\r?\n/);
  const turns = [];
  let metaCwd = '';
  let metaId = '';
  let metaGitUrl = '';
  let firstUserMsg = '';

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_) {
      continue;
    }

    if (obj.type === 'session_meta' && obj.payload) {
      if (!metaId && obj.payload.id) metaId = String(obj.payload.id);
      if (!metaCwd && obj.payload.cwd) metaCwd = stripWinPrefix(obj.payload.cwd);
      if (!metaGitUrl && obj.payload.git && obj.payload.git.origin_url) metaGitUrl = String(obj.payload.git.origin_url);
      continue;
    }

    if (obj.type === 'response_item' && obj.payload && obj.payload.type === 'message') {
      const role = obj.payload.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const parts = Array.isArray(obj.payload.content) ? obj.payload.content : [];
      const texts = [];
      for (const p of parts) {
        if (!p || typeof p !== 'object') continue;
        if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') {
          if (typeof p.text === 'string' && p.text.trim()) {
            texts.push(p.text.trim());
          }
        }
      }
      const body = texts.join('\n').trim();
      if (!body) continue;
      if (role === 'user' && /^<environment_context>[\s\S]*<\/environment_context>$/.test(body)) continue;
      if (role === 'user' && body.startsWith('# AGENTS.md instructions for ') && body.length > 1500 && turns.length === 0) {
        const endIdx = body.indexOf('</INSTRUCTIONS>');
        if (endIdx !== -1) {
          const tail = body.slice(endIdx + '</INSTRUCTIONS>'.length).trim();
          if (!tail) continue;
          if (!firstUserMsg) firstUserMsg = tail;
          turns.push({ role, text: tail });
          continue;
        }
        continue;
      }
      if (role === 'user' && !firstUserMsg) firstUserMsg = body;
      turns.push({ role, text: body });
    } else if (obj.type === 'event_msg' && obj.payload && obj.payload.type === 'user_message' && typeof obj.payload.message === 'string') {
      const msg = obj.payload.message.trim();
      if (msg && !firstUserMsg) firstUserMsg = msg;
    }
  }

  if (!turns.length && !firstUserMsg) return null;

  const formatted = turns.map(t => `### ${t.role === 'user' ? 'User' : 'Assistant'}\n${t.text.slice(0, 6000)}`).join('\n\n');
  return {
    metaId,
    metaCwd,
    metaGitUrl,
    firstUserMsg,
    messageCount: turns.length,
    text: truncateMiddle(formatted || firstUserMsg),
    mtimeMs: Math.round(stat.mtimeMs),
    size: stat.size
  };
}

function parseCodexRolloutSummaries(memoriesDir) {
  const byThreadId = new Map();
  const sumDir = path.join(memoriesDir || '', 'rollout_summaries');
  if (!sumDir || !fs.existsSync(sumDir)) return byThreadId;
  let files = [];
  try {
    files = fs.readdirSync(sumDir).filter(f => f.endsWith('.md'));
  } catch (_) {
    return byThreadId;
  }
  for (const f of files) {
    const full = path.join(sumDir, f);
    const stat = safeStat(full);
    if (!stat || stat.size === 0 || stat.size > 512 * 1024) continue;
    try {
      const text = fs.readFileSync(full, 'utf8');
      const threadMatch = text.match(/^thread_id:\s*(\S+)/m);
      if (!threadMatch) continue;
      const cwdMatch = text.match(/^cwd:\s*(.+)$/m);
      const updatedMatch = text.match(/^updated_at:\s*(.+)$/m);
      byThreadId.set(threadMatch[1].trim(), {
        file: full,
        cwd: cwdMatch ? stripWinPrefix(cwdMatch[1]) : '',
        updatedAt: updatedMatch ? updatedMatch[1].trim() : '',
        text: text.trim(),
        mtimeMs: Math.round(stat.mtimeMs)
      });
    } catch (_) {}
  }
  return byThreadId;
}

function parseCodexSessions(options = {}) {
  const home = options.homeDir || process.env.USERPROFILE || process.env.HOME || '';
  const codexDir = options.codexDir || path.join(home, '.codex');
  if (!codexDir || !fs.existsSync(codexDir)) return [];

  const summariesByThread = parseCodexRolloutSummaries(path.join(codexDir, 'memories'));
  const items = [];
  const seenSessionIds = new Set();
  const seenPaths = new Set();

  const dbPath = path.join(codexDir, 'state_5.sqlite');
  const db = openReadonlyDb(dbPath);
  if (db) {
    try {
      const rows = db.prepare(`
        SELECT id, title, cwd, rollout_path, created_at, updated_at, archived,
               git_origin_url, git_branch, first_user_message, model, project_id
        FROM threads
        ORDER BY updated_at DESC
      `).all();

      for (const row of rows) {
        const sid = String(row.id || '').trim();
        if (!sid) continue;
        seenSessionIds.add(sid);

        const rolloutPath = stripWinPrefix(row.rollout_path);
        if (rolloutPath) seenPaths.add(path.normalize(rolloutPath).toLowerCase());

        const extracted = rolloutPath ? extractCodexRolloutMessages(rolloutPath) : null;
        const summaryRec = summariesByThread.get(sid);

        const rawParts = [];
        if (summaryRec && summaryRec.text) {
          rawParts.push(`## Codex 记忆摘要\n${summaryRec.text}`);
        }
        if (extracted && extracted.text) {
          rawParts.push(extracted.text);
        } else if (row.first_user_message) {
          rawParts.push(`### User\n${String(row.first_user_message).trim()}`);
        }

        const rawContent = truncateMiddle(rawParts.join('\n\n'));
        if (!rawContent || rawContent.length < 40) continue;

        const workspacePath = stripWinPrefix(row.cwd || extracted?.metaCwd || summaryRec?.cwd || '');
        const rawTitle = String(row.title || extracted?.firstUserMsg || row.first_user_message || sid)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        const updatedIso = toIsoTimestamp(row.updated_at) || (extracted ? new Date(extracted.mtimeMs).toISOString() : null);
        const cursorVersion = `${row.updated_at || 0}:${extracted?.mtimeMs || 0}:${extracted?.size || 0}:${summaryRec?.mtimeMs || 0}`;

        items.push({
          sourceTool: 'codex',
          sourceSessionId: sid,
          title: rawTitle || sid,
          workspacePath,
          folderName: extractFolderName(workspacePath),
          gitOriginUrl: row.git_origin_url || extracted?.metaGitUrl || '',
          rawContent,
          contentHash: sha256Hex(rawContent),
          createdAt: toIsoTimestamp(row.created_at) || updatedIso,
          sessionUpdatedAt: updatedIso,
          rawMessageCount: extracted ? extracted.messageCount : (row.first_user_message ? 1 : 0),
          cursorVersion
        });
      }
    } catch (err) {
      if (options.onWarn) options.onWarn(`[codex] sqlite read failed: ${err.message}`);
    } finally {
      try { db.close(); } catch (_) {}
    }
  }

  const fallbackDirs = [
    path.join(codexDir, 'sessions'),
    path.join(codexDir, 'archived_sessions')
  ];
  for (const dir of fallbackDirs) {
    const files = walkFiles(dir, (full) => /\.(jsonl|jsonl\.zst)$/i.test(full), 5);
    for (const full of files) {
      const normFull = path.normalize(full).toLowerCase();
      if (seenPaths.has(normFull)) continue;
      const extracted = extractCodexRolloutMessages(full);
      if (!extracted || !extracted.text) continue;
      const sid = extracted.metaId || sha1Short(normFull, 16);
      if (seenSessionIds.has(sid)) continue;
      seenSessionIds.add(sid);

      const title = String(extracted.firstUserMsg || path.basename(full)).replace(/\s+/g, ' ').trim().slice(0, 120);
      items.push({
        sourceTool: 'codex',
        sourceSessionId: sid,
        title,
        workspacePath: extracted.metaCwd || '',
        folderName: extractFolderName(extracted.metaCwd || ''),
        gitOriginUrl: extracted.metaGitUrl || '',
        rawContent: extracted.text,
        contentHash: sha256Hex(extracted.text),
        createdAt: new Date(extracted.mtimeMs).toISOString(),
        sessionUpdatedAt: new Date(extracted.mtimeMs).toISOString(),
        rawMessageCount: extracted.messageCount,
        cursorVersion: `${extracted.mtimeMs}:${extracted.size}`
      });
    }
  }

  return items;
}

// ─── 2. Trae CN / TRAE SOLO CN Parser ───────────────────────────────────────

function encodeTraeProjectKey(fsPath) {
  const clean = stripWinPrefix(fsPath).replace(/[\\/]+$/, '');
  if (!clean) return '';
  const noDriveColon = clean.replace(/^([a-zA-Z]):/, (_, d) => `-${d.toLowerCase()}`);
  return noDriveColon.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function buildTraeWorkspaceLookup(traeAppDataDirs = []) {
  const encodedToPath = new Map();
  const wsIdToPath = new Map();

  const registerPath = (realPath, wsId = '') => {
    const clean = stripWinPrefix(realPath).replace(/[\\/]+$/, '');
    if (!clean) return;
    const encoded = encodeTraeProjectKey(clean);
    if (encoded) encodedToPath.set(encoded.toLowerCase(), clean);
    if (wsId) wsIdToPath.set(String(wsId).toLowerCase(), clean);
  };

  for (const baseAppDir of traeAppDataDirs) {
    if (!baseAppDir || !fs.existsSync(baseAppDir)) continue;
    // Explicitly NEVER open ModularData/ai-agent/database.db (encrypted)
    const wsStorage = path.join(baseAppDir, 'User', 'workspaceStorage');
    if (!fs.existsSync(wsStorage)) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(wsStorage, { withFileTypes: true });
    } catch (_) {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const wj = path.join(wsStorage, ent.name, 'workspace.json');
      if (!fs.existsSync(wj)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(wj, 'utf8'));
        if (parsed.folder) {
          registerPath(decodeFileUri(parsed.folder));
        } else if (parsed.workspace) {
          const targetWsFile = decodeFileUri(parsed.workspace);
          if (targetWsFile && fs.existsSync(targetWsFile)) {
            const targetObj = JSON.parse(fs.readFileSync(targetWsFile, 'utf8'));
            const wsId = targetObj?.trae?.workspaceId || '';
            const firstFolder = Array.isArray(targetObj?.folders) ? targetObj.folders[0] : null;
            if (firstFolder && firstFolder.path) {
              const baseDir = path.dirname(targetWsFile);
              const resolved = path.isAbsolute(firstFolder.path)
                ? firstFolder.path
                : path.resolve(baseDir, firstFolder.path);
              registerPath(resolved, wsId);
            }
          }
        }
      } catch (_) {}
    }
  }

  return { encodedToPath, wsIdToPath };
}

function resolveTraeProjectPath(encodedDirName, lookup) {
  const stripped = String(encodedDirName || '').replace(/--p2-[a-z0-9_-]+$/i, '');
  const exact = lookup.encodedToPath.get(stripped.toLowerCase());
  if (exact) return exact;

  const m = stripped.match(/^-([a-zA-Z])-(.+)$/);
  if (m) {
    const drive = `${m[1].toUpperCase()}:`;
    const rest = m[2];
    if (/^project-/i.test(rest)) {
      if (/^project-+$/i.test(rest)) {
        return `${drive}${path.sep}project`;
      }
      return `${drive}${path.sep}project${path.sep}${rest.slice('project-'.length)}`;
    }
    return `${drive}${path.sep}${rest.replace(/-/g, path.sep)}`;
  }
  return stripped;
}

function parseTraeSessions(options = {}) {
  const home = options.homeDir || process.env.USERPROFILE || process.env.HOME || '';
  const appData = options.appDataDir || process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const memoryProjectsDir = options.traeMemoryDir || path.join(home, '.trae-cn', 'memory', 'projects');
  const traeAppDataDirs = options.traeAppDataDirs || [
    path.join(appData, 'Trae CN'),
    path.join(appData, 'TRAE SOLO CN')
  ];

  if (!memoryProjectsDir || !fs.existsSync(memoryProjectsDir)) return [];

  const lookup = buildTraeWorkspaceLookup(traeAppDataDirs);
  const items = [];

  let projDirs = [];
  try {
    projDirs = fs.readdirSync(memoryProjectsDir, { withFileTypes: true }).filter(d => d.isDirectory());
  } catch (_) {
    return [];
  }

  for (const pEnt of projDirs) {
    const projDirPath = path.join(memoryProjectsDir, pEnt.name);
    const workspacePath = resolveTraeProjectPath(pEnt.name, lookup);
    const folderName = extractFolderName(workspacePath) || pEnt.name.replace(/--p2-[a-z0-9_-]+$/i, '');
    const baseKey = pEnt.name.replace(/--p2-[a-z0-9_-]+$/i, '');

    let subEntries = [];
    try {
      subEntries = fs.readdirSync(projDirPath, { withFileTypes: true });
    } catch (_) {
      continue;
    }

    for (const sub of subEntries) {
      if (!sub.isDirectory() || !/^\d{8}$/.test(sub.name)) continue;
      const dayDir = path.join(projDirPath, sub.name);
      let dayFiles = [];
      try {
        dayFiles = fs.readdirSync(dayDir).filter(f => f.endsWith('.jsonl')).sort();
      } catch (_) {
        continue;
      }
      if (!dayFiles.length) continue;

      const entries = [];
      let maxMtime = 0;
      let totalSize = 0;
      for (const jf of dayFiles) {
        const jPath = path.join(dayDir, jf);
        const st = safeStat(jPath);
        if (!st || st.size === 0) continue;
        maxMtime = Math.max(maxMtime, Math.round(st.mtimeMs));
        totalSize += st.size;
        try {
          const lines = fs.readFileSync(jPath, 'utf8').split(/\r?\n/).filter(Boolean);
          for (const line of lines) {
            try {
              const obj = JSON.parse(line);
              const parts = [];
              if (obj.message_summary_time) parts.push(`[${obj.message_summary_time}]`);
              if (obj.intent) parts.push(`Intent: ${obj.intent}`);
              if (obj.actions) parts.push(`Actions: ${Array.isArray(obj.actions) ? obj.actions.join('; ') : obj.actions}`);
              if (obj.outcome) parts.push(`Outcome: ${obj.outcome}`);
              if (obj.learned) parts.push(`Learned: ${obj.learned}`);
              if (parts.length) entries.push({ text: parts.join('\n'), intent: obj.intent || '' });
            } catch (_) {}
          }
        } catch (_) {}
      }

      if (!entries.length) continue;
      const firstIntent = entries.find(e => e.intent)?.intent || `${folderName} ${sub.name}`;
      const rawContent = truncateMiddle(entries.map(e => e.text).join('\n\n---\n\n'));
      const sourceSessionId = `${sha1Short(baseKey, 10)}-${sub.name}`;

      items.push({
        sourceTool: 'trae',
        sourceSessionId,
        title: `${folderName} (${sub.name}) · ${String(firstIntent).replace(/\s+/g, ' ').slice(0, 70)}`,
        workspacePath,
        folderName,
        rawContent,
        contentHash: sha256Hex(rawContent),
        sessionUpdatedAt: maxMtime ? new Date(maxMtime).toISOString() : null,
        rawMessageCount: entries.length,
        cursorVersion: `${maxMtime}:${totalSize}:${entries.length}`
      });
    }

    const mdParts = [];
    let mdMtime = 0;
    let mdBytes = 0;
    for (const mdName of ['project_memory.md', 'topics.md']) {
      const mdPath = path.join(projDirPath, mdName);
      const st = safeStat(mdPath);
      if (!st || !st.isFile() || st.size === 0) continue;
      try {
        const txt = fs.readFileSync(mdPath, 'utf8').trim();
        if (txt) {
          mdParts.push(`## ${mdName}\n${txt}`);
          mdMtime = Math.max(mdMtime, Math.round(st.mtimeMs));
          mdBytes += st.size;
        }
      } catch (_) {}
    }
    if (mdParts.length) {
      const rawContent = truncateMiddle(mdParts.join('\n\n'));
      items.push({
        sourceTool: 'trae',
        sourceSessionId: `${sha1Short(baseKey, 10)}-memory-overview`,
        title: `Trae 项目记忆 · ${folderName}`,
        workspacePath,
        folderName,
        rawContent,
        contentHash: sha256Hex(rawContent),
        sessionUpdatedAt: mdMtime ? new Date(mdMtime).toISOString() : null,
        rawMessageCount: mdParts.length * 2,
        cursorVersion: `${mdMtime}:${mdBytes}`
      });
    }
  }

  return items;
}

// ─── 3. Hermes Desktop Parser ───────────────────────────────────────────────

function parseHermesSqliteDb(dbPath, defaultProfile = 'default', onWarn = null) {
  const db = openReadonlyDb(dbPath);
  if (!db) return [];

  const items = [];
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    if (!tables.has('sessions') || !tables.has('messages')) return [];

    const sessions = db.prepare(`
      SELECT id, source, model, started_at, ended_at, message_count, cwd, title, git_repo_root, profile_name
      FROM sessions
      ORDER BY COALESCE(ended_at, started_at) DESC
    `).all();

    const msgStmt = db.prepare(`
      SELECT id, role, content, tool_name, timestamp
      FROM messages
      WHERE session_id = ?
      ORDER BY id ASC
      LIMIT ?
    `);

    for (const s of sessions) {
      const sid = String(s.id || '').trim();
      if (!sid) continue;
      const msgs = msgStmt.all(sid, MAX_HERMES_MESSAGES_PER_SESSION);
      if (!msgs.length) continue;

      const blocks = [];
      let userAssistantTurns = 0;
      let maxMsgId = 0;
      let firstUserLine = '';
      for (const m of msgs) {
        if (m.id > maxMsgId) maxMsgId = m.id;
        const role = String(m.role || '').toLowerCase();
        const content = String(m.content || '').replace(/\0/g, '').trim();
        if (!content && !m.tool_name) continue;
        if (role === 'tool') {
          const toolLabel = m.tool_name || 'tool';
          blocks.push(`[tool:${toolLabel}] ${content.replace(/\s+/g, ' ').slice(0, 220)}`);
        } else if (role === 'user' || role === 'assistant') {
          userAssistantTurns++;
          if (role === 'user' && !firstUserLine) firstUserLine = content.replace(/\s+/g, ' ').slice(0, 120);
          blocks.push(`### ${role === 'user' ? 'User' : 'Assistant'}\n${content.slice(0, 5000)}`);
        }
      }

      const rawContent = truncateMiddle(blocks.join('\n\n'));
      if (!rawContent || rawContent.length < 40) continue;

      const profileName = String(s.profile_name || defaultProfile || 'default').trim();
      const workspacePath = stripWinPrefix(s.git_repo_root || s.cwd || '');
      const title = String(s.title || firstUserLine || sid).replace(/\s+/g, ' ').trim().slice(0, 120);
      const updatedIso = toIsoTimestamp(s.ended_at || s.started_at);
      const sourceSessionId = profileName && profileName !== 'default' ? `${profileName}:${sid}` : sid;

      items.push({
        sourceTool: 'hermes',
        sourceSessionId,
        title,
        workspacePath,
        folderName: extractFolderName(workspacePath),
        gitRepoRoot: stripWinPrefix(s.git_repo_root || ''),
        profileName,
        rawContent,
        contentHash: sha256Hex(rawContent),
        createdAt: toIsoTimestamp(s.started_at) || updatedIso,
        sessionUpdatedAt: updatedIso,
        rawMessageCount: Math.max(userAssistantTurns, Number(s.message_count || 0)),
        cursorVersion: `${s.ended_at || s.started_at || 0}:${s.message_count || msgs.length}:${maxMsgId}`
      });
    }
  } catch (err) {
    if (onWarn) onWarn(`[hermes] failed reading ${dbPath}: ${err.message}`);
  } finally {
    try { db.close(); } catch (_) {}
  }
  return items;
}

function parseHermesSessions(options = {}) {
  const home = options.homeDir || process.env.USERPROFILE || process.env.HOME || '';
  const localAppData = options.localAppDataDir || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const hermesDirs = options.hermesDirs || [path.join(localAppData, 'hermes')];

  const items = [];
  const seenIds = new Set();

  for (const hDir of hermesDirs) {
    if (!hDir || !fs.existsSync(hDir)) continue;

    const mainDb = path.join(hDir, 'state.db');
    for (const item of parseHermesSqliteDb(mainDb, 'default', options.onWarn)) {
      if (!seenIds.has(item.sourceSessionId)) {
        seenIds.add(item.sourceSessionId);
        items.push(item);
      }
    }

    const profilesDir = path.join(hDir, 'profiles');
    if (fs.existsSync(profilesDir)) {
      let pEnts = [];
      try {
        pEnts = fs.readdirSync(profilesDir, { withFileTypes: true }).filter(d => d.isDirectory());
      } catch (_) {}
      for (const pEnt of pEnts) {
        const pDb = path.join(profilesDir, pEnt.name, 'state.db');
        for (const item of parseHermesSqliteDb(pDb, pEnt.name, options.onWarn)) {
          if (!seenIds.has(item.sourceSessionId)) {
            seenIds.add(item.sourceSessionId);
            items.push(item);
          }
        }
      }
    }

    const sessionsDir = path.join(hDir, 'sessions');
    if (fs.existsSync(sessionsDir)) {
      let files = [];
      try {
        files = fs.readdirSync(sessionsDir).filter(f => /^request_dump_.*\.json$/i.test(f));
      } catch (_) {}
      for (const f of files) {
        const full = path.join(sessionsDir, f);
        const st = safeStat(full);
        if (!st || st.size === 0 || st.size > 4 * 1024 * 1024) continue;
        try {
          const dump = JSON.parse(fs.readFileSync(full, 'utf8'));
          const dumpSid = String(dump.session_id || f.replace(/\.json$/i, '')).trim();
          if (seenIds.has(dumpSid) || seenIds.has(`dump:${dumpSid}`)) continue;
          const msgs = Array.isArray(dump?.request?.messages) ? dump.request.messages : [];
          const lines = [];
          let firstUser = '';
          for (const m of msgs) {
            if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
            const txt = typeof m.content === 'string' ? m.content.trim() : JSON.stringify(m.content || '');
            if (!txt) continue;
            if (m.role === 'user' && !firstUser) firstUser = txt.replace(/\s+/g, ' ').slice(0, 100);
            lines.push(`### ${m.role === 'user' ? 'User' : 'Assistant'}\n${txt.slice(0, 4000)}`);
          }
          const rawContent = truncateMiddle(lines.join('\n\n'));
          if (!rawContent || rawContent.length < 40) continue;
          seenIds.add(`dump:${dumpSid}`);
          items.push({
            sourceTool: 'hermes',
            sourceSessionId: `dump:${dumpSid}`,
            title: firstUser || dumpSid,
            workspacePath: '',
            folderName: '',
            rawContent,
            contentHash: sha256Hex(rawContent),
            sessionUpdatedAt: toIsoTimestamp(dump.timestamp) || new Date(st.mtimeMs).toISOString(),
            rawMessageCount: lines.length,
            cursorVersion: `${Math.round(st.mtimeMs)}:${st.size}`
          });
        } catch (_) {}
      }
    }
  }

  return items;
}

// ─── 4. Antigravity Parser (SQLite + Pure-JS Protobuf Wire Reader + Brain) ──

const AG_NOISE_EXACT = new Set([
  'sessionID', 'toolSummary', 'CommandLine', 'WaitMsBeforeAsync', 'Path',
  'focus', 'Ran', 'terminal', 'Analyzed', 'description', 'files', 'powershell',
  'update_focus', 'run_command', 'read_file', 'view_file', 'write_to_file',
  'replace_file_content', 'multi_replace_file_content', 'grep_search', 'find_by_name',
  'list_dir', 'command_status', 'send_command_input', 'task_boundary', 'notify_user'
]);

function isValidProtobufFrame(buf) {
  if (!buf || buf.length < 4) return false;
  let pos = 0;
  let fields = 0;
  while (pos < buf.length) {
    let tag = 0;
    let shift = 0;
    while (pos < buf.length) {
      const b = buf[pos++];
      tag |= (b & 0x7f) << shift;
      shift += 7;
      if ((b & 0x80) === 0) break;
      if (shift > 35) return false;
    }
    if (tag <= 0) return false;
    const wire = tag & 7;
    fields++;
    if (wire === 0) {
      while (pos < buf.length && (buf[pos++] & 0x80)) {}
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      let len = 0;
      let s2 = 0;
      while (pos < buf.length) {
        const b = buf[pos++];
        len |= (b & 0x7f) << s2;
        s2 += 7;
        if ((b & 0x80) === 0) break;
        if (s2 > 35) return false;
      }
      if (len < 0 || pos + len > buf.length) return false;
      pos += len;
    } else {
      return false;
    }
    if (pos > buf.length) return false;
  }
  return pos === buf.length && fields > 0;
}

function extractProtoStrings(buf, depth = 0, out = []) {
  if (!buf || !Buffer.isBuffer(buf) || depth > 8) return out;
  let pos = 0;
  while (pos < buf.length) {
    let tag = 0;
    let shift = 0;
    while (pos < buf.length) {
      const b = buf[pos++];
      tag |= (b & 0x7f) << shift;
      shift += 7;
      if ((b & 0x80) === 0) break;
      if (shift > 35) return out;
    }
    const wire = tag & 7;
    if (wire === 0) {
      while (pos < buf.length && (buf[pos++] & 0x80)) {}
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      let len = 0;
      let s2 = 0;
      while (pos < buf.length) {
        const b = buf[pos++];
        len |= (b & 0x7f) << s2;
        s2 += 7;
        if ((b & 0x80) === 0) break;
        if (s2 > 35) return out;
      }
      if (len < 0 || pos + len > buf.length) return out;
      const sub = buf.subarray(pos, pos + len);
      pos += len;

      if (depth < 6 && isValidProtobufFrame(sub)) {
        const nested = [];
        extractProtoStrings(sub, depth + 1, nested);
        if (nested.length) {
          out.push(...nested);
          continue;
        }
      }

      const txt = sub.toString('utf8').trim();
      if (txt && !txt.includes('\uFFFD')) {
        out.push(txt);
      }
    } else {
      return out;
    }
  }
  return out;
}

function isAntigravityNoise(str) {
  const s = String(str || '').trim();
  if (!s || s.length < 3) return true;
  if (AG_NOISE_EXACT.has(s)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  if (/^[0-9a-f]{24,64}$/i.test(s)) return true;
  if (/^-?\d+$/.test(s)) return true;
  if (/^(?:bot-|call_|type\.googleapis\.com\/)/.test(s)) return true;
  if (/^file:\/\/\/.*\/\.system_generated\//i.test(s)) return true;
  if (/^[A-Za-z0-9+/=_-]{16,32}$/.test(s) && !/\s/.test(s) && !/[\\/:.]/.test(s)) return true;
  if (/^(?:agy-customizations|antigravity_guide)/i.test(s)) return true;
  if (/^Created At:\s+\d{4}-/.test(s)) return true;
  return false;
}

function parseAntigravitySteps(convDbPath, onWarn = null) {
  const db = openReadonlyDb(convDbPath);
  if (!db) return { blocks: [], stepCountRead: 0 };

  const blocks = [];
  let stepCountRead = 0;
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    if (!tables.has('steps')) return { blocks: [], stepCountRead: 0 };

    const rows = db.prepare(`
      SELECT idx, step_type, step_payload
      FROM steps
      WHERE step_type IN (14, 15, 132)
      ORDER BY idx ASC
      LIMIT ?
    `).all(MAX_ANTIGRAVITY_STEPS);

    stepCountRead = rows.length;
    const seenText = new Set();

    for (const r of rows) {
      if (!r.step_payload || !Buffer.isBuffer(r.step_payload)) continue;
      const rawStrs = extractProtoStrings(r.step_payload);
      const clean = [];
      for (const str of rawStrs) {
        if (isAntigravityNoise(str)) continue;
        if (r.step_type === 132 && str.startsWith('{') && str.length < 300) continue;
        const key = sha1Short(str, 12);
        if (seenText.has(key)) continue;
        seenText.add(key);
        clean.push(str);
      }
      if (!clean.length) continue;

      if (r.step_type === 14) {
        blocks.push(`### User\n${clean.join('\n').slice(0, 5000)}`);
      } else if (r.step_type === 15) {
        const prose = clean.filter(s => !s.startsWith('{"') || s.length > 180);
        if (prose.length) {
          blocks.push(`### Assistant\n${prose.join('\n').slice(0, 5000)}`);
        }
      } else if (r.step_type === 132) {
        const summaryLine = clean.slice(0, 3).join(' | ').replace(/\s+/g, ' ').slice(0, 280);
        if (summaryLine.length >= 16) {
          blocks.push(`[tool-step] ${summaryLine}`);
        }
      }
    }
  } catch (err) {
    if (onWarn) onWarn(`[antigravity] failed reading ${convDbPath}: ${err.message}`);
  } finally {
    try { db.close(); } catch (_) {}
  }

  return { blocks, stepCountRead };
}

function readAntigravityBrainArtifacts(brainConvDir) {
  if (!brainConvDir || !fs.existsSync(brainConvDir)) return { text: '', maxMtime: 0 };
  const preferred = ['walkthrough.md', 'implementation_plan.md', 'task.md'];
  let files = [];
  try {
    files = fs.readdirSync(brainConvDir).filter(f => f.endsWith('.md') && !f.includes('.metadata.') && !f.includes('.resolved'));
  } catch (_) {
    return { text: '', maxMtime: 0 };
  }
  files.sort((a, b) => {
    const ia = preferred.indexOf(a);
    const ib = preferred.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.localeCompare(b);
  });

  const sections = [];
  let maxMtime = 0;
  for (const f of files.slice(0, 5)) {
    const full = path.join(brainConvDir, f);
    const st = safeStat(full);
    if (!st || !st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
    try {
      const content = fs.readFileSync(full, 'utf8').trim();
      if (content) {
        sections.push(`### Brain: ${f}\n${content.slice(0, 8000)}`);
        maxMtime = Math.max(maxMtime, Math.round(st.mtimeMs));
      }
    } catch (_) {}
  }
  return { text: sections.join('\n\n'), maxMtime };
}

function parseAntigravitySessions(options = {}) {
  const home = options.homeDir || process.env.USERPROFILE || process.env.HOME || '';
  const agDir = options.antigravityDir || path.join(home, '.gemini', 'antigravity');
  const sumDbPath = path.join(agDir, 'conversation_summaries.db');
  const db = openReadonlyDb(sumDbPath);
  if (!db) return [];

  const items = [];
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    if (!tables.has('conversation_summaries')) return [];

    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, project_id
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
    `).all();

    for (const row of rows) {
      const cid = String(row.conversation_id || '').trim();
      if (!cid) continue;

      let workspaceUris = [];
      try {
        const parsed = JSON.parse(row.workspace_uris || '[]');
        if (Array.isArray(parsed)) workspaceUris = parsed.map(decodeFileUri).filter(Boolean);
      } catch (_) {}

      const workspacePath = workspaceUris[0] || '';
      const convDbPath = path.join(agDir, 'conversations', `${cid}.db`);
      const { blocks, stepCountRead } = parseAntigravitySteps(convDbPath, options.onWarn);
      const brain = readAntigravityBrainArtifacts(path.join(agDir, 'brain', cid));

      const sections = [];
      if (row.preview && String(row.preview).trim()) {
        sections.push(`## Summary Preview\n${String(row.preview).trim()}`);
      }
      if (brain.text) {
        sections.push(`## Antigravity Brain Artifacts\n${brain.text}`);
      }
      if (blocks.length) {
        sections.push(blocks.join('\n\n'));
      }

      const rawContent = truncateMiddle(sections.join('\n\n'));
      if (!rawContent || rawContent.length < 40) continue;

      const title = String(row.title || '').replace(/\s+/g, ' ').trim() ||
        (blocks[0] ? blocks[0].replace(/^###\s*\w+\s*/, '').replace(/\s+/g, ' ').slice(0, 90) : cid);
      const updatedIso = toIsoTimestamp(row.last_modified_time);
      const cursorVersion = `${row.last_modified_time || ''}:${row.step_count || stepCountRead}:${brain.maxMtime}`;

      items.push({
        sourceTool: 'antigravity',
        sourceSessionId: cid,
        title: title.slice(0, 120),
        workspacePath,
        workspaceUris,
        folderName: extractFolderName(workspacePath),
        rawContent,
        contentHash: sha256Hex(rawContent),
        sessionUpdatedAt: updatedIso,
        rawMessageCount: Math.max(blocks.length, Number(row.step_count || 0)),
        cursorVersion
      });
    }
  } catch (err) {
    if (options.onWarn) options.onWarn(`[antigravity] summary read failed: ${err.message}`);
  } finally {
    try { db.close(); } catch (_) {}
  }
  return items;
}

// ─── Unified Scanner ────────────────────────────────────────────────────────

const PARSER_MAP = {
  codex: parseCodexSessions,
  trae: parseTraeSessions,
  hermes: parseHermesSessions,
  antigravity: parseAntigravitySessions
};

function scanAllSources(selectedSources = ['codex', 'trae', 'hermes', 'antigravity'], options = {}) {
  const items = [];
  const bySource = {};

  for (const src of selectedSources) {
    const key = String(src || '').trim().toLowerCase();
    const fn = PARSER_MAP[key];
    if (!fn) continue;
    const parsed = fn(options);
    bySource[key] = parsed.length;
    items.push(...parsed);
  }

  return { items, bySource };
}

module.exports = {
  stripWinPrefix,
  decodeFileUri,
  extractFolderName,
  encodeTraeProjectKey,
  extractProtoStrings,
  extractCodexRolloutMessages,
  parseCodexSessions,
  parseTraeSessions,
  parseHermesSessions,
  parseAntigravitySessions,
  scanAllSources
};
