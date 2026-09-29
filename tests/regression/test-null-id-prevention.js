const assert = require('assert');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const TEST_DB = path.join(__dirname, 'tmp_null_id_regression.db');
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
if (fs.existsSync(TEST_DB + '-wal')) fs.unlinkSync(TEST_DB + '-wal');
if (fs.existsSync(TEST_DB + '-shm')) fs.unlinkSync(TEST_DB + '-shm');

process.env.AI_VAULT_DB = TEST_DB;

const store = require('../../store');

async function runTests() {
  console.log('=== REGRESSION TEST: NULL ID PREVENTION & ISOLATION ===');
  console.log(`Using isolated test DB: ${TEST_DB}`);

  const conn = store.getDb();
  store.migrateSchema(conn);

  // Seed project with required created_at
  conn.prepare("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('personal-vault', 'Personal Vault', ?)").run(new Date().toISOString());

  // Seed 3 valid test notes
  const initialNotes = [
    { id: 'test-seed-1', projectId: 'personal-vault', title: '种子笔记 1', content: '内容 1' },
    { id: 'test-seed-2', projectId: 'personal-vault', title: '种子笔记 2', content: '内容 2' },
    { id: 'test-seed-3', projectId: 'personal-vault', title: '种子笔记 3', content: '内容 3' }
  ];
  for (const n of initialNotes) {
    store.saveNote(n);
  }

  const baseCount = conn.prepare('SELECT COUNT(*) c FROM notes').get().c;
  console.log(`[INIT] Initial seeded note count: ${baseCount}`);
  assert.strictEqual(baseCount, 3, 'Initial note count should be 3');

  // -------------------------------------------------------------
  // Test 1: 空 ID 笔记保存不会新增行 (saveNote 拦截并抛出明确错误)
  // -------------------------------------------------------------
  console.log('\n--- Test 1: 空 ID 笔记保存不会新增行 ---');
  
  // 1a: undefined id
  assert.throws(() => {
    store.saveNote({ projectId: 'personal-vault', title: '缺少 ID 的笔记', content: 'test' });
  }, /note\.id is required and cannot be null or empty/, 'saveNote without id must throw');

  // 1b: null id
  assert.throws(() => {
    store.saveNote({ id: null, projectId: 'personal-vault', title: 'null ID 的笔记', content: 'test' });
  }, /note\.id is required and cannot be null or empty/, 'saveNote with null id must throw');

  // 1c: empty string id
  assert.throws(() => {
    store.saveNote({ id: '   ', projectId: 'personal-vault', title: '空白 ID 的笔记', content: 'test' });
  }, /note\.id is required and cannot be null or empty/, 'saveNote with empty id must throw');

  const countAfterTest1 = conn.prepare('SELECT COUNT(*) c FROM notes').get().c;
  console.log(`[PASS] Count after invalid saveNote attempts: ${countAfterTest1} (expected: ${baseCount})`);
  assert.strictEqual(countAfterTest1, baseCount, 'Note count must not increase after invalid saveNote calls');

  // -------------------------------------------------------------
  // Test 2: saveData 连续调用行数不变 (幂等性与空 ID 拒绝)
  // -------------------------------------------------------------
  console.log('\n--- Test 2: saveData 连续调用行数不变 ---');
  const validData = store.loadData();
  const countBeforeSaveData = conn.prepare('SELECT COUNT(*) c FROM notes').get().c;

  // 连续调用 3 次 saveData
  store.saveData(validData);
  store.saveData(validData);
  store.saveData(validData);

  const countAfterRepeatedSaveData = conn.prepare('SELECT COUNT(*) c FROM notes').get().c;
  console.log(`[PASS] Count after 3 consecutive saveData calls: ${countAfterRepeatedSaveData} (before: ${countBeforeSaveData})`);
  assert.strictEqual(countAfterRepeatedSaveData, countBeforeSaveData, 'Repeated saveData calls must keep row count identical');

  // 校验 saveData 遇到空 ID 必须拒绝并抛错，行数不变
  assert.throws(() => {
    store.saveData({
      ...validData,
      notes: [...validData.notes, { id: null, title: '非法空 ID 笔记', content: 'bad' }]
    });
  }, /has missing or empty id/, 'saveData with null id must throw');

  const countAfterBadSaveData = conn.prepare('SELECT COUNT(*) c FROM notes').get().c;
  console.log(`[PASS] Count after rejected bad saveData: ${countAfterBadSaveData} (expected: ${countBeforeSaveData})`);
  assert.strictEqual(countAfterBadSaveData, countBeforeSaveData, 'Row count must not change after rejected saveData');

  // -------------------------------------------------------------
  // Test 3: 触发器拦截空 ID 插入 (SQLite 引擎层直接中止)
  // -------------------------------------------------------------
  console.log('\n--- Test 3: 触发器拦截空 ID 插入 ---');
  store.ensureNullIdTrigger(conn);
  // 再次调用验证幂等性
  store.ensureNullIdTrigger(conn);

  // 3a: SQL 直接插入 NULL ID
  assert.throws(() => {
    conn.prepare("INSERT INTO notes (id, project_id, title) VALUES (NULL, 'personal-vault', '直插 NULL')").run();
  }, /notes\.id cannot be null or empty/, 'Direct SQL insert of NULL id must be aborted by trigger');

  // 3b: SQL 直接插入空字符串 ID
  assert.throws(() => {
    conn.prepare("INSERT INTO notes (id, project_id, title) VALUES ('', 'personal-vault', '直插 空字符串')").run();
  }, /notes\.id cannot be null or empty/, 'Direct SQL insert of empty string id must be aborted by trigger');

  const countAfterTriggerTest = conn.prepare('SELECT COUNT(*) c FROM notes').get().c;
  console.log(`[PASS] Count after direct SQL trigger test: ${countAfterTriggerTest} (expected: ${baseCount})`);
  assert.strictEqual(countAfterTriggerTest, baseCount, 'Direct SQL insert of null id was blocked, row count unchanged');

  // -------------------------------------------------------------
  // Test 4: targeted update 代替整库回写测试
  // -------------------------------------------------------------
  console.log('\n--- Test 4: updateProjectLocation 单条精确定点更新 ---');
  store.updateProjectLocation('personal-vault', { type: 'local', hostId: 'test-host', rootPath: 'D:\\test' }, { customSetting: 123 });
  const updatedProj = conn.prepare('SELECT location_json, settings_json FROM projects WHERE id = ?').get('personal-vault');
  assert.ok(updatedProj.location_json.includes('test-host'), 'Project location must be updated');
  assert.ok(updatedProj.settings_json.includes('123'), 'Project settings must be updated');
  const countAfterProjUpdate = conn.prepare('SELECT COUNT(*) c FROM notes').get().c;
  assert.strictEqual(countAfterProjUpdate, baseCount, 'Targeted project update must not touch notes table');
  console.log('[PASS] Targeted project location update succeeded with 0 note mutations');

  // -------------------------------------------------------------
  // Test 5: 导入数据缺 id 测试
  // -------------------------------------------------------------
  console.log('\n--- Test 5: 导入数据缺 id 被明确拦截 ---');
  const importMissingIdPayload = {
    projects: [{ id: 'personal-vault', name: 'Personal Vault' }],
    notes: [
      { projectId: 'personal-vault', title: '有 ID 的正常导入笔记', id: 'import-valid-1', content: 'c1' },
      { projectId: 'personal-vault', title: '缺少 ID 的非法导入笔记', content: 'c2' }
    ]
  };
  assert.throws(() => {
    store.saveData(importMissingIdPayload);
  }, /saveData: note at index 1 has missing or empty id/, 'Import with missing id must throw explicit error');
  const countAfterImportTest = conn.prepare("SELECT COUNT(*) c FROM notes WHERE id LIKE 'import-%'").get().c;
  assert.strictEqual(countAfterImportTest, 0, 'No notes should be imported when payload contains missing id');
  console.log('[PASS] Import with missing id was rejected cleanly and transaction aborted');

  // -------------------------------------------------------------
  // Test 6: audit_log 触发器防篡改与防删除测试
  // -------------------------------------------------------------
  console.log('\n--- Test 6: audit_log 触发器禁止 UPDATE 和 DELETE ---');
  store.ensureAuditProtectionTriggers(conn);
  // 再次调用验证幂等性
  store.ensureAuditProtectionTriggers(conn);

  store.writeAudit({ action: 'audit_security_test', detail: 'test immutable' });
  const testAudit = conn.prepare("SELECT * FROM audit_log WHERE action = 'audit_security_test'").get();
  assert.ok(testAudit, 'Test audit log must exist');

  // 6a: 尝试 DELETE audit_log
  assert.throws(() => {
    conn.prepare('DELETE FROM audit_log WHERE id = ?').run(testAudit.id);
  }, /audit_log is append-only: deletes are strictly forbidden/, 'DELETE FROM audit_log must be aborted by trigger');

  // 6b: 尝试 UPDATE audit_log
  assert.throws(() => {
    conn.prepare("UPDATE audit_log SET action = 'tampered' WHERE id = ?").run(testAudit.id);
  }, /audit_log is append-only: updates are strictly forbidden/, 'UPDATE audit_log must be aborted by trigger');

  const auditCheck = conn.prepare('SELECT * FROM audit_log WHERE id = ?').get(testAudit.id);
  assert.strictEqual(auditCheck.action, 'audit_security_test', 'Audit log must remain unchanged and un-deleted');
  console.log('[PASS] audit_log append-only triggers successfully blocked DELETE and UPDATE');

  console.log('\n=== ALL REGRESSION TESTS PASSED SUCCESSFULLY ===');
}

runTests()
  .then(() => {
    // Cleanup temporary database
    try {
      const conn = store.getDb();
      conn.close();
      if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
      if (fs.existsSync(TEST_DB + '-wal')) fs.unlinkSync(TEST_DB + '-wal');
      if (fs.existsSync(TEST_DB + '-shm')) fs.unlinkSync(TEST_DB + '-shm');
    } catch {}
    process.exit(0);
  })
  .catch(err => {
    console.error('Test failed:', err);
    process.exit(1);
  });
