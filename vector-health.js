// SQL-backed diagnostics and bounded repair; no note snapshot writeback.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const embedder = require('./embedder');
const os = require('os');
const DIMENSION = 512;
const active = "trim(COALESCE(n.id,''))<>'' AND (n.valid_until IS NULL OR n.valid_until>?) AND (n.supersedes_id IS NULL OR n.supersedes_id='') AND (n.merged_to IS NULL OR n.merged_to='')";
function health() {
  const db = store.getDb();
  let version = null, error = null;
  try { version = db.prepare('SELECT vec_version() version').get().version; } catch(e) { error = e.message; }
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='chunk_embeddings'").get()?.sql || null;
  const tables = {};
  for (const name of ['chunks','chunk_embeddings_rowids','chunk_embeddings_chunks','chunk_embeddings_vector_chunks00','chunk_embeddings_info']) {
    try { tables[name] = db.prepare(`SELECT COUNT(*) count FROM ${name}`).get().count; } catch(e) { tables[name] = null; error ||= e.message; }
  }
  let coverage = null;
  if (tables.chunk_embeddings_rowids !== null) coverage = db.prepare(`SELECT COUNT(*) expected,
    COALESCE(SUM(v.id IS NOT NULL),0) actual,
    COALESCE(SUM(v.id IS NULL),0) missing,
    COALESCE(SUM(v.id IS NULL AND length(c.embedding)=2048),0) reusable,
    COALESCE(SUM(v.id IS NULL AND (c.embedding IS NULL OR length(c.embedding)<>2048)),0) needsEmbedding
    FROM chunks c JOIN notes n ON n.id=c.note_id
    LEFT JOIN chunk_embeddings_rowids v ON v.id=c.id WHERE ${active}`).get(new Date().toISOString());
  const orphanVectors = tables.chunk_embeddings_rowids === null ? null : db.prepare('SELECT COUNT(*) count FROM chunk_embeddings_rowids v LEFT JOIN chunks c ON c.id=v.id WHERE c.id IS NULL').get().count;
  const unchunkedNotes = db.prepare(`SELECT COUNT(*) count FROM notes n WHERE ${active} AND NOT EXISTS(SELECT 1 FROM chunks c WHERE c.note_id=n.id)`).get(new Date().toISOString()).count;
  let disk = null;
  try { const stat = fs.statfsSync(store.DATA_DIR); disk={freeBytes:stat.bavail*stat.bsize,totalBytes:stat.blocks*stat.bsize}; } catch {}
  return { extensionLoaded:!!version,version,dimension:schema?.match(/FLOAT\[(\d+)\]/i)?.[1] ? Number(schema.match(/FLOAT\[(\d+)\]/i)[1]) : null,
    schema,tables,coverage,orphanVectors,unchunkedNotes,error,embedder:embedder.getStatus(),failures:store.listVectorSyncFailures({limit:10}),
    repair:{running,...progress},resources:{node:process.version,abi:process.versions.modules,memory:process.memoryUsage(),freeMemory:os.freemem(),totalMemory:os.totalmem(),disk},
    notePolicy:'nonempty ID and valid_until IS NULL or valid_until > now; expired vectors retained; no note deletion' };
}
function failure(chunkId, operation, error) {
  store.getDb().prepare('INSERT INTO vector_sync_failures(chunk_id,operation,error,attempted_at) VALUES(?,?,?,?)')
    .run(String(chunkId || ''),operation,String(error.message || error),new Date().toISOString());
}
function pending(after = '', limit = 32) {
  return store.getDb().prepare(`SELECT c.id,c.hash,c.text,c.heading,c.embedding FROM chunks c
    JOIN notes n ON n.id=c.note_id LEFT JOIN chunk_embeddings_rowids v ON v.id=c.id
    WHERE ${active} AND v.id IS NULL AND c.id>? ORDER BY c.id LIMIT ?`)
    .all(new Date().toISOString(),after,Math.max(1,Math.min(64,Number(limit)||32)));
}
let running = false;
let progress = {processed:0,generated:0,reused:0,cursor:null};
async function exclusive(work) {
  if(running) throw new Error('向量修复正在执行，请等待或中断当前任务后续跑');
  running=true;
  try { return await work(); } finally { running=false; }
}
function deleteNoteVectors(noteId) {
  const db=store.getDb();
  const ids=db.prepare('SELECT id FROM chunks WHERE note_id=?').all(noteId);
  let deleted=0;
  for(const row of ids) deleted+=db.prepare('DELETE FROM chunk_embeddings WHERE chunk_id=?').run(row.id).changes;
  store.writeAudit({action:'vector_delete_for_note_edit',resourceId:noteId,detail:JSON.stringify({deleted})});
  return deleted;
}
async function repair(options = {}) {
  const before = health();
  if (!before.extensionLoaded || before.dimension !== DIMENSION) throw new Error(before.error || 'sqlite-vec 512-dimensional index unavailable');
  if (options.dryRun !== false) return { dryRun:true,before,sample:pending('',32).map(r=>({chunkId:r.id,reason:r.embedding?.length===2048?'reuse_blob':'generate_embedding'})) };
  if (!before.coverage.missing) return {dryRun:false,before,after:{...before,repair:{running:false,...progress}},processed:0,generated:0,reused:0,cursor:null,interrupted:false,backupPath:null};
  if (running && !options.lockHeld) throw new Error('向量修复正在执行，请等待或中断当前任务后续跑');
  if (!options.lockHeld) running = true;
  progress = {processed:0,generated:0,reused:0,cursor:null};
  const backupPath = options.backupPath || path.join(store.DATA_DIR,`vector-repair-backup-${Date.now()}.db`);
  let after = '',processed=0,generated=0,reused=0;
  try {
    if(!options.backupPath) await store.getDb().backup(backupPath);
    const maxBatches = Math.max(1,Math.min(10000,Number(options.maxBatches)||10000));
    for(let batchNo=0; batchNo<maxBatches; batchNo++) {
      if(options.signal?.aborted) break;
      const rows=pending(after,options.batchSize);
      if(!rows.length) break;
      for(const row of rows) {
        if(options.signal?.aborted) break;
        after=row.id;
        try {
          let vec;
          if(row.embedding?.length===2048) { vec=Array.from(new Float32Array(row.embedding.buffer.slice(row.embedding.byteOffset,row.embedding.byteOffset+row.embedding.byteLength))); reused++; }
          else { const result=await embedder.embed([`${row.heading}\n${row.text}`]); vec=result[0]; generated++; }
          if(!vec || vec.length!==DIMENSION || !vec.every(Number.isFinite)) throw new Error(`Embedding unavailable or invalid: ${embedder.getStatus().message}; expected ${DIMENSION}, received ${vec?.length||0}`);
          // Recheck after inference: a concurrent edit/expiry must not get a stale vector.
          const written=store.getDb().transaction(()=>{
            const current=store.getDb().prepare(`SELECT c.id FROM chunks c JOIN notes n ON n.id=c.note_id WHERE c.id=? AND c.hash=? AND ${active}`).get(row.id,row.hash,new Date().toISOString());
            if(!current) return false;
            store.saveChunkEmbedding(row.id,vec);
            const result=store.saveChunkEmbeddingVec(row.id,vec);
            if(!result.success) throw new Error(result.error);
            return true;
          }).immediate();
          if(written) processed++;
          progress={processed,generated,reused,cursor:after};
        } catch(e) { failure(row.id,'repair',e); throw e; }
      }
      progress={processed,generated,reused,cursor:after};
      console.log('[REAL_VECTOR_REPAIR]',JSON.stringify(progress));
      options.onProgress?.(progress);
      await new Promise(resolve=>setImmediate(resolve));
    }
    const afterHealth=health(); afterHealth.repair.running=false;
    const result={dryRun:false,backupPath,before,after:afterHealth,processed,generated,reused,cursor:after,interrupted:!!options.signal?.aborted};
    store.writeAudit({action:'vector_repair',detail:JSON.stringify({processed,generated,reused,backupPath,interrupted:result.interrupted})});
    return result;
  } catch(e) { progress={...progress,error:String(e.message||e)};failure('', 'repair_task', e); throw e; }
  finally { if(!options.lockHeld) running=false; }
}
module.exports={health,repair,failure,pending,exclusive,deleteNoteVectors};
