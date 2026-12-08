// [P3-T1][P1-T1][P2-T1][P2-T2][P2-T3][P3-T1] store.js — SQLite 数据访问层
// 接替 Phase 1/2 的 vault_data.json / vault_index.json / vault_archive_proposals.json /
// vault_mcp_events.json / sync_state.json / .vault-token，统一由 vault.db 管理。
// 接口与原 server.js 调用点同构（loadData/saveData/loadArchiveProposals/...），
// server.js 只需把 require 替换为本模块，业务逻辑不变。
//
// [P1-T1] 向量采用 sqlite-vec（vec0 虚拟表）持久化存储，不再依赖内存 hnswlib 重建。
// [P2-T1] notes 增加时间感知字段（valid_from/valid_until/supersedes_id）。
// [P2-T2] links 增加 rel_type（similar|supersedes|contradicts|part-of）。
// [P2-T3] 新增 entities 表（实体抽取）+ jobs 表（异步消化队列）+ handoffs 表（会话交接）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let Database = null;
try { Database = require('better-sqlite3'); } catch (e) {
  throw new Error('[AI Vault] better-sqlite3 未安装。请运行 npm install better-sqlite3（需 node-gyp 或预编译二进制）。原始错误：' + e.message);
}

// [P1-T1] sqlite-vec 扩展：提供 vec0 虚拟表用于持久化向量索引
let sqliteVec = null;
try { sqliteVec = require('sqlite-vec'); } catch (e) {
  console.warn('[AI Vault] sqlite-vec 未安装，向量将回退到内存 hnswlib/线性模式:', e.message);
}

// [任务C] 数据目录抽象：所有运行期数据文件（DB/密钥/token/日志/导出）统一位于 DATA_DIR 下，
// 默认 __dirname（行为与历史完全一致）；容器部署时设为挂载卷路径（如 /data）。
const DATA_DIR = process.env.AI_VAULT_DATA_DIR ? path.resolve(process.env.AI_VAULT_DATA_DIR) : __dirname;
if (DATA_DIR !== __dirname) { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { console.warn('[AI Vault] AI_VAULT_DATA_DIR 创建失败:', e.message); } }

// [安全红线] 严禁测试直接在主库 vault.db 上运行
const isTestExecution = process.env.NODE_ENV === 'test' ||
  process.argv.some(arg => arg.includes('tests' + path.sep) || arg.includes('tests/') || arg.endsWith('.test.js') || arg.includes('regression'));
if (isTestExecution && !process.env.AI_VAULT_DB) {
  throw new Error(
    '[AI Vault FATAL] Test execution detected without AI_VAULT_DB set. ' +
    'Running tests directly against the production database (vault.db) is strictly prohibited. ' +
    'Please set process.env.AI_VAULT_DB to an isolated temporary database path before requiring store/server.'
  );
}

const DB_FILE = process.env.AI_VAULT_DB || path.join(DATA_DIR, 'vault.db');
const SECRETS_FILE = path.join(DATA_DIR, 'vault_secrets.json'); // [P3-T1] 密钥独立文件，不进 DB 避免被同步
const EMBEDDING_DIMENSION = 512;
const EMBEDDING_BYTES = EMBEDDING_DIMENSION * Float32Array.BYTES_PER_ELEMENT;

// [P3-T1] 单例连接（WAL + busy_timeout），全进程共享
let db = null;
function getDb() {
  if (db) return db;
  db = new Database(DB_FILE);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  // [P1-T1] 加载 sqlite-vec 扩展（若可用）
  if (sqliteVec) {
    try { sqliteVec.load(db); } catch (e) { console.warn('[AI Vault] sqlite-vec load failed:', e.message); }
  }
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

// [P3-T1][P1-T1][P2-T1][P2-T2][P2-T3][P3-T1] Schema
// 原有表 + 新增/扩展：
//   notes: + valid_from, valid_until, supersedes_id（时间感知）
//   links: + rel_type（关系类型化）
//   chunk_embeddings: vec0 虚拟表（sqlite-vec 持久化向量索引）
//   entities: 实体抽取结果
//   entity_links: 实体-笔记关联
//   jobs: 异步消化队列
//   handoffs: 会话交接文档
function migrateSchema(conn = getDb()) {
  // [P3-T2] 重试包装：SQLite 在并发启动时可能锁表，busy_timeout=5000ms 已设
  // 但 ALTER TABLE 等写操作仍可能触发 SQLITE_BUSY，加 3 次指数退避重试
  // 支持两种调用方式：
  // 1. SQL 字符串：execWithRetry('CREATE TABLE ...', 'label')
  // 2. 函数回调：execWithRetry(() => transaction.immediate(), 'label')
  const maxAttempts = 3;
  const baseDelayMs = 1000;
  function execWithRetry(operation, label) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (typeof operation === 'function') {
          operation();
        } else if (typeof operation === 'string') {
          conn.exec(operation);
        } else {
          throw new TypeError(
            `Unsupported migration operation type for ${label}: ${typeof operation}`
          );
        }
        return;
      } catch (e) {
        if (attempt === maxAttempts) {
          e.message = `[${label}] ${e.message}`;
          throw e;
        }
        if (e.code !== 'SQLITE_BUSY' && e.code !== 'SQLITE_LOCKED') throw e;
        const delay = baseDelayMs * attempt;
        console.warn(`[AI Vault] migrateSchema: ${label} blocked (attempt ${attempt}/${maxAttempts}), retrying in ${delay}ms`);
        // busy-wait sleep via sync I/O (no external dep)
        const end = Date.now() + delay;
        while (Date.now() < end) { /* spin */ }
      }
    }
  }
  execWithRetry(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      color TEXT,
      brain_enabled INTEGER DEFAULT 1,
      continuous_archive INTEGER DEFAULT 0,
      model_preference TEXT DEFAULT '默认',
      settings_json TEXT,
      location_json TEXT,
      merged_into TEXT,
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
      pin INTEGER DEFAULT 0,
      hit_count INTEGER DEFAULT 0,
      last_hit_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      valid_from TEXT,
      valid_until TEXT,
      supersedes_id TEXT,
      source_location_json TEXT,
      FOREIGN KEY (project_id) REFERENCES projects(id)
    );
    `);
    const notesSchemaCols = conn.prepare('PRAGMA table_info(notes)').all().map(c => c.name);
    const projectSchemaCols = conn.prepare('PRAGMA table_info(projects)').all().map(c => c.name);
    if (!projectSchemaCols.includes('location_json')) execWithRetry('ALTER TABLE projects ADD COLUMN location_json TEXT', 'projects.location_json');
    if (!projectSchemaCols.includes('merged_into')) execWithRetry('ALTER TABLE projects ADD COLUMN merged_into TEXT', 'projects.merged_into');
    if (!projectSchemaCols.includes('code_index_status')) execWithRetry("ALTER TABLE projects ADD COLUMN code_index_status TEXT DEFAULT 'pending'", 'projects.code_index_status');
    if (!projectSchemaCols.includes('code_index_last_synced_at')) execWithRetry('ALTER TABLE projects ADD COLUMN code_index_last_synced_at TEXT', 'projects.code_index_last_synced_at');
    if (!projectSchemaCols.includes('code_index_node_count')) execWithRetry('ALTER TABLE projects ADD COLUMN code_index_node_count INTEGER DEFAULT 0', 'projects.code_index_node_count');
    if (!projectSchemaCols.includes('code_index_edge_count')) execWithRetry('ALTER TABLE projects ADD COLUMN code_index_edge_count INTEGER DEFAULT 0', 'projects.code_index_edge_count');
    if (!notesSchemaCols.includes('hash')) execWithRetry('ALTER TABLE notes ADD COLUMN hash TEXT', 'notes.hash');
    if (!notesSchemaCols.includes('pin')) execWithRetry('ALTER TABLE notes ADD COLUMN pin INTEGER DEFAULT 0', 'notes.pin');
    if (!notesSchemaCols.includes('hit_count')) execWithRetry('ALTER TABLE notes ADD COLUMN hit_count INTEGER DEFAULT 0', 'notes.hit_count');
    if (!notesSchemaCols.includes('last_hit_at')) execWithRetry('ALTER TABLE notes ADD COLUMN last_hit_at TEXT', 'notes.last_hit_at');
    // [EvoX] 经验复用效果追踪字段：helpful_count, unhelpful_count, last_feedback_at
    if (!notesSchemaCols.includes('helpful_count')) execWithRetry('ALTER TABLE notes ADD COLUMN helpful_count INTEGER DEFAULT 0', 'notes.helpful_count');
    if (!notesSchemaCols.includes('unhelpful_count')) execWithRetry('ALTER TABLE notes ADD COLUMN unhelpful_count INTEGER DEFAULT 0', 'notes.unhelpful_count');
    if (!notesSchemaCols.includes('last_feedback_at')) execWithRetry('ALTER TABLE notes ADD COLUMN last_feedback_at TEXT', 'notes.last_feedback_at');
    // [P0] kind_tier: fleeting/literature/permanent 三层分类，与 kind 正交
    if (!notesSchemaCols.includes('kind_tier')) execWithRetry("ALTER TABLE notes ADD COLUMN kind_tier TEXT DEFAULT 'literature'", 'notes.kind_tier');
    // [P0] merged_to: 归并动作的目标 note_id，用于追溯
    if (!notesSchemaCols.includes('merged_to')) execWithRetry('ALTER TABLE notes ADD COLUMN merged_to TEXT', 'notes.merged_to');
    // [P1] MOC 数据模型：auto_generated 标记生成物；derived_from 存 JSON {scopeKey,setHash,baseIds,baseCount,generatedAt,llm}
    if (!notesSchemaCols.includes('auto_generated')) execWithRetry('ALTER TABLE notes ADD COLUMN auto_generated INTEGER DEFAULT 0', 'notes.auto_generated');
    if (!notesSchemaCols.includes('derived_from')) execWithRetry('ALTER TABLE notes ADD COLUMN derived_from TEXT', 'notes.derived_from');
    if (!notesSchemaCols.includes('source_location_json')) execWithRetry('ALTER TABLE notes ADD COLUMN source_location_json TEXT', 'notes.source_location_json');
    // [P0] sync_state.files_json：P3-T1 迁移时每文件 hash/noteId 追踪被整表丢弃（server 侧 files 恒空），
    // 导致每轮 session-sync 全量重处理全部会话文件——2026-08-19 回归测试 S10 暴露的真正根因。
    // 全新库走 CREATE TABLE 自带 files_json；旧库（建表早于本改动）走下方 ALTER 补列
    const syncStateCols = getDb().prepare('PRAGMA table_info(sync_state)').all().map(c => c.name);
    if (syncStateCols.length > 0 && !syncStateCols.includes('files_json')) execWithRetry('ALTER TABLE sync_state ADD COLUMN files_json TEXT', 'sync_state.files_json');
    execWithRetry("CREATE INDEX IF NOT EXISTS idx_notes_kind_tier ON notes(kind_tier)", 'idx_notes_kind_tier');
    conn.exec(`
    CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project_id);
    CREATE INDEX IF NOT EXISTS idx_notes_project_hash ON notes(project_id, hash);
    CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      heading TEXT,
      text TEXT,
      hash TEXT,
      seq INTEGER DEFAULT 0,
      embedding BLOB,
      hit_count INTEGER DEFAULT 0,
      last_hit_at TEXT,
      FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(id)
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_note ON chunks(note_id);
    CREATE TABLE IF NOT EXISTS links (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'semantic',
      rel_type TEXT DEFAULT 'similar',
      score REAL DEFAULT 0,
      similarity REAL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (source_id, target_id, type)
    );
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
      created_at TEXT NOT NULL,
      inferred_project_id TEXT,
      inferred_confidence TEXT,
      inferred_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_archive_queue_project_status ON archive_queue(project_id, status);
    CREATE INDEX IF NOT EXISTS idx_archive_queue_status_created ON archive_queue(status, created_at);
    -- 归档草稿的近似重复候选。仅保存元数据相似度与引用，不保存/修改记忆正文。
    CREATE TABLE IF NOT EXISTS archive_review_candidates (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      proposal_a_id TEXT NOT NULL,
      proposal_b_id TEXT NOT NULL,
      summary_similarity REAL NOT NULL,
      tag_similarity REAL NOT NULL,
      kind_match INTEGER NOT NULL DEFAULT 0,
      score REAL NOT NULL,
      reasons_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      reviewed_at TEXT,
      review_resolution TEXT,
      UNIQUE(project_id, proposal_a_id, proposal_b_id)
    );
    CREATE INDEX IF NOT EXISTS idx_archive_review_candidates_project_status
      ON archive_review_candidates(project_id, status, updated_at DESC);
    CREATE TABLE IF NOT EXISTS sync_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      last_run_at TEXT,
      last_result_json TEXT,
      files_json TEXT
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
    CREATE TABLE IF NOT EXISTS vector_sync_failures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chunk_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      error TEXT NOT NULL,
      attempted_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_vector_sync_failures_chunk ON vector_sync_failures(chunk_id, resolved_at);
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
    -- [P2-T3] 实体抽取表
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT DEFAULT 'concept',
      aliases_json TEXT,
      project_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name);
    CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type);
    -- [P2-T3] 实体-笔记关联
    CREATE TABLE IF NOT EXISTS entity_links (
      entity_id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      mention_count INTEGER DEFAULT 1,
      created_at TEXT NOT NULL,
      PRIMARY KEY (entity_id, note_id)
    );
    -- [P2-T5] 异步消化队列
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      payload_json TEXT,
      status TEXT DEFAULT 'pending',
      retry_count INTEGER DEFAULT 0,
      error TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
    -- [P3-T1] 会话交接文档
    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      content TEXT,
      supersedes_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_handoffs_project ON handoffs(project_id);
    -- [Phase 2] 使用统计与埋点表
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      schema_version INTEGER NOT NULL DEFAULT 1,
      event_type TEXT NOT NULL,
      source TEXT,
      project_id TEXT,
      note_id TEXT,
      connection_id TEXT,
      model TEXT,
      success INTEGER NOT NULL DEFAULT 1,
      duration_ms INTEGER,
      result_count INTEGER,
      error_code TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_usage_events_event_type ON usage_events(event_type);
    CREATE INDEX IF NOT EXISTS idx_usage_events_created_at ON usage_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_events_project_id ON usage_events(project_id);
    CREATE INDEX IF NOT EXISTS idx_usage_events_success ON usage_events(success);
    -- [model-fallback] 模型级冷却；连接级冷却仍写 chat_model_pool.cooldown_until
    CREATE TABLE IF NOT EXISTS chat_model_cooldown (
      connection_id TEXT NOT NULL,
      model TEXT NOT NULL,
      cooldown_until TEXT NOT NULL,
      reason TEXT,
      last_error TEXT,
      last_error_at TEXT,
      fail_count INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (connection_id, model)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_model_cooldown_until ON chat_model_cooldown(cooldown_until);
  `);
  const syncSettingsCols = conn.prepare('PRAGMA table_info(sync_settings)').all().map(c => c.name);
  if (!syncSettingsCols.includes('telemetry_enabled')) execWithRetry('ALTER TABLE sync_settings ADD COLUMN telemetry_enabled INTEGER DEFAULT 1', 'sync_settings.telemetry_enabled');
  // [P1-T4-fix] 纯增量迁移：archive_queue 增加 fingerprint 列、superseded_by 列 + partial unique index（仅约束 pending）
  const archiveQueueCols = conn.prepare('PRAGMA table_info(archive_queue)').all().map(c => c.name);
  if (!archiveQueueCols.includes('fingerprint')) execWithRetry('ALTER TABLE archive_queue ADD COLUMN fingerprint TEXT', 'archive_queue.fingerprint');
  if (!archiveQueueCols.includes('superseded_by')) execWithRetry('ALTER TABLE archive_queue ADD COLUMN superseded_by TEXT', 'archive_queue.superseded_by');
  if (!archiveQueueCols.includes('inferred_project_id')) execWithRetry('ALTER TABLE archive_queue ADD COLUMN inferred_project_id TEXT', 'archive_queue.inferred_project_id');
  if (!archiveQueueCols.includes('inferred_confidence')) execWithRetry('ALTER TABLE archive_queue ADD COLUMN inferred_confidence TEXT', 'archive_queue.inferred_confidence');
  if (!archiveQueueCols.includes('inferred_reason')) execWithRetry('ALTER TABLE archive_queue ADD COLUMN inferred_reason TEXT', 'archive_queue.inferred_reason');
  execWithRetry('DROP INDEX IF EXISTS idx_archive_queue_fingerprint', 'drop_legacy_archive_queue_fingerprint_idx');
  try {
    execWithRetry('CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_queue_pending_fingerprint ON archive_queue(project_id, fingerprint) WHERE status = \'pending\' AND fingerprint IS NOT NULL', 'idx_archive_queue_pending_fingerprint');
  } catch (e) {
    console.warn('[AI Vault] Note: idx_archive_queue_pending_fingerprint creation deferred (duplicate pending proposals present). Run cleanup script first.');
  }
  // [P2-T5-fix] 纯增量迁移：jobs 队列闭环字段（attempts/max_attempts/run_after/locked_at/last_error）
  const jobCols = conn.prepare('PRAGMA table_info(jobs)').all().map(c => c.name);
  if (!jobCols.includes('attempts')) execWithRetry('ALTER TABLE jobs ADD COLUMN attempts INTEGER DEFAULT 0', 'jobs.attempts');
  if (!jobCols.includes('max_attempts')) execWithRetry('ALTER TABLE jobs ADD COLUMN max_attempts INTEGER DEFAULT 3', 'jobs.max_attempts');
  if (!jobCols.includes('run_after')) execWithRetry('ALTER TABLE jobs ADD COLUMN run_after TEXT', 'jobs.run_after');
  if (!jobCols.includes('locked_at')) execWithRetry('ALTER TABLE jobs ADD COLUMN locked_at TEXT', 'jobs.locked_at');
  if (!jobCols.includes('last_error')) execWithRetry('ALTER TABLE jobs ADD COLUMN last_error TEXT', 'jobs.last_error');
  execWithRetry('CREATE INDEX IF NOT EXISTS idx_jobs_poll ON jobs(status, run_after)', 'idx_jobs_poll');
  // [M1-fix] 纯增量迁移：notes 表时间感知字段（valid_from/valid_until/supersedes_id）
  const noteCols = conn.prepare('PRAGMA table_info(notes)').all().map(c => c.name);
  if (!noteCols.includes('valid_from')) execWithRetry('ALTER TABLE notes ADD COLUMN valid_from TEXT', 'notes.valid_from');
  if (!noteCols.includes('valid_until')) execWithRetry('ALTER TABLE notes ADD COLUMN valid_until TEXT', 'notes.valid_until');
  if (!noteCols.includes('supersedes_id')) execWithRetry('ALTER TABLE notes ADD COLUMN supersedes_id TEXT', 'notes.supersedes_id');
  execWithRetry('CREATE INDEX IF NOT EXISTS idx_notes_valid ON notes(valid_from, valid_until)', 'idx_notes_valid');
  // [M1-fix] 纯增量迁移：links 表 rel_type 列 + 索引（CREATE INDEX 须放 ALTER 后，避免对已有 DB 引用不存在的列）
  const linkCols = conn.prepare('PRAGMA table_info(links)').all().map(c => c.name);
  if (!linkCols.includes('rel_type')) execWithRetry("ALTER TABLE links ADD COLUMN rel_type TEXT DEFAULT 'similar'", 'links.rel_type');
  execWithRetry('CREATE INDEX IF NOT EXISTS idx_links_source ON links(source_id)', 'idx_links_source');
  execWithRetry('CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_id)', 'idx_links_target');
  execWithRetry('CREATE INDEX IF NOT EXISTS idx_links_rel ON links(rel_type)', 'idx_links_rel');
  const chunkSchemaCols = conn.prepare('PRAGMA table_info(chunks)').all().map(c => c.name);
  if (!chunkSchemaCols.includes('hit_count')) execWithRetry('ALTER TABLE chunks ADD COLUMN hit_count INTEGER DEFAULT 0', 'chunks.hit_count');
  if (!chunkSchemaCols.includes('last_hit_at')) execWithRetry('ALTER TABLE chunks ADD COLUMN last_hit_at TEXT', 'chunks.last_hit_at');
  // [project-isolation Phase A] chunks 增量扩展：加冗余 project_id、事务回填、强校验、索引与一致性触发器。
  const chunkCols = conn.prepare('PRAGMA table_info(chunks)').all().map(c => c.name);
  if (!chunkCols.includes('project_id')) execWithRetry('ALTER TABLE chunks ADD COLUMN project_id TEXT', 'chunks.project_id');
  execWithRetry('CREATE INDEX IF NOT EXISTS idx_chunks_project ON chunks(project_id)', 'idx_chunks_project');
  execWithRetry('CREATE INDEX IF NOT EXISTS idx_archive_queue_project_status ON archive_queue(project_id, status)', 'idx_archive_queue_project_status');
  execWithRetry('CREATE INDEX IF NOT EXISTS idx_archive_queue_status_created ON archive_queue(status, created_at)', 'idx_archive_queue_status_created');
  const needsChunksProjectBackfill = conn.prepare("SELECT 1 FROM chunks WHERE project_id IS NULL OR TRIM(project_id) = '' LIMIT 1").get();
  if (needsChunksProjectBackfill) {
  const backfillChunksProject = conn.transaction(() => {
    conn.prepare(`
      UPDATE chunks
      SET project_id = (SELECT notes.project_id FROM notes WHERE notes.id = chunks.note_id)
      WHERE project_id IS NULL OR TRIM(project_id) = ''
    `).run();
    const invalid = conn.prepare(`
      SELECT COUNT(*) AS n
      FROM chunks c
      LEFT JOIN notes n ON n.id = c.note_id
      WHERE n.id IS NULL
         OR c.project_id IS NULL
         OR TRIM(c.project_id) = ''
         OR c.project_id <> n.project_id
    `).get().n;
    if (invalid !== 0) {
      throw new Error(`[AI Vault] chunks.project_id migration verification failed: ${invalid} invalid rows`);
    }
  });
  // [FIX] 使用 execWithRetry 包裹 backfillChunksProject，防止 SQLITE_BUSY 导致启动崩溃
  execWithRetry(() => backfillChunksProject.immediate(), 'backfillChunksProject');
  }
  // ── Progress Map：三张纯增量表 + 查询索引（不改存量表结构） ──
  execWithRetry(`
    CREATE TABLE IF NOT EXISTS project_daily_progress (
      id                 TEXT PRIMARY KEY,
      project_id         TEXT NOT NULL,
      date               TEXT NOT NULL
                         CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      auto_summary       TEXT,
      edited_summary     TEXT,
      is_locked          INTEGER NOT NULL DEFAULT 0 CHECK (is_locked IN (0, 1)),
      source_note_ids    TEXT NOT NULL DEFAULT '[]',
      source_fingerprint TEXT,
      source_count       INTEGER NOT NULL DEFAULT 0,
      status             TEXT NOT NULL DEFAULT 'ok'
                         CHECK (status IN ('ok', 'empty', 'error')),
      model              TEXT,
      generated_at       TEXT,
      edited_at          TEXT,
      edited_by          TEXT,
      error              TEXT,
      updated_at         TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_progress_daily_project_date
      ON project_daily_progress(project_id, date);
    CREATE INDEX IF NOT EXISTS idx_progress_daily_date
      ON project_daily_progress(date DESC);

    CREATE TABLE IF NOT EXISTS project_plan_items (
      id             TEXT PRIMARY KEY,
      project_id     TEXT NOT NULL,
      title          TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'planned'
                     CHECK (status IN ('planned', 'in_progress', 'partial', 'blocked', 'done')),
      progress_note  TEXT,
      remaining_gaps TEXT,
      priority       INTEGER NOT NULL DEFAULT 3,
      sort_order     INTEGER NOT NULL DEFAULT 0,
      target_date    TEXT,
      completed_at   TEXT,
      source         TEXT NOT NULL DEFAULT 'manual'
                     CHECK (source IN ('manual', 'suggested')),
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id)
    );
    CREATE INDEX IF NOT EXISTS idx_progress_plan_project_status
      ON project_plan_items(project_id, status, sort_order);
    CREATE INDEX IF NOT EXISTS idx_progress_plan_project_sort
      ON project_plan_items(project_id, sort_order, created_at);

    CREATE TABLE IF NOT EXISTS project_plan_suggestions (
      id                TEXT PRIMARY KEY,
      project_id        TEXT NOT NULL,
      plan_item_id      TEXT NOT NULL,
      suggested_status  TEXT NOT NULL
                        CHECK (suggested_status IN ('planned', 'in_progress', 'partial', 'blocked', 'done')),
      reason            TEXT,
      evidence_note_ids TEXT NOT NULL DEFAULT '[]',
      created_at        TEXT NOT NULL,
      applied_at        TEXT,
      dismissed_at      TEXT,
      FOREIGN KEY (project_id) REFERENCES projects(id),
      FOREIGN KEY (plan_item_id) REFERENCES project_plan_items(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_progress_suggestion_pending
      ON project_plan_suggestions(project_id, plan_item_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_notes_project_created
      ON notes(project_id, created_at);
  `, 'progress_map_tables');
  execWithRetry(`
    CREATE TRIGGER IF NOT EXISTS trg_chunks_project_insert
    BEFORE INSERT ON chunks
    FOR EACH ROW
    WHEN NEW.project_id IS NULL
      OR TRIM(NEW.project_id) = ''
      OR NEW.project_id <> (SELECT project_id FROM notes WHERE id = NEW.note_id)
    BEGIN
      SELECT RAISE(ABORT, 'chunks.project_id must match notes.project_id');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_chunks_project_update
    BEFORE UPDATE OF note_id, project_id ON chunks
    FOR EACH ROW
    WHEN NEW.project_id IS NULL
      OR TRIM(NEW.project_id) = ''
      OR NEW.project_id <> (SELECT project_id FROM notes WHERE id = NEW.note_id)
    BEGIN
      SELECT RAISE(ABORT, 'chunks.project_id must match notes.project_id');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_notes_project_sync_chunks
    AFTER UPDATE OF project_id ON notes
    FOR EACH ROW
    WHEN NEW.project_id <> OLD.project_id
    BEGIN
      UPDATE chunks SET project_id = NEW.project_id WHERE note_id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_prevent_audit_log_delete
    BEFORE DELETE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit_log is append-only: deletes are strictly forbidden');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_prevent_audit_log_update
    BEFORE UPDATE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit_log is append-only: updates are strictly forbidden');
    END;
  `, 'trg_chunks_project_and_audit');
  // [P1-T1] 创建 vec0 虚拟表（若 sqlite-vec 可用）
  if (sqliteVec) {
    try {
      conn.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS chunk_embeddings USING vec0(
          chunk_id TEXT PRIMARY KEY,
          embedding FLOAT[512]
        );
      `);
    } catch (e) {
      console.warn('[AI Vault] vec0 table creation failed:', e.message);
    }
  }
}

