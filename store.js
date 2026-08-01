// [P3-T1] store.js — SQLite 数据访问层
// 接替 Phase 1/2 的 vault_data.json / vault_index.json / vault_archive_proposals.json /
// vault_mcp_events.json / sync_state.json / .vault-token，统一由 vault.db 管理。
// 接口与原 server.js 调用点同构（loadData/saveData/loadArchiveProposals/...），
// server.js 只需把 require 替换为本模块，业务逻辑不变。
//
// 向量采用混合方案：embedding BLOB 存 chunks.embedding 列（统一存储），
// KNN 检索由 vector-store.js 在内存中执行（hnswlib 优先 / 线性降级）。
// 启动时 server.js 调用 store.listChunks() 喂给 vectorStore.seedFromRows() 构建内存索引。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let Database = null;
try { Database = require('better-sqlite3'); } catch (e) {
  throw new Error('[AI Vault] better-sqlite3 未安装。请运行 npm install better-sqlite3（需 node-gyp 或预编译二进制）。原始错误：' + e.message);
}

const DB_FILE = process.env.AI_VAULT_DB || path.join(__dirname, 'vault.db');
const SECRETS_FILE = path.join(__dirname, 'vault_secrets.json'); // [P3-T1] 密钥独立文件，不进 DB 避免被同步

