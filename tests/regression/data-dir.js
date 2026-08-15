// [任务C] AI_VAULT_DATA_DIR 数据目录抽象回归测试
// 保护语义：
//   1. 默认（不设环境变量）时，DATA_DIR/DB/密钥/token 路径全部解析到仓库根——行为与历史完全一致；
//   2. 设置 AI_VAULT_DATA_DIR 后，四个路径全部落到目标目录，且 getDb()/initTokens() 真实落盘在该目录；
//   3. AI_VAULT_DB 显式覆盖优先于 DATA_DIR（历史环境变量语义不变）。
// 运行：node tests/regression/data-dir.js（需与 better-sqlite3 绑定匹配的 node，如 hermes node）

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const nodeExe = process.execPath;
let failures = 0;

function check(name, cond, detail) {
  if (cond) { console.log(`PASS ${name}`); } else { failures++; console.log(`FAIL ${name} :: ${detail}`); }
}

function probe(extraEnv, body) {
  const script = `const s=require('./store.js'); ${body}; console.log('PROBE_RESULT ' + JSON.stringify({ DATA_DIR: s.DATA_DIR, DB_FILE: s.DB_FILE, SECRETS_FILE: s.SECRETS_FILE, TOKEN_FILE: s.TOKEN_FILE }));`;
  const r = spawnSync(nodeExe, ['-e', script], { cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('probe spawn failed: ' + (r.stderr || '').slice(0, 400));
  const line = (r.stdout || '').split('\n').find(l => l.startsWith('PROBE_RESULT '));
  if (!line) throw new Error('probe result missing: ' + (r.stdout || '').slice(0, 400));
  return JSON.parse(line.slice('PROBE_RESULT '.length));
}

// 场景1：默认行为不变
{
  const p = probe({}, '');
  check('default DATA_DIR is repo root', path.resolve(p.DATA_DIR) === path.resolve(root), p.DATA_DIR);
  check('default DB_FILE at repo root', path.resolve(p.DB_FILE) === path.join(root, 'vault.db'), p.DB_FILE);
  check('default SECRETS_FILE at repo root', path.resolve(p.SECRETS_FILE) === path.join(root, 'vault_secrets.json'), p.SECRETS_FILE);
  check('default TOKEN_FILE at repo root', path.resolve(p.TOKEN_FILE) === path.join(root, '.vault-token'), p.TOKEN_FILE);
}

// 场景2：自定义数据目录，路径与真实落盘均生效
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-datadir-'));
  try {
    const p = probe({ AI_VAULT_DATA_DIR: tmp }, 's.getDb(); s.initTokens();');
    check('custom DATA_DIR honored', path.resolve(p.DATA_DIR) === path.resolve(tmp), p.DATA_DIR);
    check('custom DB_FILE under DATA_DIR', path.resolve(p.DB_FILE) === path.join(tmp, 'vault.db'), p.DB_FILE);
    check('custom SECRETS_FILE under DATA_DIR', path.resolve(p.SECRETS_FILE) === path.join(tmp, 'vault_secrets.json'), p.SECRETS_FILE);
    check('custom TOKEN_FILE under DATA_DIR', path.resolve(p.TOKEN_FILE) === path.join(tmp, '.vault-token'), p.TOKEN_FILE);
    check('vault.db actually created in DATA_DIR', fs.existsSync(path.join(tmp, 'vault.db')), fs.readdirSync(tmp).join(','));
    check('.vault-token actually written in DATA_DIR', fs.existsSync(path.join(tmp, '.vault-token')), fs.readdirSync(tmp).join(','));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 场景3：AI_VAULT_DB 显式覆盖优先于 DATA_DIR
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-datadir-'));
  const dbOverride = path.join(os.tmpdir(), 'vault-override-test.db');
  try {
    const p = probe({ AI_VAULT_DATA_DIR: tmp, AI_VAULT_DB: dbOverride }, '');
    check('AI_VAULT_DB overrides DATA_DIR', path.resolve(p.DB_FILE) === path.resolve(dbOverride), p.DB_FILE);
    check('SECRETS_FILE still follows DATA_DIR', path.resolve(p.SECRETS_FILE) === path.join(tmp, 'vault_secrets.json'), p.SECRETS_FILE);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dbOverride, { force: true });
  }
}

console.log(failures === 0 ? 'ALL PASS (data-dir)' : `${failures} FAILURES (data-dir)`);
process.exit(failures === 0 ? 0 : 1);