// [P3-T1] JSON 辅助
function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}
function stringifyJson(value) { return value == null ? null : JSON.stringify(value); }

// [P3-T1] loadData — 与原 server.js loadData() 返回结构完全一致
function listProjects() {
  return getDb().prepare('SELECT * FROM projects ORDER BY created_at').all().map(rowToProject);
}

function loadData() {
  const conn = getDb();
  const projects = conn.prepare('SELECT * FROM projects ORDER BY created_at').all()
    .map(rowToProject);
  const notes = conn.prepare('SELECT * FROM notes ORDER BY updated_at DESC').all()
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

// Lightweight metadata for the Index page.  Deliberately avoids loading note
// bodies, chunk text, or the full inverted index into the Node process.
function getIndexSummary() {
  const rows = getDb().prepare(`
    SELECT n.id, n.project_id, n.title, n.kind, n.category, n.source,
           n.bytes, n.hash, n.updated_at, COALESCE(c.chunk_count, 0) AS chunk_count
    FROM notes n
    LEFT JOIN (
      SELECT note_id, COUNT(*) AS chunk_count
      FROM chunks
      GROUP BY note_id
    ) c ON c.note_id = n.id
    ORDER BY datetime(n.updated_at) DESC
  `).all();
  const documents = rows.map(row => ({
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    kind: row.kind || '知识',
    category: row.category || '未分类',
    source: row.source || '',
    bytes: Number(row.bytes || 0),
    hash: row.hash || '',
    updatedAt: row.updated_at,
    chunkCount: Number(row.chunk_count || 0)
  }));
  return {
    documents,
    documentCount: documents.length,
    chunkCount: documents.reduce((total, document) => total + document.chunkCount, 0),
    generatedAt: new Date().toISOString()
  };
}

// First-page note metadata.  Keep content and relationship generation out of
// the startup path; full note bodies remain available from GET /api/notes/:id.
function getNotesSummary(requestedProjectId) {
  const conn = getDb();
  const projects = conn.prepare('SELECT * FROM projects WHERE COALESCE(merged_into, \'\')=\'\' ORDER BY created_at').all().map(rowToProject);
  const projectId = projects.some(project => project.id === requestedProjectId)
    ? requestedProjectId
    : (projects.find(project => project.id === 'personal-vault')?.id || projects[0]?.id || 'personal-vault');
  const notes = conn.prepare(`
    SELECT id, project_id, title, kind, category, tags_json, source, bytes, hash,
           pin, hit_count, last_hit_at, helpful_count, unhelpful_count, last_feedback_at, created_at, updated_at, valid_from, valid_until,
           supersedes_id, kind_tier, merged_to, source_location_json, substr(content, 1, 120) AS snippet
    FROM notes
    WHERE project_id=? AND merged_to IS NULL AND COALESCE(supersedes_id,'')=''
    ORDER BY datetime(updated_at) DESC
  `).all(projectId).map(row => ({
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    kind: row.kind || '知识',
    category: row.category || '未分类',
    tags: parseJson(row.tags_json, []),
    source: row.source || '',
    bytes: Number(row.bytes || 0),
    hash: row.hash || '',
    pin: row.pin === 1,
    hitCount: Number(row.hit_count || 0),
    lastHitAt: row.last_hit_at || null,
    helpfulCount: Number(row.helpful_count || 0),
    unhelpfulCount: Number(row.unhelpful_count || 0),
    lastFeedbackAt: row.last_feedback_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    validFrom: row.valid_from || null,
    validUntil: row.valid_until || null,
    supersedesId: row.supersedes_id || null,
    kindTier: row.kind_tier || 'literature',
    mergedTo: row.merged_to || null,
    sourceLocation: parseJson(row.source_location_json, null),
    snippet: row.snippet || '',
    contentOmitted: true
  }));
  const categories = conn.prepare('SELECT name FROM categories ORDER BY name').all().map(row => row.name);
  return {
    projectId,
    notes,
    categories,
    projects,
    graph: { links: [], meta: { summary: true, explicit: 0, semantic: 0, suggested: 0, visibleLinks: 0, hiddenLinks: 0 } }
  };
}

// [C3] 归档问题清单（SQL 侧计算）：MCP get_archive_queue 的轻量数据源，不传输 content。
// 判定语义与 mcp-server.js archiveQueueNoteIssues 在 rowToNote 兜底后的结果一致：
// kind/category 在读取侧总有兜底值，因此实际可触发的 issue 为 缺标签/未分类/无双链。
function getNoteIssues(requestedProjectId) {
  const conn = getDb();
  const projectIds = conn.prepare('SELECT id FROM projects').all().map(row => row.id);
  const projectId = projectIds.includes(requestedProjectId)
    ? requestedProjectId
    : (projectIds.includes('personal-vault') ? 'personal-vault' : projectIds[0] || 'personal-vault');
  const rows = conn.prepare(`
    SELECT id, title,
      COALESCE(NULLIF(kind, ''), '知识') AS kind,
      CASE WHEN json_valid(tags_json) AND json_type(tags_json) = 'array'
        THEN CASE WHEN EXISTS (SELECT 1 FROM json_each(tags_json) WHERE TRIM(COALESCE(value, '')) <> '') THEN 0 ELSE 1 END
        ELSE 1 END AS no_tags,
      CASE WHEN COALESCE(NULLIF(category, ''), '未分类') = '未分类' THEN 1 ELSE 0 END AS no_category,
      CASE WHEN content LIKE '%[[%' THEN 0 ELSE 1 END AS no_links
    FROM notes
    WHERE project_id = ?
    ORDER BY datetime(updated_at) DESC
  `).all(projectId);
  const notes = rows.map(row => {
    const issues = [];
    if (row.no_tags) issues.push('缺少标签');
    if (row.no_category) issues.push('未分类');
    if (row.no_links) issues.push('未建立显式双链');
    return issues.length ? { id: row.id, title: row.title, kind: row.kind, issues } : null;
  }).filter(Boolean);
  return { projectId, notes };
}

// [C5] 系统总览的笔记侧统计（SQL 聚合）：替代 buildSystemOverview 对全量 notes 的 JS 遍历。
// 语义对齐 JS 版：kind 空串回退 '知识'；project_id 空串回退 'personal-vault'；
// totalTags 等价 JS 的 Set<String(tag)>（json_each 展开后按文本去重）；tags_json 非法的行在 JS 侧 parse 回退 []，SQL 侧用 CTE 排除。
function getOverviewNoteStats() {
  const conn = getDb();
  const totalNotes = conn.prepare('SELECT COUNT(*) AS c FROM notes').get().c;
  const nowIso = new Date().toISOString();
  const validityRow = conn.prepare(`
    SELECT 
      SUM(CASE WHEN valid_until IS NULL OR valid_until > ? THEN 1 ELSE 0 END) AS active_notes,
      SUM(CASE WHEN valid_until IS NOT NULL AND valid_until <= ? THEN 1 ELSE 0 END) AS expired_notes
    FROM notes
  `).get(nowIso, nowIso);
  const activeNotes = validityRow?.active_notes || 0;
  const expiredNotes = validityRow?.expired_notes || 0;
  const kindRows = conn.prepare(`SELECT COALESCE(NULLIF(kind, ''), '知识') AS kind, COUNT(*) AS c FROM notes GROUP BY 1`).all();
  const communityCounts = {};
  for (const row of kindRows) communityCounts[row.kind] = row.c;
  const totalTags = conn.prepare(`
    WITH valid AS (SELECT tags_json FROM notes WHERE json_valid(tags_json) AND json_type(tags_json) = 'array')
    SELECT COUNT(DISTINCT CAST(value AS TEXT)) AS c FROM valid, json_each(valid.tags_json)
  `).get().c;
  const perProject = conn.prepare(`
    SELECT COALESCE(NULLIF(project_id, ''), 'personal-vault') AS project_id, COUNT(*) AS note_count, MAX(updated_at) AS updated_at
    FROM notes GROUP BY 1
  `).all();
  return { totalNotes, activeNotes, expiredNotes, communityCounts, totalKinds: kindRows.length, totalTags, perProject };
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
    location: parseJson(row.location_json, null),
    mergedInto: row.merged_into || null,
    createdAt: row.created_at,
    codeIndexStatus: row.code_index_status || 'pending',
    codeIndexLastSyncedAt: row.code_index_last_synced_at || null,
    codeIndexNodeCount: Number(row.code_index_node_count || 0),
    codeIndexEdgeCount: Number(row.code_index_edge_count || 0)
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
    pin: row.pin === 1,
    hitCount: Number(row.hit_count || 0),
    lastHitAt: row.last_hit_at || null,
    helpfulCount: Number(row.helpful_count || 0),
    unhelpfulCount: Number(row.unhelpful_count || 0),
    lastFeedbackAt: row.last_feedback_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    validFrom: row.valid_from || null,
    validUntil: row.valid_until || null,
    supersedesId: row.supersedes_id || null,
    kindTier: row.kind_tier || 'literature',
    mergedTo: row.merged_to || null,
    autoGenerated: row.auto_generated === 1,
    derivedFrom: parseJson(row.derived_from, null),
    sourceLocation: parseJson(row.source_location_json, null)
  };
}

// [P3-T1] saveData — 整体覆写（与原 saveData 语义一致），全事务
function saveData(data) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    if (data.projects) {
      const upsertProject = conn.prepare(`INSERT INTO projects (id,name,description,color,brain_enabled,continuous_archive,model_preference,settings_json,location_json,merged_into,created_at)
        VALUES (@id,@name,@description,@color,@brain_enabled,@continuous_archive,@model_preference,@settings_json,@location_json,@merged_into,@created_at)
        ON CONFLICT(id) DO UPDATE SET name=@name,description=@description,color=@color,brain_enabled=@brain_enabled,continuous_archive=@continuous_archive,model_preference=@model_preference,settings_json=@settings_json,location_json=@location_json,merged_into=@merged_into`);
      // [P0-fix] 移除 projects 差集 DELETE：无删除项目 API，该语句唯一作用是过时快照回写时吞掉新建项目行
      data.projects.forEach(p => {
        upsertProject.run({
          id: p.id, name: p.name || '未命名', description: p.description || '', color: p.color || '#55b8ff',
          brain_enabled: p.brainEnabled !== false ? 1 : 0, continuous_archive: p.continuousArchive ? 1 : 0,
          model_preference: p.modelPreference || '默认', settings_json: stringifyJson(p.settings || {}), location_json: p.location ? stringifyJson(p.location) : null,
          merged_into: p.mergedInto || null, created_at: p.createdAt || new Date().toISOString()
        });
      });
    }
    if (data.notes) {
      const upsertNote = conn.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,valid_from,valid_until,supersedes_id,kind_tier,merged_to,auto_generated,derived_from,source_location_json)
        VALUES (@id,@project_id,@title,@kind,@category,@content,@tags_json,@source,@bytes,@hash,@pin,@hit_count,@last_hit_at,@created_at,@updated_at,@valid_from,@valid_until,@supersedes_id,@kind_tier,@merged_to,@auto_generated,@derived_from,@source_location_json)
        ON CONFLICT(id) DO UPDATE SET project_id=@project_id,title=@title,kind=@kind,category=@category,content=@content,tags_json=@tags_json,source=@source,bytes=@bytes,hash=@hash,pin=@pin,hit_count=@hit_count,last_hit_at=@last_hit_at,updated_at=@updated_at,valid_from=@valid_from,valid_until=@valid_until,supersedes_id=@supersedes_id,kind_tier=@kind_tier,merged_to=@merged_to,auto_generated=@auto_generated,derived_from=@derived_from,source_location_json=@source_location_json`);
      // [P0-fix] 移除差集 DELETE：async 长任务持有过时快照时全量回写会物理吞掉快照外新写入的行
      // （首例受害者 moc-msvo487a，见 audit 2026-08-16）。saveData 仅做 UPSERT；
      // 行删除必须走显式 deleteNote（带 note_delete 审计），孤儿 chunks 由 chunk 重建/维护任务清理。
      data.notes.forEach((n, idx) => {
        if (!n || typeof n !== 'object') {
          throw new Error(`[AI Vault] saveData: note at index ${idx} is not an object`);
        }
        if (!n.id || typeof n.id !== 'string' || n.id.trim() === '') {
          console.error(`[AI Vault] saveData rejected: note at index ${idx} has missing or empty id (title="${n?.title || ''}")`);
          throw new Error(`[AI Vault] saveData: note at index ${idx} has missing or empty id (title="${n?.title || ''}")`);
        }
        upsertNote.run({
          id: n.id.trim(), project_id: n.projectId || 'personal-vault', title: n.title || '无标题', kind: n.kind || '知识',
          category: n.category || '未分类', content: n.content || '', tags_json: stringifyJson(n.tags || []),
          source: n.source || '', bytes: n.bytes || Buffer.byteLength(String(n.content || ''), 'utf8'),
          hash: n.hash || computeContentHash(n.content), pin: n.pin === true ? 1 : 0, hit_count: Number(n.hitCount || 0), last_hit_at: n.lastHitAt || null, helpful_count: n.helpfulCount !== undefined ? Number(n.helpfulCount) : null, unhelpful_count: n.unhelpfulCount !== undefined ? Number(n.unhelpfulCount) : null, last_feedback_at: n.lastFeedbackAt || null, created_at: n.createdAt || new Date().toISOString(), updated_at: n.updatedAt || new Date().toISOString(),
          valid_from: n.validFrom || null, valid_until: n.validUntil || null, supersedes_id: n.supersedesId || null,
          kind_tier: n.kindTier || 'literature', merged_to: n.mergedTo || null,
          auto_generated: n.autoGenerated === true ? 1 : 0, derived_from: n.derivedFrom ? stringifyJson(n.derivedFrom) : null,
          source_location_json: n.sourceLocation ? stringifyJson(n.sourceLocation) : null
        });
      });
    }
    if (data.categories) {
      // [P0-fix] 移除整表清空重写（旧快照会吞掉期间新增分类）；只增不删，孤儿分类由维护任务清理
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
      // [P0-fix] 移除整表清空重写（旧快照吞掉期间新增否决记录会使已否决推荐复活）。
      // 环形保留窗口 200 条（规则4 例外）：INSERT 后按 created_at 显式修剪至最新 200 条
      const ins = conn.prepare('INSERT OR IGNORE INTO rejected_links (source_id,target_id,created_at) VALUES (?,?,?)');
      data.rejectedLinks.forEach(r => ins.run(r.from, r.to, r.createdAt || new Date().toISOString()));
      conn.prepare('DELETE FROM rejected_links WHERE rowid NOT IN (SELECT rowid FROM rejected_links ORDER BY created_at DESC LIMIT 200)').run();
    }
  });
  tx();
}

// [P3-T1][P2-T1] 变更通知与单笔记增删
const noteChangeListeners = new Set();
function addNoteChangeListener(fn) {
  noteChangeListeners.add(fn);
  return () => noteChangeListeners.delete(fn);
}
function notifyNoteChange(noteOrId, action) {
  for (const fn of noteChangeListeners) {
    try { fn(noteOrId, action); } catch (e) { console.warn('[AI Vault] noteChangeListener error:', e.message); }
  }
}

// [P3-T1][P2-T1] 单笔记增删（避免全量 saveData 的开销）
function saveNote(note) {
  if (!note || typeof note !== 'object') {
    throw new Error('[AI Vault] saveNote: note object is required');
  }
  if (!note.id || typeof note.id !== 'string' || note.id.trim() === '') {
    console.error(`[AI Vault] saveNote rejected: note.id is required and cannot be null or empty (title="${note?.title || ''}")`);
    throw new Error(`[AI Vault] saveNote: note.id is required and cannot be null or empty (title="${note?.title || ''}")`);
  }
  const conn = getDb();
  conn.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,valid_from,valid_until,supersedes_id,kind_tier,merged_to,auto_generated,derived_from)
    VALUES (@id,@project_id,@title,@kind,@category,@content,@tags_json,@source,@bytes,@hash,@pin,@hit_count,@last_hit_at,@created_at,@updated_at,@valid_from,@valid_until,@supersedes_id,@kind_tier,@merged_to,@auto_generated,@derived_from)
    ON CONFLICT(id) DO UPDATE SET project_id=@project_id,title=@title,kind=@kind,category=@category,content=@content,tags_json=@tags_json,source=@source,bytes=@bytes,hash=@hash,pin=@pin,hit_count=@hit_count,last_hit_at=@last_hit_at,updated_at=@updated_at,valid_from=@valid_from,valid_until=@valid_until,supersedes_id=@supersedes_id,kind_tier=@kind_tier,merged_to=@merged_to,auto_generated=@auto_generated,derived_from=@derived_from`)
    .run({
      id: note.id.trim(), project_id: note.projectId || 'personal-vault', title: note.title || '无标题', kind: note.kind || '知识',
      category: note.category || '未分类', content: note.content || '', tags_json: stringifyJson(note.tags || []),
      source: note.source || '', bytes: note.bytes || Buffer.byteLength(String(note.content || ''), 'utf8'),
      hash: note.hash || computeContentHash(note.content), pin: note.pin === true ? 1 : 0, hit_count: Number(note.hitCount || 0), last_hit_at: note.lastHitAt || null, created_at: note.createdAt || new Date().toISOString(), updated_at: note.updatedAt || new Date().toISOString(),
      valid_from: note.validFrom || null, valid_until: note.validUntil || null, supersedes_id: note.supersedesId || null,
      kind_tier: note.kindTier || 'literature', merged_to: note.mergedTo || null,
      auto_generated: note.autoGenerated === true ? 1 : 0, derived_from: note.derivedFrom ? stringifyJson(note.derivedFrom) : null
    });
  notifyNoteChange(note, 'upsert');
}
function deleteNote(id) {
  // [P0-fix] 显式删除唯一入口：连带清理 chunks，调用方负责写审计（note_delete）
  const conn = getDb();
  conn.prepare('DELETE FROM chunks WHERE note_id=?').run(id);
  conn.prepare('DELETE FROM notes WHERE id=?').run(id);
  notifyNoteChange({ id }, 'delete');
}
// [C17-fix] 模块级并发控制与限频跳过日志
let similarityCheckRunning = false;
let similarityCheckSkipCount = 0;
let lastSkipLogTime = 0;

function logSimilaritySkip(reason) {
  similarityCheckSkipCount++;
  const now = Date.now();
  if (now - lastSkipLogTime >= 10000) {
    lastSkipLogTime = now;
    console.warn(`[AI Vault] findSimilarPermanent skipped (${reason}), total skipped: ${similarityCheckSkipCount}`);
  }
}

function getSimilarityCheckStats() {
  return { running: similarityCheckRunning, skipCount: similarityCheckSkipCount };
}