// [P3-T1] 单例连接（WAL + busy_timeout），全进程共享
let db = null;
function getDb() {
  if (db) return db;
  db = new Database(DB_FILE);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  if (process.env.AI_VAULT_DEBUG === '1' || process.env.DEBUG === '1') {
    db.pragma('temp_store = MEMORY');
    // [debug] 打印每条 SQL 与参数 + 耗时
    const origPrepare = db.prepare.bind(db);
    db.prepare = function (...args) {
      const stmt = origPrepare(...args);
      const sql = String(args[0] || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const origRun = stmt.run.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      const origAll = stmt.all.bind(stmt);
      const wrap = (fn, label) => (...p) => {
        const t0 = process.hrtime.bigint();
        try { return fn(...p); }
        finally {
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          console.log(`[sql] ${label} ${ms.toFixed(1)}ms ${sql} ${p.length ? JSON.stringify(p).slice(0, 200) : ''}`);
        }
      };
      stmt.run = wrap(origRun, 'run');
      stmt.get = wrap(origGet, 'get');
      stmt.all = wrap(origAll, 'all');
      return stmt;
    };
  }
  migrateSchema(db);
  return db;
}

// [P3-T1] Schema：projects/notes/chunks/links/categories/proof_runs/archive_queue/
// sync_state/sync_config/tokens/audit_log/mcp_events/rejected_links/model_settings/secrets_meta
function migrateSchema(conn) {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      color TEXT,
      brain_enabled INTEGER DEFAULT 1,
      continuous_archive INTEGER DEFAULT 0,
      model_preference TEXT DEFAULT '默认',
      settings_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT,
      category TEXT,
      content TEXT,
      tags_json TEXT,
      source TEXT,
      bytes INTEGER DEFAULT 0,
      hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id)
    );
    CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project_id);
    CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL,
      heading TEXT,
      text TEXT,
      hash TEXT,
      seq INTEGER DEFAULT 0,
      embedding BLOB,
      FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_note ON chunks(note_id);
    CREATE TABLE IF NOT EXISTS links (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      type TEXT NOT NULL,
      score REAL DEFAULT 0,
      similarity REAL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (source_id, target_id, type)
    );
    CREATE INDEX IF NOT EXISTS idx_links_source ON links(source_id);
    CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_id);
    CREATE TABLE IF NOT EXISTS categories (
      project_id TEXT,
      name TEXT,
      PRIMARY KEY (project_id, name)
    );
    CREATE TABLE IF NOT EXISTS proof_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      query TEXT,
      mode TEXT,
      result_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS archive_queue (
      id TEXT PRIMARY KEY,
      title TEXT,
      kind TEXT,
      category TEXT,
      summary TEXT,
      suggested_tags_json TEXT,
      project_id TEXT,
      source TEXT,
      trigger_event TEXT,
      queries_json TEXT,
      should_archive INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      last_run_at TEXT,
      last_result_json TEXT
    );
    CREATE TABLE IF NOT EXISTS sync_config (
      id INTEGER PRIMARY KEY CHECK(id=1),
      remote_url TEXT,
      branch TEXT DEFAULT 'main',
      author_name TEXT,
      author_email TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL DEFAULT 'read',
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      token_id TEXT,
      token_name TEXT,
      action TEXT NOT NULL,
      resource_id TEXT,
      ip TEXT,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(timestamp DESC);
    CREATE TABLE IF NOT EXISTS mcp_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      tool TEXT,
      query TEXT,
      found INTEGER,
      confidence REAL,
      project_id TEXT,
      note_id TEXT,
      title TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_events_ts ON mcp_events(timestamp DESC);
    CREATE TABLE IF NOT EXISTS rejected_links (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (source_id, target_id)
    );
    CREATE TABLE IF NOT EXISTS model_settings (
      id INTEGER PRIMARY KEY CHECK(id=1),
      active_connection_id TEXT,
      connections_json TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sync_settings (
      id INTEGER PRIMARY KEY CHECK(id=1),
      enabled INTEGER DEFAULT 0,
      ai_refinement INTEGER DEFAULT 1,
      updated_at TEXT
    );
  `);
}

// [P3-T1] JSON 辅助
function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}
function stringifyJson(value) { return value == null ? null : JSON.stringify(value); }

// [P3-T1] loadData — 与原 server.js loadData() 返回结构完全一致
function loadData() {
  const conn = getDb();
  const projects = conn.prepare('SELECT * FROM projects ORDER BY created_at').all()
    .map(rowToProject);
  const notes = conn.prepare('SELECT * FROM notes ORDER BY datetime(updated_at) DESC').all()
    .map(rowToNote);
  const categories = conn.prepare('SELECT name FROM categories ORDER BY name').all().map(r => r.name);
  const proofRuns = conn.prepare('SELECT * FROM proof_runs ORDER BY datetime(created_at) DESC LIMIT 100').all()
    .map(r => ({ id: r.id, projectId: r.project_id, query: r.query, mode: r.mode, run: parseJson(r.result_json, {}), createdAt: r.created_at }));
  const modelSettingsRow = conn.prepare('SELECT * FROM model_settings WHERE id=1').get();
  const modelSettings = modelSettingsRow ? {
    activeConnectionId: modelSettingsRow.active_connection_id || '',
    connections: parseJson(modelSettingsRow.connections_json, [])
  } : { activeConnectionId: '', connections: [] };
  const syncRow = conn.prepare('SELECT * FROM sync_settings WHERE id=1').get();
  const syncSettings = syncRow ? { enabled: !!syncRow.enabled, aiRefinement: !!syncRow.ai_refinement } : { enabled: false, aiRefinement: true };
  const rejectedLinks = conn.prepare('SELECT * FROM rejected_links').all()
    .map(r => ({ from: r.source_id, to: r.target_id, createdAt: r.created_at }));
  return { projects, notes, categories, proofRuns, modelSettings, syncSettings, rejectedLinks };
}

function rowToProject(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    color: row.color || '#55b8ff',
    brainEnabled: row.brain_enabled !== 0,
    continuousArchive: !!row.continuous_archive,
    modelPreference: row.model_preference || '默认',
    settings: parseJson(row.settings_json, {}),
    createdAt: row.created_at
  };
}
function rowToNote(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    kind: row.kind || '知识',
    category: row.category || '未分类',
    content: row.content || '',
    tags: parseJson(row.tags_json, []),
    source: row.source || '',
    bytes: row.bytes || 0,
    hash: row.hash || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// [P3-T1] saveData — 整体覆写（与原 saveData 语义一致），全事务
function saveData(data) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    if (data.projects) {
      const upsertProject = conn.prepare(`INSERT INTO projects (id,name,description,color,brain_enabled,continuous_archive,model_preference,settings_json,created_at)
        VALUES (@id,@name,@description,@color,@brain_enabled,@continuous_archive,@model_preference,@settings_json,@created_at)
        ON CONFLICT(id) DO UPDATE SET name=@name,description=@description,color=@color,brain_enabled=@brain_enabled,continuous_archive=@continuous_archive,model_preference=@model_preference,settings_json=@settings_json`);
      const ids = new Set(data.projects.map(p => p.id));
      conn.prepare('DELETE FROM projects WHERE id NOT IN (' + [...ids].map(() => '?').join(',') + ')').run(...ids);
      data.projects.forEach(p => {
        upsertProject.run({
          id: p.id, name: p.name || '未命名', description: p.description || '', color: p.color || '#55b8ff',
          brain_enabled: p.brainEnabled !== false ? 1 : 0, continuous_archive: p.continuousArchive ? 1 : 0,
          model_preference: p.modelPreference || '默认', settings_json: stringifyJson(p.settings || {}), created_at: p.createdAt || new Date().toISOString()
        });
      });
    }
    if (data.notes) {
      const upsertNote = conn.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,created_at,updated_at)
        VALUES (@id,@project_id,@title,@kind,@category,@content,@tags_json,@source,@bytes,@hash,@created_at,@updated_at)
        ON CONFLICT(id) DO UPDATE SET project_id=@project_id,title=@title,kind=@kind,category=@category,content=@content,tags_json=@tags_json,source=@source,bytes=@bytes,hash=@hash,updated_at=@updated_at`);
      const ids = new Set(data.notes.map(n => n.id));
      const placeholders = [...ids].map(() => '?').join(',');
      conn.prepare('DELETE FROM notes WHERE id NOT IN (' + placeholders + ')').run(...ids);
      conn.prepare('DELETE FROM chunks WHERE note_id NOT IN (' + placeholders + ')').run(...ids);
      data.notes.forEach(n => {
        upsertNote.run({
          id: n.id, project_id: n.projectId || 'personal-vault', title: n.title || '无标题', kind: n.kind || '知识',
          category: n.category || '未分类', content: n.content || '', tags_json: stringifyJson(n.tags || []),
          source: n.source || '', bytes: n.bytes || Buffer.byteLength(String(n.content || ''), 'utf8'),
          hash: n.hash || '', created_at: n.createdAt || new Date().toISOString(), updated_at: n.updatedAt || new Date().toISOString()
        });
      });
    }
    if (data.categories) {
      conn.prepare('DELETE FROM categories').run();
      const ins = conn.prepare('INSERT OR IGNORE INTO categories (project_id,name) VALUES (?,?)');
      data.categories.forEach(name => ins.run('personal-vault', name));
    }
    if (data.proofRuns) {
      const ins = conn.prepare('INSERT OR REPLACE INTO proof_runs (id,project_id,query,mode,result_json,created_at) VALUES (?,?,?,?,?,?)');
      data.proofRuns.slice(-100).forEach(r => ins.run(r.id, r.projectId, r.query, r.mode, stringifyJson(r.run), r.createdAt));
    }
    if (data.modelSettings) {
      conn.prepare('INSERT INTO model_settings (id,active_connection_id,connections_json,updated_at) VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET active_connection_id=?,connections_json=?,updated_at=?')
        .run(data.modelSettings.activeConnectionId || '', stringifyJson(data.modelSettings.connections || []), new Date().toISOString(),
             data.modelSettings.activeConnectionId || '', stringifyJson(data.modelSettings.connections || []), new Date().toISOString());
    }
    if (data.syncSettings) {
      conn.prepare('INSERT INTO sync_settings (id,enabled,ai_refinement,updated_at) VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=?,ai_refinement=?,updated_at=?')
        .run(data.syncSettings.enabled ? 1 : 0, data.syncSettings.aiRefinement ? 1 : 0, new Date().toISOString(),
             data.syncSettings.enabled ? 1 : 0, data.syncSettings.aiRefinement ? 1 : 0, new Date().toISOString());
    }
    if (data.rejectedLinks) {
      conn.prepare('DELETE FROM rejected_links').run();
      const ins = conn.prepare('INSERT OR IGNORE INTO rejected_links (source_id,target_id,created_at) VALUES (?,?,?)');
      data.rejectedLinks.forEach(r => ins.run(r.from, r.to, r.createdAt || new Date().toISOString()));
    }
  });
  tx();
}

