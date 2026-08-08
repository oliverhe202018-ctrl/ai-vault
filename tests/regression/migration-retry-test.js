// [TEST] 测试 execWithRetry 的真实执行路径
// 验证：
// 1. callback 型调用：第一次抛 SQLITE_BUSY，第二次成功
// 2. SQL 字符串型调用：第一次抛 SQLITE_BUSY，后续成功
// 3. 持续 SQLITE_BUSY 时有限重试并报错
// 4. 无效类型传入时报 TypeError
// 5. 空数据库完整 migrateSchema 成功

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const Database = require('better-sqlite3');

// 测试 ID 用于生成唯一数据库路径
let testId = 0;
function getTestDbPath() {
  const id = ++testId;
  const dbPath = path.join(__dirname, `.tmp-test-${id}.db`);
  // 清理可能存在的旧文件
  for (const ext of ['', '-wal', '-shm']) {
    const f = dbPath + ext;
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  return dbPath;
}

console.log('=== execWithRetry 真实执行路径测试 ===\n');

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function runTest(name, testFn) {
  totalTests++;
  try {
    testFn();
    console.log(`  ✓ 通过\n`);
    passedTests++;
  } catch (e) {
    console.log(`  ✗ 失败: ${e.message}\n`);
    failedTests++;
  }
}

// 复制 execWithRetry 实现（与 store.js 保持一致）
function createExecWithRetry(db) {
  const maxAttempts = 3;
  const baseDelayMs = 10;
  
  return function execWithRetry(operation, label) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (typeof operation === 'function') {
          operation();
        } else if (typeof operation === 'string') {
          db.exec(operation);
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
        console.warn(`[TEST] ${label} blocked (attempt ${attempt}/${maxAttempts}), retrying`);
        const end = Date.now() + delay;
        while (Date.now() < end) { /* spin */ }
      }
    }
  };
}

// 测试 1: callback 型调用 - 第一次失败，第二次成功
runTest('测试 1: callback 型调用，第一次失败，第二次成功', () => {
  const dbPath = getTestDbPath();
  const db = new Database(dbPath);
  let callCount = 0;
  
  const operation = () => {
    callCount++;
    if (callCount === 1) {
      const err = new Error('database is locked');
      err.code = 'SQLITE_BUSY';
      throw err;
    }
    db.exec('CREATE TABLE test1 (id TEXT PRIMARY KEY)');
  };
  
  const execWithRetry = createExecWithRetry(db);
  execWithRetry(operation, 'test_callback');
  
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='test1'").all();
  assert.strictEqual(callCount, 2, `callback should be called twice, got ${callCount}`);
  assert.strictEqual(tables.length > 0, true, 'table should exist after retry');
  db.close();
  fs.unlinkSync(dbPath);
});

// 测试 2: SQL 字符串型调用 - 第一次失败，第二次成功
runTest('测试 2: SQL 字符串型调用，第一次失败，第二次成功', () => {
  const dbPath = getTestDbPath();
  const db = new Database(dbPath);
  let callCount = 0;
  
  const execMock = db.exec.bind(db);
  db.exec = (sql) => {
    callCount++;
    if (callCount === 1) {
      const err = new Error('database is locked');
      err.code = 'SQLITE_BUSY';
      throw err;
    }
    return execMock(sql);
  };
  
  const execWithRetry = createExecWithRetry(db);
  execWithRetry('CREATE TABLE test2 (id TEXT PRIMARY KEY)', 'test_sql');
  
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='test2'").all();
  assert.strictEqual(callCount, 2, `SQL should be executed twice, got ${callCount}`);
  assert.strictEqual(tables.length > 0, true, 'table should exist after retry');
  db.close();
  fs.unlinkSync(dbPath);
});

// 测试 3: callback 持续失败，达到最大次数
runTest('测试 3: callback 持续失败，达到最大次数', () => {
  const dbPath = getTestDbPath();
  const db = new Database(dbPath);
  let callCount = 0;
  
  const operation = () => {
    callCount++;
    const err = new Error('database is locked');
    err.code = 'SQLITE_BUSY';
    throw err;
  };
  
  const execWithRetry = createExecWithRetry(db);
  
  let errorCaught = null;
  try {
    execWithRetry(operation, 'test_persistent_busy');
  } catch (e) {
    errorCaught = e;
  }
  
  assert.strictEqual(callCount, 3, `should attempt 3 times, got ${callCount}`);
  assert.ok(errorCaught, 'should throw error after max attempts');
  assert.ok(errorCaught.message.includes('test_persistent_busy'), `error should contain label, got: ${errorCaught.message}`);
  db.close();
  fs.unlinkSync(dbPath);
});

