// [P3-T1] migrate_to_sqlite.js — 一次性迁移：vault_data.json → vault.db
// 仅供灾难恢复/重新迁移使用，正常运行不依赖此脚本。
// 用法：
//   node migrate_to_sqlite.js            # dry-run，只校验不写入
//   node migrate_to_sqlite.js --apply    # 实际写入，原 JSON 重命名为 .migrated
//   node migrate_to_sqlite.js --apply --force  # 跳过确认提示
//
// 校验：迁移后 SELECT count(*) FROM notes 与原 JSON notes.length 一致才重命名原文件。
// 回滚：vault_data.json.migrated 手动改回 vault_data.json 即可恢复（vault.db 可删除重建）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_FILE = path.join(__dirname, 'vault_data.json');
const ARCHIVE_FILE = path.join(__dirname, 'vault_archive_proposals.json');
const EVENTS_FILE = path.join(__dirname, 'vault_mcp_events.json');
const SYNC_FILE = path.join(__dirname, 'sync_state.json');
const TOKEN_FILE = path.join(__dirname, '.vault-token');

const args = new Set(process.argv.slice(2));
const APPLY = args.has('--apply');
const FORCE = args.has('--force');

function step(msg) { console.log(`[migrate] ${msg}`); }
function fail(msg) { console.error(`[migrate][FAIL] ${msg}`); process.exit(1); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

async function main() {
  if (!fs.existsSync(DATA_FILE)) fail(`vault_data.json 不存在：${DATA_FILE}`);
  const dryRun = !APPLY;
  step(`模式：${dryRun ? 'DRY-RUN（只校验不写入）' : 'APPLY（写入并重命名原文件）'}`);
  if (!dryRun && !FORCE) {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(r => rl.question('确认执行迁移？原 vault_data.json 将被重命名为 .migrated [y/N] ', r));
    rl.close();
    if (answer.toLowerCase() !== 'y') { step('已取消'); return; }
  }

  const data = readJson(DATA_FILE, null);
  if (!data) fail('vault_data.json 解析失败');
  step(`读取 vault_data.json：projects=${data.projects?.length || 0} notes=${data.notes?.length || 0} categories=${data.categories?.length || 0}`);

  // 预检：数据完整性
  const noteIds = new Set((data.notes || []).map(n => n.id));
  if (noteIds.size !== (data.notes || []).length) fail('存在重复 note.id，请先去重');
  (data.notes || []).forEach(n => {
    if (!n.id || !n.title) fail(`笔记缺少 id/title: ${JSON.stringify(n).slice(0, 200)}`);
  });

  if (dryRun) {
    step(`DRY-RUN 校验通过：将写入 ${data.projects?.length || 0} projects, ${data.notes?.length || 0} notes`);
    step(`运行 node migrate_to_sqlite.js --apply 执行实际迁移`);
    return;
  }

  // APPLY：写入 SQLite
  step('初始化 store.js（创建 vault.db）...');
  const store = require('./store');
  store.getDb(); // 触发 schema 创建

  step('写入 projects/notes/categories/proofRuns/modelSettings/syncSettings/rejectedLinks...');
  store.saveData(data);

  // 归档建议
  const archive = readJson(ARCHIVE_FILE, { proposals: [] });
  if (archive.proposals?.length) {
    step(`写入 archive_queue：${archive.proposals.length} 条`);
    store.saveArchiveProposals(archive.proposals);
  }

  // MCP 事件
  const events = readJson(EVENTS_FILE, { events: [] });
  if (events.events?.length) {
    step(`写入 mcp_events：${events.events.length} 条`);
    store.saveMcpEvents(events.events);
  }

  // 同步状态
  const syncState = readJson(SYNC_FILE, null);
  if (syncState) {
    step('写入 sync_state...');
    store.saveSyncState(syncState);
  }

  // 旧 token 迁移为 admin token
  let oldToken = null;
  try { oldToken = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
  if (oldToken) {
    step(`检测到旧 .vault-token，迁移为 admin scope token...`);
    const conn = store.getDb();
    const existing = conn.prepare('SELECT COUNT(*) AS n FROM tokens WHERE revoked=0').get().n;
    if (existing === 0) {
      conn.prepare('INSERT INTO tokens (id,name,token_hash,scope,created_at) VALUES (?,?,?,?,?)')
        .run('tok-migrated-' + Date.now(), 'admin (migrated)', store.hashToken(oldToken), 'admin', new Date().toISOString());
      step('旧 token 已迁移为 admin scope');
    }
  }

  // 校验条数一致
  const conn = store.getDb();
  const dbNoteCount = conn.prepare('SELECT COUNT(*) AS n FROM notes').get().n;
  const jsonNoteCount = (data.notes || []).length;
  step(`校验：JSON notes=${jsonNoteCount} → DB notes=${dbNoteCount}`);
  if (dbNoteCount !== jsonNoteCount) fail(`条数不一致！DB=${dbNoteCount} JSON=${jsonNoteCount}。原文件未重命名，可重试。`);

  // 重命名原文件为 .migrated
  const backup = DATA_FILE + '.migrated';
  fs.renameSync(DATA_FILE, backup);
  step(`原 vault_data.json 已重命名为 ${path.basename(backup)}`);
  try { fs.renameSync(ARCHIVE_FILE, ARCHIVE_FILE + '.migrated'); } catch {}
  try { fs.renameSync(EVENTS_FILE, EVENTS_FILE + '.migrated'); } catch {}
  try { fs.renameSync(SYNC_FILE, SYNC_FILE + '.migrated'); } catch {}

  step('迁移完成。');
  step('后续：vault_index.json / vault_vectors.* 将由 server.js 启动时重建，可手动删除。');
  step(`回滚方法：删除 vault.db，将 ${path.basename(backup)} 改回 vault_data.json`);
}

main().catch(e => fail(e.stack || e.message));
