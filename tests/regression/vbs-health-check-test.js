// [TEST] 测试 VBS 健康检查竞态修复
const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');

const AI_VAULT_ROOT = path.resolve(__dirname, '..', '..');
const PORT = String(parseInt(process.env.PORT, 10) || 3900 + Math.floor(Math.random() * 100));
const TEST_DB = path.join(require('os').tmpdir(), `vault-vbs-test-${Date.now()}.db`);

console.log('=== VBS Health Check Test ===\n');
console.log(`Test DB: ${TEST_DB}`);
console.log(`Test PORT: ${PORT}`);

if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);

const checks = [];

// 使用 /api/ping（无认证）
function checkHealth(port, timeout = 5000) {
  return new Promise((resolve) => {
    const url = `http://127.0.0.1:${port}/api/ping`;
    const start = Date.now();
    const timer = setInterval(async () => {
      try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(1000) });
        if (resp.status === 200) {
          const text = await resp.text();
          clearInterval(timer);
          resolve(text.includes('ok'));
        }
      } catch {}
      if (Date.now() - start >= timeout) {
        clearInterval(timer);
        resolve(false);
      }
    }, 500);
  });
}

function isPortListening(port) {
  try {
    const result = execSync(`netstat -ano | findstr :${port}`, { encoding: 'utf8' });
    return result.includes('LISTENING');
  } catch {
    return false;
  }
}

function getPortPID(port) {
  try {
    const result = execSync(`netstat -ano | findstr :${port}`, { encoding: 'utf8' });
    const lines = result.split('\n');
    for (const line of lines) {
      if (line.includes('LISTENING')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 5 && !isNaN(parts[4])) {
          return parts[4];
        }
      }
    }
  } catch {}
  return null;
}

