#!/usr/bin/env node
// [P0-2] 存量笔记 hash 回填：逐条带 WHERE id 的精确 UPDATE（禁整表回写），幂等可重跑。
// 用法：node scripts/backfill-content-hash.js [--dry-run]
// 前置：必须先重启服务到含 computeContentHash 兜底的新代码，
// 否则旧进程的内存快照 saveData 全量回写会把回填好的 hash 冲回空字符串。
const path = require('path');
const store = require(path.join(__dirname, '..', 'store'));

const dryRun = process.argv.includes('--dry-run');
const db = store.getDb();
const rows = db.prepare("SELECT id FROM notes WHERE COALESCE(hash,'')='' ORDER BY created_at").all();
console.log(`[backfill-content-hash] notes without hash: ${rows.length}${dryRun ? ' (dry-run, no write)' : ''}`);
if (dryRun || !rows.length) process.exit(0);

let done = 0;
const tx = db.transaction(() => {
  const select = db.prepare('SELECT content FROM notes WHERE id=?');
  const update = db.prepare("UPDATE notes SET hash=? WHERE id=? AND COALESCE(hash,'')=''");
  for (const row of rows) {
    const found = select.get(row.id);
    if (!found) continue;
    update.run(store.computeContentHash(found.content), row.id);
    done++;
  }
});
tx();
const remaining = db.prepare("SELECT COUNT(*) c FROM notes WHERE COALESCE(hash,'')=''").get().c;
console.log(`[backfill-content-hash] backfilled=${done} remaining_empty=${remaining}`);