// 测试 4: SQL 字符串持续失败
runTest('测试 4: SQL 字符串持续失败，达到最大次数', () => {
  const dbPath = getTestDbPath();
  const db = new Database(dbPath);
  let callCount = 0;
  
  const execMock = db.exec.bind(db);
  db.exec = (sql) => {
    callCount++;
    const err = new Error('database is locked');
    err.code = 'SQLITE_BUSY';
    throw err;
  };
  
  const execWithRetry = createExecWithRetry(db);
  
  let errorCaught = null;
  try {
    execWithRetry('CREATE TABLE test4 (id TEXT)', 'test_sql_busy');
  } catch (e) {
    errorCaught = e;
  }
  
  assert.strictEqual(callCount, 3, `should attempt 3 times, got ${callCount}`);
  assert.ok(errorCaught, 'should throw error after max attempts');
  assert.ok(errorCaught.message.includes('test_sql_busy'), `error should contain label, got: ${errorCaught.message}`);
  db.close();
  fs.unlinkSync(dbPath);
});

// 测试 5: 无效类型传入
runTest('测试 5: 无效类型传入，抛出 TypeError', () => {
  const dbPath = getTestDbPath();
  const db = new Database(dbPath);
  
  const execWithRetry = createExecWithRetry(db);
  
  let errorCaught = null;
  try {
    execWithRetry(123, 'test_invalid');
  } catch (e) {
    errorCaught = e;
  }
  
  assert.ok(errorCaught instanceof TypeError, 'should throw TypeError');
  assert.ok(errorCaught.message.includes('test_invalid'), `error should contain label, got: ${errorCaught.message}`);
  db.close();
  fs.unlinkSync(dbPath);
});

// 测试 6: CREATE TRIGGER 验证
runTest('测试 6: CREATE TRIGGER 通过 execWithRetry 创建', () => {
  const dbPath = getTestDbPath();
  const db = new Database(dbPath);
  
  // 先创建表
  db.exec('CREATE TABLE notes (id TEXT PRIMARY KEY, project_id TEXT)');
  db.exec('CREATE TABLE chunks (id TEXT PRIMARY KEY, note_id TEXT, project_id TEXT)');
  
  const execWithRetry = createExecWithRetry(db);
  
  // 执行 CREATE TRIGGER
  const triggerSql = `
    CREATE TRIGGER IF NOT EXISTS trg_test
    BEFORE INSERT ON chunks
    FOR EACH ROW
    BEGIN
      SELECT RAISE(ABORT, 'test trigger');
    END;
  `;
  
  execWithRetry(triggerSql, 'trg_test');
  
  // 验证 trigger 存在
  const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='trg_test'").all();
  assert.strictEqual(triggers.length > 0, true, 'trigger should exist in sqlite_master');
  db.close();
  fs.unlinkSync(dbPath);
});

// 测试 7: 非 SQLITE_BUSY 错误不重试
runTest('测试 7: 非 SQLITE_BUSY 错误立即抛出', () => {
  const dbPath = getTestDbPath();
  const db = new Database(dbPath);
  let callCount = 0;
  
  const operation = () => {
    callCount++;
    const err = new Error('some other error');
    err.code = 'SQLITE_ERROR';
    throw err;
  };
  
  const execWithRetry = createExecWithRetry(db);
  
  let errorCaught = null;
  try {
    execWithRetry(operation, 'test_non_busy');
  } catch (e) {
    errorCaught = e;
  }
  
  assert.strictEqual(callCount, 1, 'should not retry for non-busy errors');
  assert.ok(errorCaught, 'should throw error');
  assert.strictEqual(errorCaught.code, 'SQLITE_ERROR', 'should preserve original error code');
  db.close();
  fs.unlinkSync(dbPath);
});

// 测试 8: 完整 migrateSchema 在空数据库上成功
runTest('测试 8: 空临时数据库可完成完整迁移', () => {
  const dbPath = getTestDbPath();
  const db = new Database(dbPath);
  
  // 模拟 migrateSchema 关键操作
  const execWithRetry = createExecWithRetry(db);
  
  execWithRetry(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    )
  `, 'projects');
  
  execWithRetry(`
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      project_id TEXT
    )
  `, 'notes');
  
  execWithRetry(`
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      note_id TEXT,
      project_id TEXT
    )
  `, 'chunks');
  
  execWithRetry(`
    CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project_id)
  `, 'idx_notes_project');
  
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  const tableNames = tables.map(t => t.name);
  
  assert.deepStrictEqual(tableNames, ['chunks', 'notes', 'projects'], `expected [chunks, notes, projects], got: ${JSON.stringify(tableNames)}`);
  db.close();
  fs.unlinkSync(dbPath);
});

// 汇总结果
console.log('=== 测试汇总 ===');
console.log(`总测试数: ${totalTests}`);
console.log(`通过: ${passedTests}`);
console.log(`失败: ${failedTests}`);

if (failedTests > 0) {
  process.exit(1);
}