async function runTests() {
  // Test 1: 启动 server.js 并验证健康
  console.log('【Test 1】启动 server.js 并验证健康检查');
  let serverProc = null;
  try {
    // 使用当前运行的 Node（确保 ABI 兼容）
    const nodePath = process.execPath;
    serverProc = spawn(
      nodePath,
      [path.join(AI_VAULT_ROOT, 'server.js')],
      {
        env: {
          ...process.env,
          PORT,
          AI_VAULT_DB: TEST_DB,
          AI_VAULT_TOKEN: 'test-token-123'
        },
        cwd: AI_VAULT_ROOT,
        stdio: 'ignore'
      }
    );

    const healthy = await checkHealth(PORT);
    checks.push({ name: '服务健康', pass: healthy });
    console.log(`  服务健康: ${healthy ? 'PASS' : 'FAIL'}`);

    const portListening = isPortListening(PORT);
    checks.push({ name: '端口监听', pass: portListening });
    console.log(`  端口监听: ${portListening ? 'PASS' : 'FAIL'}`);

    const diagLog = path.join(AI_VAULT_ROOT, 'logs', 'server-diag.log');
    if (fs.existsSync(diagLog)) {
      const lines = fs.readFileSync(diagLog, 'utf8').trim().split('\n');
      const lastEntry = JSON.parse(lines[lines.length - 1]);
      const cwdCorrect = lastEntry.cwd === AI_VAULT_ROOT;
      checks.push({ name: '工作目录正确', pass: cwdCorrect });
      console.log(`  工作目录: ${cwdCorrect ? 'PASS' : 'FAIL'} (${lastEntry.cwd})`);
    }

  } catch (e) {
    console.log(`  FAIL: ${e.message}`);
    checks.push({ name: '服务启动', pass: false, error: e.message });
  }

  // Test 2: 模拟 VBS 检查 - 服务已健康时不应启动第二个
  console.log('\n【Test 2】模拟 VBS 检查 - 服务已健康');
  if (serverProc) {
    const healthyAgain = await checkHealth(PORT);
    checks.push({ name: '健康检查通过', pass: healthyAgain });
    console.log(`  健康检查: ${healthyAgain ? 'PASS (should not start second)' : 'FAIL'}`);
  }

  // Test 3: 验证端口占用检测
  console.log('\n【Test 3】端口占用检测');
  const portPID = getPortPID(PORT);
  checks.push({ name: '端口 PID 可获取', pass: portPID !== null });
  console.log(`  端口 PID: ${portPID || 'N/A'} ${portPID ? 'PASS' : 'FAIL'}`);

  // Test 4: 验证不记录敏感信息
  console.log('\n【Test 4】日志不包含敏感信息');
  const diagLog = path.join(AI_VAULT_ROOT, 'logs', 'server-diag.log');
  if (fs.existsSync(diagLog)) {
    const logContent = fs.readFileSync(diagLog, 'utf8');
    const hasToken = logContent.includes('test-token-123') || logContent.includes('404664f6');
    checks.push({ name: '无敏感信息', pass: !hasToken });
    console.log(`  无敏感信息: ${!hasToken ? 'PASS' : 'FAIL'}`);
  }

  // Test 5: 验证 VBS 启动器与常驻 watchdog 配置
  console.log('\n【Test 5】VBS + watchdog 验证');
  const vbsPath = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'AI-Vault-Server.vbs');
  const watchdogPath = path.join(AI_VAULT_ROOT, 'scripts', 'vault-watchdog.ps1');
  if (fs.existsSync(vbsPath)) {
    const vbsContent = fs.readFileSync(vbsPath, 'utf8');
    const watchdogContent = fs.existsSync(watchdogPath) ? fs.readFileSync(watchdogPath, 'utf8') : '';
    const launchesWatchdog = vbsContent.includes('vault-watchdog.ps1');
    const hasPingEndpoint = watchdogContent.includes('/api/ping');
    const hasWorkingDir = watchdogContent.includes('$vaultRoot');
    const preservesUnresponsiveProcess = watchdogContent.includes('(left running)');
    checks.push({ name: 'VBS 启动 watchdog', pass: launchesWatchdog });
    checks.push({ name: 'watchdog 使用 /api/ping', pass: hasPingEndpoint });
    checks.push({ name: 'watchdog 设置工作目录', pass: hasWorkingDir });
    checks.push({ name: 'watchdog 不误杀暂时无响应进程', pass: preservesUnresponsiveProcess });
    console.log(`  VBS 启动 watchdog: ${launchesWatchdog ? 'PASS' : 'FAIL'}`);
    console.log(`  watchdog 使用 /api/ping: ${hasPingEndpoint ? 'PASS' : 'FAIL'}`);
    console.log(`  watchdog 设置工作目录: ${hasWorkingDir ? 'PASS' : 'FAIL'}`);
    console.log(`  watchdog 不误杀暂时无响应进程: ${preservesUnresponsiveProcess ? 'PASS' : 'FAIL'}`);
  } else {
    checks.push({ name: 'VBS 文件存在', pass: false });
    console.log('  VBS 文件不存在: FAIL');
  }

  // Cleanup
  if (serverProc) {
    try { serverProc.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { serverProc.kill('SIGKILL'); } catch {}
    }, 1000);
  }

  setTimeout(() => {
    try { if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB); } catch {}
    try {
      const dl = path.join(AI_VAULT_ROOT, 'logs', 'server-diag.log');
      if (fs.existsSync(dl)) fs.unlinkSync(dl);
    } catch {}
  }, 2000);

  // Summary
  console.log('\n=== Test Summary ===');
  let pass = 0, fail = 0;
  for (const c of checks) {
    if (c.pass) {
      console.log(`PASS: ${c.name}`);
      pass++;
    } else {
      console.log(`FAIL: ${c.name}${c.error ? ` (${c.error})` : ''}`);
      fail++;
    }
  }
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);

  if (fail > 0) process.exit(1);
  console.log('\nVBS 健康检查测试通过');
}

runTests().catch(e => {
  console.error('Test error:', e);
  process.exit(1);
});
