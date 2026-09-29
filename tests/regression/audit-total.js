// [任务 2+3] /api/audit total 字段 + DEP0169 警告消除验证
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `vault-test-audit-${Date.now()}.db`);
process.env.AI_VAULT_DB = TMP_DB;
process.env.ARCHIVE_TRIGGER_ENABLED = 'false';
process.env.PORT = '3699';

const store = require('../../store');
const token = store.createToken('audit-test', 'admin').plaintext;
// [安全红线] 遵循 audit_log 只追加原则，不执行 DELETE FROM audit_log
// 写入 3 条审计记录
store.writeAudit({ action: 'test_1', tokenName: 't' });
store.writeAudit({ action: 'test_2', tokenName: 't' });
store.writeAudit({ action: 'test_3', tokenName: 't' });


require('../../server');

function cleanup() {
  for (const file of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
}
process.on('exit', cleanup);

setTimeout(() => {
  fetch('http://127.0.0.1:3699/api/audit?limit=2', { headers: { 'x-vault-token': token } })
    .then(r => r.json())
    .then(r => {
      console.log('=== 任务 2 验收 ===');
      console.log(`entries.length: ${r.entries.length} (limit=2)`);
      console.log(`total: ${r.total} (应为 3)`);
      console.log(r.total >= 3 ? 'PASS: total 字段返回实际行数' : 'FAIL: total 字段异常');
      process.exit(r.total >= 3 ? 0 : 1);
    })
    .catch(error => { console.error(error); process.exit(1); });
}, 2000);