// [P2][C17-fix] 向量相似度检索：写入 permanent 笔记时检查同一 project 下的高度相似现有笔记
async function findSimilarPermanent(content, projectId, excludeNoteId, options = {}) {
  const threshold = Number(options.threshold) || 0.85;
  const timeoutMs = Number(options.timeoutMs || process.env.SIMILARITY_CHECK_TIMEOUT_MS) || 1500;
  let embedder;
  try { embedder = require('./embedder'); } catch { return null; }

  // 并发上限 1：若已有检查在运行，快速跳过，累加计数器并限频日志
  if (similarityCheckRunning) {
    logSimilaritySkip('busy: concurrency limit reached');
    return null;
  }

  if (!options.queryEmbedding) {
    const status = embedder.getStatus ? embedder.getStatus() : { status: 'unavailable' };
    if (status.status !== 'ready') {
      logSimilaritySkip(`embedder status: ${status.status}`);
      return null;
    }
    if (typeof embedder.isBusy === 'function' && embedder.isBusy()) {
      logSimilaritySkip('embedder busy');
      return null;
    }
  }

  const conn = getDb();
  // 前置轻量校验：同项目是否存在未合并的 permanent 候选笔记（排除自身）
  const hasCandidates = conn.prepare(`
    SELECT 1 FROM notes
    WHERE project_id = ? AND COALESCE(kind_tier, 'literature') = 'permanent'
      AND COALESCE(merged_to, '') = '' AND id != ?
    LIMIT 1
  `).get(projectId, excludeNoteId);
  if (!hasCandidates) return null;

  similarityCheckRunning = true;
  const startTime = Date.now();

  const doCheck = async () => {
    try {
      // 1. 获取新笔记正文向量（只嵌入一次）
      let queryVec = options.queryEmbedding;
      if (!queryVec) {
        const embedded = await embedder.embed([content]);
        if (!embedded || !embedded[0]) return null;
        queryVec = embedded[0];
      }
      if (!Array.isArray(queryVec) && !(queryVec instanceof Float32Array)) return null;

      // 断言/校验向量已单位化
      let normSq = 0;
      for (let i = 0; i < queryVec.length; i++) normSq += queryVec[i] * queryVec[i];
      if (Math.abs(normSq - 1.0) > 0.01) {
        const norm = Math.sqrt(normSq);
        if (norm > 0) {
          const normalized = new Float32Array(queryVec.length);
          for (let i = 0; i < queryVec.length; i++) normalized[i] = queryVec[i] / norm;
          queryVec = normalized;
        }
      }

      // 2. 兼容测试 mock 路径（options.existingEmbeddings）
      if (options.existingEmbeddings && Array.isArray(options.existingEmbeddings)) {
        const permanentNotes = conn.prepare(`
          SELECT id, title FROM notes
          WHERE project_id = ? AND COALESCE(kind_tier, 'literature') = 'permanent'
            AND COALESCE(merged_to, '') = '' AND id != ?
        `).all(projectId, excludeNoteId);
        let bestMatch = null;
        let bestSim = 0;
        for (let i = 0; i < permanentNotes.length; i++) {
          if (!options.existingEmbeddings[i]) continue;
          const sim = embedder.cosineSimilarity(queryVec, options.existingEmbeddings[i]);
          if (sim > bestSim) { bestSim = sim; bestMatch = permanentNotes[i]; }
        }
        const result = (bestMatch && bestSim >= threshold)
          ? { existingNoteId: bestMatch.id, existingTitle: bestMatch.title, similarity: Number(bestSim.toFixed(4)) }
          : null;
        recordUsageEvent({
          eventType: 'similarity_check',
          source: 'findSimilarPermanent',
          projectId,
          noteId: excludeNoteId,
          success: 1,
          durationMs: Date.now() - startTime,
          resultCount: result ? 1 : 0,
          metadata: { found: Boolean(result), warning: result ? result.similarity : null, status: result ? 'warning' : 'pass' }
        });
        return result;
      }

      // 3. 生产路径：复用 chunk_embeddings，限定同项目 permanent，距离换算 Sim = 1 - d^2/2
      let bestMatch = null;
      let bestSim = 0;

      let vecSearchAvailable = false;

      if (hasVecSupport()) {
        try {
          await new Promise(r => setImmediate(r));
          const float32 = queryVec instanceof Float32Array ? queryVec : new Float32Array(queryVec);
          const buf = Buffer.from(float32.buffer, float32.byteOffset, float32.byteLength);
          const nowIso = new Date().toISOString();
          const permNoteIds = conn.prepare(`
            SELECT id FROM notes
            WHERE project_id = ?
              AND COALESCE(kind_tier, 'literature') = 'permanent'
              AND COALESCE(merged_to, '') = ''
              AND id != ?
              AND (valid_until IS NULL OR valid_until > ?)
              AND (supersedes_id IS NULL OR supersedes_id = '')
          `).all(projectId, excludeNoteId, nowIso).map(r => r.id);

          vecSearchAvailable = true;
          const BATCH_SIZE = 250;
          for (let i = 0; i < permNoteIds.length; i += BATCH_SIZE) {
            const batch = permNoteIds.slice(i, i + BATCH_SIZE);
            const placeholders = batch.map(() => '?').join(',');
            const row = conn.prepare(`
              SELECT c.note_id, n.title, vec_distance_L2(c.embedding, ?) AS dist
              FROM chunks c
              JOIN notes n ON n.id = c.note_id
              WHERE c.note_id IN (${placeholders})
                AND length(c.embedding) = 2048
              ORDER BY dist ASC
              LIMIT 1
            `).get(buf, ...batch);
            if (row && row.dist != null) {
              const d = Number(row.dist);
              const sim = Math.max(0, Math.min(1, 1 - (d * d) / 2));
              if (sim > bestSim) {
                bestSim = sim;
                bestMatch = { id: row.note_id, title: row.title };
              }
            }
            if (permNoteIds.length > BATCH_SIZE) {
              await new Promise(r => setImmediate(r));
            }
          }
        } catch (vecErr) {
          console.warn('[AI Vault] vec search in findSimilarPermanent failed, falling back to chunks BLOB:', vecErr.message);
          vecSearchAvailable = false;
        }
      }

      // 4. 降级路径：仅在向量检索不可用（未加载 sqlite-vec 或 vec0 查询异常）时才回退到 chunks BLOB 计算点积
      if (!vecSearchAvailable) {
        const rows = conn.prepare(`
          SELECT c.note_id, n.title, c.embedding
          FROM notes n
          JOIN chunks c ON c.note_id = n.id
          WHERE n.project_id = ?
            AND COALESCE(n.kind_tier, 'literature') = 'permanent'
            AND COALESCE(n.merged_to, '') = ''
            AND n.id != ?
            AND c.embedding IS NOT NULL
        `).all(projectId, excludeNoteId);

        for (let i = 0; i < rows.length; i++) {
          const buf = rows[i].embedding;
          if (!buf || buf.length < 2048) continue;
          const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
          let dot = 0;
          for (let d = 0; d < 512; d++) dot += queryVec[d] * f32[d];
          if (dot > bestSim) {
            bestSim = dot;
            bestMatch = { id: rows[i].note_id, title: rows[i].title };
          }
        }
      }

      const result = (bestMatch && bestSim >= threshold)
        ? { existingNoteId: bestMatch.id, existingTitle: bestMatch.title, similarity: Number(bestSim.toFixed(4)) }
        : null;

      recordUsageEvent({
        eventType: 'similarity_check',
        source: 'findSimilarPermanent',
        projectId,
        noteId: excludeNoteId,
        success: 1,
        durationMs: Date.now() - startTime,
        resultCount: result ? 1 : 0,
        metadata: { found: Boolean(result), warning: result ? result.similarity : null, status: result ? 'warning' : 'pass' }
      });
      return result;
    } finally {
      similarityCheckRunning = false;
    }
  };

  let timerId = null;
  const timeoutPromise = new Promise(resolve => {
    timerId = setTimeout(() => {
      logSimilaritySkip(`timeout (> ${timeoutMs}ms)`);
      resolve({ timedOut: true });
    }, timeoutMs);
  });

  try {
    const outcome = await Promise.race([doCheck(), timeoutPromise]);
    if (outcome && outcome.timedOut) {
      return null;
    }
    return outcome;
  } catch (err) {
    console.warn('[AI Vault] findSimilarPermanent error:', err.message);
    return null;
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

function getNote(id) {
  const row = getDb().prepare('SELECT * FROM notes WHERE id=?').get(id);
  return row ? rowToNote(row) : null;
}
// [P1-A] 归并动作：将 source 笔记内容摘要追加到 target permanent 笔记，标记 merged_to，不删除原始内容
function mergeNote(sourceId, targetId) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    const sourceRow = conn.prepare('SELECT * FROM notes WHERE id=?').get(sourceId);
    const targetRow = conn.prepare('SELECT * FROM notes WHERE id=?').get(targetId);
    if (!sourceRow) throw new Error(`Source note not found: ${sourceId}`);
    if (!targetRow) throw new Error(`Target note not found: ${targetId}`);
    const targetTier = targetRow.kind_tier || 'literature';
    if (targetTier !== 'permanent') throw new Error(`Target note must be permanent tier, got: ${targetTier}`);
    // 幂等检查：如果已经合并到同一目标，不重复追加
    if (sourceRow.merged_to === targetId) {
      return { merged: false, reason: 'already-merged', source: rowToNote(sourceRow), target: rowToNote(targetRow) };
    }
    // 幂等检查：如果已合并到其他目标，拒绝
    if (sourceRow.merged_to && sourceRow.merged_to !== targetId) {
      throw new Error(`Source note already merged to: ${sourceRow.merged_to}`);
    }
    const now = new Date().toISOString();
    const dateStr = now.slice(0, 10);
    const kindToSection = { '知识': '补充知识', '研究': '补充研究', '项目背景': '补充背景', '决策': '补充决策', 'SOP': '补充流程' };
    const sectionName = kindToSection[sourceRow.kind] || '归并记录';
    const sourceSummary = String(sourceRow.content || '').replace(/\s+/g, ' ').trim().slice(0, 280);
    const appendBlock = `\n\n## ${sectionName}\n\n### [归并来源: ${sourceRow.title}]（${dateStr}）\n> 摘要：${sourceSummary}\n> 原始笔记ID: \`${sourceId}\`\n> 归并时间: ${now}\n`;
    let targetContent = String(targetRow.content || '');
    // 检查目标笔记是否已有该章节
    const sectionRegex = new RegExp(`^## ${sectionName}\\s*$`, 'm');
    if (sectionRegex.test(targetContent)) {
      // 章节已存在，在章节末尾追加
      const lines = targetContent.split('\n');
      let sectionStart = -1;
      let nextSectionStart = lines.length;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim() === `## ${sectionName}`) { sectionStart = i; continue; }
        if (sectionStart >= 0 && /^## /.test(lines[i].trim())) { nextSectionStart = i; break; }
      }
      lines.splice(nextSectionStart, 0, ...appendBlock.trimStart().split('\n'));
      targetContent = lines.join('\n');
    } else {
      targetContent += appendBlock;
    }
    // 更新目标笔记内容
    const targetBytes = Buffer.byteLength(targetContent, 'utf8');
    conn.prepare('UPDATE notes SET content=?, bytes=?, updated_at=? WHERE id=?').run(targetContent, targetBytes, now, targetId);
    // 降级源笔记：设置 merged_to 和 source 标记
    const mergedSource = `merged:${dateStr}`;
    conn.prepare('UPDATE notes SET merged_to=?, source=? WHERE id=?').run(targetId, mergedSource, sourceId);
    conn.prepare('INSERT INTO audit_log (timestamp,token_id,token_name,action,resource_id,ip,detail) VALUES (?,?,?,?,?,?,?)')
      .run(now, null, 'system', 'note_merge', sourceId, '127.0.0.1', JSON.stringify({ targetId, mergedSource }));
    return { merged: true, source: rowToNote({ ...sourceRow, merged_to: targetId, source: mergedSource }), target: rowToNote({ ...targetRow, content: targetContent, updated_at: now }) };
  });
  return tx();
}

function recordRetrievalHits({ noteIds = [], chunkIds = [] } = {}) {
  const now = new Date().toISOString();
  const notes = [...new Set(noteIds.map(String).filter(Boolean))];
  const chunks = [...new Set(chunkIds.map(String).filter(Boolean))];
  const tx = getDb().transaction(() => {
    const noteUpdate = getDb().prepare('UPDATE notes SET hit_count=COALESCE(hit_count,0)+1,last_hit_at=? WHERE id=?');
    const chunkUpdate = getDb().prepare('UPDATE chunks SET hit_count=COALESCE(hit_count,0)+1,last_hit_at=? WHERE id=?');
    notes.forEach(id => noteUpdate.run(now, id));
    chunks.forEach(id => chunkUpdate.run(now, id));
  });
  tx();
  return { notes: notes.length, chunks: chunks.length, lastHitAt: now };
}

// [P3-T1][P2-T2] links（替代 note.autoLinks 内嵌）
function saveLink(sourceId, targetId, type, score, similarity, relType) {
  getDb().prepare('INSERT INTO links (source_id,target_id,type,rel_type,score,similarity,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(source_id,target_id,type) DO UPDATE SET score=?,similarity=?,rel_type=?')
    .run(sourceId, targetId, type, relType || 'similar', score, similarity || null, new Date().toISOString(), score, similarity || null, relType || 'similar');
}
function clearLinks(type) {
  if (type) getDb().prepare('DELETE FROM links WHERE type=?').run(type);
  else getDb().prepare('DELETE FROM links').run();
}
function deleteLinksForNotes(noteIds, type) {
  const ids = [...new Set((noteIds || []).filter(Boolean))];
  if (!ids.length) return 0;
  const placeholders = ids.map(() => '?').join(',');
  const params = type ? [type, ...ids, ...ids] : [...ids, ...ids];
  const sql = type
    ? `DELETE FROM links WHERE type=? AND (source_id IN (${placeholders}) OR target_id IN (${placeholders}))`
    : `DELETE FROM links WHERE source_id IN (${placeholders}) OR target_id IN (${placeholders})`;
  return getDb().prepare(sql).run(...params).changes;
}
function listLinks() {
  return getDb().prepare('SELECT * FROM links').all();
}

// [P3-T1] chunks + embeddings（混合方案：BLOB 存 SQLite，KNN 走内存）
function rowToChunk(r) {
  const embedding = r.embedding ? (Buffer.isBuffer(r.embedding) ? r.embedding : Buffer.from(r.embedding)) : null;
  let vec = null;
  if (embedding) {
    if (embedding.byteLength !== EMBEDDING_BYTES) {
      console.warn(`[AI Vault] rejected invalid embedding BLOB for chunk ${r.id}: expected ${EMBEDDING_BYTES} bytes (${EMBEDDING_DIMENSION} dimensions), received ${embedding.byteLength}`);
    } else {
      vec = new Float32Array(embedding.buffer.slice(embedding.byteOffset, embedding.byteOffset + embedding.byteLength));
    }
  }
  return {
    chunkId: r.id, docId: r.note_id, projectId: r.project_id, heading: r.heading, text: r.text, hash: r.hash, seq: r.seq,
    vec
  };
}
function listChunks(projectId) {
  const sql = projectId
    ? 'SELECT id, note_id, project_id, heading, text, hash, seq, embedding FROM chunks WHERE project_id=?'
    : 'SELECT id, note_id, project_id, heading, text, hash, seq, embedding FROM chunks';
  return getDb().prepare(sql).all(...(projectId ? [projectId] : [])).map(rowToChunk);
}
function listChunksBatch(limit = 250, offset = 0) {
  return getDb().prepare('SELECT id, note_id, project_id, heading, text, hash, seq, embedding FROM chunks ORDER BY rowid LIMIT ? OFFSET ?')
    .all(Math.max(1, limit), Math.max(0, offset)).map(rowToChunk);
}
// [P1-OOM] 检索路径的项目 chunk 归属判定走 DISTINCT note_id，禁止用 listChunks 全量物化（17 万行级 chunks 表的堆 OOM 主源）
function listNoteIdsWithChunks(projectId, options = {}) {
  const includeExpired = options?.includeExpired === true;
  const nowIso = options?.nowIso || new Date().toISOString();
  let sql = 'SELECT DISTINCT c.note_id FROM chunks c JOIN notes n ON n.id = c.note_id';
  const params = [];
  const clauses = [];
  if (projectId) {
    clauses.push('c.project_id=?');
    params.push(projectId);
  }
  if (!includeExpired) {
    clauses.push('(n.valid_until IS NULL OR n.valid_until > ?)');
    params.push(nowIso);
  }
  if (clauses.length) {
    sql += ' WHERE ' + clauses.join(' AND ');
  }
  return new Set(getDb().prepare(sql).all(...params).map(r => r.note_id));
}
function saveChunkEmbedding(chunkId, vec) {
  if (!vec || vec.length !== EMBEDDING_DIMENSION) {
    throw new RangeError(`Invalid embedding dimension for chunk ${chunkId}: expected ${EMBEDDING_DIMENSION}, received ${vec?.length ?? 0}`);
  }
  const buf = Buffer.from(new Float32Array(vec).buffer);
  getDb().prepare('UPDATE chunks SET embedding=? WHERE id=?').run(buf, chunkId);
}
function replaceChunks(noteId, chunks) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    const note = conn.prepare('SELECT project_id FROM notes WHERE id=?').get(noteId);
    if (!note || !note.project_id) throw new Error(`Cannot persist chunks without a valid note project_id: ${noteId}`);
    const existing = conn.prepare('SELECT id, heading, text, hash, seq FROM chunks WHERE note_id=? ORDER BY seq').all(noteId);
    const unchanged = existing.length === chunks.length && chunks.every((chunk, index) => {
      const old = existing[index];
      return old && old.id === chunk.id && old.heading === chunk.heading && old.text === chunk.text && old.hash === chunk.hash && old.seq === index;
    });
    // [T9-followup] 同 hash/内容的 chunk 已持久化时直接复用，避免冷启动删除并重插全部 chunk。
    if (unchanged) return;
    // [T9] 保留 hash 未变更 chunk 的 embedding BLOB，避免每次重建清空向量导致下次冷启动全量重算
    const preserved = new Map(conn.prepare('SELECT id, hash, embedding FROM chunks WHERE note_id=? AND embedding IS NOT NULL').all(noteId)
      .map(r => [r.id, r]));
    conn.prepare('DELETE FROM chunks WHERE note_id=?').run(noteId);
    const ins = conn.prepare('INSERT INTO chunks (id,note_id,project_id,heading,text,hash,seq,embedding) VALUES (?,?,?,?,?,?,?,?)');
    chunks.forEach((c, i) => {
      const old = preserved.get(c.id);
      ins.run(c.id, noteId, note.project_id, c.heading, c.text, c.hash, i, old && old.hash === c.hash ? old.embedding : null);
    });
  });
  tx();
}

// [P3-T1] archive_queue（替代 vault_archive_proposals.json）
function rowToArchiveProposal(r, brief = false) {
  if (!r) return null;
  const isBrief = Boolean(brief);
  const summary = isBrief && r.summary ? String(r.summary).slice(0, 200) : r.summary;
  const proposal = {
    id: r.id, title: r.title, kind: r.kind, category: r.category, summary,
    suggestedTags: parseJson(r.suggested_tags_json, []), projectId: r.project_id, source: r.source,
    triggerEvent: r.trigger_event, queries: isBrief ? undefined : parseJson(r.queries_json, []),
    shouldArchive: !(!r.should_archive), createdAt: r.created_at, status: r.status,
    fingerprint: r.fingerprint || null, supersededBy: r.superseded_by || null,
    inferredProjectId: r.inferred_project_id || null,
    inferredConfidence: r.inferred_confidence || null,
    inferredReason: r.inferred_reason || null
  };
  if (isBrief) delete proposal.queries;
  return proposal;
}

function classifyProposalType(r) {
  const source = String(r?.source || '').trim();
  const shouldArchive = !(!(r?.should_archive ?? r?.shouldArchive));
  if (source === 'auto-low-value-scan' || source === 'auto-freshness-scan' || (source.startsWith('auto-') && source.endsWith('-scan'))) {
    return 'maintenance';
  }
  if (shouldArchive || ['idle', 'no-save', 'auto-trigger', 'agent-propose', 'onboarding-check', 'session-sync', 'distilled-sop'].includes(source)) {
    return 'archive';
  }
  return 'other';
}

function classifyMaintenanceSubtype(r) {
  const source = String(r?.source || '').trim();
  if (source === 'auto-low-value-scan') return 'lowValueScan';
  if (source === 'auto-freshness-scan') return 'freshnessScan';
  return 'other';
}

function calculateArchiveProposalFingerprint(proposal) {
  if (!proposal) return null;
  const norm = str => String(str || '').trim().replace(/\r\n|\r/g, '\n').replace(/[ \t]+/g, ' ');
  const pid = norm(proposal.projectId || proposal.project_id || 'personal-vault');
  // [P0-followup-2] idle/no-save 指纹与 LLM 措辞解耦：标题/摘要每次重述导致跨小时慢速重复（同 queries 不同指纹），
  // 改为仅基于稳定输入（trim+小写+排序后的 queries）；queries 为空时退回全量指纹防误拦
  if (proposal.source === 'idle' || proposal.source === 'no-save') {
    const parsedQueries = Array.isArray(proposal.queries) ? proposal.queries : parseJson(proposal.queries_json, []);
    const rawQueries = Array.isArray(parsedQueries) && parsedQueries.length ? parsedQueries : [String(proposal.query || '')];
    const qn = rawQueries.map(q => norm(q).toLocaleLowerCase('zh-CN')).filter(Boolean).sort();
    if (qn.length) return crypto.createHash('sha256').update(`${pid}\nQ:${qn.join('|')}`).digest('hex');
  }
  const t = norm(proposal.title);
  const s = norm(proposal.summary || proposal.content);
  let q = '';
  if (Array.isArray(proposal.queries)) {
    q = proposal.queries.map(norm).filter(Boolean).sort().join('|');
  } else if (proposal.queries_json) {
    const parsed = parseJson(proposal.queries_json, []);
    q = Array.isArray(parsed) ? parsed.map(norm).filter(Boolean).sort().join('|') : norm(proposal.queries_json);
  } else {
    q = norm(proposal.query);
  }
  return crypto.createHash('sha256').update(`${pid}\n${t}\n${s}\n${q}`).digest('hex');
}

const ARCHIVE_PROPOSAL_KINDS = new Set(['决策', 'SOP', '项目背景', '研究', '知识']);
const ARCHIVE_KIND_ALIASES = new Map([
  ['decision', '决策'], ['decisions', '决策'], ['决策记录', '决策'], ['架构决策', '决策'], ['技术决策', '决策'],
  ['sop', 'SOP'], ['standardoperatingprocedure', 'SOP'], ['操作流程', 'SOP'], ['标准流程', 'SOP'], ['流程', 'SOP'],
  ['projectbackground', '项目背景'], ['项目背景', '项目背景'], ['背景说明', '项目背景'],
  ['research', '研究'], ['研究发现', '研究'], ['调研', '研究'],
  ['knowledge', '知识'], ['通用知识', '知识']
]);

function normalizeArchiveMetadataText(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replace(/[\s\p{P}\p{S}_]+/gu, '');
}

function canonicalizeArchiveProposalKind(kind) {
  const raw = String(kind || '').trim();
  if (ARCHIVE_PROPOSAL_KINDS.has(raw)) return raw;
  return ARCHIVE_KIND_ALIASES.get(normalizeArchiveMetadataText(raw)) || '知识';
}

function archiveMetadataNgrams(value) {
  const normalized = normalizeArchiveMetadataText(value);
  if (!normalized) return new Set();
  if (normalized.length < 2) return new Set([normalized]);
  const grams = new Set();
  for (let index = 0; index < normalized.length - 1; index += 1) grams.add(normalized.slice(index, index + 2));
  return grams;
}

