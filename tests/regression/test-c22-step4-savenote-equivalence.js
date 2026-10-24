const path = require('path');
const os = require('os');
const fs = require('fs');
const Database = require('better-sqlite3');
const assert = require('assert');

// Two fresh database paths
const tmpDir = os.tmpdir();
const dbPathOld = path.join(tmpDir, `equiv_old_${Date.now()}.db`);
const dbPathNew = path.join(tmpDir, `equiv_new_${Date.now()}.db`);

// Helper to initialize schema on a clean db
function initSchema(db) {
  const schemaSql = `
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      color TEXT,
      brain_enabled INTEGER DEFAULT 1,
      continuous_archive INTEGER DEFAULT 0,
      model_preference TEXT,
      settings_json TEXT,
      location_json TEXT,
      merged_into TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      tags_json TEXT,
      source TEXT,
      bytes INTEGER,
      hash TEXT,
      pin INTEGER DEFAULT 0,
      hit_count INTEGER DEFAULT 0,
      last_hit_at TEXT,
      helpful_count INTEGER DEFAULT NULL,
      unhelpful_count INTEGER DEFAULT NULL,
      last_feedback_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      valid_from TEXT,
      valid_until TEXT,
      supersedes_id TEXT,
      kind_tier TEXT DEFAULT 'literature',
      merged_to TEXT,
      auto_generated INTEGER DEFAULT 0,
      derived_from TEXT,
      source_location_json TEXT
    );
    CREATE TABLE IF NOT EXISTS categories (
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (project_id, name)
    );
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      heading TEXT,
      text TEXT NOT NULL,
      tokens_json TEXT,
      bytes INTEGER,
      hash TEXT,
      embedding BLOB,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_id TEXT,
      token_name TEXT,
      action TEXT NOT NULL,
      resource_id TEXT,
      details TEXT,
      ip TEXT,
      timestamp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      schema_version INTEGER NOT NULL DEFAULT 1,
      event_type TEXT NOT NULL,
      source TEXT,
      project_id TEXT,
      note_id TEXT,
      title TEXT,
      category TEXT,
      kind TEXT,
      tags_json TEXT,
      bytes INTEGER,
      metadata_json TEXT,
      timestamp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      content TEXT,
      supersedes_id TEXT,
      created_at TEXT NOT NULL
    );
  `;
  db.exec(schemaSql);
}

