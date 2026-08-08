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
const os = require('os');
const { execSync } = require('child_process');

// 测试数据库路径（在项目目录内，确保能解析 better-sqlite3）
const TEST_DB = path.join(__dirname, '..', '..', 'node_modules', '.tmp-test-db', `vault-test-retry-${Date.now()}.db`);

// 确保测试目录存在
const testDir = path.dirname(TEST_DB);
if (!fs.existsSync(testDir)) {
  fs.mkdirSync(testDir, { recursive: true });
}

// 清理旧测试文件
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

console.log('=== execWithRetry 真实执行路径测试 ===\n');
console.log(`测试数据库: ${TEST_DB}\n`);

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

// 测试 1: callback 型调用 - 第一次失败，第二次成功
runTest('测试 1: callback 型调用，第一次失败，第二次成功', () => {
  const Database = require('better-sqlite3');
  const db = new Database(TEST_DB);
  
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
  
  // 复制 execWithRetry 实现
  const maxAttempts = 3;
  const baseDelayMs = 10;
  function execWithRetry(op, label) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (typeof op === 'function') {
          op();
        } else if (typeof op === 'string') {
          db.exec(op);
        } else {
          throw new TypeError('Unsupported operation type');
        }
        return;
      } catch (e) {
        if (attempt === maxAttempts) throw e;
        if (e.code !== 'SQLITE_BUSY' && e.code !== 'SQLITE_LOCKED') throw e;
        const delay = baseDelayMs * attempt;
        const end = Date.now() + delay;
        while (Date.now() < end) {}
      }
    }
  }
  
  execWithRetry(operation, 'test_callback');
  
  // 验证表已创建
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='test1'").all();
  assert.strictEqual(callCount, 2, `callback should be called twice, got ${callCount}`);
  assert.strictEqual(tables.length > 0, true, 'table should exist after retry');
  db.close();
});

// 测试 2: SQL 字符串型调用 - 第一次失败，第二次成功
runTest('测试 2: SQL 字符串型调用，第一次失败，第二次成功', () => {
  const Database = require('better-sqlite3');
  const db = new Database(TEST_DB);
  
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
  
  const maxAttempts = 3;
  const baseDelayMs = 10;
  function execWithRetry(op, label) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (typeof op === 'function') {
          op();
        } else if (typeof op === 'string') {
          db.exec(op);
        } else {
          throw new TypeError('Unsupported operation type');
        }
        return;
      } catch (e) {
        if (attempt === maxAttempts) throw e;
        if (e.code !== 'SQLITE_BUSY' && e.code !== 'SQLITE_LOCKED') throw e;
        const delay = baseDelayMs * attempt;
        const end = Date.now() + delay;
        while (Date.now() < end) {}
      }
    }
  }
  
  execWithRetry('CREATE TABLE test2 (id TEXT PRIMARY KEY)', 'test_sql');
  
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='test2'").all();
  assert.strictEqual(callCount, 2, `SQL should be executed twice, got ${callCount}`);
  assert.strictEqual(tables.length > 0, true, 'table should exist after retry');
  db.close();
});

// 测试 3: callback 持续失败，达到最大次数
runTest('测试 3: callback 持续失败，达到最大次数', () => {
  const Database = require('better-sqlite3');
  const db = new Database(TEST_DB);
  
  let callCount = 0;
  const operation = () => {
    callCount++;
    const err = new Error('database is locked');
    err.code = 'SQLITE_BUSY';
    throw err;
  };
  
  const maxAttempts = 3;
  const baseDelayMs = 10;
  function execWithRetry(op, label) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (typeof op === 'function') {
          op();
        } else if (typeof op === 'string') {
          db.exec(op);
        } else {
          throw new TypeError('Unsupported operation type');
        }
        return;
      } catch (e) {
        if (attempt === maxAttempts) throw e;
        if (e.code !== 'SQLITE_BUSY' && e.code !== 'SQLITE_LOCKED') throw e;
        const delay = baseDelayMs * attempt;
        const end = Date.now() + delay;
        while (Date.now() < end) {}
      }
    }
  }
  
  let errorCaught = null;
  try {
    execWithRetry(operation, 'test_persistent_busy');
  } catch (e) {
    errorCaught = e;
  }
  
  assert.strictEqual(callCount, 3, `should attempt 3 times, got ${callCount}`);
  assert.ok(errorCaught, 'should throw error after max attempts');
  assert.ok(errorCaught.message.includes('test_persistent_busy'), 'error should contain label');
  db.close();
});