function jaccardSimilarity(left, right) {
  if (!left.size && !right.size) return 1;
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

function archiveProposalMetadataSimilarity(left, right) {
  const summarySimilarity = jaccardSimilarity(archiveMetadataNgrams(left.summary), archiveMetadataNgrams(right.summary));
  const leftTags = new Set((left.suggestedTags || []).map(normalizeArchiveMetadataText).filter(Boolean));
  const rightTags = new Set((right.suggestedTags || []).map(normalizeArchiveMetadataText).filter(Boolean));
  const tagSimilarity = jaccardSimilarity(leftTags, rightTags);
  const kindMatch = canonicalizeArchiveProposalKind(left.kind) === canonicalizeArchiveProposalKind(right.kind) ? 1 : 0;
  const score = Number((summarySimilarity * 0.72 + tagSimilarity * 0.20 + kindMatch * 0.08).toFixed(4));
  return { summarySimilarity, tagSimilarity, kindMatch, score };
}

function buildArchiveProposalsQuery(options = {}) {
  const whereClauses = [];
  const params = [];

  const status = options.status !== undefined ? options.status : 'pending';
  if (status && status !== 'all') {
    whereClauses.push('status = ?');
    params.push(status);
  }

  const projectId = options.projectId !== undefined ? options.projectId : (options.project_id !== undefined ? options.project_id : options.project);
  if (options.unassigned === true || projectId === '__unassigned__' || projectId === 'unassigned') {
    whereClauses.push("(project_id IS NULL OR TRIM(project_id) = '')");
  } else if (projectId && projectId !== 'all') {
    whereClauses.push('project_id = ?');
    params.push(projectId);
  }

  const proposalId = options.proposalId || options.proposal_id;
  if (proposalId) {
    whereClauses.push('id = ?');
    params.push(proposalId);
  }

  if (options.source) {
    whereClauses.push('source = ?');
    params.push(options.source);
  }

  if (options.type === 'maintenance') {
    whereClauses.push("(source IN ('auto-low-value-scan', 'auto-freshness-scan') OR (source LIKE 'auto-%-scan' AND source IS NOT NULL))");
  } else if (options.type === 'archive') {
    whereClauses.push("NOT (source IN ('auto-low-value-scan', 'auto-freshness-scan') OR (source LIKE 'auto-%-scan' AND source IS NOT NULL))");
    whereClauses.push("(COALESCE(should_archive, 0) = 1 OR COALESCE(source, '') IN ('idle', 'no-save', 'auto-trigger', 'agent-propose', 'onboarding-check', 'session-sync', 'distilled-sop'))");
  } else if (options.type === 'other') {
    whereClauses.push("NOT (source IN ('auto-low-value-scan', 'auto-freshness-scan') OR (source LIKE 'auto-%-scan' AND source IS NOT NULL))");
    whereClauses.push("NOT (COALESCE(should_archive, 0) = 1 OR COALESCE(source, '') IN ('idle', 'no-save', 'auto-trigger', 'agent-propose', 'onboarding-check', 'session-sync', 'distilled-sop'))");
  }

  if (options.stale7d === true || options.stale7d === '1' || options.stale7d === 'true') {
    whereClauses.push("datetime(created_at) <= datetime('now', '-7 days')");
  }

  if (options.proposalId || options.id) {
    whereClauses.push('id = ?');
    params.push(options.proposalId || options.id);
  }

  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';
  return { whereSql, params };
}

function loadArchiveProposals(projectOrOptions, maybeOptions) {
  let options = {};
  if (typeof projectOrOptions === 'string' || projectOrOptions === null) {
    options = Object.assign({}, maybeOptions, { projectId: projectOrOptions });
  } else if (projectOrOptions && typeof projectOrOptions === 'object') {
    options = Object.assign({}, projectOrOptions);
  }

  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  const offset = Math.max(0, Number(options.offset) || 0);
  const brief = Boolean(options.fields === 'brief' || options.brief);

  const { whereSql, params } = buildArchiveProposalsQuery(options);
  const cols = brief
    ? 'id, title, kind, category, substr(summary, 1, 200) AS summary, suggested_tags_json, project_id, source, trigger_event, should_archive, created_at, status, fingerprint, superseded_by, inferred_project_id, inferred_confidence, inferred_reason'
    : '*';
  const sql = `SELECT ${cols} FROM archive_queue ${whereSql} ORDER BY datetime(created_at) DESC, id DESC LIMIT ? OFFSET ?`;
  const rows = getDb().prepare(sql).all(...params, limit, offset);
  return rows.map(r => rowToArchiveProposal(r, brief));
}

function countArchiveProposals(options = {}) {
  const { whereSql, params } = buildArchiveProposalsQuery(options);
  const sql = `SELECT COUNT(*) AS count FROM archive_queue ${whereSql}`;
  const row = getDb().prepare(sql).get(...params);
  return row ? Number(row.count || 0) : 0;
}

function getArchiveProposalsSummary() {
  const db = getDb();
  const projectRows = db.prepare(`
    SELECT 
      CASE WHEN a.project_id IS NULL OR TRIM(a.project_id) = '' THEN '__unassigned__' ELSE a.project_id END AS pid,
      p.name AS p_name,
      CASE WHEN p.id IS NOT NULL THEN 1 ELSE 0 END AS project_exists,
      COUNT(*) AS total_count,
      SUM(CASE WHEN (CASE WHEN (a.source IN ('auto-low-value-scan', 'auto-freshness-scan') OR (a.source LIKE 'auto-%-scan' AND a.source IS NOT NULL)) THEN 'maintenance' WHEN (COALESCE(a.should_archive, 0) = 1 OR COALESCE(a.source, '') IN ('idle', 'no-save', 'auto-trigger', 'agent-propose', 'onboarding-check', 'session-sync', 'distilled-sop')) THEN 'archive' ELSE 'other' END) = 'maintenance' THEN 1 ELSE 0 END) AS maintenance_count,
      SUM(CASE WHEN (CASE WHEN (a.source IN ('auto-low-value-scan', 'auto-freshness-scan') OR (a.source LIKE 'auto-%-scan' AND a.source IS NOT NULL)) THEN 'maintenance' WHEN (COALESCE(a.should_archive, 0) = 1 OR COALESCE(a.source, '') IN ('idle', 'no-save', 'auto-trigger', 'agent-propose', 'onboarding-check', 'session-sync', 'distilled-sop')) THEN 'archive' ELSE 'other' END) = 'archive' THEN 1 ELSE 0 END) AS archive_count,
      SUM(CASE WHEN (CASE WHEN (a.source IN ('auto-low-value-scan', 'auto-freshness-scan') OR (a.source LIKE 'auto-%-scan' AND a.source IS NOT NULL)) THEN 'maintenance' WHEN (COALESCE(a.should_archive, 0) = 1 OR COALESCE(a.source, '') IN ('idle', 'no-save', 'auto-trigger', 'agent-propose', 'onboarding-check', 'session-sync', 'distilled-sop')) THEN 'archive' ELSE 'other' END) = 'other' THEN 1 ELSE 0 END) AS other_count,
      SUM(CASE WHEN datetime(a.created_at) <= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS stale7d_count,
      MIN(a.created_at) AS oldest_created_at,
      MAX(a.created_at) AS latest_created_at
    FROM archive_queue a
    LEFT JOIN projects p ON a.project_id = p.id
    WHERE a.status = 'pending'
    GROUP BY pid
    ORDER BY total_count DESC, pid ASC
  `).all();

  const sourceRows = db.prepare(`
    SELECT source, COUNT(*) AS count
    FROM archive_queue
    WHERE status = 'pending'
    GROUP BY source
    ORDER BY count DESC
  `).all();

  const maintenanceRow = db.prepare(`
    SELECT 
      SUM(CASE WHEN source = 'auto-low-value-scan' THEN 1 ELSE 0 END) AS low_value_scan,
      SUM(CASE WHEN source = 'auto-freshness-scan' THEN 1 ELSE 0 END) AS freshness_scan,
      SUM(CASE WHEN (source LIKE 'auto-%-scan' OR source IN ('auto-low-value-scan', 'auto-freshness-scan')) AND source NOT IN ('auto-low-value-scan', 'auto-freshness-scan') THEN 1 ELSE 0 END) AS other
    FROM archive_queue
    WHERE status = 'pending'
  `).get() || {};

  let total = 0;
  let archiveTotal = 0;
  let maintenanceTotal = 0;
  let otherTotal = 0;
  let stale7dTotal = 0;

  const projects = [];
  let unassigned = {
    count: 0,
    archiveCount: 0,
    maintenanceCount: 0,
    otherCount: 0,
    stale7d: 0,
    oldestCreatedAt: null,
    latestCreatedAt: null
  };

  for (const row of projectRows) {
    const count = Number(row.total_count || 0);
    const archiveCount = Number(row.archive_count || 0);
    const maintenanceCount = Number(row.maintenance_count || 0);
    const otherCount = Number(row.other_count || 0);
    const stale7d = Number(row.stale7d_count || 0);

    total += count;
    archiveTotal += archiveCount;
    maintenanceTotal += maintenanceCount;
    otherTotal += otherCount;
    stale7dTotal += stale7d;

    if (row.pid === '__unassigned__') {
      unassigned = {
        count,
        archiveCount,
        maintenanceCount,
        otherCount,
        stale7d,
        oldestCreatedAt: row.oldest_created_at || null,
        latestCreatedAt: row.latest_created_at || null
      };
    } else {
      const projectExists = Boolean(row.project_exists);
      let projectName = row.p_name;
      if (!projectName) {
        projectName = projectExists ? row.pid : `${row.pid}（项目不存在）`;
      }
      projects.push({
        projectId: row.pid,
        projectName,
        projectExists,
        count,
        archiveCount,
        maintenanceCount,
        otherCount,
        stale7d,
        oldestCreatedAt: row.oldest_created_at || null,
        latestCreatedAt: row.latest_created_at || null
      });
    }
  }

  const bySource = {};
  for (const s of sourceRows) {
    bySource[s.source || 'unknown'] = Number(s.count || 0);
  }

  return {
    total,
    archiveTotal,
    maintenanceTotal,
    otherTotal,
    stale7dTotal,
    maintenanceBreakdown: {
      lowValueScan: Number(maintenanceRow.low_value_scan || 0),
      freshnessScan: Number(maintenanceRow.freshness_scan || 0),
      other: Number(maintenanceRow.other || 0)
    },
    projects,
    unassigned,
    bySource
  };
}
function getArchiveProposal(id) {
  return rowToArchiveProposal(getDb().prepare('SELECT * FROM archive_queue WHERE id=?').get(id));
}
function getArchiveProposalByFingerprint(projectId, fingerprint) {
  let pid = projectId;
  let fp = fingerprint;
  if (!fp && pid && (pid.length > 20 || !pid.includes('-'))) {
    fp = pid;
    pid = null;
  }
  if (!fp) return null;
  const sql = pid
    ? "SELECT * FROM archive_queue WHERE status='pending' AND project_id=? AND fingerprint=? ORDER BY datetime(created_at) DESC LIMIT 1"
    : "SELECT * FROM archive_queue WHERE status='pending' AND fingerprint=? ORDER BY datetime(created_at) DESC LIMIT 1";
  const params = pid ? [pid, fp] : [fp];
  return rowToArchiveProposal(getDb().prepare(sql).get(...params));
}
function archiveProposalParams(proposal) {
  return {
    id: proposal.id, title: proposal.title, kind: proposal.kind, category: proposal.category || null,
    summary: proposal.summary, suggested_tags_json: stringifyJson(proposal.suggestedTags || []),
    project_id: proposal.projectId || proposal.project_id || null, source: proposal.source,
    trigger_event: proposal.triggerEvent, queries_json: stringifyJson(proposal.queries || []),
    should_archive: proposal.shouldArchive ? 1 : 0, status: proposal.status || 'pending',
    created_at: proposal.createdAt || new Date().toISOString(), fingerprint: proposal.fingerprint || null,
    inferred_project_id: proposal.inferredProjectId || proposal.inferred_project_id || null,
    inferred_confidence: proposal.inferredConfidence || proposal.inferred_confidence || null,
    inferred_reason: proposal.inferredReason || proposal.inferred_reason || null
  };
}


function updateArchiveProposalProject(id, projectId) {
  const conn = getDb();
  const proposal = conn.prepare("SELECT * FROM archive_queue WHERE id=?").get(id);
  if (!proposal) return null;
  const p = rowToArchiveProposal(proposal);
  p.projectId = projectId;
  const fp = calculateArchiveProposalFingerprint(p);
  const result = conn.prepare("UPDATE archive_queue SET project_id=?, fingerprint=? WHERE id=?").run(projectId, fp, id);
  return result.changes > 0 ? getArchiveProposal(id) : null;
}

function createOrReuseArchiveProposal(proposalData) {
  if (!proposalData) return { created: false, reused: false, changes: 0, proposal: null };
  const pid = proposalData.projectId || proposalData.project_id || null;
  const fp = proposalData.fingerprint || calculateArchiveProposalFingerprint({ ...proposalData, projectId: pid });
  
  const conn = getDb();
  const existingPending = conn.prepare("SELECT * FROM archive_queue WHERE status='pending' AND (project_id = ? OR (project_id IS NULL AND ? IS NULL)) AND fingerprint=? ORDER BY datetime(created_at) DESC LIMIT 1").get(pid, pid, fp);
  if (existingPending) {
    return { created: false, reused: true, changes: 0, reason: 'duplicate', proposal: rowToArchiveProposal(existingPending) };
  }

  const isAutoSource = ['auto-trigger', 'idle', 'no-save', 'auto-freshness-scan', 'auto-low-value-scan'].includes(proposalData.source);
  if (isAutoSource) {
    const existingAccepted = conn.prepare("SELECT 1 FROM archive_queue WHERE status='accepted' AND (project_id = ? OR (project_id IS NULL AND ? IS NULL)) AND fingerprint=? LIMIT 1").get(pid, pid, fp);
    if (existingAccepted) {
      return { created: false, reused: false, proposal: null, reason: 'already-accepted' };
    }
    const recentRejected = conn.prepare("SELECT 1 FROM archive_queue WHERE status='rejected' AND (project_id = ? OR (project_id IS NULL AND ? IS NULL)) AND fingerprint=? AND datetime(created_at) >= datetime('now', '-30 days') LIMIT 1").get(pid, pid, fp);
    if (recentRejected) {
      return { created: false, reused: false, proposal: null, reason: 'recently-rejected-cooldown' };
    }
    // [P0-followup] idle/no-save 提案防进水：LLM 生成的标题/摘要每次略异，fingerprint 精确匹配拦不住变体。
    // 双重限流：同项目冷却窗内不新增 + 标题规范化幂等（去空格小写后与 pending 撞车则跳过）
    if (proposalData.source === 'idle' || proposalData.source === 'no-save') {
      const IDLE_COOLDOWN_MIN = Math.max(0, Number.parseInt(process.env.AI_VAULT_IDLE_PROPOSAL_COOLDOWN_MIN || '60', 10) || 0);
      if (IDLE_COOLDOWN_MIN > 0) {
        const lastIdle = conn.prepare("SELECT created_at FROM archive_queue WHERE (project_id = ? OR (project_id IS NULL AND ? IS NULL)) AND source IN ('idle','no-save') ORDER BY datetime(created_at) DESC LIMIT 1").get(pid, pid);
        if (lastIdle && (Date.now() - new Date(lastIdle.created_at).getTime()) < IDLE_COOLDOWN_MIN * 60 * 1000) {
          return { created: false, reused: false, proposal: null, reason: 'idle-cooldown' };
        }
      }
      const normTitle = String(proposalData.title || '').replace(/\s+/g, '').toLowerCase();
      if (normTitle) {
        const dupTitle = conn.prepare("SELECT id FROM archive_queue WHERE status='pending' AND project_id=? AND lower(replace(title,' ',''))=? LIMIT 1").get(pid, normTitle);
        if (dupTitle) {
          return { created: false, reused: true, changes: 0, reason: 'idle-duplicate-title', proposal: null };
        }
      }
    }
  }

  const proposalStatus = ['pending', 'accepted', 'rejected', 'superseded'].includes(proposalData.status) ? proposalData.status : 'pending';
  const fullProposal = {
    id: proposalData.id || `prop-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    title: String(proposalData.title || '会话归档草稿').slice(0, 160),
    kind: canonicalizeArchiveProposalKind(proposalData.kind),
    category: String(proposalData.category || '会话归档'),
    summary: String(proposalData.summary || proposalData.content || '').slice(0, 8000),
    suggestedTags: Array.isArray(proposalData.suggestedTags) ? proposalData.suggestedTags.slice(0, 12) : ['自动归档'],
    projectId: pid,
    source: proposalData.source || 'auto',
    triggerEvent: proposalData.triggerEvent || null,
    queries: Array.isArray(proposalData.queries) ? proposalData.queries : [],
    shouldArchive: proposalData.shouldArchive !== undefined ? Boolean(proposalData.shouldArchive) : true,
    status: proposalStatus,
    createdAt: proposalData.createdAt || new Date().toISOString(),
    fingerprint: fp,
    inferredProjectId: proposalData.inferredProjectId || proposalData.inferred_project_id || null,
    inferredConfidence: proposalData.inferredConfidence || proposalData.inferred_confidence || null,
    inferredReason: proposalData.inferredReason || proposalData.inferred_reason || null
  };

  const insertStmt = conn.prepare(`INSERT INTO archive_queue (id,title,kind,category,summary,suggested_tags_json,project_id,source,trigger_event,queries_json,should_archive,status,created_at,fingerprint,inferred_project_id,inferred_confidence,inferred_reason)
    VALUES (@id,@title,@kind,@category,@summary,@suggested_tags_json,@project_id,@source,@trigger_event,@queries_json,@should_archive,@status,@created_at,@fingerprint,@inferred_project_id,@inferred_confidence,@inferred_reason)`);

  try {
    const tx = conn.transaction(() => insertStmt.run(archiveProposalParams(fullProposal)));
    const result = tx.immediate();
    if (result.changes === 1 && fullProposal.status === 'pending') {
      try { refreshArchiveReviewCandidates(conn); } catch (error) { console.warn('[AI Vault] archive metadata review refresh failed:', error.message); }
    }
    return { created: result.changes === 1, reused: false, changes: result.changes, lastInsertRowid: result.lastInsertRowid, proposal: fullProposal };
  } catch (e) {
    if (String(e.code || '').startsWith('SQLITE_CONSTRAINT') || String(e.message || '').includes('UNIQUE constraint')) {
      const fallback = conn.prepare("SELECT * FROM archive_queue WHERE status='pending' AND project_id=? AND fingerprint=? ORDER BY datetime(created_at) DESC LIMIT 1").get(pid, fp);
      if (fallback) {
        return { created: false, reused: true, proposal: rowToArchiveProposal(fallback) };
      }
      return { created: false, reused: false, proposal: null, reason: 'duplicate-constraint' };
    }
    throw e;
  }
}

function createArchiveProposal(proposal) {
  const result = createOrReuseArchiveProposal(proposal);
  return { changes: result.created ? 1 : 0, lastInsertRowid: result.lastInsertRowid || null, proposal: result.proposal };
}
function saveArchiveProposal(proposal) {
  return createOrReuseArchiveProposal(proposal);
}
function saveArchiveProposals(proposals) {
  (proposals || []).forEach(p => createOrReuseArchiveProposal(p));
}
function markArchiveReviewCandidatesStaleForProposal(id) {
  return getDb().prepare("UPDATE archive_review_candidates SET status='stale',updated_at=? WHERE status='pending' AND (proposal_a_id=? OR proposal_b_id=?)")
    .run(new Date().toISOString(), id, id).changes;
}
function deleteArchiveProposal(id) {
  const changes = getDb().prepare('DELETE FROM archive_queue WHERE id=?').run(id).changes;
  if (changes) markArchiveReviewCandidatesStaleForProposal(id);
  return changes;
}
function acceptArchiveProposal(id) {
  const changes = getDb().prepare("UPDATE archive_queue SET status='accepted' WHERE id=? AND status='pending'").run(id).changes;
  if (changes) markArchiveReviewCandidatesStaleForProposal(id);
  return changes;
}
// 接受草稿与写入正式笔记必须在同一事务内完成，避免草稿已 accepted 但笔记未落库。
function acceptArchiveProposalWithNote(id, note) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    const changes = conn.prepare("UPDATE archive_queue SET status='accepted' WHERE id=? AND status='pending'").run(id).changes;
    if (changes === 0) return { accepted: false };
    saveNote(note);
    conn.prepare('INSERT OR IGNORE INTO categories (project_id,name) VALUES (?,?)').run(note.projectId || 'personal-vault', note.category || '会话归档');
    markArchiveReviewCandidatesStaleForProposal(id);
    return { accepted: true };
  });
  return tx.immediate();
}
function createArchiveProposalIfAbsent(proposal) {
  const res = createOrReuseArchiveProposal(proposal);
  return {
    created: res.created,
    changes: res.created ? 1 : 0,
    lastInsertRowid: res.lastInsertRowid || null,
    proposal: res.proposal,
    reason: res.reused ? 'duplicate' : res.reason
  };
}

function dedupePendingProposals(dbInstance) {
  const db = dbInstance || getDb();
  const pendingRows = db.prepare("SELECT * FROM archive_queue WHERE status='pending' ORDER BY datetime(created_at) DESC").all();
  
  const formattedRows = pendingRows.map(r => {
    const p = rowToArchiveProposal(r);
    const fp = calculateArchiveProposalFingerprint(p);
    return { ...r, calculatedFingerprint: fp, proposalObj: p };
  });

  const groups = new Map();
  for (const r of formattedRows) {
    const key = `${r.project_id || 'personal-vault'}:${r.calculatedFingerprint}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  let totalDupes = 0;
  let groupCount = 0;
  const plan = [];

  for (const [key, items] of groups.entries()) {
    if (items.length > 1) {
      groupCount++;
      const retained = items[0];
      const toSupersede = items.slice(1);
      totalDupes += toSupersede.length;
      plan.push({
        projectId: retained.project_id,
        fingerprint: retained.calculatedFingerprint,
        retainedId: retained.id,
        retainedTitle: retained.title,
        supersededIds: toSupersede.map(x => x.id)
      });
    }
  }

  return {
    totalPending: pendingRows.length,
    duplicateGroupsCount: groupCount,
    totalSuperseded: totalDupes,
    plan,
    execute: () => {
      const updateFpStmt = db.prepare("UPDATE archive_queue SET fingerprint=? WHERE id=?");
      const updateSupersededStmt = db.prepare("UPDATE archive_queue SET status='superseded', superseded_by=@retainedId WHERE id=@id AND status='pending'");
      const tx = db.transaction(() => {
        // 1. Drop index temporarily if present to allow batch fingerprint normalization
        try { db.prepare("DROP INDEX IF EXISTS idx_archive_queue_pending_fingerprint").run(); } catch {}
        try { db.prepare("DROP INDEX IF EXISTS idx_archive_queue_fingerprint").run(); } catch {}

        // 2. Backfill stable fingerprints for all pending items
        for (const r of formattedRows) {
          if (r.calculatedFingerprint) {
            updateFpStmt.run(r.calculatedFingerprint, r.id);
          }
        }

        // 3. Mark duplicate pending items as superseded
        for (const item of plan) {
          for (const sId of item.supersededIds) {
            updateSupersededStmt.run({ retainedId: item.retainedId, id: sId });
          }
        }

        // 4. Verify no pending duplicates remain
        const remainingDupes = db.prepare("SELECT project_id, fingerprint, COUNT(*) c FROM archive_queue WHERE status='pending' AND fingerprint IS NOT NULL GROUP BY project_id, fingerprint HAVING c > 1").all();
        if (remainingDupes.length > 0) {
          throw new Error(`Migration verification failed: ${remainingDupes.length} duplicate pending groups still remain.`);
        }

        // 5. Create pending partial unique index
        db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_queue_pending_fingerprint ON archive_queue(project_id, fingerprint) WHERE status = 'pending' AND fingerprint IS NOT NULL").run();
      });
      tx();
      return { supersededCount: totalDupes };
    }
  };
}

function _prepareProposalsForReview(pending) {
  const byProject = new Map();
  for (const proposal of pending) {
    if (!proposal.projectId) continue;
    if (!byProject.has(proposal.projectId)) byProject.set(proposal.projectId, []);
    byProject.get(proposal.projectId).push({
      raw: proposal,
      fingerprint: calculateArchiveProposalFingerprint(proposal),
      summaryNgrams: archiveMetadataNgrams(proposal.summary),
      tags: new Set((proposal.suggestedTags || []).map(normalizeArchiveMetadataText).filter(Boolean)),
      canonicalKind: canonicalizeArchiveProposalKind(proposal.kind)
    });
  }
  const pairs = [];
  for (const [projectId, prepList] of byProject.entries()) {
    for (let leftIndex = 0; leftIndex < prepList.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < prepList.length; rightIndex += 1) {
        pairs.push({ projectId, left: prepList[leftIndex], right: prepList[rightIndex] });
      }
    }
  }
  return { pairs, totalPending: pending.length };
}

function _evaluatePairSimilarity(projectId, left, right) {
  if (left.fingerprint === right.fingerprint) return null;
  const summarySimilarity = jaccardSimilarity(left.summaryNgrams, right.summaryNgrams);
  const tagSimilarity = jaccardSimilarity(left.tags, right.tags);
  const kindMatch = left.canonicalKind === right.canonicalKind ? 1 : 0;
  const score = Number((summarySimilarity * 0.72 + tagSimilarity * 0.20 + kindMatch * 0.08).toFixed(4));
  if (summarySimilarity < 0.78 || score < 0.72) return null;
  const [proposalAId, proposalBId] = [left.raw.id, right.raw.id].sort();
  return {
    id: `review-${crypto.createHash("sha256").update(projectId + "|" + proposalAId + "|" + proposalBId).digest("hex").slice(0, 24)}`,
    projectId,
    proposalAId,
    proposalBId,
    summarySimilarity,
    tagSimilarity,
    kindMatch,
    score,
    reasons: ["仅比较摘要、类型和标签", `摘要相似度 ${Math.round(summarySimilarity * 100)}%`, `标签相似度 ${Math.round(tagSimilarity * 100)}%`, kindMatch ? "类型一致" : "类型不同"]
  };
}

async function refreshArchiveReviewCandidatesAsync(dbInstance, options = {}) {
  const conn = dbInstance || getDb();
  const pending = conn.prepare("SELECT * FROM archive_queue WHERE status='pending' ORDER BY project_id, datetime(created_at) DESC").all()
    .map(rowToArchiveProposal);
  const { pairs, totalPending } = _prepareProposalsForReview(pending);

  const sliceSize = Math.max(1, Math.min(Number(options.sliceSize) || 50, 50));
  const candidates = [];
  for (let i = 0; i < pairs.length; i += sliceSize) {
    const slice = pairs.slice(i, i + sliceSize);
    for (const { projectId, left, right } of slice) {
      const candidate = _evaluatePairSimilarity(projectId, left, right);
      if (candidate) candidates.push(candidate);
    }
    await new Promise(resolve => setImmediate(resolve));
  }

  const now = new Date().toISOString();
  const upsert = conn.prepare(`INSERT INTO archive_review_candidates
    (id,project_id,proposal_a_id,proposal_b_id,summary_similarity,tag_similarity,kind_match,score,reasons_json,status,created_at,updated_at)
    VALUES (@id,@project_id,@proposal_a_id,@proposal_b_id,@summary_similarity,@tag_similarity,@kind_match,@score,@reasons_json,'pending',@created_at,@updated_at)
    ON CONFLICT(id) DO UPDATE SET summary_similarity=excluded.summary_similarity,tag_similarity=excluded.tag_similarity,kind_match=excluded.kind_match,score=excluded.score,reasons_json=excluded.reasons_json,status='pending',updated_at=excluded.updated_at,reviewed_at=NULL,review_resolution=NULL`);
    const pendingSet = new Set(pending.map(p => p.id));
  const existingPending = conn.prepare("SELECT id, proposal_a_id, proposal_b_id FROM archive_review_candidates WHERE status='pending'").all();
  const staleIds = existingPending
    .filter(c => !pendingSet.has(c.proposal_a_id) || !pendingSet.has(c.proposal_b_id))
    .map(c => c.id);

  if (staleIds.length > 0) {
    for (let i = 0; i < staleIds.length; i += 50) {
      const batch = staleIds.slice(i, i + 50);
      const placeholders = batch.map(() => '?').join(',');
      conn.prepare("UPDATE archive_review_candidates SET status='stale',updated_at=? WHERE id IN (" + placeholders + ")").run(now, ...batch);
      if (i + 50 < staleIds.length) await new Promise(resolve => setImmediate(resolve));
    }
  }

  // 缩短写事务：upsert 每批 <= 50 条独立小事务并让出
  const batchUpsert = conn.transaction((batch) => {
    for (const candidate of batch) {
      upsert.run({
        id: candidate.id, project_id: candidate.projectId, proposal_a_id: candidate.proposalAId, proposal_b_id: candidate.proposalBId,
        summary_similarity: candidate.summarySimilarity, tag_similarity: candidate.tagSimilarity, kind_match: candidate.kindMatch,
        score: candidate.score, reasons_json: stringifyJson(candidate.reasons), created_at: now, updated_at: now
      });
    }
  });

  const writeBatchSize = 50;
  for (let i = 0; i < candidates.length; i += writeBatchSize) {
    batchUpsert(candidates.slice(i, i + writeBatchSize));
    await new Promise(resolve => setImmediate(resolve));
  }

  return { scannedPending: totalPending, candidateCount: candidates.length };
}

function refreshArchiveReviewCandidates(dbInstance, options = {}) {
  if (options && options.async === true) {
    return refreshArchiveReviewCandidatesAsync(dbInstance, options);
  }
  const conn = dbInstance || getDb();
  const pending = conn.prepare("SELECT * FROM archive_queue WHERE status='pending' ORDER BY project_id, datetime(created_at) DESC").all()
    .map(rowToArchiveProposal);
  const { pairs, totalPending } = _prepareProposalsForReview(pending);

  const candidates = [];
  for (const { projectId, left, right } of pairs) {
    const candidate = _evaluatePairSimilarity(projectId, left, right);
    if (candidate) candidates.push(candidate);
  }

  const now = new Date().toISOString();
  const upsert = conn.prepare(`INSERT INTO archive_review_candidates
    (id,project_id,proposal_a_id,proposal_b_id,summary_similarity,tag_similarity,kind_match,score,reasons_json,status,created_at,updated_at)
    VALUES (@id,@project_id,@proposal_a_id,@proposal_b_id,@summary_similarity,@tag_similarity,@kind_match,@score,@reasons_json,'pending',@created_at,@updated_at)
    ON CONFLICT(id) DO UPDATE SET summary_similarity=excluded.summary_similarity,tag_similarity=excluded.tag_similarity,kind_match=excluded.kind_match,score=excluded.score,reasons_json=excluded.reasons_json,status='pending',updated_at=excluded.updated_at,reviewed_at=NULL,review_resolution=NULL`);
    const pendingSet = new Set(pending.map(p => p.id));
  const existingPending = conn.prepare("SELECT id, proposal_a_id, proposal_b_id FROM archive_review_candidates WHERE status='pending'").all();
  const staleIds = existingPending
    .filter(c => !pendingSet.has(c.proposal_a_id) || !pendingSet.has(c.proposal_b_id))
    .map(c => c.id);

  if (staleIds.length > 0) {
    for (let i = 0; i < staleIds.length; i += 50) {
      const batch = staleIds.slice(i, i + 50);
      const placeholders = batch.map(() => '?').join(',');
      conn.prepare("UPDATE archive_review_candidates SET status='stale',updated_at=? WHERE id IN (" + placeholders + ")").run(now, ...batch);
    }
  }

  const batchUpsert = conn.transaction((batch) => {
    for (const candidate of batch) {
      upsert.run({
        id: candidate.id, project_id: candidate.projectId, proposal_a_id: candidate.proposalAId, proposal_b_id: candidate.proposalBId,
        summary_similarity: candidate.summarySimilarity, tag_similarity: candidate.tagSimilarity, kind_match: candidate.kindMatch,
        score: candidate.score, reasons_json: stringifyJson(candidate.reasons), created_at: now, updated_at: now
      });
    }
  });

  for (let i = 0; i < candidates.length; i += 50) {
    batchUpsert(candidates.slice(i, i + 50));
  }

  return { scannedPending: totalPending, candidateCount: candidates.length };
}

function listArchiveReviewCandidates(projectId, limit = 100) {
  const normalizedLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
  const sql = projectId
    ? `SELECT c.*,a.title AS proposal_a_title,a.created_at AS proposal_a_created_at,b.title AS proposal_b_title,b.created_at AS proposal_b_created_at FROM archive_review_candidates c
       JOIN archive_queue a ON a.id=c.proposal_a_id AND a.status='pending'
       JOIN archive_queue b ON b.id=c.proposal_b_id AND b.status='pending'
       WHERE c.project_id=? AND c.status='pending' ORDER BY c.score DESC,c.updated_at DESC LIMIT ?`
    : `SELECT c.*,a.title AS proposal_a_title,a.created_at AS proposal_a_created_at,b.title AS proposal_b_title,b.created_at AS proposal_b_created_at FROM archive_review_candidates c
       JOIN archive_queue a ON a.id=c.proposal_a_id AND a.status='pending'
       JOIN archive_queue b ON b.id=c.proposal_b_id AND b.status='pending'
       WHERE c.status='pending' ORDER BY c.score DESC,c.updated_at DESC LIMIT ?`;
  return getDb().prepare(sql).all(...(projectId ? [projectId, normalizedLimit] : [normalizedLimit])).map(row => ({
    id: row.id, projectId: row.project_id, proposalAId: row.proposal_a_id, proposalATitle: row.proposal_a_title, proposalACreatedAt: row.proposal_a_created_at,
    proposalBId: row.proposal_b_id, proposalBTitle: row.proposal_b_title, proposalBCreatedAt: row.proposal_b_created_at, summarySimilarity: row.summary_similarity,
    tagSimilarity: row.tag_similarity, kindMatch: Boolean(row.kind_match), score: row.score, reasons: parseJson(row.reasons_json, []),
    createdAt: row.created_at, updatedAt: row.updated_at
  }));
}

function resolveArchiveReviewCandidate(id, resolution = 'not-duplicate') {
  return getDb().prepare("UPDATE archive_review_candidates SET status='reviewed',review_resolution=?,reviewed_at=?,updated_at=? WHERE id=? AND status='pending'")
    .run(String(resolution || 'not-duplicate').slice(0, 80), new Date().toISOString(), new Date().toISOString(), id).changes;
}

// 近似重复只能在人工确认后处理：保留一条 pending，将另一条标为 superseded，绝不硬删除。
function resolveArchiveReviewCandidateByKeeping(id, retainedProposalId) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    const candidate = conn.prepare("SELECT * FROM archive_review_candidates WHERE id=? AND status='pending'").get(id);
    if (!candidate) return { resolved: false, reason: 'candidate-not-pending' };
    if (![candidate.proposal_a_id, candidate.proposal_b_id].includes(retainedProposalId)) return { resolved: false, reason: 'retained-proposal-mismatch' };
    const supersededProposalId = candidate.proposal_a_id === retainedProposalId ? candidate.proposal_b_id : candidate.proposal_a_id;
    const retained = conn.prepare("SELECT id FROM archive_queue WHERE id=? AND project_id=? AND status='pending'").get(retainedProposalId, candidate.project_id);
    const superseded = conn.prepare("SELECT * FROM archive_queue WHERE id=? AND project_id=? AND status='pending'").get(supersededProposalId, candidate.project_id);
    if (!retained || !superseded) return { resolved: false, reason: 'proposal-not-pending' };
    const now = new Date().toISOString();
    const changes = conn.prepare("UPDATE archive_queue SET status='superseded',superseded_by=? WHERE id=? AND status='pending'").run(retainedProposalId, supersededProposalId).changes;
    if (!changes) return { resolved: false, reason: 'proposal-not-pending' };
    conn.prepare("UPDATE archive_review_candidates SET status='reviewed',review_resolution=?,reviewed_at=?,updated_at=? WHERE id=? AND status='pending'")
      .run(`keep:${retainedProposalId}`, now, now, id);
    conn.prepare("UPDATE archive_review_candidates SET status='stale',updated_at=? WHERE status='pending' AND (proposal_a_id=? OR proposal_b_id=?)")
      .run(now, supersededProposalId, supersededProposalId);
    return { resolved: true, retainedProposalId, supersededProposalId, estimatedTokensSaved: estimateArchiveProposalContextTokens(rowToArchiveProposal(superseded)) };
  });
  return tx.immediate();
}

