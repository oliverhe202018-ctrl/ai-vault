// Durable client-local transport. Only exact inserts/updates; never snapshot deletes.
const crypto = require('crypto');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const MAX_BATCH = 20;
const MAX_BATCH_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_ACTIVE_PER_TOKEN = 2;
const DAY = 86400000;

function createClientArchiveJobs({ store, normaliseFiles, validateLocation, filter, prepare, buildNote, afterWrite, afterFinish, startSave, endSave }) {
  const db = store.getDb();
  // Additive, idempotent schema migration, shared by Windows/Linux startup.
  db.exec(`CREATE TABLE IF NOT EXISTS client_archive_jobs (
    id TEXT PRIMARY KEY, identity TEXT NOT NULL, folder_name TEXT NOT NULL, location_json TEXT NOT NULL,
    state TEXT NOT NULL, total INTEGER NOT NULL, plan_json TEXT, error TEXT,
    imported INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, owner_token_id TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS client_archive_files (
    job_id TEXT NOT NULL REFERENCES client_archive_jobs(id), relative_path TEXT NOT NULL,
    hash TEXT NOT NULL, bytes INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'missing',
    text TEXT, error TEXT, note_id TEXT, PRIMARY KEY(job_id, relative_path));
    CREATE INDEX IF NOT EXISTS client_archive_files_state ON client_archive_files(job_id,state);
    CREATE TABLE IF NOT EXISTS client_archive_batches (
    job_id TEXT NOT NULL REFERENCES client_archive_jobs(id), batch_id TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(job_id,batch_id));
    CREATE TABLE IF NOT EXISTS client_archive_sources (
    project_id TEXT NOT NULL, hash TEXT NOT NULL, note_id TEXT NOT NULL,
    PRIMARY KEY(project_id,hash));`);
  if (!db.prepare('PRAGMA table_info(client_archive_jobs)').all().some(c => c.name === 'owner_token_id')) db.exec("ALTER TABLE client_archive_jobs ADD COLUMN owner_token_id TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS client_archive_jobs_owner_state ON client_archive_jobs(owner_token_id,state)');
  const audit = (action, id, detail) => store.writeAudit({ action, resourceId: id, detail: JSON.stringify(detail) });
  db.transaction(() => {
    const interrupted = db.prepare("SELECT id FROM client_archive_jobs WHERE state IN ('queued','running')").all();
    for (const { id } of interrupted) {
      db.prepare("UPDATE client_archive_files SET state='failed',error='服务重启中断，可续传' WHERE job_id=? AND state IN ('uploaded','pending')").run(id);
      db.prepare("UPDATE client_archive_jobs SET state='interrupted',error='服务重启中断，可续传',updated_at=? WHERE id=?").run(new Date().toISOString(), id);
      audit('client_archive_interrupted', id, {});
    }
  })();
  let running = false;
  const get = (id, owner) => {
    const job = db.prepare('SELECT * FROM client_archive_jobs WHERE id=?').get(id);
    if (!job || (owner !== undefined && job.owner_token_id !== owner)) fail('归档任务不存在', 404);
    return job;
  };
  const rows = id => db.prepare('SELECT relative_path,hash,bytes,state,error,note_id FROM client_archive_files WHERE job_id=? ORDER BY relative_path').all(id);
  const touch = (id, state, error = null) => db.prepare('UPDATE client_archive_jobs SET state=?,error=?,updated_at=? WHERE id=?').run(state, error, new Date().toISOString(), id);
  function status(id, owner) {
    const job = get(id, owner), files = rows(id), plan = job.plan_json ? JSON.parse(job.plan_json) : null;
    const processed = files.filter(f => ['done', 'skipped', 'failed'].includes(f.state)).length;
    return { id, state: job.state, total: job.total, received: files.filter(f => f.state !== 'missing').length, processed,
      imported: job.imported, error: job.error, project: plan?.project || null,
      failures: files.filter(f => f.state === 'failed').map(f => ({ relativePath: f.relative_path, error: f.error })),
      files: files.map(f => ({ relativePath: f.relative_path, hash: f.hash, state: f.state })),
      archivedFiles: files.filter(f => f.state === 'done').map(f => ({ relativePath: f.relative_path, hash: f.hash, noteId: f.note_id, archivedAt: job.updated_at })),
      duplicate: job.state === 'completed' && job.imported === 0 };
  }
  function create(body, owner) {
    if (!owner) fail('缺少任务所有者', 403);
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(body.id || '')) fail('任务 ID 无效');
    const folderName = String(body.folderName || '').trim().replace(/[\\/]+/g, ' ').slice(0, 120);
    if (!folderName || folderName.includes('\0')) fail('请填写有效的文件夹名称');
    const location = validateLocation(body.client, folderName);
    if (!Array.isArray(body.manifest) || !body.manifest.length || body.manifest.length > filter.defaults.maxScannedFiles) fail('文件清单数量无效');
    const paths = new Set();
    const manifest = body.manifest.map(f => {
      if (!filter.isArchivableFile(f) || !/^[a-f0-9]{64}$/.test(f.hash || '')) fail('文件清单不符合安全归档规则');
      const relativePath = filter.normaliseRelativePath(f.relativePath);
      if (paths.has(relativePath.toLowerCase())) fail('文件清单路径重复');
      paths.add(relativePath.toLowerCase());
      return { relativePath, hash: f.hash, bytes: f.bytes };
    }).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    if (manifest.reduce((n, f) => n + f.bytes, 0) > 24 * 1024 * 1024) fail('上传内容超过 24 MB 限制');
    const identity = sha256(JSON.stringify({ folderName, location, manifest }));
    const previous = db.prepare('SELECT identity FROM client_archive_jobs WHERE id=?').get(body.id);
    if (previous) {
      get(body.id, owner);
      if (previous.identity !== identity) fail('任务 ID 与清单冲突', 409);
      return status(body.id);
    }
    if (db.prepare("SELECT COUNT(*) n FROM client_archive_jobs WHERE owner_token_id=? AND state IN ('uploading','queued','running','failed','interrupted')").get(owner).n >= MAX_ACTIVE_PER_TOKEN) fail('每个令牌最多 2 个未完成归档任务，请先完成或等待旧任务过期', 409);
    db.transaction(() => {
      const now = new Date().toISOString();
      db.prepare('INSERT INTO client_archive_jobs (id,identity,folder_name,location_json,state,total,created_at,updated_at,owner_token_id) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(body.id, identity, folderName, JSON.stringify(location), 'uploading', manifest.length, now, now, owner);
      const insert = db.prepare('INSERT INTO client_archive_files (job_id,relative_path,hash,bytes) VALUES (?,?,?,?)');
      for (const f of manifest) insert.run(body.id, f.relativePath, f.hash, f.bytes);
      audit('client_archive_created', body.id, { total: manifest.length });
    })();
    return status(body.id);
  }
  function upload(id, batchId, body, owner) {
    const job = get(id, owner);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(batchId)) fail('批次 ID 无效');
    if (!Array.isArray(body.files) || !body.files.length || body.files.length > MAX_BATCH) fail('每批最多 20 个文件');
    const files = normaliseFiles(body.files);
    if (files.reduce((n, f) => n + f.bytes, 0) > MAX_BATCH_TEXT_BYTES) fail('批次文本超过 4 MiB 上限', 413);
    const digest = sha256(JSON.stringify(files.map(f => [f.relativePath, sha256(f.text)])));
    const previous = db.prepare('SELECT digest FROM client_archive_batches WHERE job_id=? AND batch_id=?').get(id, batchId);
    if (previous) {
      if (previous.digest !== digest) fail('批次 ID 内容冲突', 409);
      return status(id);
    }
    if (!['uploading', 'interrupted', 'failed'].includes(job.state)) fail('任务已封存，请先查询进度', 409);
    db.transaction(() => {
      for (const file of files) {
        const expected = db.prepare('SELECT * FROM client_archive_files WHERE job_id=? AND relative_path=?').get(id, file.relativePath);
        if (!expected || expected.hash !== sha256(file.text) || expected.bytes !== file.bytes) fail('文件与任务清单不一致：' + file.relativePath, 409);
        db.prepare("UPDATE client_archive_files SET text=?,state='uploaded',error=NULL WHERE job_id=? AND relative_path=? AND state IN ('missing','failed','uploaded')")
          .run(file.text, id, file.relativePath);
      }
      db.prepare('INSERT INTO client_archive_batches (job_id,batch_id,digest) VALUES (?,?,?)').run(id, batchId, digest);
      audit('client_archive_batch_received', id, { batchId, count: files.length });
      touch(id, job.state);
    })();
    return status(id);
  }
  function seal(id, owner) {
    const job = get(id, owner);
    if (job.state === 'expired') fail('任务已过期，请重新创建任务', 410);
    if (['queued', 'running', 'completed'].includes(job.state)) return status(id);
    if (rows(id).some(f => f.state === 'missing')) fail('仍有文件未上传', 409);
    db.transaction(() => {
      db.prepare("UPDATE client_archive_files SET state='uploaded',error=NULL WHERE job_id=? AND state='failed'").run(id);
      touch(id, 'queued');
      audit('client_archive_queued', id, {});
    })();
    setImmediate(pump);
    return status(id);
  }
  async function pump() {
    if (running) return;
    running = true;
    try {
      let job;
      while ((job = db.prepare("SELECT * FROM client_archive_jobs WHERE state='queued' ORDER BY created_at,id LIMIT 1").get())) {
        touch(job.id, 'running');
        audit('client_archive_started', job.id, {});
        startSave();
        try {
          let plan = job.plan_json ? JSON.parse(job.plan_json) : null;
          if (!plan) {
            const files = db.prepare('SELECT relative_path,bytes,text FROM client_archive_files WHERE job_id=?').all(job.id)
              .map(f => ({ relativePath: f.relative_path, bytes: f.bytes, text: f.text, extension: filter.extensionFor(f.relative_path) }));
            plan = prepare(job, files);
            db.transaction(() => {
              store.saveData({ projects: [plan.project], notes: [plan.summary], categories: [plan.summary.category] });
              db.prepare('UPDATE client_archive_jobs SET plan_json=?,imported=? WHERE id=?').run(JSON.stringify(plan), plan.summaryCreated ? 1 : 0, job.id);
              const selected = new Set(plan.selectedPaths);
              for (const f of rows(job.id)) db.prepare('UPDATE client_archive_files SET state=? WHERE job_id=? AND relative_path=?')
                .run(selected.has(f.relative_path) ? 'pending' : 'skipped', job.id, f.relative_path);
              db.prepare("UPDATE client_archive_files SET text=NULL WHERE job_id=? AND state='skipped'").run(job.id);
              audit('client_archive_planned', job.id, { selected: selected.size });
            })();
            afterWrite(plan.summary, plan.project);
          } else db.prepare("UPDATE client_archive_files SET state='pending' WHERE job_id=? AND state='uploaded'").run(job.id);
          let file;
          while ((file = db.prepare("SELECT * FROM client_archive_files WHERE job_id=? AND state='pending' ORDER BY relative_path LIMIT 1").get(job.id))) {
            // Yield between individual source writes so status/admission can respond.
            await new Promise(resolve => setImmediate(resolve));
            try {
              let written;
              db.transaction(() => {
                const mapped = db.prepare('SELECT note_id FROM client_archive_sources WHERE project_id=? AND hash=?').get(plan.project.id, file.hash);
                const note = buildNote(job, plan, file);
                const prior = mapped && store.getNote(mapped.note_id);
                const existing = prior || store.getNote(note.id);
                const noteId = existing?.id || note.id;
                if (!existing) {
                  store.saveData({ notes: [note], categories: [note.category] });
                  db.prepare('UPDATE client_archive_jobs SET imported=imported+1 WHERE id=?').run(job.id);
                  written = note;
                }
                db.prepare('INSERT INTO client_archive_sources (project_id,hash,note_id) VALUES (?,?,?) ON CONFLICT(project_id,hash) DO UPDATE SET note_id=excluded.note_id')
                  .run(plan.project.id, file.hash, noteId);
                db.prepare("UPDATE client_archive_files SET state='done',note_id=?,error=NULL,text=NULL WHERE job_id=? AND relative_path=?").run(noteId, job.id, file.relative_path);
                touch(job.id, 'running');
                audit('client_archive_file_done', job.id, { relativePath: file.relative_path, noteId, reused: !!existing });
              })();
              if (written) {
                try { afterWrite(written, plan.project); } catch (error) { console.warn('[client-archive] index notification:', error.message); }
              }
            } catch (error) {
              db.prepare("UPDATE client_archive_files SET state='failed',error=? WHERE job_id=? AND relative_path=?").run(error.message, job.id, file.relative_path);
              audit('client_archive_file_failed', job.id, { relativePath: file.relative_path, error: error.message });
            }
          }
          const failed = rows(job.id).some(f => f.state === 'failed');
          touch(job.id, failed ? 'failed' : 'completed');
          audit('client_archive_finished', job.id, { failed });
          try { afterFinish(job.id); } catch (error) { console.warn('[client-archive] background scheduling:', error.message); }
        } catch (error) {
          db.prepare("UPDATE client_archive_files SET state='failed',error=? WHERE job_id=? AND state IN ('uploaded','pending')").run(error.message, job.id);
          touch(job.id, 'failed', error.message);
          audit('client_archive_failed', job.id, { error: error.message });
        } finally { endSave(); }
      }
    } finally { running = false; }
  }
  // Explicit, scoped retention deletes with audit; never a snapshot difference.
  function deleteExpiredJob(id) {
    db.transaction(() => {
      db.prepare('DELETE FROM client_archive_batches WHERE job_id=?').run(id);
      db.prepare('DELETE FROM client_archive_files WHERE job_id=?').run(id);
      db.prepare('DELETE FROM client_archive_jobs WHERE id=?').run(id);
      audit('client_archive_retention_delete', id, {});
    })();
  }
  function cleanup(now = Date.now()) {
    const inactiveCutoff = new Date(now - 7 * DAY).toISOString();
    const retentionCutoff = new Date(now - 30 * DAY).toISOString();
    for (const { id } of db.prepare("SELECT id FROM client_archive_jobs WHERE state NOT IN ('completed','expired','running','queued') AND updated_at<? LIMIT 20").all(inactiveCutoff)) {
      db.transaction(() => {
        db.prepare('UPDATE client_archive_files SET text=NULL WHERE job_id=?').run(id);
        touch(id, 'expired', '任务闲置超过 7 天，正文已清理');
        audit('client_archive_expired', id, {});
      })();
    }
    for (const { id } of db.prepare("SELECT id FROM client_archive_jobs WHERE state IN ('completed','expired') AND updated_at<? LIMIT 20").all(retentionCutoff)) deleteExpiredJob(id);
  }
  setImmediate(() => { try { cleanup(); } catch (e) { console.warn('[client-archive] cleanup:', e.message); } });
  setInterval(() => { try { cleanup(); } catch (e) { console.warn('[client-archive] cleanup:', e.message); } }, 3600000).unref();
  return { create, upload, seal, status, cleanup };
}
module.exports = { createClientArchiveJobs, sha256, MAX_BATCH, MAX_BATCH_TEXT_BYTES, MAX_ACTIVE_PER_TOKEN };