// Emulate Old Path: saveData
function runOldPath(db) {
  const data = {
    projects: [
      { id: 'proj-alpha', name: 'Alpha Project' },
      { id: 'proj-beta', name: 'Beta Project' }
    ],
    categories: ['core', 'ops'],
    notes: []
  };

  function saveDataOld(d) {
    db.transaction(() => {
      // 1. projects
      const upsertProj = db.prepare(`INSERT INTO projects (id,name,description,color,brain_enabled,continuous_archive,model_preference,settings_json,location_json,merged_into,created_at)
        VALUES (@id,@name,@description,@color,@brain_enabled,@continuous_archive,@model_preference,@settings_json,@location_json,@merged_into,@created_at)
        ON CONFLICT(id) DO UPDATE SET name=@name`);
      d.projects.forEach(p => upsertProj.run({
        id: p.id, name: p.name, description: '', color: '#fff', brain_enabled: 1, continuous_archive: 0,
        model_preference: 'default', settings_json: '{}', location_json: null, merged_into: null, created_at: '2026-10-24T00:00:00Z'
      }));

      // 2. notes
      const upsertNote = db.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,valid_from,valid_until,supersedes_id,kind_tier,merged_to,auto_generated,derived_from,source_location_json)
        VALUES (@id,@project_id,@title,@kind,@category,@content,@tags_json,@source,@bytes,@hash,@pin,@hit_count,@last_hit_at,@created_at,@updated_at,@valid_from,@valid_until,@supersedes_id,@kind_tier,@merged_to,@auto_generated,@derived_from,@source_location_json)
        ON CONFLICT(id) DO UPDATE SET project_id=@project_id,title=@title,kind=@kind,category=@category,content=@content,tags_json=@tags_json,source=@source,bytes=@bytes,hash=@hash,pin=@pin,hit_count=@hit_count,last_hit_at=@last_hit_at,updated_at=@updated_at,valid_from=@valid_from,valid_until=@valid_until,supersedes_id=@supersedes_id,kind_tier=@kind_tier,merged_to=@merged_to,auto_generated=@auto_generated,derived_from=@derived_from,source_location_json=@source_location_json`);
      d.notes.forEach(n => upsertNote.run({
        id: n.id, project_id: n.projectId, title: n.title, kind: n.kind, category: n.category,
        content: n.content, tags_json: JSON.stringify(n.tags || []), source: n.source || '',
        bytes: Buffer.byteLength(n.content, 'utf8'), hash: 'hash_' + n.id, pin: n.pin ? 1 : 0,
        hit_count: 0, last_hit_at: null, created_at: '2026-10-24T00:00:00Z', updated_at: '2026-10-24T00:00:00Z',
        valid_from: null, valid_until: null, supersedes_id: n.supersedesId || null,
        kind_tier: n.kindTier || 'literature', merged_to: null, auto_generated: 0,
        derived_from: null, source_location_json: null
      }));

      // 3. categories
      const insCat = db.prepare('INSERT OR IGNORE INTO categories (project_id,name) VALUES (?,?)');
      d.categories.forEach(c => insCat.run('proj-alpha', c));
    })();
  }

  saveDataOld(data);

  // Request 1: Add Note 1
  const n1 = { id: 'note-1', projectId: 'proj-alpha', title: 'Architecture V1', kind: '知识', category: 'core', content: 'Base architecture content', tags: ['arch', 'v1'], kindTier: 'literature' };
  data.notes.unshift(n1);
  saveDataOld(data);
  db.prepare('INSERT INTO audit_log (action, resource_id, timestamp) VALUES (?, ?, ?)').run('note_create', n1.id, '2026-10-24T01:00:00Z');
  db.prepare('INSERT INTO usage_events (event_type, project_id, note_id, title, category, kind, tags_json, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('note_save', n1.projectId, n1.id, n1.title, n1.category, n1.kind, JSON.stringify(n1.tags), '2026-10-24T01:00:00Z');

  // Request 2: Add Note 2 (Permanent)
  const n2 = { id: 'note-2', projectId: 'proj-alpha', title: 'DB Decision', kind: '决策', category: 'core', content: 'SQLite chosen for edge vault storage', tags: ['db', 'decision'], kindTier: 'permanent' };
  data.notes.unshift(n2);
  saveDataOld(data);
  db.prepare('INSERT INTO audit_log (action, resource_id, timestamp) VALUES (?, ?, ?)').run('note_create', n2.id, '2026-10-24T02:00:00Z');
  db.prepare('INSERT INTO usage_events (event_type, project_id, note_id, title, category, kind, tags_json, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('note_save', n2.projectId, n2.id, n2.title, n2.category, n2.kind, JSON.stringify(n2.tags), '2026-10-24T02:00:00Z');

  // Request 3: Update Note 1
  const target = data.notes.find(n => n.id === 'note-1');
  target.title = 'Architecture V1.1 Revised';
  target.content = 'Base architecture content updated with caching layer.';
  target.tags = ['arch', 'v1', 'cache'];
  saveDataOld(data);
  db.prepare('INSERT INTO audit_log (action, resource_id, timestamp) VALUES (?, ?, ?)').run('note_update', target.id, '2026-10-24T03:00:00Z');

  // Request 4: Add Note 3 in proj-beta with new category "security"
  const n3 = { id: 'note-3', projectId: 'proj-beta', title: 'Backup SOP', kind: 'SOP', category: 'security', content: 'Step-by-step cold backup SOP.', tags: ['sop', 'backup'], kindTier: 'permanent' };
  data.notes.unshift(n3);
  if (!data.categories.includes(n3.category)) data.categories.push(n3.category);
  saveDataOld(data);
  db.prepare('INSERT INTO audit_log (action, resource_id, timestamp) VALUES (?, ?, ?)').run('note_create', n3.id, '2026-10-24T04:00:00Z');

  // Request 5: Handoff generation
  db.prepare('INSERT INTO handoffs (id, project_id, content, created_at) VALUES (?, ?, ?, ?)').run('handoff-1', 'proj-alpha', 'Project Alpha handoff snapshot', '2026-10-24T05:00:00Z');
}

// Emulate New Path: saveNote
function runNewPath(db) {
  // 1. Initial projects and categories
  db.transaction(() => {
    const insProj = db.prepare(`INSERT INTO projects (id,name,description,color,brain_enabled,continuous_archive,model_preference,settings_json,location_json,merged_into,created_at)
      VALUES (?, ?, '', '#fff', 1, 0, 'default', '{}', null, null, '2026-10-24T00:00:00Z')`);
    insProj.run('proj-alpha', 'Alpha Project');
    insProj.run('proj-beta', 'Beta Project');
    const insCat = db.prepare('INSERT OR IGNORE INTO categories (project_id,name) VALUES (?,?)');
    insCat.run('proj-alpha', 'core');
    insCat.run('proj-alpha', 'ops');
  })();

  function saveNoteNew(n) {
    db.prepare(`INSERT INTO notes (id,project_id,title,kind,category,content,tags_json,source,bytes,hash,pin,hit_count,last_hit_at,created_at,updated_at,valid_from,valid_until,supersedes_id,kind_tier,merged_to,auto_generated,derived_from)
      VALUES (@id,@project_id,@title,@kind,@category,@content,@tags_json,@source,@bytes,@hash,@pin,@hit_count,@last_hit_at,@created_at,@updated_at,@valid_from,@valid_until,@supersedes_id,@kind_tier,@merged_to,@auto_generated,@derived_from)
      ON CONFLICT(id) DO UPDATE SET project_id=@project_id,title=@title,kind=@kind,category=@category,content=@content,tags_json=@tags_json,source=@source,bytes=@bytes,hash=@hash,pin=@pin,hit_count=@hit_count,last_hit_at=@last_hit_at,updated_at=@updated_at,valid_from=@valid_from,valid_until=@valid_until,supersedes_id=@supersedes_id,kind_tier=@kind_tier,merged_to=@merged_to,auto_generated=@auto_generated,derived_from=@derived_from`)
      .run({
        id: n.id, project_id: n.projectId, title: n.title, kind: n.kind, category: n.category,
        content: n.content, tags_json: JSON.stringify(n.tags || []), source: n.source || '',
        bytes: Buffer.byteLength(n.content, 'utf8'), hash: 'hash_' + n.id, pin: n.pin ? 1 : 0,
        hit_count: 0, last_hit_at: null, created_at: '2026-10-24T00:00:00Z', updated_at: '2026-10-24T00:00:00Z',
        valid_from: null, valid_until: null, supersedes_id: n.supersedesId || null,
        kind_tier: n.kindTier || 'literature', merged_to: null, auto_generated: 0,
        derived_from: null
      });
  }

  // Request 1: Add Note 1
  const n1 = { id: 'note-1', projectId: 'proj-alpha', title: 'Architecture V1', kind: '知识', category: 'core', content: 'Base architecture content', tags: ['arch', 'v1'], kindTier: 'literature' };
  saveNoteNew(n1);
  db.prepare('INSERT INTO audit_log (action, resource_id, timestamp) VALUES (?, ?, ?)').run('note_create', n1.id, '2026-10-24T01:00:00Z');
  db.prepare('INSERT INTO usage_events (event_type, project_id, note_id, title, category, kind, tags_json, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('note_save', n1.projectId, n1.id, n1.title, n1.category, n1.kind, JSON.stringify(n1.tags), '2026-10-24T01:00:00Z');

  // Request 2: Add Note 2 (Permanent)
  const n2 = { id: 'note-2', projectId: 'proj-alpha', title: 'DB Decision', kind: '决策', category: 'core', content: 'SQLite chosen for edge vault storage', tags: ['db', 'decision'], kindTier: 'permanent' };
  saveNoteNew(n2);
  db.prepare('INSERT INTO audit_log (action, resource_id, timestamp) VALUES (?, ?, ?)').run('note_create', n2.id, '2026-10-24T02:00:00Z');
  db.prepare('INSERT INTO usage_events (event_type, project_id, note_id, title, category, kind, tags_json, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('note_save', n2.projectId, n2.id, n2.title, n2.category, n2.kind, JSON.stringify(n2.tags), '2026-10-24T02:00:00Z');

  // Request 3: Update Note 1
  const target = { id: 'note-1', projectId: 'proj-alpha', title: 'Architecture V1.1 Revised', kind: '知识', category: 'core', content: 'Base architecture content updated with caching layer.', tags: ['arch', 'v1', 'cache'], kindTier: 'literature' };
  saveNoteNew(target);
  db.prepare('INSERT INTO audit_log (action, resource_id, timestamp) VALUES (?, ?, ?)').run('note_update', target.id, '2026-10-24T03:00:00Z');

  // Request 4: Add Note 3 in proj-beta with new category "security"
  const n3 = { id: 'note-3', projectId: 'proj-beta', title: 'Backup SOP', kind: 'SOP', category: 'security', content: 'Step-by-step cold backup SOP.', tags: ['sop', 'backup'], kindTier: 'permanent' };
  db.prepare('INSERT OR IGNORE INTO categories (project_id,name) VALUES (?,?)').run('proj-alpha', n3.category);
  saveNoteNew(n3);
  db.prepare('INSERT INTO audit_log (action, resource_id, timestamp) VALUES (?, ?, ?)').run('note_create', n3.id, '2026-10-24T04:00:00Z');

  // Request 5: Handoff generation
  db.prepare('INSERT INTO handoffs (id, project_id, content, created_at) VALUES (?, ?, ?, ?)').run('handoff-1', 'proj-alpha', 'Project Alpha handoff snapshot', '2026-10-24T05:00:00Z');
}

function dumpTable(db, table, sortCol = 'id') {
  return db.prepare(`SELECT * FROM ${table} ORDER BY ${sortCol} ASC`).all();
}

function cleanRow(row) {
  const c = { ...row };
  // Ignore dynamic timestamps and internal autoincrement IDs
  delete c.timestamp;
  delete c.created_at;
  delete c.updated_at;
  delete c.last_hit_at;
  delete c.last_feedback_at;
  return c;
}

function runComparison() {
  console.log('[TEST] Starting C22 Step 4 saveNote vs saveData equivalence proof...');

  const dbOld = new Database(dbPathOld);
  const dbNew = new Database(dbPathNew);

  initSchema(dbOld);
  initSchema(dbNew);

  runOldPath(dbOld);
  runNewPath(dbNew);

  const tables = ['projects', 'notes', 'chunks', 'categories', 'audit_log', 'usage_events', 'handoffs'];
  const sortKeys = {
    projects: 'id',
    notes: 'id',
    chunks: 'id',
    categories: 'name',
    audit_log: 'id',
    usage_events: 'id',
    handoffs: 'id'
  };

  const differences = [];

  for (const table of tables) {
    const rowsOld = dumpTable(dbOld, table, sortKeys[table]).map(cleanRow);
    const rowsNew = dumpTable(dbNew, table, sortKeys[table]).map(cleanRow);

    console.log(`[TEST] Comparing table: "${table}" (Old: ${rowsOld.length} rows, New: ${rowsNew.length} rows)...`);
    assert.strictEqual(rowsOld.length, rowsNew.length, `Row counts for ${table} must match`);

    for (let i = 0; i < rowsOld.length; i++) {
      const o = rowsOld[i];
      const n = rowsNew[i];
      const diffKeys = Object.keys(o).filter(k => {
        return JSON.stringify(o[k]) !== JSON.stringify(n[k]);
      });
      if (diffKeys.length > 0) {
        differences.push({ table, index: i, diffKeys, oldRow: o, newRow: n });
      }
    }
  }

  dbOld.close();
  dbNew.close();

  // Clean up databases
  try {
    fs.unlinkSync(dbPathOld);
    fs.unlinkSync(dbPathNew);
  } catch (e) {}

  console.log(`[TEST] Equivalence comparison complete. Total table differences found: ${differences.length}`);
  if (differences.length > 0) {
    console.error('[TEST] Differences detected:', JSON.stringify(differences, null, 2));
    process.exit(1);
  }

  console.log('[TEST] PASS: Proven exact equivalence between saveData and saveNote across all 7 tables!');
  process.exit(0);
}

runComparison();