// 将元数据折算为检索上下文 Token 的保守估算值。它只用于展示去重后可避免
// 重复带入检索上下文的量，不代表任何模型供应商已经实际计费的 Token。
function estimateArchiveProposalContextTokens(proposal) {
  const metadata = [
    proposal?.title || '', proposal?.summary || '', proposal?.kind || '', proposal?.category || '',
    ...(Array.isArray(proposal?.suggestedTags) ? proposal.suggestedTags : [])
  ].join('\n').trim();
  return metadata ? Math.max(1, Math.ceil(Buffer.byteLength(metadata, 'utf8') / 4)) : 0;
}

// 批量按建议去重时，候选对可能共享同一条草稿。按连通组保留创建时间最新的一条，
// 才不会出现逐对处理造成“中间草稿已失效、较早草稿却被遗漏”的结果。
function resolveArchiveReviewCandidatesByRecommendation(projectId, candidateIds = []) {
  const conn = getDb();
  const normalizedProjectId = String(projectId || '').trim();
  const ids = [...new Set((Array.isArray(candidateIds) ? candidateIds : []).map(id => String(id || '').trim()).filter(Boolean))].slice(0, 200);
  if (!normalizedProjectId || !ids.length) return { resolved: false, reason: 'candidate-ids-required' };
  const placeholders = ids.map(() => '?').join(',');
  const tx = conn.transaction(() => {
    const candidates = conn.prepare(`SELECT * FROM archive_review_candidates WHERE project_id=? AND status='pending' AND id IN (${placeholders})`).all(normalizedProjectId, ...ids);
    if (!candidates.length) return { resolved: false, reason: 'candidate-not-pending' };
    const proposalIds = [...new Set(candidates.flatMap(candidate => [candidate.proposal_a_id, candidate.proposal_b_id]))];
    const proposalPlaceholders = proposalIds.map(() => '?').join(',');
    const proposals = conn.prepare(`SELECT * FROM archive_queue WHERE project_id=? AND status='pending' AND id IN (${proposalPlaceholders})`).all(normalizedProjectId, ...proposalIds)
      .map(rowToArchiveProposal);
    const proposalById = new Map(proposals.map(proposal => [proposal.id, proposal]));
    const adjacency = new Map(proposalIds.map(id => [id, new Set()]));
    for (const candidate of candidates) {
      adjacency.get(candidate.proposal_a_id)?.add(candidate.proposal_b_id);
      adjacency.get(candidate.proposal_b_id)?.add(candidate.proposal_a_id);
    }
    const components = [];
    const visited = new Set();
    for (const proposalId of proposalIds) {
      if (visited.has(proposalId) || !proposalById.has(proposalId)) continue;
      const component = [];
      const stack = [proposalId];
      visited.add(proposalId);
      while (stack.length) {
        const current = stack.pop();
        component.push(current);
        for (const neighbor of adjacency.get(current) || []) {
          if (!visited.has(neighbor) && proposalById.has(neighbor)) { visited.add(neighbor); stack.push(neighbor); }
        }
      }
      components.push(component);
    }
    if (!components.length) return { resolved: false, reason: 'proposal-not-pending' };
    const now = new Date().toISOString();
    const supersededProposalIds = [];
    const retainedProposalIds = [];
    let estimatedTokensSaved = 0;
    const supersede = conn.prepare("UPDATE archive_queue SET status='superseded',superseded_by=? WHERE id=? AND status='pending'");
    for (const component of components) {
      component.sort((left, right) => {
        const byCreatedAt = new Date(proposalById.get(right).createdAt || 0) - new Date(proposalById.get(left).createdAt || 0);
        return byCreatedAt || String(right).localeCompare(String(left));
      });
      const retainedProposalId = component[0];
      retainedProposalIds.push(retainedProposalId);
      for (const supersededProposalId of component.slice(1)) {
        if (supersede.run(retainedProposalId, supersededProposalId).changes) {
          supersededProposalIds.push(supersededProposalId);
          estimatedTokensSaved += estimateArchiveProposalContextTokens(proposalById.get(supersededProposalId));
        }
      }
    }
    if (!supersededProposalIds.length) return { resolved: false, reason: 'proposal-not-pending' };
    const candidatePlaceholders = candidates.map(() => '?').join(',');
    conn.prepare(`UPDATE archive_review_candidates SET status='reviewed',review_resolution='batch-recommendation',reviewed_at=?,updated_at=? WHERE status='pending' AND id IN (${candidatePlaceholders})`).run(now, now, ...candidates.map(candidate => candidate.id));
    const supersededPlaceholders = supersededProposalIds.map(() => '?').join(',');
    conn.prepare(`UPDATE archive_review_candidates SET status='stale',updated_at=? WHERE status='pending' AND (proposal_a_id IN (${supersededPlaceholders}) OR proposal_b_id IN (${supersededPlaceholders}))`).run(now, ...supersededProposalIds, ...supersededProposalIds);
    return { resolved: true, resolvedCandidateIds: candidates.map(candidate => candidate.id), retainedProposalIds, supersededProposalIds, estimatedTokensSaved };
  });
  return tx.immediate();
}

async function runArchiveQueueMaintenanceAsync(options = {}) {
  const conn = options.dbInstance || getDb();
  const integrityRows = conn.prepare(options.fullIntegrityCheck ? 'PRAGMA integrity_check' : 'PRAGMA quick_check(archive_queue)').all();
  const integrityOk = integrityRows.length === 1 && String(Object.values(integrityRows[0])[0] || '').toLowerCase() === 'ok';
  const indexPresent = Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_archive_queue_pending_fingerprint'").get());
  const invalidStatuses = conn.prepare("SELECT COUNT(*) AS count FROM archive_queue WHERE status NOT IN ('pending','accepted','rejected','superseded') OR status IS NULL").get().count;
  const missingFingerprints = conn.prepare("SELECT COUNT(*) AS count FROM archive_queue WHERE status='pending' AND (fingerprint IS NULL OR fingerprint='')").get().count;
  const orphanedSuperseded = conn.prepare("SELECT COUNT(*) AS count FROM archive_queue s WHERE s.status='superseded' AND s.superseded_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM archive_queue retained WHERE retained.id=s.superseded_by)").get().count;
  const dedupe = dedupePendingProposals(conn);
  let cleanup = { executed: false, supersededCount: 0 };
  if (integrityOk && options.executeExactDedupe !== false && (dedupe.totalSuperseded > 0 || missingFingerprints > 0 || !indexPresent)) {
    cleanup = { executed: true, ...dedupe.execute() };
  }
  const candidates = integrityOk
    ? await refreshArchiveReviewCandidatesAsync(conn, options)
    : { scannedPending: dedupe.totalPending, candidateCount: 0, skipped: 'integrity_check_failed' };
  return {
    checkedAt: new Date().toISOString(), integrityOk, integrityMessages: integrityRows.map(row => String(Object.values(row)[0] || '')),
    indexPresent: indexPresent || cleanup.executed, invalidStatuses, missingFingerprints, orphanedSuperseded,
    exactDuplicates: { groups: dedupe.duplicateGroupsCount, candidates: dedupe.totalSuperseded, ...cleanup },
    metadataReview: candidates
  };
}

function runArchiveQueueMaintenance(options = {}) {
  if (options && options.async === true) {
    return runArchiveQueueMaintenanceAsync(options);
  }
  const conn = options.dbInstance || getDb();
  const integrityRows = conn.prepare(options.fullIntegrityCheck ? 'PRAGMA integrity_check' : 'PRAGMA quick_check(archive_queue)').all();
  const integrityOk = integrityRows.length === 1 && String(Object.values(integrityRows[0])[0] || '').toLowerCase() === 'ok';
  const indexPresent = Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_archive_queue_pending_fingerprint'").get());
  const invalidStatuses = conn.prepare("SELECT COUNT(*) AS count FROM archive_queue WHERE status NOT IN ('pending','accepted','rejected','superseded') OR status IS NULL").get().count;
  const missingFingerprints = conn.prepare("SELECT COUNT(*) AS count FROM archive_queue WHERE status='pending' AND (fingerprint IS NULL OR fingerprint='')").get().count;
  const orphanedSuperseded = conn.prepare("SELECT COUNT(*) AS count FROM archive_queue s WHERE s.status='superseded' AND s.superseded_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM archive_queue retained WHERE retained.id=s.superseded_by)").get().count;
  const dedupe = dedupePendingProposals(conn);
  let cleanup = { executed: false, supersededCount: 0 };
  if (integrityOk && options.executeExactDedupe !== false && (dedupe.totalSuperseded > 0 || missingFingerprints > 0 || !indexPresent)) {
    cleanup = { executed: true, ...dedupe.execute() };
  }
  const candidates = integrityOk ? refreshArchiveReviewCandidates(conn, options) : { scannedPending: dedupe.totalPending, candidateCount: 0, skipped: 'integrity_check_failed' };
  return {
    checkedAt: new Date().toISOString(), integrityOk, integrityMessages: integrityRows.map(row => String(Object.values(row)[0] || '')),
    indexPresent: indexPresent || cleanup.executed, invalidStatuses, missingFingerprints, orphanedSuperseded,
    exactDuplicates: { groups: dedupe.duplicateGroupsCount, candidates: dedupe.totalSuperseded, ...cleanup },
    metadataReview: candidates
  };
}

function clearPendingAutoProposals(projectId) {
  return getDb().prepare("DELETE FROM archive_queue WHERE status='pending' AND project_id=? AND source LIKE 'auto-%'").run(projectId).changes;
}

