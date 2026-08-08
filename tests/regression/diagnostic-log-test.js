// [DIAG] 测试 server.js 诊断日志功能
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const AI_VAULT_ROOT = path.resolve(__dirname, '..', '..');
const DIAG_LOG_PATH = path.join(AI_VAULT_ROOT, 'logs', 'server-diag.log');
const PORT = String(parseInt(process.env.PORT, 10) || 3699 + Math.floor(Math.random() * 1000));

// 清理旧的诊断日志
if (fs.existsSync(DIAG_LOG_PATH)) fs.unlinkSync(DIAG_LOG_PATH);

// 启动 server.js 并捕获输出
const serverProcess = execSync(
  `"${process.execPath}" "${path.join(AI_VAULT_ROOT, 'server.js')}"`,
  {
    env: {
      ...process.env,
      PORT,
      AI_VAULT_DB: path.join(require('os').tmpdir(), `vault-diag-${Date.now()}.db`),
      AI_VAULT_TOKEN: 'test-token-diag'
    },
    timeout: 8000,
    stdio: 'pipe',
    encoding: 'utf8'
  }
);

// 等待写入完成
require('util').delay(1000);

// 验证诊断日志
console.log('=== 诊断日志测试 ===');
console.log('');

if (!fs.existsSync(DIAG_LOG_PATH)) {
  console.log('FAIL: 诊断日志文件未创建');
  process.exit(1);
}

const logContent = fs.readFileSync(DIAG_LOG_PATH, 'utf8').trim();
console.log('诊断日志内容:');
console.log(logContent);
console.log('');

// 解析并验证
const entry = JSON.parse(logContent);
const checks = {
  '有 timestamp': entry.t && typeof entry.t === 'string' && entry.t.includes('T'),
  '有 pid': entry.pid && typeof entry.pid === 'number',
  '有 ppid': entry.ppid && typeof entry.ppid === 'number',
  '有 execPath': entry.execPath && entry.execPath.endsWith('node.exe'),
  '有 argv': Array.isArray(entry.argv) && entry.argv.length > 0,
  '有 cwd': entry.cwd && typeof entry.cwd === 'string',
  '有 port': entry.port === PORT,
  '有 stage': entry.stage === 'startup',
  'argv 包含 server.js': entry.argv.some(a => a.includes('server.js')),
  '不包含完整 token': !entry.argv.some(a => a && a.length > 10 && a.includes('404664f6')),
  'port 字段正确': String(entry.port) === PORT
};

let pass = 0;
let fail = 0;
for (const [name, result] of Object.entries(checks)) {
  if (result) {
    console.log(`PASS: ${name}`);
    pass++;
  } else {
    console.log(`FAIL: ${name}`);
    fail++;
  }
}

console.log('');
console.log(`结果: ${pass} 通过, ${fail} 失败`);

if (fail > 0) {
  process.exit(1);
}

// 清理
if (fs.existsSync(DIAG_LOG_PATH)) fs.unlinkSync(DIAG_LOG_PATH);
console.log('');
console.log('诊断日志测试通过');