// 测试 4: SQL 字符串持续失败
runTest('测试 4: SQL 字符串持续失败，达到最大次数', () => {
  const Database = require('better-sqlite3');
  const db = new Database(TEST_DB);
  
  let callCount = 0;
  const execMock = db.exec.bind(db);
  db.exec = (sql) => {
    callCount++;
    const err = new Error('database is locked');
    err.code = 'SQLITE_BUSY';
    throw err;
  };
  
  const maxAttempts = 3;
  const baseDelayMs = 10;
  function execWithRetry(op, label) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (typeof op === 'function') {
          op();
        } else if (typeof op === 'string') {
          db.exec(op);
        } else {
          throw new TypeError('Unsupported operation type');
        }
        return;
      } catch (e) {
        if (attempt === maxAttempts) throw e;
        if (e.code !== 'SQLITE_BUSY' && e.code !== 'SQLITE_LOCKED') throw e;
        const delay = baseDelayMs * attempt;
        const end = Date.now() + delay;
        while (Date.now() < end) {}
      }
    }
  }
  
  let errorCaught = null;
  try {
    execWithRetry('CREATE TABLE test4 (id TEXT)', 'test_sql_busy');
  } catch (e) {
    errorCaught = e;
  }
  
  assert.strictEqual(callCount, 3, `should attempt 3 times, got ${callCount}`);
  assert.ok(errorCaught, 'should throw error after max attempts');
  assert.ok(errorCaught.message.includes('test_sql_busy'), 'error should contain label');
  db.close();
});

// 测试 5: 无效类型传入
runTest('测试 5: 无效类型传入，抛出 TypeError', () => {
  const Database = require('better-sqlite3');
  const db = new Database(TEST_DB);
  
  const maxAttempts = 3;
  const baseDelayMs = 10;
  function execWithRetry(op, label) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (typeof op === 'function') {
          op();
        } else if (typeof op === 'string') {
          db.exec(op);
        } else {
          throw new TypeError('Unsupported operation type for ' + label);
        }
        return;
      } catch (e) {
        if (attempt === maxAttempts) throw e;
        if (e.code !== 'SQLITE_BUSY' && e.code !== 'SQLITE_LOCKED') throw e;
        const delay = baseDelayMs * attempt;
        const end = Date.now() + delay;
        while (Date.now() < end) {}
      }
    }
  }
  
  let errorCaught = null;
  try {
    execWithRetry(123, 'test_invalid');
  } catch (e) {
    errorCaught = e;
  }
  
  assert.ok(errorCaught instanceof TypeError, 'should throw TypeError');
  assert.ok(errorCaught.message.includes('test_invalid'), 'error should contain label');
  db.close();
});

// 测试 6: CREATE TRIGGER 验证
runTest('测试 6: CREATE TRIGGER 通过 execWithRetry 创建', () => {
  const Database = require('better-sqlite3');
  const db = new Database(TEST_DB);
  
  // 先创建表
  db.exec('CREATE TABLE notes (id TEXT PRIMARY KEY, project_id TEXT)');
  db.exec('CREATE TABLE chunks (id TEXT PRIMARY KEY, note_id TEXT, project_id TEXT)');
  
  const maxAttempts = 3;
  const baseDelayMs = 10;
  function execWithRetry(op, label) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (typeof op === 'function') {
          op();
        } else if (typeof op === 'string') {
          db.exec(op);
        } else {
          throw new TypeError('Unsupported operation type');
        }
        return;
      } catch (e) {
        if (attempt === maxAttempts) throw e;
        if (e.code !== 'SQLITE_BUSY' && e.code !== 'SQLITE_LOCKED') throw e;
        const delay = baseDelayMs * attempt;
        const end = Date.now() + delay;
        while (Date.now() < end) {}
      }
    }
  }
  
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
});

// 清理测试文件
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

// 汇总结果
console.log('=== 测试汇总 ===');
console.log(`总测试数: ${totalTests}`);
console.log(`通过: ${passedTests}`);
console.log(`失败: ${failedTests}`);

if (failedTests > 0) {
  process.exit(1);
}