// ── [P2-T5-fix] jobs 异步队列最小闭环（仅 SQLite，无外部 MQ） ──
function mapJob(r) {
  if (!r) return null;
  return { id: r.id, type: r.type, payload: parseJson(r.payload_json, {}), status: r.status,
    attempts: r.attempts, maxAttempts: r.max_attempts, runAfter: r.run_after, lockedAt: r.locked_at,
    lastError: r.last_error, createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at };
}
// 入队：dedupeKey 派生确定性 id；同 id 处于 pending/running 时不重复入队（事务内原子判断+写入）
function enqueueJob(type, payload, opts = {}) {
  const id = opts.id || (opts.dedupeKey
    ? `job-${crypto.createHash('sha256').update(`${type}|${opts.dedupeKey}`).digest('hex').slice(0, 24)}`
    : `job-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const conn = getDb();
  let enqueued = false;
  const tx = conn.transaction(() => {
    const active = conn.prepare("SELECT 1 FROM jobs WHERE id=? AND status IN ('pending','running')").get(id);
    if (active) return;
    conn.prepare(`INSERT OR REPLACE INTO jobs (id,type,payload_json,status,attempts,max_attempts,run_after,created_at)
      VALUES (?,?,?,?,0,?,?,?)`)
      .run(id, type, stringifyJson(payload || {}), 'pending', opts.maxAttempts || 3, opts.runAfter || null, new Date().toISOString());
    enqueued = true;
  });
  tx.immediate();
  return { id, enqueued };
}
// 认领：BEGIN IMMEDIATE 单事务；条件 status='pending' AND (run_after IS NULL OR run_after <= now)；返回实际被 claim 的 job
function claimJob() {
  const conn = getDb();
  let claimedId = null;
  const tx = conn.transaction(() => {
    const row = conn.prepare(`SELECT id FROM jobs WHERE status='pending' AND (run_after IS NULL OR run_after <= datetime('now')) ORDER BY datetime(created_at) LIMIT 1`).get();
    if (!row) return;
    // WHERE status='pending' 双重守卫：同事务串行化下也不会重复认领同一 job
    const info = conn.prepare("UPDATE jobs SET status='running', locked_at=datetime('now'), started_at=datetime('now'), attempts=attempts+1 WHERE id=? AND status='pending'").run(row.id);
    if (info.changes === 1) claimedId = row.id;
  });
  tx.immediate();
  return claimedId ? mapJob(conn.prepare('SELECT * FROM jobs WHERE id=?').get(claimedId)) : null;
}
function completeJob(id) {
  getDb().prepare("UPDATE jobs SET status='done', completed_at=datetime('now'), locked_at=NULL, last_error=NULL WHERE id=?").run(id);
}
// 失败：attempts/status/run_after/last_error 同事务更新；未耗尽则指数退避重排，耗尽则 failed
function failJob(id, errorMessage, opts = {}) {
  const conn = getDb();
  const msg = String(errorMessage || 'unknown error').slice(0, 500);
  const tx = conn.transaction(() => {
    const row = conn.prepare('SELECT attempts, max_attempts FROM jobs WHERE id=?').get(id);
    if (!row) return;
    const exhausted = opts.exhausted || row.attempts >= (row.max_attempts || 3);
    if (exhausted) {
      conn.prepare("UPDATE jobs SET status='failed', last_error=?, locked_at=NULL, completed_at=datetime('now') WHERE id=?").run(msg, id);
    } else {
      conn.prepare("UPDATE jobs SET status='pending', last_error=?, locked_at=NULL, run_after=datetime('now', '+' || ? || ' seconds') WHERE id=?")
        .run(msg, Math.max(1, row.attempts) * 60, id);
    }
  });
  tx();
}
// 回收：超时 running job 重回 pending，清 locked_at 并记录恢复原因；启动时与周期执行
function recoverStaleJobs(lockTimeoutMs = 10 * 60 * 1000) {
  const seconds = Math.max(1, Math.floor(lockTimeoutMs / 1000));
  const conn = getDb();
  let recovered = 0;
  const tx = conn.transaction(() => {
    recovered = conn.prepare(`UPDATE jobs SET status='pending', locked_at=NULL,
      last_error='recovered: stale running lock reclaimed after ' || ? || 's'
      WHERE status='running' AND locked_at IS NOT NULL AND locked_at <= datetime('now', '-' || ? || ' seconds')`)
      .run(seconds, seconds).changes;
  });
  tx();
  return recovered;
}
function listJobs(status) {
  const rows = status
    ? getDb().prepare('SELECT * FROM jobs WHERE status=? ORDER BY datetime(created_at) DESC LIMIT 100').all(status)
    : getDb().prepare('SELECT * FROM jobs ORDER BY datetime(created_at) DESC LIMIT 100').all();
  return rows.map(mapJob);
}
// entity-extract 幂等重跑前置：清除该笔记旧实体关联（实体本身按确定性 id upsert）
function deleteEntityLinksForNote(noteId) {
  getDb().prepare('DELETE FROM entity_links WHERE note_id=?').run(noteId);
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
  return row ? { files: parseJson(row.files_json, {}) || {}, lastRunAt: row.last_run_at, lastResult: parseJson(row.last_result_json, null) } : { files: {}, lastRunAt: null, lastResult: null };
}
function saveSyncState(state) {
  getDb().prepare('INSERT INTO sync_state (id,last_run_at,last_result_json,files_json) VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET last_run_at=?,last_result_json=?,files_json=?')
    .run(state.lastRunAt, stringifyJson(state.lastResult), stringifyJson(state.files || {}), state.lastRunAt, stringifyJson(state.lastResult), stringifyJson(state.files || {}));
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

const TOKEN_FILE = path.join(DATA_DIR, '.vault-token');

// [SIMPLIFIED] 单固定 token：优先读环境变量，其次读 .vault-token 文件
function initTokens() {
  const envToken = process.env.AI_VAULT_TOKEN;
  if (envToken && envToken.length >= 32) return envToken.trim();
  try {
    const fileToken = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (fileToken && fileToken.length >= 32) return fileToken;
  } catch (e) { /* 文件不存在，回退到随机生成 */ }
  // 首次启动，生成并写入文件
  const plaintext = crypto.randomBytes(20).toString('hex');
  try { require('fs').writeFileSync(TOKEN_FILE, plaintext, 'utf8'); } catch (e) { /* ignore */ }
  return plaintext;
}
function findTokenByValue(plaintext) {
  if (!plaintext) return null;
  const row = getDb().prepare('SELECT * FROM tokens WHERE token_hash=? AND revoked=0').get(hashToken(plaintext));
  if (!row) return null;
  getDb().prepare('UPDATE tokens SET last_used_at=? WHERE id=?').run(new Date().toISOString(), row.id);
  return { id: row.id, name: row.name, scope: row.scope, createdAt: row.created_at, lastUsedAt: row.last_used_at };
}
// [P0] initTokens 的值只写文件不入库；全新数据目录首次启动时 tokens 表为空，findTokenByValue 只查表，
// 会导致所有 API 永久 401（服务看似启动成功却无任何可用凭据）。启动时把引导 token 幂等落为 admin 行。
function ensureBootstrapAdminToken(plaintext) {
  if (!plaintext) return;
  const hash = hashToken(plaintext);
  const db = getDb();
  if (db.prepare('SELECT id FROM tokens WHERE token_hash=? AND revoked=0').get(hash)) return;
  const now = new Date().toISOString();
  if (db.prepare("SELECT id FROM tokens WHERE id='tok-bootstrap-admin'").get()) {
    db.prepare("UPDATE tokens SET token_hash=?, revoked=0 WHERE id='tok-bootstrap-admin'").run(hash);
  } else {
    db.prepare('INSERT INTO tokens (id,name,token_hash,scope,created_at) VALUES (?,?,?,?,?)')
      .run('tok-bootstrap-admin', 'bootstrap-admin', hash, 'admin', now);
  }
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
         entry.action, entry.resourceId || entry.resource_id || null, entry.ip || null, entry.detail || entry.details || null);
}
function listAudit(limit = 100, offset = 0) {
  return getDb().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset)
    .map(r => ({ id: r.id, timestamp: r.timestamp, tokenId: r.token_id, tokenName: r.token_name, action: r.action, resourceId: r.resource_id, ip: r.ip, detail: r.detail }));
}
// [M2] 审计日志总行数（供 /api/audit total 字段）
function countAudit() {
  return getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
}

function locationCompleteness(location) {
  if (!location || typeof location !== 'object') return 0;
  return ['type', 'hostId', 'hostLabel', 'rootPath'].reduce((score, key) => score + (String(location[key] || '').trim() ? 1 : 0), 0);
}

// Explicit project merge: move project-scoped records, retain the source as a
// tombstone, and record the non-reversible action in the same transaction.
function mergeProjects({ keepProjectId, mergeFromProjectId, audit = {} }) {
  const conn = getDb();
  const tx = conn.transaction(() => {
    const keep = conn.prepare('SELECT * FROM projects WHERE id=?').get(keepProjectId);
    const source = conn.prepare('SELECT * FROM projects WHERE id=?').get(mergeFromProjectId);
    if (!keep) throw new Error(`Keep project not found: ${keepProjectId}`);
    if (!source) throw new Error(`Source project not found: ${mergeFromProjectId}`);
    if (keep.merged_into) throw new Error(`Keep project is already merged into: ${keep.merged_into}`);
    if (source.merged_into) throw new Error(`Source project is already merged into: ${source.merged_into}`);
    const keepLocation = parseJson(keep.location_json, null);
    const sourceLocation = parseJson(source.location_json, null);
    const location = locationCompleteness(sourceLocation) > locationCompleteness(keepLocation) ? sourceLocation : keepLocation;
    const now = new Date().toISOString();
    const notesMoved = conn.prepare('UPDATE notes SET project_id=?, updated_at=? WHERE project_id=?').run(keepProjectId, now, mergeFromProjectId).changes;
    // Retrieval uses chunks.project_id as a scope filter, so it must move with its note.
    conn.prepare('UPDATE chunks SET project_id=? WHERE project_id=?').run(keepProjectId, mergeFromProjectId);
    conn.prepare('UPDATE projects SET location_json=? WHERE id=?').run(stringifyJson(location), keepProjectId);
    conn.prepare('UPDATE projects SET merged_into=? WHERE id=?').run(keepProjectId, mergeFromProjectId);
    const detail = JSON.stringify({ keepProjectId, mergeFromProjectId, migratedNoteCount: notesMoved, locationTakenFrom: location === sourceLocation ? mergeFromProjectId : keepProjectId });
    conn.prepare('INSERT INTO audit_log (timestamp,token_id,token_name,action,resource_id,ip,detail) VALUES (?,?,?,?,?,?,?)')
      .run(now, audit.tokenId || null, audit.tokenName || null, 'project_merge', mergeFromProjectId, audit.ip || null, detail);
    return { notesMoved, location, mergedAt: now };
  });
  return tx();
}

// ─ [P1-T1] sqlite-vec 向量操作 ──
function hasVecSupport() { return Boolean(sqliteVec); }

function saveChunkEmbeddingVec(chunkId, vec) {
  if (!sqliteVec) return { success: false, skipped: true, error: 'sqlite-vec unavailable' };
  if (!vec || vec.length !== EMBEDDING_DIMENSION) {
    const error = `Invalid sqlite-vec embedding dimension: expected ${EMBEDDING_DIMENSION}, received ${vec?.length ?? 0}`;
    getDb().prepare('INSERT INTO vector_sync_failures (chunk_id,operation,error,attempted_at) VALUES (?,?,?,?)')
      .run(String(chunkId || ''), 'replace', error, new Date().toISOString());
    console.warn(`[AI Vault] rejected invalid sqlite-vec embedding for chunk ${chunkId}: ${error}`);
    return { success: false, skipped: false, chunkId, error };
  }
  const conn = getDb();
  try {
    const float32 = new Float32Array(vec);
    const buf = Buffer.from(float32.buffer);
    // sqlite-vec vec0 不支持 UPSERT/REPLACE；必须在同一事务中精确删除后插入。
    const replace = conn.transaction(() => {
      const deleted = conn.prepare('DELETE FROM chunk_embeddings WHERE chunk_id=?').run(chunkId).changes;
      const inserted = conn.prepare('INSERT INTO chunk_embeddings(chunk_id, embedding) VALUES (?, ?)').run(chunkId, buf);
      return { deleted, inserted: inserted.changes };
    });
    const result = replace.immediate();
    conn.prepare('UPDATE vector_sync_failures SET resolved_at=? WHERE chunk_id=? AND resolved_at IS NULL')
      .run(new Date().toISOString(), chunkId);
    return { success: true, skipped: false, chunkId, deleted: result.deleted, inserted: result.inserted };
  } catch (e) {
    const error = String(e.message || e);
    try {
      conn.prepare('INSERT INTO vector_sync_failures (chunk_id,operation,error,attempted_at) VALUES (?,?,?,?)')
        .run(String(chunkId || ''), 'replace', error, new Date().toISOString());
    } catch (logError) {
      console.error('[AI Vault] vector sync failure log write failed:', logError.message);
    }
    console.warn('[AI Vault] vec save failed:', error);
    return { success: false, skipped: false, chunkId, error };
  }
}

function listVectorSyncFailures(options = {}) {
  const limit = Math.max(1, Math.min(1000, Number(options.limit) || 100));
  const rows = options.unresolvedOnly
    ? getDb().prepare('SELECT * FROM vector_sync_failures WHERE resolved_at IS NULL ORDER BY id DESC LIMIT ?').all(limit)
    : getDb().prepare('SELECT * FROM vector_sync_failures ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(row => ({
    id: row.id,
    chunkId: row.chunk_id,
    operation: row.operation,
    error: row.error,
    attemptedAt: row.attempted_at,
    resolvedAt: row.resolved_at
  }));
}

function checkVectorConsistency(options = {}) {
  const conn = getDb();
  const requestedChunkIds = [...new Set((options.chunkIds || []).map(String).filter(Boolean))].slice(0, 500);
  const noteId = options.noteId ? String(options.noteId) : null;
  let chunkWhere = 'c.embedding IS NOT NULL';
  let chunkParams = [];
  let vecWhere = '(c.id IS NULL OR c.embedding IS NULL)';
  let vecParams = [];

  if (requestedChunkIds.length) {
    const placeholders = requestedChunkIds.map(() => '?').join(',');
    chunkWhere += ` AND c.id IN (${placeholders})`;
    chunkParams = requestedChunkIds;
    vecWhere += ` AND v.chunk_id IN (${placeholders})`;
    vecParams = requestedChunkIds;
  } else if (noteId) {
    chunkWhere += ' AND c.note_id=?';
    chunkParams = [noteId];
    // 已删除的 vec 孤儿不再携带 note_id；noteId 子集只能检查仍可关联到该笔记的 vec 行。
    vecWhere += ' AND c.note_id=?';
    vecParams = [noteId];
  }

  const mismatches = [];
  const orphanedInChunks = [];
  let totalChecked = 0;
  const chunkRows = conn.prepare(`
    SELECT c.id AS chunk_id, c.embedding AS chunk_embedding, v.embedding AS vec_embedding
    FROM chunks c
    LEFT JOIN chunk_embeddings v ON v.chunk_id=c.id
    WHERE ${chunkWhere}
  `).iterate(...chunkParams);
  for (const row of chunkRows) {
    totalChecked += 1;
    if (row.vec_embedding == null) {
      orphanedInChunks.push({ chunkId: row.chunk_id, reason: 'missing_in_chunk_embeddings' });
      continue;
    }
    const chunkEmbedding = Buffer.isBuffer(row.chunk_embedding) ? row.chunk_embedding : Buffer.from(row.chunk_embedding);
    const vecEmbedding = Buffer.isBuffer(row.vec_embedding) ? row.vec_embedding : Buffer.from(row.vec_embedding);
    if (chunkEmbedding.length !== EMBEDDING_BYTES || vecEmbedding.length !== EMBEDDING_BYTES) {
      mismatches.push({
        chunkId: row.chunk_id,
        reason: 'invalid_embedding_size',
        chunkBytes: chunkEmbedding.length,
        vecBytes: vecEmbedding.length
      });
    } else if (!chunkEmbedding.equals(vecEmbedding)) {
      mismatches.push({
        chunkId: row.chunk_id,
        reason: 'embedding_content_mismatch',
        chunkBytes: chunkEmbedding.length,
        vecBytes: vecEmbedding.length
      });
    }
  }

  const orphanedInVec = conn.prepare(`
    SELECT v.chunk_id, CASE WHEN c.id IS NULL THEN 'missing_chunk' ELSE 'missing_chunk_embedding' END AS reason
    FROM chunk_embeddings v
    LEFT JOIN chunks c ON c.id=v.chunk_id
    WHERE ${vecWhere}
    ORDER BY v.chunk_id
  `).all(...vecParams).map(row => ({ chunkId: row.chunk_id, reason: row.reason }));

  return {
    totalChecked,
    mismatches,
    orphanedInVec,
    orphanedInChunks
  };
}

function searchVecKnn(queryVec, topK = 50, projectId, options = {}) {
  if (!sqliteVec) return [];
  if (!projectId) {
    throw new Error('searchVecKnn requires projectId for project-scoped vector retrieval');
  }
  if (!queryVec || queryVec.length !== EMBEDDING_DIMENSION) {
    console.warn(`[AI Vault] rejected invalid sqlite-vec query: expected ${EMBEDDING_DIMENSION} dimensions, received ${queryVec?.length ?? 0}`);
    return [];
  }
  try {
    const float32 = new Float32Array(queryVec);
    const buf = Buffer.from(float32.buffer);
    const includeExpired = options?.includeExpired === true;
    const nowIso = options?.nowIso || new Date().toISOString();
    const firstChunkOnly = options?.firstChunkOnly === true;

    let sql = '';
    const params = [buf, projectId];

    if (firstChunkOnly) {
      const activeNoteIds = getDb().prepare(`
        SELECT id FROM notes n
        WHERE n.project_id = ?
          ${includeExpired ? '' : `AND (n.valid_until IS NULL OR n.valid_until > ?) AND (n.supersedes_id IS NULL OR n.supersedes_id = '')`}
      `).all(...(includeExpired ? [projectId] : [projectId, nowIso])).map(r => r.id);

      const BATCH_SIZE = 250;
      let allRows = [];
      for (let i = 0; i < activeNoteIds.length; i += BATCH_SIZE) {
        const batch = activeNoteIds.slice(i, i + BATCH_SIZE);
        const placeholders = batch.map(() => '?').join(',');
        const rows = getDb().prepare(`
          SELECT c.id AS chunk_id, c.note_id, vec_distance_L2(c.embedding, ?) AS distance
          FROM chunks c
          WHERE c.note_id IN (${placeholders}) AND c.seq = 0 AND length(c.embedding) = 2048
          ORDER BY distance LIMIT ?
        `).all(buf, ...batch, topK);
        allRows.push(...rows);
      }
      allRows.sort((a, b) => a.distance - b.distance);
      const topRows = allRows.slice(0, topK);
      return topRows.map(r => ({ chunkId: r.chunk_id, docId: r.note_id, distance: r.distance, similarity: 1 - r.distance }));
    } else {
      sql = `SELECT c.id AS chunk_id, c.note_id, vec_distance_L2(c.embedding, ?) AS distance
         FROM chunks c
         JOIN notes n ON n.id = c.note_id
         WHERE c.project_id = ? AND length(c.embedding) = 2048`;

      if (!includeExpired) {
        sql += ` AND (n.valid_until IS NULL OR n.valid_until > ?) AND (n.supersedes_id IS NULL OR n.supersedes_id = '')`;
        params.push(nowIso);
      }
      sql += ` ORDER BY distance LIMIT ?`;
      params.push(topK);

      const rows = getDb().prepare(sql).all(...params);
      return rows.map(r => ({ chunkId: r.chunk_id, docId: r.note_id, distance: r.distance, similarity: 1 - r.distance }));
    }
  } catch (e) { console.warn('[AI Vault] vec search failed:', e.message); return []; }
}

function deleteChunkEmbeddings(noteId) {
  if (!sqliteVec) return;
  try {
    const chunkIds = getDb().prepare('SELECT id FROM chunks WHERE note_id=?').all(noteId).map(r => r.id);
    if (!chunkIds.length) return;
    const placeholders = chunkIds.map(() => '?').join(',');
    getDb().prepare(`DELETE FROM chunk_embeddings WHERE chunk_id IN (${placeholders})`).run(...chunkIds);
  } catch (e) { console.warn('[AI Vault] vec delete failed:', e.message); }
}

// ── [P2-T3] 实体操作 ──
function saveEntity(entity) {
  getDb().prepare('INSERT INTO entities (id,name,type,aliases_json,project_id,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=?,type=?,aliases_json=?')
    .run(entity.id, entity.name, entity.type || 'concept', stringifyJson(entity.aliases || []), entity.projectId || null, entity.createdAt || new Date().toISOString(),
         entity.name, entity.type || 'concept', stringifyJson(entity.aliases || []));
}
function listEntities(projectId) {
  const sql = projectId
    ? 'SELECT * FROM entities WHERE project_id=? ORDER BY name'
    : 'SELECT * FROM entities ORDER BY name';
  return getDb().prepare(sql).all(projectId || null)
    .map(r => ({ id: r.id, name: r.name, type: r.type, aliases: parseJson(r.aliases_json, []), projectId: r.project_id, createdAt: r.created_at }));
}
function saveEntityLink(entityId, noteId, mentionCount) {
  getDb().prepare('INSERT INTO entity_links (entity_id,note_id,mention_count,created_at) VALUES (?,?,?,?) ON CONFLICT(entity_id,note_id) DO UPDATE SET mention_count=mention_count+?')
    .run(entityId, noteId, mentionCount || 1, new Date().toISOString(), mentionCount || 1);
}
function getEntityLinks(entityId) {
  return getDb().prepare('SELECT * FROM entity_links WHERE entity_id=?').all(entityId);
}
function getNoteEntities(noteId) {
  return getDb().prepare(
    'SELECT e.*, el.mention_count FROM entities e JOIN entity_links el ON e.id=el.entity_id WHERE el.note_id=?'
  ).all(noteId).map(r => ({ id: r.id, name: r.name, type: r.type, aliases: parseJson(r.aliases_json, []), mentionCount: r.mention_count }));
}

// [P3-T4] 跨项目实体共现分析
function getCrossProjectEntities(minProjects = 2) {
  // 找出在多个项目中出现的实体
  const sql = `
    SELECT
      e.id, e.name, e.type, e.aliases_json,
      COUNT(DISTINCT n.project_id) as project_count,
      GROUP_CONCAT(DISTINCT n.project_id) as project_ids,
      SUM(el.mention_count) as total_mentions
    FROM entities e
    JOIN entity_links el ON e.id = el.entity_id
    JOIN notes n ON el.note_id = n.id
    WHERE n.project_id IS NOT NULL
    GROUP BY e.id
    HAVING COUNT(DISTINCT n.project_id) >= ?
    ORDER BY project_count DESC, total_mentions DESC
  `;
  return getDb().prepare(sql).all(minProjects).map(r => ({
    id: r.id,
    name: r.name,
    type: r.type,
    aliases: parseJson(r.aliases_json, []),
    projectCount: r.project_count,
    projectIds: r.project_ids.split(','),
    totalMentions: r.total_mentions
  }));
}

// ── [P2-T5-fix] jobs 队列闭环实现见上方（enqueueJob/claimJob/completeJob/failJob/recoverStaleJobs/listJobs） ──
// 旧桩（enqueueJob(job)/dequeueJobs/retryJob 等）已删除：无调用方，且语义不满足闭环要求。

// ── [P3-T1] 会话交接文档 ─
function saveHandoff(handoff) {
  getDb().prepare('INSERT INTO handoffs (id,project_id,content,supersedes_id,created_at) VALUES (?,?,?,?,?)')
    .run(handoff.id, handoff.projectId, handoff.content, handoff.supersedesId || null, handoff.createdAt || new Date().toISOString());
}
function getLatestHandoff(projectId) {
  const row = getDb().prepare(
    'SELECT * FROM handoffs WHERE project_id=? ORDER BY created_at DESC LIMIT 1'
  ).get(projectId);
  if (!row) return null;
  return { id: row.id, projectId: row.project_id, content: row.content, supersedesId: row.supersedes_id, createdAt: row.created_at };
}
function listHandoffs(projectId, limit = 10) {
  const sql = projectId
    ? 'SELECT * FROM handoffs WHERE project_id=? ORDER BY created_at DESC LIMIT ?'
    : 'SELECT * FROM handoffs ORDER BY created_at DESC LIMIT ?';
  return getDb().prepare(sql).all(projectId || null, limit)
    .map(r => ({ id: r.id, projectId: r.project_id, content: r.content, supersedesId: r.supersedes_id, createdAt: r.created_at }));
}

// ── [P0-2] 内容 hash：所有写入路径统一兜底计算（saveData/saveNote），batch/import 幂等查重依据 ──
function computeContentHash(content) {
  return crypto.createHash('sha256').update(String(content == null ? '' : content), 'utf8').digest('hex');
}

function findNoteIdByHash(projectId, hash) {
  if (!hash) return null;
  const row = getDb().prepare('SELECT id FROM notes WHERE project_id=? AND hash=? LIMIT 1').get(projectId || 'personal-vault', hash);
  return row ? row.id : null;
}

function findActiveNoteBySessionKey(sourceSessionKey) {
  const key = String(sourceSessionKey || '').trim();
  if (!key) return null;
  const escaped = key.replace(/[\\%_]/g, ch => `\\${ch}`);
  const rows = getDb().prepare(`
    SELECT * FROM notes
    WHERE COALESCE(merged_to, '') = ''
      AND COALESCE(supersedes_id, '') = ''
      AND derived_from LIKE ? ESCAPE '\\'
    ORDER BY updated_at DESC
    LIMIT 25
  `).all(`%${escaped}%`);
  for (const row of rows) {
    const note = rowToNote(row);
    if (note.derivedFrom && note.derivedFrom.sourceSessionKey === key) {
      return note;
    }
  }
  return null;
}

function loadProjects() {
  return getDb().prepare('SELECT * FROM projects').all().map(p => ({
    id: p.id,
    name: p.name,
    description: p.description || '',
    color: p.color || '#55b8ff',
    settings: parseJson(p.settings_json, {}),
    location: parseJson(p.location_json, null),
    mergedInto: p.merged_into || null,
    createdAt: p.created_at,
    updatedAt: p.updated_at
  }));
}

function loadProfileNoteMetadata() {
  return getDb().prepare(`
    SELECT id, project_id, title, kind, substr(content, 1, 600) AS core_excerpt,
           tags_json, pin, hit_count, updated_at, merged_to, supersedes_id
    FROM notes
    WHERE COALESCE(merged_to, '') = '' AND COALESCE(supersedes_id, '') = ''
  `).all();
}

function getBridgeIngestStats(limit = 10) {
  const db = getDb();
  const recentBatches = db.prepare(`
    SELECT timestamp, token_name, resource_id, detail
    FROM audit_log
    WHERE action = 'bridge_ingest_batch'
    ORDER BY timestamp DESC
    LIMIT ?
  `).all(Math.max(1, Math.min(50, Number(limit) || 10))).map(row => ({
    timestamp: row.timestamp,
    tokenName: row.token_name,
    batchId: row.resource_id,
    detail: parseJson(row.detail, {})
  }));
  const bySourceRows = db.prepare(`
    SELECT source, COUNT(*) AS count, MAX(updated_at) AS last_updated_at
    FROM notes
    WHERE source LIKE 'bridge-ingest:%'
      AND COALESCE(merged_to, '') = ''
      AND COALESCE(supersedes_id, '') = ''
    GROUP BY source
  `).all();
  const bySource = {};
  for (const row of bySourceRows) {
    const tool = String(row.source || '').replace(/^bridge-ingest:/, '');
    bySource[tool] = { count: row.count, lastUpdatedAt: row.last_updated_at };
  }
  return { bySource, recentBatches };
}

// ── [P1] MOC 数据层：基线笔记选取 / 同 scope 活跃 MOC 查找 / MOC 专用写入 ──
function getMocBaseNotes(projectId, filter = {}) {
  const clauses = ["COALESCE(merged_to,'')=''", "COALESCE(supersedes_id,'')=''", 'COALESCE(auto_generated,0)=0'];
  const params = [projectId || 'personal-vault'];
  if (filter.kind) { clauses.push('kind=?'); params.push(filter.kind); }
  let sql = `SELECT * FROM notes WHERE project_id=? AND ${clauses.join(' AND ')}`;
  if (filter.tag) { sql += ' AND tags_json LIKE ?'; params.push(`%"${String(filter.tag).replace(/[%_"\\]/g, '')}"%`); }
  sql += ' ORDER BY pin DESC, COALESCE(hit_count,0) DESC, updated_at DESC';
  return getDb().prepare(sql).all(...params).map(rowToNote);
}
function findActiveMoc(projectId, scopeKey) {
  const rows = getDb().prepare(`SELECT * FROM notes WHERE project_id=? AND source='moc-generated' AND COALESCE(auto_generated,0)=1 AND COALESCE(supersedes_id,'')='' ORDER BY created_at DESC`).all(projectId || 'personal-vault');
  return rows.map(rowToNote).find(note => note.derivedFrom && note.derivedFrom.scopeKey === scopeKey) || null;
}
function saveMocNote(note) {
  getDb().prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,kind_tier,auto_generated,derived_from)
    VALUES (@id,@project_id,@title,@kind,@category,@content,@tags_json,@source,@bytes,@hash,@pin,@hit_count,@last_hit_at,@created_at,@updated_at,@kind_tier,1,@derived_from)
    ON CONFLICT(id) DO UPDATE SET title=@title,content=@content,tags_json=@tags_json,bytes=@bytes,hash=@hash,updated_at=@updated_at,derived_from=@derived_from`)
    .run({
      id: note.id, project_id: note.projectId || 'personal-vault', title: note.title || '无标题', kind: note.kind || '知识',
      category: note.category || 'MOC', content: note.content || '', tags_json: stringifyJson(note.tags || []),
      source: 'moc-generated', bytes: Buffer.byteLength(String(note.content || ''), 'utf8'), hash: note.hash || computeContentHash(note.content),
      pin: 0, hit_count: 0, last_hit_at: null, created_at: note.createdAt || new Date().toISOString(), updated_at: note.updatedAt || new Date().toISOString(),
      kind_tier: note.kindTier || 'permanent', derived_from: stringifyJson(note.derivedFrom || {})
    });
}

// ── 项目进展速览：与 MOC 独立的叙事性生成资产。每次基线变化都保留新版本，便于回顾演进。 ──
const PROJECT_DIGEST_SOURCE = 'project-digest-generated';
const PROJECT_DIGEST_KINDS = ['决策', 'SOP', '研究', '项目背景'];
function getProjectDigestBaseNotes(projectId) {
  const placeholders = PROJECT_DIGEST_KINDS.map(() => '?').join(',');
  return getDb().prepare(`SELECT * FROM notes
    WHERE project_id=? AND kind IN (${placeholders})
      AND COALESCE(merged_to,'')='' AND COALESCE(supersedes_id,'')=''
      AND COALESCE(auto_generated,0)=0
    ORDER BY datetime(updated_at) DESC, id DESC`)
    .all(projectId || 'personal-vault', ...PROJECT_DIGEST_KINDS)
    .map(rowToNote);
}
function listProjectDigests(projectId, limit = 20) {
  const normalizedLimit = Math.max(1, Math.min(50, Number(limit) || 20));
  return getDb().prepare(`SELECT * FROM notes
    WHERE project_id=? AND source=? AND COALESCE(auto_generated,0)=1
    ORDER BY datetime(created_at) DESC, id DESC LIMIT ?`)
    .all(projectId || 'personal-vault', PROJECT_DIGEST_SOURCE, normalizedLimit)
    .map(rowToNote);
}
function findLatestProjectDigest(projectId) {
  return listProjectDigests(projectId, 1)[0] || null;
}
function saveProjectDigestNote(note) {
  getDb().prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,kind_tier,auto_generated,derived_from)
    VALUES (@id,@project_id,@title,@kind,@category,@content,@tags_json,@source,@bytes,@hash,@pin,@hit_count,@last_hit_at,@created_at,@updated_at,@kind_tier,1,@derived_from)`)
    .run({
      id: note.id, project_id: note.projectId || 'personal-vault', title: note.title || '项目进展速览', kind: 'project-digest',
      category: '项目进展速览', content: note.content || '', tags_json: stringifyJson(note.tags || ['项目速览', 'auto-generated']),
      source: PROJECT_DIGEST_SOURCE, bytes: Buffer.byteLength(String(note.content || ''), 'utf8'), hash: note.hash || computeContentHash(note.content),
      pin: 1, hit_count: 0, last_hit_at: null, created_at: note.createdAt || new Date().toISOString(), updated_at: note.updatedAt || new Date().toISOString(),
      kind_tier: 'permanent', derived_from: stringifyJson(note.derivedFrom || {})
    });
}

// ── Progress Map：项目每日推进 + 后续计划 + 状态建议 ──
// 约束：只做单条 INSERT / UPSERT / 带 WHERE 的 UPDATE；绝不调用 saveData()，绝不无 WHERE 删除。
const PLAN_STATUSES = ['planned', 'in_progress', 'partial', 'blocked', 'done'];
const DAILY_PROGRESS_STATUSES = ['ok', 'empty', 'error'];