// [P3-T1] 单笔记增删（避免全量 saveData 的开销）
function saveNote(note) {
  const conn = getDb();
  conn.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,created_at,updated_at)
    VALUES (@id,@project_id,@title,@kind,@category,@content,@tags_json,@source,@bytes,@hash,@created_at,@updated_at)
    ON CONFLICT(id) DO UPDATE SET project_id=@project_id,title=@title,kind=@kind,category=@category,content=@content,tags_json=@tags_json,source=@source,bytes=@bytes,hash=@hash,updated_at=@updated_at`)
    .run({
      id: note.id, project_id: note.projectId || 'personal-vault', title: note.title || '无标题', kind: note.kind || '知识',
      category: note.category || '未分类', content: note.content || '', tags_json: stringifyJson(note.tags || []),
      source: note.source || '', bytes: note.bytes || Buffer.byteLength(String(note.content || ''), 'utf8'),
      hash: note.hash || '', created_at: note.createdAt || new Date().toISOString(), updated_at: note.updatedAt || new Date().toISOString()
    });
}
function deleteNote(id) {
  getDb().prepare('DELETE FROM notes WHERE id=?').run(id);
}
function getNote(id) {
  const row = getDb().prepare('SELECT * FROM notes WHERE id=?').get(id);
  return row ? rowToNote(row) : null;
}

// [P3-T1] links（替代 note.autoLinks 内嵌）
function saveLink(sourceId, targetId, type, score, similarity) {
  getDb().prepare('INSERT INTO links (source_id,target_id,type,score,similarity,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(source_id,target_id,type) DO UPDATE SET score=?,similarity=?')
    .run(sourceId, targetId, type, score, similarity || null, new Date().toISOString(), score, similarity || null);
}
function clearLinks(type) {
  if (type) getDb().prepare('DELETE FROM links WHERE type=?').run(type);
  else getDb().prepare('DELETE FROM links').run();
}
function listLinks() {
  return getDb().prepare('SELECT * FROM links').all();
}

// [P3-T1] chunks + embeddings（混合方案：BLOB 存 SQLite，KNN 走内存）
function listChunks() {
  return getDb().prepare('SELECT id, note_id, heading, text, hash, seq, embedding FROM chunks').all()
    .map(r => ({
      chunkId: r.id, docId: r.note_id, heading: r.heading, text: r.text, hash: r.hash, seq: r.seq,
      vec: r.embedding ? Array.from(new Float32Array(r.embedding.buffer ? r.embedding : Buffer.from(r.embedding))) : null
    }));
}
function saveChunkEmbedding(chunkId, vec) {
  const buf = Buffer.from(new Float32Array(vec).buffer);
  getDb().prepare('UPDATE chunks SET embedding=? WHERE id=?').run(buf, chunkId);
}
function replaceChunks(noteId, chunks) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    conn.prepare('DELETE FROM chunks WHERE note_id=?').run(noteId);
    const ins = conn.prepare('INSERT INTO chunks (id,note_id,heading,text,hash,seq) VALUES (?,?,?,?,?,?)');
    chunks.forEach((c, i) => ins.run(c.id, noteId, c.heading, c.text, c.hash, i));
  });
  tx();
}

// [P3-T1] archive_queue（替代 vault_archive_proposals.json）
function loadArchiveProposals() {
  return getDb().prepare('SELECT * FROM archive_queue WHERE status=? ORDER BY datetime(created_at) DESC LIMIT 50').all('pending')
    .map(r => ({
      id: r.id, title: r.title, kind: r.kind, category: r.category, summary: r.summary,
      suggestedTags: parseJson(r.suggested_tags_json, []), projectId: r.project_id, source: r.source,
      triggerEvent: r.trigger_event, queries: parseJson(r.queries_json, []),
      shouldArchive: !!r.should_archive, createdAt: r.created_at, status: r.status
    }));
}
function saveArchiveProposal(proposal) {
  getDb().prepare(`INSERT INTO archive_queue (id,title,kind,category,summary,suggested_tags_json,project_id,source,trigger_event,queries_json,should_archive,status,created_at)
    VALUES (@id,@title,@kind,@category,@summary,@suggested_tags_json,@project_id,@source,@trigger_event,@queries_json,@should_archive,@status,@created_at)
    ON CONFLICT(id) DO UPDATE SET status=@status`)
    .run({
      id: proposal.id, title: proposal.title, kind: proposal.kind, category: proposal.category,
      summary: proposal.summary, suggested_tags_json: stringifyJson(proposal.suggestedTags || []),
      project_id: proposal.projectId || 'personal-vault', source: proposal.source,
      trigger_event: proposal.triggerEvent, queries_json: stringifyJson(proposal.queries || []),
      should_archive: proposal.shouldArchive ? 1 : 0, status: proposal.status || 'pending',
      created_at: proposal.createdAt || new Date().toISOString()
    });
}
function saveArchiveProposals(proposals) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    conn.prepare('DELETE FROM archive_queue').run();
    proposals.forEach(p => saveArchiveProposal(p));
  });
  tx();
}
function deleteArchiveProposal(id) {
  getDb().prepare('DELETE FROM archive_queue WHERE id=?').run(id);
}
function acceptArchiveProposal(id) {
  getDb().prepare('UPDATE archive_queue SET status=? WHERE id=?').run('accepted', id);
}

// [P3-T1] mcp_events（替代 vault_mcp_events.json）
function loadMcpEvents() {
  return getDb().prepare('SELECT * FROM mcp_events ORDER BY id DESC LIMIT 200').all().reverse()
    .map(r => ({
      tool: r.tool, query: r.query, found: r.found == null ? undefined : !!r.found,
      confidence: r.confidence, projectId: r.project_id, noteId: r.note_id, title: r.title,
      timestamp: r.timestamp
    }));
}
function saveMcpEvents(events) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    conn.prepare('DELETE FROM mcp_events').run();
    const ins = conn.prepare('INSERT INTO mcp_events (timestamp,tool,query,found,confidence,project_id,note_id,title) VALUES (?,?,?,?,?,?,?,?)');
    events.slice(-200).forEach(e => ins.run(e.timestamp || new Date().toISOString(), e.tool, e.query, e.found == null ? null : (e.found ? 1 : 0), e.confidence || null, e.projectId, e.noteId, e.title));
  });
  tx();
}
function recordMcpEvent(event) {
  const e = { ...event, timestamp: event.timestamp || new Date().toISOString() };
  getDb().prepare('INSERT INTO mcp_events (timestamp,tool,query,found,confidence,project_id,note_id,title) VALUES (?,?,?,?,?,?,?,?)')
    .run(e.timestamp, e.tool, e.query, e.found == null ? null : (e.found ? 1 : 0), e.confidence || null, e.projectId, e.noteId, e.title);
}

// [P3-T1] sync_state（替代 sync_state.json）
function loadSyncState() {
  const row = getDb().prepare('SELECT * FROM sync_state WHERE id=1').get();
  return row ? { lastRunAt: row.last_run_at, lastResult: parseJson(row.last_result_json, null) } : { lastRunAt: null, lastResult: null };
}
function saveSyncState(state) {
  getDb().prepare('INSERT INTO sync_state (id,last_run_at,last_result_json) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET last_run_at=?,last_result_json=?')
    .run(state.lastRunAt, stringifyJson(state.lastResult), state.lastRunAt, stringifyJson(state.lastResult));
}

// [P3-T1] sync_config（git 同步配置，新表）
function getSyncConfig() {
  const row = getDb().prepare('SELECT * FROM sync_config WHERE id=1').get();
  return row ? { remoteUrl: row.remote_url, branch: row.branch || 'main', authorName: row.author_name, authorEmail: row.author_email } : { remoteUrl: '', branch: 'main', authorName: '', authorEmail: '' };
}
function saveSyncConfig(cfg) {
  getDb().prepare('INSERT INTO sync_config (id,remote_url,branch,author_name,author_email,updated_at) VALUES (1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET remote_url=?,branch=?,author_name=?,author_email=?,updated_at=?')
    .run(cfg.remoteUrl || '', cfg.branch || 'main', cfg.authorName || '', cfg.authorEmail || '', new Date().toISOString(),
         cfg.remoteUrl || '', cfg.branch || 'main', cfg.authorName || '', cfg.authorEmail || '', new Date().toISOString());
}

// [P3-T1] secrets（模型 API Key）— 独立 JSON 文件，不进 DB
function loadSecrets() {
  try { return JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')); } catch { return { apiKeys: {} }; }
}
function saveSecrets(secrets) {
  const tmp = SECRETS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(secrets, null, 2), 'utf8');
  fs.renameSync(tmp, SECRETS_FILE);
}

// [P3-T2] tokens 多 token 管理（替代 .vault-token 单值）
function hashToken(plaintext) {
  return crypto.createHash('sha256').update(String(plaintext)).digest('hex');
}
function initTokens() {
  const conn = getDb();
  const count = conn.prepare('SELECT COUNT(*) AS n FROM tokens WHERE revoked=0').get().n;
  if (count > 0) return null;
  const plaintext = crypto.randomBytes(16).toString('hex');
  const id = 'tok-' + Date.now();
  conn.prepare('INSERT INTO tokens (id,name,token_hash,scope,created_at) VALUES (?,?,?,?,?)')
    .run(id, 'admin', hashToken(plaintext), 'admin', new Date().toISOString());
  return plaintext; // 仅此一次返回明文
}
function findTokenByValue(plaintext) {
  if (!plaintext) return null;
  const row = getDb().prepare('SELECT * FROM tokens WHERE token_hash=? AND revoked=0').get(hashToken(plaintext));
  if (!row) return null;
  getDb().prepare('UPDATE tokens SET last_used_at=? WHERE id=?').run(new Date().toISOString(), row.id);
  return { id: row.id, name: row.name, scope: row.scope, createdAt: row.created_at, lastUsedAt: row.last_used_at };
}
function listTokens() {
  return getDb().prepare('SELECT id,name,scope,created_at,last_used_at,revoked FROM tokens ORDER BY datetime(created_at) DESC').all()
    .map(r => ({ ...r, lastUsedAt: r.last_used_at, createdAt: r.created_at }));
}
function createToken(name, scope) {
  const plaintext = crypto.randomBytes(16).toString('hex');
  const id = 'tok-' + Date.now();
  getDb().prepare('INSERT INTO tokens (id,name,token_hash,scope,created_at) VALUES (?,?,?,?,?)')
    .run(id, name || 'token', hashToken(plaintext), ['read', 'write', 'admin'].includes(scope) ? scope : 'read', new Date().toISOString());
  return { id, name, plaintext, scope };
}
function revokeToken(id) {
  getDb().prepare('UPDATE tokens SET revoked=1 WHERE id=?').run(id);
}

// [P3-T2] audit_log 审计日志
function writeAudit(entry) {
  getDb().prepare('INSERT INTO audit_log (timestamp,token_id,token_name,action,resource_id,ip,detail) VALUES (?,?,?,?,?,?,?)')
    .run(entry.timestamp || new Date().toISOString(), entry.tokenId || null, entry.tokenName || null,
         entry.action, entry.resourceId || null, entry.ip || null, entry.detail || null);
}
function listAudit(limit = 100, offset = 0) {
  return getDb().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset)
    .map(r => ({ id: r.id, timestamp: r.timestamp, tokenId: r.token_id, tokenName: r.token_name, action: r.action, resourceId: r.resource_id, ip: r.ip, detail: r.detail }));
}

module.exports = {
  DB_FILE, SECRETS_FILE, getDb, migrateSchema,
  loadData, saveData, saveNote, deleteNote, getNote,
  saveLink, clearLinks, listLinks,
  listChunks, saveChunkEmbedding, replaceChunks,
  loadArchiveProposals, saveArchiveProposal, saveArchiveProposals, deleteArchiveProposal, acceptArchiveProposal,
  loadMcpEvents, saveMcpEvents, recordMcpEvent,
  loadSyncState, saveSyncState, getSyncConfig, saveSyncConfig,
  loadSecrets, saveSecrets,
  hashToken, initTokens, findTokenByValue, listTokens, createToken, revokeToken,
  writeAudit, listAudit
};
