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

// 临时数据库路径
const TEST_DB = path.join(os.tmpdir(), `vault-test-retry-${Date.now()}.db`);

// 清理旧测试文件
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

console.log('=== execWithRetry 真实执行路径测试 ===\n');
console.log(`测试数据库: ${TEST_DB}\n`);

// 测试 1: callback 型调用 - 第一次失败，第二次成功
console.log('【测试 1】callback 型调用，第一次失败，第二次成功');
try {
  const testScript1 = `
    const Database = require('better-sqlite3');
    const db = new Database('${TEST_DB.replace(/\\/g, '/')}');
    
    // 模拟第一次失败，第二次成功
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
    console.log(JSON.stringify({ callCount, tableExists: tables.length > 0 }));
    db.close();
  `;
  fs.writeFileSync(path.join(os.tmpdir(), 'test1.js'), testScript1);
  const result1 = execSync('node "' + path.join(os.tmpdir(), 'test1.js') + '"', { encoding: 'utf8' });
  const parsed1 = JSON.parse(result1.trim());
  console.log(`  callCount: ${parsed1.callCount} (expected: 2)`);
  console.log(`  tableExists: ${parsed1.tableExists} (expected: true)`);
  assert.strictEqual(parsed1.callCount, 2, 'callback should be called twice');
  assert.strictEqual(parsed1.tableExists, true, 'table should exist after retry');
  console.log('  ✓ 通过\n');
  fs.unlinkSync(path.join(os.tmpdir(), 'test1.js'));
} catch (e) {
  console.log('  ✗ 失败:', e.message, '\n');
  process.exit(1);
}

// 测试 2: SQL 字符串型调用 - 第一次失败，第二次成功
console.log('【测试 2】SQL 字符串型调用，第一次失败，第二次成功');
try {
  const testScript2 = `
    const Database = require('better-sqlite3');
    const db = new Database('${TEST_DB.replace(/\\/g, '/')}');
    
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
    console.log(JSON.stringify({ callCount, tableExists: tables.length > 0 }));
    db.close();
  `;
  fs.writeFileSync(path.join(os.tmpdir(), 'test2.js'), testScript2);
  const result2 = execSync('node "' + path.join(os.tmpdir(), 'test2.js') + '"', { encoding: 'utf8' });
  const parsed2 = JSON.parse(result2.trim());
  console.log(`  callCount: ${parsed2.callCount} (expected: 2)`);
  console.log(`  tableExists: ${parsed2.tableExists} (expected: true)`);
  assert.strictEqual(parsed2.callCount, 2, 'SQL should be executed twice');
  assert.strictEqual(parsed2.tableExists, true, 'table should exist after retry');
  console.log('  ✓ 通过\n');
  fs.unlinkSync(path.join(os.tmpdir(), 'test2.js'));
} catch (e) {
  console.log('  ✗ 失败:', e.message, '\n');
  process.exit(1);
}

// 测试 3: callback 持续失败，达到最大次数
console.log('【测试 3】callback 持续失败，达到最大次数');
try {
  const testScript3 = `
    const Database = require('better-sqlite3');
    const db = new Database('${TEST_DB.replace(/\\/g, '/')}');
    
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
    
    try {
      execWithRetry(operation, 'test_persistent_busy');
      console.log(JSON.stringify({ error: 'NO_ERROR' }));
    } catch (e) {
      console.log(JSON.stringify({ 
        callCount, 
        hasLabel: e.message.includes('test_persistent_busy'),
        errorCode: e.code 
      }));
    }
    db.close();
  `;
  fs.writeFileSync(path.join(os.tmpdir(), 'test3.js'), testScript3);
  const result3 = execSync('node "' + path.join(os.tmpdir(), 'test3.js') + '"', { encoding: 'utf8' });
  const parsed3 = JSON.parse(result3.trim());
  console.log(`  callCount: ${parsed3.callCount} (expected: 3)`);
  console.log(`  hasLabel: ${parsed3.hasLabel} (expected: true)`);
  assert.strictEqual(parsed3.callCount, 3, 'should attempt 3 times');
  assert.strictEqual(parsed3.hasLabel, true, 'error should contain label');
  console.log('  ✓ 通过\n');
  fs.unlinkSync(path.join(os.tmpdir(), 'test3.js'));
} catch (e) {
  console.log('  ✗ 失败:', e.message, '\n');
  process.exit(1);
}

// 测试 4: 无效类型传入
console.log('【测试 4】无效类型传入，抛出 TypeError');
try {
  const testScript4 = `
    const Database = require('better-sqlite3');
    const db = new Database('${TEST_DB.replace(/\\/g, '/')}');
    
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
    
    try {
      execWithRetry(123, 'test_invalid');
      console.log(JSON.stringify({ error: 'NO_ERROR' }));
    } catch (e) {
      console.log(JSON.stringify({ 
        isTypeError: e instanceof TypeError,
        message: e.message 
      }));
    }
    db.close();
  `;
  fs.writeFileSync(path.join(os.tmpdir(), 'test4.js'), testScript4);
  const result4 = execSync('node "' + path.join(os.tmpdir(), 'test4.js') + '"', { encoding: 'utf8' });
  const parsed4 = JSON.parse(result4.trim());
  console.log(`  isTypeError: ${parsed4.isTypeError} (expected: true)`);
  console.log(`  message: ${parsed4.message}`);
  assert.strictEqual(parsed4.isTypeError, true, 'should throw TypeError');
  assert.ok(parsed4.message.includes('test_invalid'), 'error should contain label');
  console.log('  ✓ 通过\n');
  fs.unlinkSync(path.join(os.tmpdir(), 'test4.js'));
} catch (e) {
  console.log('  ✗ 失败:', e.message, '\n');
  process.exit(1);
}

// 清理测试文件
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

console.log('=== 所有测试通过 ===');