function isDateKey(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const [year, month, day] = text.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function normalizePlanStatus(value, fallback = 'planned') {
  const status = String(value || fallback).trim();
  if (!PLAN_STATUSES.includes(status)) {
    const error = new Error(`Invalid plan status: ${status}. Allowed: ${PLAN_STATUSES.join(', ')}`);
    error.statusCode = 400;
    throw error;
  }
  return status;
}

function normalizePriority(value) {
  const priority = Number(value === undefined || value === null || value === '' ? 3 : value);
  if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
    const error = new Error('priority must be an integer between 1 and 5');
    error.statusCode = 400;
    throw error;
  }
  return priority;
}

function progressDailyId(projectId, date) {
  return 'pdp-' + crypto.createHash('sha256').update(`${projectId}|${date}`).digest('hex').slice(0, 16);
}

function rowToDailyProgress(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    date: row.date,
    autoSummary: row.auto_summary || '',
    editedSummary: row.edited_summary || '',
    isLocked: row.is_locked === 1,
    sourceNoteIds: parseJson(row.source_note_ids, []),
    sourceFingerprint: row.source_fingerprint || null,
    sourceCount: Number(row.source_count || 0),
    status: row.status || 'ok',
    model: row.model || null,
    generatedAt: row.generated_at || null,
    editedAt: row.edited_at || null,
    editedBy: row.edited_by || null,
    error: row.error || null,
    updatedAt: row.updated_at
  };
}

function rowToPlanItem(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    status: row.status,
    progressNote: row.progress_note || '',
    remainingGaps: row.remaining_gaps || '',
    priority: Number(row.priority || 3),
    sortOrder: Number(row.sort_order || 0),
    targetDate: row.target_date || null,
    completedAt: row.completed_at || null,
    source: row.source || 'manual',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function rowToPlanSuggestion(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    planItemId: row.plan_item_id,
    suggestedStatus: row.suggested_status,
    reason: row.reason || '',
    evidenceNoteIds: parseJson(row.evidence_note_ids, []),
    createdAt: row.created_at,
    appliedAt: row.applied_at || null,
    dismissedAt: row.dismissed_at || null
  };
}

function listNotesForProjectInRange(projectId, bounds = {}) {
  if (!projectId) return [];
  const startIso = bounds.startIso;
  const endIso = bounds.endIso;
  const startDate = bounds.startDate;
  const endDate = bounds.endDate;
  const startSpace = bounds.startSpace;
  const endSpace = bounds.endSpace;
  if (!startIso || !endIso || !startDate || !endDate || !startSpace || !endSpace) {
    throw new Error('listNotesForProjectInRange requires startIso/endIso/startDate/endDate/startSpace/endSpace');
  }
  return getDb().prepare(`
    SELECT * FROM notes
    WHERE project_id = @projectId
      AND (
        (created_at >= @startIso AND created_at < @endIso)
        OR (updated_at >= @startIso AND updated_at < @endIso)
        OR (created_at >= @startDate AND created_at < @endDate)
        OR (updated_at >= @startDate AND updated_at < @endDate)
        OR (created_at >= @startSpace AND created_at < @endSpace)
        OR (updated_at >= @startSpace AND updated_at < @endSpace)
        OR created_at NOT LIKE '____-__-__%'
        OR updated_at NOT LIKE '____-__-__%'
      )
  `).all({ projectId, startIso, endIso, startDate, endDate, startSpace, endSpace }).map(rowToNote);
}

function listDailyProgress({ projectIds = [], from, to } = {}) {
  const ids = (Array.isArray(projectIds) ? projectIds : []).map(String).filter(Boolean);
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const params = [...ids];
  let where = `project_id IN (${placeholders})`;
  if (from) { where += ' AND date >= ?'; params.push(String(from)); }
  if (to) { where += ' AND date <= ?'; params.push(String(to)); }
  return getDb().prepare(`SELECT * FROM project_daily_progress WHERE ${where} ORDER BY date DESC, project_id`).all(...params).map(rowToDailyProgress);
}

function getDailyProgress(projectId, date) {
  return rowToDailyProgress(getDb().prepare('SELECT * FROM project_daily_progress WHERE project_id=? AND date=?').get(projectId, date));
}

function hasDailyProgressBefore(projectIds = [], date) {
  const ids = (Array.isArray(projectIds) ? projectIds : []).map(String).filter(Boolean);
  if (!ids.length || !isDateKey(date)) return false;
  const placeholders = ids.map(() => '?').join(',');
  return Boolean(getDb().prepare(`SELECT 1 FROM project_daily_progress WHERE project_id IN (${placeholders}) AND date < ? LIMIT 1`).get(...ids, date));
}

function countDailyProgressInRange(projectId, from, to) {
  return getDb().prepare('SELECT COUNT(*) AS c FROM project_daily_progress WHERE project_id=? AND date >= ? AND date <= ?').get(projectId, from, to).c;
}

function upsertAutoDailyProgress(row = {}) {
  const projectId = String(row.projectId || '').trim();
  const date = String(row.date || '').trim();
  if (!projectId || !isDateKey(date)) {
    const error = new Error('upsertAutoDailyProgress requires projectId and date (YYYY-MM-DD)');
    error.statusCode = 400;
    throw error;
  }
  const status = DAILY_PROGRESS_STATUSES.includes(row.status) ? row.status : 'ok';
  const now = row.updatedAt || new Date().toISOString();
  const sourceNoteIds = Array.isArray(row.sourceNoteIds) ? row.sourceNoteIds : [];
  const info = getDb().prepare(`
    INSERT INTO project_daily_progress
      (id, project_id, date, auto_summary, edited_summary, is_locked,
       source_note_ids, source_fingerprint, source_count, status,
       model, generated_at, updated_at)
    VALUES
      (@id, @project_id, @date, @auto_summary, NULL, 0,
       @source_note_ids, @source_fingerprint, @source_count, @status,
       @model, @generated_at, @updated_at)
    ON CONFLICT(project_id, date) DO UPDATE SET
      auto_summary       = excluded.auto_summary,
      source_note_ids    = excluded.source_note_ids,
      source_fingerprint = excluded.source_fingerprint,
      source_count       = excluded.source_count,
      status             = excluded.status,
      model              = excluded.model,
      generated_at       = excluded.generated_at,
      error              = NULL,
      updated_at         = excluded.updated_at
    WHERE project_daily_progress.is_locked = 0
  `).run({
    id: progressDailyId(projectId, date),
    project_id: projectId,
    date,
    auto_summary: String(row.autoSummary || '').slice(0, 4000),
    source_note_ids: JSON.stringify(sourceNoteIds),
    source_fingerprint: row.sourceFingerprint || null,
    source_count: Number(row.sourceCount || 0),
    status,
    model: row.model || null,
    generated_at: row.generatedAt || now,
    updated_at: now
  });
  return { changes: info.changes, item: getDailyProgress(projectId, date) };
}

function saveEditedDailyProgress({ projectId, date, editedSummary, isLocked = true, editedBy = null } = {}) {
  const pid = String(projectId || '').trim();
  const day = String(date || '').trim();
  if (!pid || !isDateKey(day)) {
    const error = new Error('saveEditedDailyProgress requires projectId and date (YYYY-MM-DD)');
    error.statusCode = 400;
    throw error;
  }
  const now = new Date().toISOString();
  const locked = isLocked === false ? 0 : 1;
  getDb().prepare(`
    INSERT INTO project_daily_progress
      (id, project_id, date, auto_summary, edited_summary, is_locked,
       source_note_ids, source_count, status, edited_at, edited_by, updated_at)
    VALUES
      (@id, @project_id, @date, NULL, @edited_summary, @is_locked,
       '[]', 0, 'ok', @edited_at, @edited_by, @updated_at)
    ON CONFLICT(project_id, date) DO UPDATE SET
      edited_summary = excluded.edited_summary,
      is_locked      = excluded.is_locked,
      edited_at      = excluded.edited_at,
      edited_by      = excluded.edited_by,
      updated_at     = excluded.updated_at
  `).run({
    id: progressDailyId(pid, day),
    project_id: pid,
    date: day,
    edited_summary: String(editedSummary === undefined || editedSummary === null ? '' : editedSummary).slice(0, 4000),
    is_locked: locked,
    edited_at: now,
    edited_by: editedBy || null,
    updated_at: now
  });
  return getDailyProgress(pid, day);
}

function unlockDailyProgress(projectId, date) {
  return getDb().prepare('UPDATE project_daily_progress SET is_locked=0, updated_at=? WHERE project_id=? AND date=?')
    .run(new Date().toISOString(), projectId, date).changes;
}

function saveDailyProgressError({ projectId, date, error }) {
  const pid = String(projectId || '').trim();
  const day = String(date || '').trim();
  if (!pid || !isDateKey(day)) return { changes: 0, item: null };
  const now = new Date().toISOString();
  const info = getDb().prepare(`
    INSERT INTO project_daily_progress
      (id, project_id, date, auto_summary, edited_summary, is_locked,
       source_note_ids, source_count, status, error, updated_at)
    VALUES
      (@id, @project_id, @date, NULL, NULL, 0,
       '[]', 0, 'error', @error, @updated_at)
    ON CONFLICT(project_id, date) DO UPDATE SET
      status     = 'error',
      error      = excluded.error,
      updated_at = excluded.updated_at
    WHERE project_daily_progress.is_locked = 0
  `).run({
    id: progressDailyId(pid, day),
    project_id: pid,
    date: day,
    error: String(error || 'progress generation failed').slice(0, 800),
    updated_at: now
  });
  return { changes: info.changes, item: getDailyProgress(pid, day) };
}

function listPlanItemsForProjects(projectIds = [], status) {
  const ids = (Array.isArray(projectIds) ? projectIds : []).map(String).filter(Boolean);
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const params = [...ids];
  let where = `project_id IN (${placeholders})`;
  if (status && status !== 'all') { where += ' AND status = ?'; params.push(normalizePlanStatus(status)); }
  return getDb().prepare(`SELECT * FROM project_plan_items WHERE ${where} ORDER BY project_id, sort_order, datetime(created_at)`).all(...params).map(rowToPlanItem);
}

function listPlanItems(projectId, status) {
  return listPlanItemsForProjects(projectId ? [projectId] : [], status);
}

function getPlanItem(id) {
  return rowToPlanItem(getDb().prepare('SELECT * FROM project_plan_items WHERE id=?').get(id));
}

function createPlanItem(item = {}) {
  const projectId = String(item.projectId || '').trim();
  const title = String(item.title || '').trim();
  if (!projectId || !title) {
    const error = new Error('createPlanItem requires projectId and title');
    error.statusCode = 400;
    throw error;
  }
  const status = normalizePlanStatus(item.status || 'planned');
  const now = new Date().toISOString();
  const targetDate = item.targetDate ? String(item.targetDate).slice(0, 10) : null;
  if (targetDate && !isDateKey(targetDate)) {
    const error = new Error('targetDate must be YYYY-MM-DD');
    error.statusCode = 400;
    throw error;
  }
  const sortOrder = item.sortOrder === undefined || item.sortOrder === null
    ? Number(getDb().prepare('SELECT COALESCE(MAX(sort_order),0) + 10 AS n FROM project_plan_items WHERE project_id=?').get(projectId).n)
    : Number(item.sortOrder);
  const id = item.id || `plan-${crypto.randomUUID()}`;
  getDb().prepare(`
    INSERT INTO project_plan_items
      (id, project_id, title, status, progress_note, remaining_gaps,
       priority, sort_order, target_date, completed_at, source, created_at, updated_at)
    VALUES
      (@id, @project_id, @title, @status, @progress_note, @remaining_gaps,
       @priority, @sort_order, @target_date, @completed_at, @source, @created_at, @updated_at)
  `).run({
    id,
    project_id: projectId,
    title: title.slice(0, 200),
    status,
    progress_note: item.progressNote == null ? null : String(item.progressNote).slice(0, 2000),
    remaining_gaps: item.remainingGaps == null ? null : String(item.remainingGaps).slice(0, 4000),
    priority: normalizePriority(item.priority),
    sort_order: Number.isFinite(sortOrder) ? sortOrder : 0,
    target_date: targetDate,
    completed_at: status === 'done' ? now : null,
    source: item.source === 'suggested' ? 'suggested' : 'manual',
    created_at: now,
    updated_at: now
  });
  return getPlanItem(id);
}

function updatePlanItem(id, patch = {}) {
  const current = getPlanItem(id);
  if (!current) return null;
  const fields = [];
  const params = { id, updated_at: new Date().toISOString() };
  if (patch.title !== undefined) {
    const title = String(patch.title || '').trim();
    if (!title) { const error = new Error('title cannot be empty'); error.statusCode = 400; throw error; }
    fields.push('title=@title'); params.title = title.slice(0, 200);
  }
  if (patch.status !== undefined) {
    const status = normalizePlanStatus(patch.status);
    fields.push('status=@status'); params.status = status;
    if (status === 'done') {
      fields.push('completed_at=@completed_at');
      params.completed_at = patch.completedAt || current.completedAt || new Date().toISOString();
    } else {
      fields.push('completed_at=NULL');
    }
  }
  if (patch.progressNote !== undefined) {
    fields.push('progress_note=@progress_note');
    params.progress_note = patch.progressNote == null ? null : String(patch.progressNote).slice(0, 2000);
  }
  if (patch.remainingGaps !== undefined) {
    fields.push('remaining_gaps=@remaining_gaps');
    params.remaining_gaps = patch.remainingGaps == null ? null : String(patch.remainingGaps).slice(0, 4000);
  }
  if (patch.priority !== undefined) {
    fields.push('priority=@priority'); params.priority = normalizePriority(patch.priority);
  }
  if (patch.sortOrder !== undefined) {
    fields.push('sort_order=@sort_order'); params.sort_order = Number(patch.sortOrder) || 0;
  }
  if (patch.targetDate !== undefined) {
    const targetDate = patch.targetDate ? String(patch.targetDate).slice(0, 10) : null;
    if (targetDate && !isDateKey(targetDate)) {
      const error = new Error('targetDate must be YYYY-MM-DD');
      error.statusCode = 400;
      throw error;
    }
    fields.push('target_date=@target_date');
    params.target_date = targetDate;
  }
  if (!fields.length) return current;
  fields.push('updated_at=@updated_at');
  getDb().prepare(`UPDATE project_plan_items SET ${fields.join(', ')} WHERE id=@id`).run(params);
  return getPlanItem(id);
}

function deletePlanItem(id) {
  const conn = getDb();
  let changes = 0;
  const tx = conn.transaction(() => {
    // Suggestions are derived hints, not historical records; remove them with the plan item.
    conn.prepare('DELETE FROM project_plan_suggestions WHERE plan_item_id=?').run(id);
    changes = conn.prepare('DELETE FROM project_plan_items WHERE id=?').run(id).changes;
  });
  tx();
  return changes;
}

function reorderPlanItems(projectId, orderedIds = []) {
  const ids = (Array.isArray(orderedIds) ? orderedIds : []).map(String).filter(Boolean);
  if (!projectId || !ids.length) return 0;
  const conn = getDb();
  const update = conn.prepare('UPDATE project_plan_items SET sort_order=?, updated_at=? WHERE id=? AND project_id=?');
  let changes = 0;
  const tx = conn.transaction(() => {
    const now = new Date().toISOString();
    ids.forEach((id, index) => { changes += update.run((index + 1) * 10, now, id, projectId).changes; });
  });
  tx();
  return changes;
}

function listPlanSuggestions({ projectId, projectIds = [], status = 'pending' } = {}) {
  const ids = projectId ? [projectId] : (Array.isArray(projectIds) ? projectIds : []).map(String).filter(Boolean);
  const params = [];
  const where = [];
  if (ids.length) {
    where.push(`project_id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (status === 'pending') where.push('applied_at IS NULL AND dismissed_at IS NULL');
  else if (status === 'applied') where.push('applied_at IS NOT NULL');
  else if (status === 'dismissed') where.push('dismissed_at IS NOT NULL');
  else if (status !== 'all') where.push('applied_at IS NULL AND dismissed_at IS NULL');
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return getDb().prepare(`SELECT * FROM project_plan_suggestions ${clause} ORDER BY datetime(created_at) DESC`).all(...params).map(rowToPlanSuggestion);
}

function getPlanSuggestion(id) {
  return rowToPlanSuggestion(getDb().prepare('SELECT * FROM project_plan_suggestions WHERE id=?').get(id));
}

function createPlanSuggestion(suggestion = {}) {
  const projectId = String(suggestion.projectId || '').trim();
  const planItemId = String(suggestion.planItemId || '').trim();
  if (!projectId || !planItemId) {
    const error = new Error('createPlanSuggestion requires projectId and planItemId');
    error.statusCode = 400;
    throw error;
  }
  const suggestedStatus = normalizePlanStatus(suggestion.suggestedStatus);
  const id = suggestion.id || `sug-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO project_plan_suggestions
      (id, project_id, plan_item_id, suggested_status, reason, evidence_note_ids, created_at)
    VALUES (@id, @project_id, @plan_item_id, @suggested_status, @reason, @evidence_note_ids, @created_at)
  `).run({
    id,
    project_id: projectId,
    plan_item_id: planItemId,
    suggested_status: suggestedStatus,
    reason: suggestion.reason == null ? null : String(suggestion.reason).slice(0, 1000),
    evidence_note_ids: JSON.stringify(Array.isArray(suggestion.evidenceNoteIds) ? suggestion.evidenceNoteIds : []),
    created_at: now
  });
  return getPlanSuggestion(id);
}

function applyPlanSuggestion(id, { tokenId = null, tokenName = null } = {}) {
  const conn = getDb();
  let result = null;
  const tx = conn.transaction(() => {
    const suggestion = getPlanSuggestion(id);
    if (!suggestion || suggestion.appliedAt || suggestion.dismissedAt) return;
    const item = getPlanItem(suggestion.planItemId);
    if (!item) return;
    const now = new Date().toISOString();
    conn.prepare(`UPDATE project_plan_items SET status=?, completed_at=?, updated_at=? WHERE id=?`)
      .run(suggestion.suggestedStatus, suggestion.suggestedStatus === 'done' ? now : null, now, item.id);
    conn.prepare('UPDATE project_plan_suggestions SET applied_at=? WHERE id=? AND applied_at IS NULL AND dismissed_at IS NULL')
      .run(now, id);
    result = { suggestion: getPlanSuggestion(id), item: getPlanItem(item.id) };
  });
  tx();
  return result;
}

function dismissPlanSuggestion(id) {
  return getDb().prepare('UPDATE project_plan_suggestions SET dismissed_at=? WHERE id=? AND applied_at IS NULL AND dismissed_at IS NULL')
    .run(new Date().toISOString(), id).changes;
}

function countUsageEvents({ source, sourcePrefix, projectId, since } = {}) {
  const where = [];
  const params = [];
  if (source) { where.push('source = ?'); params.push(String(source)); }
  if (sourcePrefix) { where.push('source LIKE ?'); params.push(`${String(sourcePrefix)}%`); }
  if (projectId) { where.push('project_id = ?'); params.push(String(projectId)); }
  if (since) { where.push('created_at >= ?'); params.push(String(since)); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return getDb().prepare(`SELECT COUNT(*) AS c FROM usage_events ${clause}`).get(...params).c;
}

function getJob(id) {
  return mapJob(getDb().prepare('SELECT * FROM jobs WHERE id=?').get(id));
}

// ── [P2-T1] 时间感知辅助 ──
function markNoteSuperseded(noteId, supersededBy) {
  getDb().prepare('UPDATE notes SET valid_until=?, supersedes_id=? WHERE id=?')
    .run(new Date().toISOString(), supersededBy, noteId);
}

function supersedeNote({ oldId, newNoteId, reason = '', allowCrossProject = false, operator = 'api', tokenId = null, ip = null }) {
  if (!oldId || typeof oldId !== 'string' || !oldId.trim()) {
    const err = new Error('Invalid oldNoteId: must be non-empty string');
    err.statusCode = 400;
    throw err;
  }
  if (!newNoteId || typeof newNoteId !== 'string' || !newNoteId.trim()) {
    const err = new Error('Invalid newNoteId: must be non-empty string');
    err.statusCode = 400;
    throw err;
  }
  const cleanOldId = oldId.trim();
  const cleanNewId = newNoteId.trim();
  if (cleanOldId === cleanNewId) {
    const err = new Error('Cannot supersede note with itself');
    err.statusCode = 400;
    throw err;
  }

  const conn = getDb();
  const oldNote = conn.prepare('SELECT * FROM notes WHERE id = ?').get(cleanOldId);
  if (!oldNote) {
    const err = new Error(`Old note not found: ${cleanOldId}`);
    err.statusCode = 404;
    throw err;
  }
  const newNote = conn.prepare('SELECT * FROM notes WHERE id = ?').get(cleanNewId);
  if (!newNote) {
    const err = new Error(`New note not found: ${cleanNewId}`);
    err.statusCode = 404;
    throw err;
  }

  const nowIso = new Date().toISOString();

  // 旧笔记若已被取代，不可重复取代
  if (oldNote.supersedes_id && String(oldNote.supersedes_id).trim()) {
    const err = new Error(`Old note is already superseded by ${oldNote.supersedes_id}`);
    err.statusCode = 400;
    throw err;
  }

  // 循环取代检测 (A -> B -> A)
  let curr = cleanNewId;
  const visited = new Set([cleanOldId]);
  while (curr) {
    if (curr === cleanOldId) {
      const err = new Error('Circular supersession detected: target note chains back to old note');
      err.statusCode = 400;
      throw err;
    }
    visited.add(curr);
    const row = conn.prepare('SELECT supersedes_id FROM notes WHERE id = ?').get(curr);
    curr = (row && row.supersedes_id && row.supersedes_id.trim()) ? row.supersedes_id.trim() : null;
  }

  // 新笔记不能已被取代
  if (newNote.supersedes_id && String(newNote.supersedes_id).trim()) {
    const err = new Error(`New note is itself superseded by ${newNote.supersedes_id}`);
    err.statusCode = 400;
    throw err;
  }

  // 新笔记不能已过期
  if (newNote.valid_until && newNote.valid_until <= nowIso) {
    const err = new Error('New note is already expired and cannot supersede other notes');
    err.statusCode = 400;
    throw err;
  }

  // 同项目校验
  const isCrossProject = oldNote.project_id !== newNote.project_id;
  if (isCrossProject && !allowCrossProject) {
    const err = new Error(`Cross-project supersession rejected (old: ${oldNote.project_id}, new: ${newNote.project_id}). Explicit allowCrossProject required.`);
    err.statusCode = 400;
    throw err;
  }

  // 精确 SQL 更新与审计追加（在事务内原子完成）
  const tx = conn.transaction(() => {
    conn.prepare(`
      UPDATE notes
      SET valid_until = ?, supersedes_id = ?, updated_at = ?
      WHERE id = ?
    `).run(nowIso, cleanNewId, nowIso, cleanOldId);

    conn.prepare(`
      INSERT OR REPLACE INTO links (source_id, target_id, type, rel_type, score, similarity, created_at)
      VALUES (?, ?, 'semantic', 'supersedes', 1.0, 1.0, ?)
    `).run(cleanNewId, cleanOldId, nowIso);

    writeAudit({
      tokenId: tokenId || null,
      tokenName: operator || 'api',
      action: 'note_supersede',
      resourceId: cleanOldId,
      ip: ip || null,
      detail: JSON.stringify({
        oldId: cleanOldId,
        newNoteId: cleanNewId,
        reason: reason || null,
        crossProject: isCrossProject,
        oldProjectId: oldNote.project_id,
        newProjectId: newNote.project_id,
        operator: operator || 'api'
      })
    });
  });
  tx();

  return {
    oldId: cleanOldId,
    newNoteId: cleanNewId,
    validUntil: nowIso,
    updatedAt: nowIso,
    reason: reason || null,
    crossProject: isCrossProject
  };
}

function getVersionChain(noteId) {
  if (!noteId || typeof noteId !== 'string') return null;
  const cleanId = noteId.trim();
  const conn = getDb();
  const start = conn.prepare('SELECT id, project_id, title, kind, kind_tier, created_at, updated_at, valid_from, valid_until, supersedes_id FROM notes WHERE id = ?').get(cleanId);
  if (!start) return null;

  const allNodes = new Map();
  allNodes.set(start.id, start);

  const queue = [start.id];
  while (queue.length > 0) {
    const currId = queue.shift();
    const node = allNodes.get(currId);
    if (!node) continue;

    // 向后查找（被谁取代）
    if (node.supersedes_id && node.supersedes_id.trim()) {
      const nextId = node.supersedes_id.trim();
      if (!allNodes.has(nextId)) {
        const nextRow = conn.prepare('SELECT id, project_id, title, kind, kind_tier, created_at, updated_at, valid_from, valid_until, supersedes_id FROM notes WHERE id = ?').get(nextId);
        if (nextRow) {
          allNodes.set(nextId, nextRow);
          queue.push(nextId);
        }
      }
    }

    // 向前查找（取代了谁）
    const prevRows = conn.prepare('SELECT id, project_id, title, kind, kind_tier, created_at, updated_at, valid_from, valid_until, supersedes_id FROM notes WHERE supersedes_id = ?').all(currId);
    for (const prev of prevRows) {
      if (!allNodes.has(prev.id)) {
        allNodes.set(prev.id, prev);
        queue.push(prev.id);
      }
    }
  }

  const nodes = Array.from(allNodes.values());
  nodes.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

  // 当前版本：supersedes_id 为空或者最后创建的节点
  const latestNode = nodes.find(n => !n.supersedes_id || !n.supersedes_id.trim()) || nodes[nodes.length - 1];

  const formattedChain = nodes.map(n => ({
    id: n.id,
    title: n.title,
    kind: n.kind,
    kindTier: n.kind_tier,
    projectId: n.project_id,
    createdAt: n.created_at,
    updatedAt: n.updated_at,
    validUntil: n.valid_until,
    supersedesId: n.supersedes_id,
    isCurrent: (n.id === latestNode.id),
    isRequested: (n.id === cleanId),
    status: (!n.supersedes_id || !n.supersedes_id.trim()) ? 'active' : 'superseded'
  }));

  return {
    requestedId: cleanId,
    currentVersionId: latestNode.id,
    isCurrent: (cleanId === latestNode.id),
    chain: formattedChain,
    versions: formattedChain
  };
}

function getCurrentNotes(projectId, options = {}) {
  const includeExpired = options?.includeExpired === true;
  const nowIso = options?.nowIso || new Date().toISOString();
  if (includeExpired) {
    const sql = projectId
      ? "SELECT * FROM notes WHERE project_id=? ORDER BY updated_at DESC"
      : "SELECT * FROM notes ORDER BY updated_at DESC";
    return getDb().prepare(sql).all(projectId ? [projectId] : []).map(rowToNote);
  }
  const sql = projectId
    ? "SELECT * FROM notes WHERE project_id=? AND (valid_until IS NULL OR valid_until > ?) AND (supersedes_id IS NULL OR supersedes_id = '') ORDER BY updated_at DESC"
    : "SELECT * FROM notes WHERE (valid_until IS NULL OR valid_until > ?) AND (supersedes_id IS NULL OR supersedes_id = '') ORDER BY updated_at DESC";
  return getDb().prepare(sql).all(projectId ? [projectId, nowIso] : [nowIso]).map(rowToNote);
}

// [P3-lite] 批量获取每篇笔记第一个 chunk 的 hash，用于检测内容是否变更
function getFirstChunkHashes() {
  const rows = getDb().prepare('SELECT note_id, hash FROM chunks WHERE seq=0').all();
  const map = new Map();
  rows.forEach(r => map.set(r.note_id, r.hash));
  return map;
}

// ── [Phase 2] 使用统计与埋点记录与查询 ──
function recordUsageEvent(event = {}) {
  try {
    const conn = getDb();
    if (!conn) return null;

    const settingRow = conn.prepare("SELECT telemetry_enabled FROM sync_settings WHERE id = 1").get();
    if (settingRow && (settingRow.telemetry_enabled === 0 || settingRow.telemetry_enabled === false)) {
      return null;
    }

    const eventType = String(event.eventType || event.event_type || '').trim();
    if (!eventType) return null;

    const source = event.source ? String(event.source).slice(0, 100) : null;
    const projectId = (event.projectId || event.project_id) ? String(event.projectId || event.project_id).slice(0, 100) : null;
    const noteId = (event.noteId || event.note_id) ? String(event.noteId || event.note_id).slice(0, 100) : null;
    const connectionId = (event.connectionId || event.connection_id) ? String(event.connectionId || event.connection_id).slice(0, 100) : null;
    const model = event.model ? String(event.model).slice(0, 100) : null;
    const success = (event.success === 0 || event.success === false) ? 0 : 1;
    const durationMs = typeof event.durationMs === 'number' ? Math.max(0, Math.round(event.durationMs)) : (typeof event.duration_ms === 'number' ? Math.max(0, Math.round(event.duration_ms)) : null);
    const resultCount = typeof event.resultCount === 'number' ? Math.max(0, Math.round(event.resultCount)) : (typeof event.result_count === 'number' ? Math.max(0, Math.round(event.result_count)) : null);
    const errorCode = (event.errorCode || event.error_code) ? String(event.errorCode || event.error_code).slice(0, 50) : null;

    let metadataJson = null;
    if (event.metadata && typeof event.metadata === 'object') {
      const allowedKeys = [
        'candidateCount', 'extractedChunkCount', 'bytesRead', 'bytesAvoided', 'found', 'mode',
        'warning', 'reject', 'pass', 'addedTags', 'count', 'mergedCount',
        'totalNotes', 'status', 'ruleMatched', 'stage', 'bodyBytes', 'bodyReadMs',
        'firstByteMs', 'normalizeMs', 'archiveMs', 'saveMs', 'totalMs', 'duplicate',
        'inputTokens', 'outputTokens', 'totalTokens', 'estimatedTokensSaved', 'dedupedProposalCount',
        'reasoningTokens', 'switched', 'switchReason', 'singleTest', 'error', 'httpStatus',
        'requestId', 'requestedConnectionId', 'requestedModel', 'actualConnectionId', 'actualModel',
        'attemptIndex', 'attemptTotal', 'tier', 'scope', 'cooldownUntil', 'chain'
      ];
      const sanitized = {};
      for (const k of allowedKeys) {
        if (event.metadata[k] !== undefined) {
          if (typeof event.metadata[k] === 'number' || typeof event.metadata[k] === 'boolean' || typeof event.metadata[k] === 'string') {
            sanitized[k] = event.metadata[k];
          }
        }
      }
      let jsonStr = JSON.stringify(sanitized);
      if (jsonStr.length > 2048) jsonStr = jsonStr.slice(0, 2048);
      metadataJson = jsonStr;
    }

    const schemaVersion = typeof event.schemaVersion === 'number' ? event.schemaVersion : (typeof event.schema_version === 'number' ? event.schema_version : 1);
    const createdAt = event.createdAt || event.created_at || new Date().toISOString();

    const stmt = conn.prepare(`
      INSERT INTO usage_events (
        schema_version, event_type, source, project_id, note_id,
        connection_id, model, success, duration_ms, result_count,
        error_code, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const res = stmt.run(
      schemaVersion, eventType, source, projectId, noteId,
      connectionId, model, success, durationMs, resultCount,
      errorCode, metadataJson, createdAt
    );
    return res.lastInsertRowid;
  } catch (err) {
    console.error('[UsageEvents] recordUsageEvent error:', err.message);
    return null;
  }
}

function getRecentUsageEvents(options = {}) {
  const conn = getDb();
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 50));
  const projectId = options.project ? String(options.project).trim() : null;

  const whereParts = [];
  const params = [];
  if (projectId) {
    whereParts.push('project_id = ?');
    params.push(projectId);
  }
  const whereClause = whereParts.length ? 'WHERE ' + whereParts.join(' AND ') : '';

  const rows = conn.prepare(`
    SELECT id, schema_version, event_type, source, project_id, note_id, connection_id, model, success, duration_ms, result_count, error_code, metadata_json, created_at
    FROM usage_events
    ${whereClause}
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...params, limit);

  return rows.map(r => ({
    id: r.id,
    schemaVersion: r.schema_version,
    eventType: r.event_type,
    source: r.source,
    projectId: r.project_id,
    noteId: r.note_id,
    connectionId: r.connection_id,
    model: r.model,
    success: r.success === 1,
    durationMs: r.duration_ms,
    resultCount: r.result_count,
    errorCode: r.error_code,
    metadata: r.metadata_json ? JSON.parse(r.metadata_json) : null,
    createdAt: r.created_at
  }));
}

function getUsageSummary(options = {}) {
  const conn = getDb();
  const rangeKey = String(options.range || '7d');
  const now = new Date();
  let fromDate = new Date(now.getTime() - 7 * 86400000);
  let toDate = now;

  if (rangeKey === 'today') {
    fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  } else if (rangeKey === 'all') {
    fromDate = new Date(0);
  } else if (rangeKey === '30d') {
    fromDate = new Date(now.getTime() - 30 * 86400000);
  } else if (rangeKey === '7d') {
    fromDate = new Date(now.getTime() - 7 * 86400000);
  } else if (options.from) {
    fromDate = new Date(options.from);
    if (options.to) toDate = new Date(options.to);
  }

  const fromIso = fromDate.toISOString();
  const toIso = toDate.toISOString();
  const projectId = options.project ? String(options.project).trim() : null;

  const whereParts = ['created_at >= ? AND created_at <= ?'];
  const params = [fromIso, toIso];

  if (projectId) {
    whereParts.push('project_id = ?');
    params.push(projectId);
  }

  const whereClause = whereParts.join(' AND ');

  const rows = conn.prepare(`
    SELECT event_type, success, duration_ms, result_count, metadata_json
    FROM usage_events
    WHERE ${whereClause}
  `).all(...params);

  let modelCalls = 0;
  let modelSuccesses = 0;
  let modelFailures = 0;
  let retrievals = 0;
  let retrievalHits = 0;
  let zeroResultRetrievals = 0;
  let imports = 0;
  let archives = 0;
  let archiveFailures = 0;
  let tagSuggestions = 0;
  let similarityChecks = 0;
  let merges = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let dedupeEstimatedTokensSaved = 0;
  let retrievalEstimatedTokensSaved = 0;

  let modelDurationSum = 0;
  let modelDurationCount = 0;
  let retrievalDurationSum = 0;
  let retrievalDurationCount = 0;
  let archiveDurationSum = 0;
  let archiveDurationCount = 0;

  const typeMap = {};

  for (const r of rows) {
    const type = r.event_type;
    const isSuccess = r.success === 1;
    const dur = typeof r.duration_ms === 'number' ? r.duration_ms : null;

    if (!typeMap[type]) {
      typeMap[type] = { eventType: type, count: 0, successCount: 0, failureCount: 0, durationSum: 0, durationCount: 0 };
    }
    typeMap[type].count++;
    if (isSuccess) typeMap[type].successCount++;
    else typeMap[type].failureCount++;
    if (dur !== null) {
      typeMap[type].durationSum += dur;
      typeMap[type].durationCount++;
    }

    if (type === 'model_call') {
      modelCalls++;
      if (isSuccess) modelSuccesses++;
      else modelFailures++;
      if (dur !== null) {
        modelDurationSum += dur;
        modelDurationCount++;
      }
      if (r.metadata_json) {
        try {
          const meta = JSON.parse(r.metadata_json);
          inputTokens += Number(meta.inputTokens) || 0;
          outputTokens += Number(meta.outputTokens) || 0;
          totalTokens += Number(meta.totalTokens) || 0;
        } catch {}
      }
    } else if (type === 'retrieval') {
      retrievals++;
      if (isSuccess) retrievalHits++;
      
      let candidateCount = r.result_count;
      if (r.metadata_json) {
        try {
          const meta = JSON.parse(r.metadata_json);
          if (typeof meta.candidateCount === 'number') candidateCount = meta.candidateCount;
          // bytesAvoided is the actual context reduction measured by the retrieval
          // proof. Convert its UTF-8 byte estimate with the same 4 bytes/token
          // convention used for archive-dedupe, but only count successful retrievals.
          if (isSuccess) {
            const bytesAvoided = Math.max(0, Number(meta.bytesAvoided) || 0);
            retrievalEstimatedTokensSaved += Math.ceil(bytesAvoided / 4);
          }
        } catch {}
      }
      if (candidateCount === 0) zeroResultRetrievals++;

      if (dur !== null) {
        retrievalDurationSum += dur;
        retrievalDurationCount++;
      }
    } else if (type === 'note_import' || type === 'note_batch_import' || type === 'snapshot_import') {
      if (isSuccess) imports++;
    } else if (type === 'archive' || type === 'workspace_archive') {
      if (isSuccess) archives++;
      else archiveFailures++;
      if (dur !== null) {
        archiveDurationSum += dur;
        archiveDurationCount++;
      }
    } else if (type === 'tag_suggest') {
      tagSuggestions++;
    } else if (type === 'similarity_check') {
      similarityChecks++;
    } else if (type === 'merge') {
      merges++;
    }
    if (type === 'archive_dedupe' && r.metadata_json) {
      try { dedupeEstimatedTokensSaved += Number(JSON.parse(r.metadata_json).estimatedTokensSaved) || 0; } catch {}
    }
  }

  const modelSuccessRate = modelCalls > 0 ? Number((modelSuccesses / modelCalls).toFixed(4)) : null;
  const retrievalHitRate = retrievals > 0 ? Number((retrievalHits / retrievals).toFixed(4)) : null;
  const totalArchives = archives + archiveFailures;
  const archiveSuccessRate = totalArchives > 0 ? Number((archives / totalArchives).toFixed(4)) : null;

  const modelAvgMs = modelDurationCount > 0 ? Math.round(modelDurationSum / modelDurationCount) : null;
  const retrievalAvgMs = retrievalDurationCount > 0 ? Math.round(retrievalDurationSum / retrievalDurationCount) : null;
  const archiveAvgMs = archiveDurationCount > 0 ? Math.round(archiveDurationSum / archiveDurationCount) : null;

  const byEventType = Object.values(typeMap).map(item => ({
    eventType: item.eventType,
    count: item.count,
    successCount: item.successCount,
    failureCount: item.failureCount,
    avgDurationMs: item.durationCount > 0 ? Math.round(item.durationSum / item.durationCount) : null
  }));

  const recent = getRecentUsageEvents({ limit: options.recentLimit || 50, project: projectId });

  return {
    range: {
      key: rangeKey,
      from: fromIso,
      to: toIso
    },
    totals: {
      modelCalls,
      modelSuccesses,
      modelFailures,
      retrievals,
      retrievalHits,
      zeroResultRetrievals,
      imports,
      archives,
      archiveFailures,
      tagSuggestions,
      similarityChecks,
      merges
    },
    tokens: {
      input: inputTokens,
      output: outputTokens,
      total: totalTokens,
      estimatedSaved: dedupeEstimatedTokensSaved + retrievalEstimatedTokensSaved,
      dedupeEstimatedSaved: dedupeEstimatedTokensSaved,
      retrievalEstimatedSaved: retrievalEstimatedTokensSaved
    },
    rates: {
      modelSuccessRate,
      retrievalHitRate,
      archiveSuccessRate
    },
    latency: {
      modelAvgMs,
      retrievalAvgMs,
      archiveAvgMs
    },
    byEventType,
    recent
  };
}

function getUsageTimeseries(options = {}) {
  const conn = getDb();
  const rangeKey = String(options.range || '7d');
  const groupBy = String(options.groupBy || 'day');
  const now = new Date();
  let days = 7;
  if (rangeKey === 'today') days = 1;
  else if (rangeKey === '30d') days = 30;

  const fromDate = new Date(now.getTime() - days * 86400000);
  const fromIso = fromDate.toISOString();
  const toIso = now.toISOString();
  const projectId = options.project ? String(options.project).trim() : null;

  const whereParts = ['created_at >= ? AND created_at <= ?'];
  const params = [fromIso, toIso];
  if (projectId) {
    whereParts.push('project_id = ?');
    params.push(projectId);
  }

  const rows = conn.prepare(`
    SELECT event_type, success, created_at
    FROM usage_events
    WHERE ${whereParts.join(' AND ')}
    ORDER BY created_at ASC
  `).all(...params);

  const buckets = {};
  for (const r of rows) {
    const bucket = groupBy === 'hour' ? r.created_at.slice(0, 13) + ':00' : r.created_at.slice(0, 10);
    if (!buckets[bucket]) {
      buckets[bucket] = { bucket, total: 0, modelCalls: 0, retrievals: 0, archives: 0, imports: 0, successes: 0, failures: 0 };
    }
    const b = buckets[bucket];
    b.total++;
    if (r.success === 1) b.successes++;
    else b.failures++;
    if (r.event_type === 'model_call') b.modelCalls++;
    else if (r.event_type === 'retrieval') b.retrievals++;
    else if (r.event_type === 'archive' || r.event_type === 'workspace_archive') b.archives++;
    else if (r.event_type === 'note_import' || r.event_type === 'note_batch_import' || r.event_type === 'snapshot_import') b.imports++;
  }

  return {
    range: { key: rangeKey, from: fromIso, to: toIso },
    groupBy,
    points: Object.values(buckets)
  };
}

function getUsageBreakdown(options = {}) {
  const summary = getUsageSummary(options);
  return {
    range: summary.range,
    groupBy: options.groupBy || 'eventType',
    items: summary.byEventType
  };
}

function getTokenPlaintext() {
  try {
    const t = require('fs').readFileSync(TOKEN_FILE, 'utf8').trim();
    return t && t.length >= 32 ? t : null;
  } catch { return null; }
}


// [EvoX] 记录笔记经验复用效果追踪（helpful / unhelpful）
function recordNoteFeedback(noteId, feedback, meta = {}) {
  const conn = getDb();
  const note = conn.prepare('SELECT id, project_id, hit_count, helpful_count, unhelpful_count FROM notes WHERE id=?').get(noteId);
  if (!note) return null;
  const isHelpful = feedback === 'helpful' || feedback === 'positive' || feedback === 'up';
  const isUnhelpful = feedback === 'unhelpful' || feedback === 'negative' || feedback === 'down';
  if (!isHelpful && !isUnhelpful) {
    throw new Error('Invalid feedback value: must be helpful or unhelpful');
  }
  const now = new Date().toISOString();
  if (isHelpful) {
    conn.prepare('UPDATE notes SET helpful_count=COALESCE(helpful_count,0)+1, last_feedback_at=? WHERE id=?').run(now, noteId);
  } else {
    conn.prepare('UPDATE notes SET unhelpful_count=COALESCE(unhelpful_count,0)+1, last_feedback_at=? WHERE id=?').run(now, noteId);
  }
  const updated = conn.prepare('SELECT id, project_id, hit_count, helpful_count, unhelpful_count, last_feedback_at FROM notes WHERE id=?').get(noteId);
  const helpfulCount = Number(updated.helpful_count || 0);
  const unhelpfulCount = Number(updated.unhelpful_count || 0);
  const total = helpfulCount + unhelpfulCount;
  const approvalRate = total > 0 ? Number(((helpfulCount / total) * 100).toFixed(1)) : null;

  try {
    writeAudit({
      tokenId: meta.tokenId || null,
      tokenName: meta.tokenName || 'feedback_caller',
      action: 'note_feedback',
      resourceId: noteId,
      projectId: note.project_id,
      detail: JSON.stringify({
        noteId,
        feedback: isHelpful ? 'helpful' : 'unhelpful',
        helpfulCount,
        unhelpfulCount,
        approvalRate,
        reason: meta.reason || null
      })
    });
  } catch (err) {
    console.warn('[AI Vault] writeAudit failed for recordNoteFeedback:', err.message);
  }

  return {
    id: noteId,
    projectId: note.project_id,
    hitCount: Number(updated.hit_count || 0),
    helpfulCount,
    unhelpfulCount,
    approvalRate,
    lastFeedbackAt: updated.last_feedback_at
  };
}


function updateProjectCodeIndexStatus(projectId, { status, nodeCount, edgeCount, syncedAt }, conn = getDb()) {
  const stmt = conn.prepare(`
    UPDATE projects 
    SET code_index_status = ?,
        code_index_last_synced_at = ?,
        code_index_node_count = ?,
        code_index_edge_count = ?
    WHERE id = ?
  `);
  return stmt.run(status, syncedAt, Number(nodeCount || 0), Number(edgeCount || 0), projectId);
}

function updateProjectLocation(projectId, location, settings, conn = getDb()) {
  const stmt = conn.prepare(`
    UPDATE projects 
    SET location_json = ?,
        settings_json = ?
    WHERE id = ?
  `);
  return stmt.run(location ? stringifyJson(location) : null, stringifyJson(settings || {}), projectId);
}

function updateNotesSourceLocation(projectId, sourceLocation, conn = getDb()) {
  const stmt = conn.prepare(`
    UPDATE notes 
    SET source_location_json = ?,
        updated_at = ?
    WHERE project_id = ? AND source_location_json IS NULL
  `);
  const info = stmt.run(stringifyJson(sourceLocation), new Date().toISOString(), projectId);
  return info.changes;
}

function ensureNullIdTrigger(conn = getDb()) {
  conn.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_prevent_null_note_id
    BEFORE INSERT ON notes
    FOR EACH ROW
    WHEN NEW.id IS NULL OR TRIM(NEW.id) = ''
    BEGIN
      SELECT RAISE(ABORT, 'notes.id cannot be null or empty');
    END;
  `);
}

function ensureAuditProtectionTriggers(conn = getDb()) {
  conn.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_prevent_audit_log_delete
    BEFORE DELETE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit_log is append-only: deletes are strictly forbidden');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_prevent_audit_log_update
    BEFORE UPDATE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit_log is append-only: updates are strictly forbidden');
    END;
  `);
}

module.exports = {
  recordNoteFeedback, updateProjectCodeIndexStatus, updateProjectLocation, updateNotesSourceLocation, ensureNullIdTrigger, ensureAuditProtectionTriggers,
  DATA_DIR, DB_FILE, SECRETS_FILE, TOKEN_FILE, getDb, migrateSchema, hasVecSupport, listProjects,
  addNoteChangeListener, loadData, getIndexSummary, getNotesSummary, getNoteIssues, getOverviewNoteStats, saveData, saveNote, deleteNote, getNote, mergeNote, findSimilarPermanent, getSimilarityCheckStats, recordRetrievalHits,
  saveLink, clearLinks, deleteLinksForNotes, listLinks,
  listChunks, listChunksBatch, listNoteIdsWithChunks, saveChunkEmbedding, saveChunkEmbeddingVec, listVectorSyncFailures, checkVectorConsistency, searchVecKnn, deleteChunkEmbeddings, replaceChunks, getFirstChunkHashes,
  loadArchiveProposals, countArchiveProposals, getArchiveProposalsSummary, classifyProposalType, classifyMaintenanceSubtype, getArchiveProposal, updateArchiveProposalProject, getArchiveProposalByFingerprint, createArchiveProposal, saveArchiveProposal, saveArchiveProposals, deleteArchiveProposal, acceptArchiveProposal, acceptArchiveProposalWithNote,
  createArchiveProposalIfAbsent, createOrReuseArchiveProposal, calculateArchiveProposalFingerprint, canonicalizeArchiveProposalKind, archiveProposalMetadataSimilarity, dedupePendingProposals,
  refreshArchiveReviewCandidates, refreshArchiveReviewCandidatesAsync, runArchiveQueueMaintenanceAsync, listArchiveReviewCandidates, resolveArchiveReviewCandidate, resolveArchiveReviewCandidateByKeeping, resolveArchiveReviewCandidatesByRecommendation, estimateArchiveProposalContextTokens, runArchiveQueueMaintenance, clearPendingAutoProposals,
  enqueueJob, claimJob, completeJob, failJob, recoverStaleJobs, listJobs, deleteEntityLinksForNote,
  loadMcpEvents, saveMcpEvents, recordMcpEvent,
  loadSyncState, saveSyncState, getSyncConfig, saveSyncConfig,
  loadSecrets, saveSecrets,
  hashToken, initTokens, ensureBootstrapAdminToken, findTokenByValue, listTokens, createToken, revokeToken, getTokenPlaintext,
  writeAudit, listAudit, countAudit,
  mergeProjects,
  saveEntity, listEntities, saveEntityLink, getEntityLinks, getNoteEntities, getCrossProjectEntities,
  saveHandoff, getLatestHandoff, listHandoffs,
  rowToNote, markNoteSuperseded, supersedeNote, getVersionChain, getCurrentNotes, computeContentHash, findNoteIdByHash, findActiveNoteBySessionKey, loadProjects, loadProfileNoteMetadata, getBridgeIngestStats,
  getMocBaseNotes, findActiveMoc, saveMocNote,
  getProjectDigestBaseNotes, listProjectDigests, findLatestProjectDigest, saveProjectDigestNote,
  PLAN_STATUSES, DAILY_PROGRESS_STATUSES, isDateKey, progressDailyId,
  rowToDailyProgress, rowToPlanItem, rowToPlanSuggestion,
  listNotesForProjectInRange, listDailyProgress, getDailyProgress, hasDailyProgressBefore,
  countDailyProgressInRange, upsertAutoDailyProgress, saveEditedDailyProgress,
  unlockDailyProgress, saveDailyProgressError,
  listPlanItemsForProjects, listPlanItems, getPlanItem, createPlanItem, updatePlanItem,
  deletePlanItem, reorderPlanItems,
  listPlanSuggestions, getPlanSuggestion, createPlanSuggestion, applyPlanSuggestion, dismissPlanSuggestion,
  countUsageEvents, getJob,
  recordUsageEvent, getUsageSummary, getUsageTimeseries, getUsageBreakdown, getRecentUsageEvents
};
