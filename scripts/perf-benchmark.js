// 性能基准脚本：对核心 GET 端点打点响应体积与耗时，输出表格并写入 reports/perf-baseline.json
// 纯 HTTP 脚本，任意 Node 版本可运行（不依赖 better-sqlite3）
// 用法: node scripts/perf-benchmark.js [--label before|after] [--base http://localhost:3000]
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i += 2) opt[args[i].replace(/^--/, '')] = args[i + 1];
const BASE = (opt.base || 'http://localhost:3000').replace(/\/$/, '');
const LABEL = opt.label || new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

const token = fs.readFileSync(path.join(__dirname, '..', '.vault-token'), 'utf8').trim();
const headers = { 'x-vault-token': token };

const ENDPOINTS = [
  '/api/notes?summary=1',
  '/api/notes',
  '/api/notes?graph=0&limit=12',
  '/api/notes?page=1&pageSize=100&graph=0',
  '/api/notes/issues',
  '/api/graph',
  '/api/system/overview',
  '/api/index?summary=1',
  '/api/inbox?summary=1'
];

async function hit(endpoint) {
  const started = process.hrtime.bigint();
  try {
    const res = await fetch(`${BASE}${endpoint}`, { headers });
    const buf = Buffer.from(await res.arrayBuffer());
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    return { endpoint, status: res.status, bytes: buf.length, ms: Math.round(ms), encoding: res.headers.get('content-encoding') || 'identity' };
  } catch (error) {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    return { endpoint, status: 0, bytes: 0, ms: Math.round(ms), error: error.message };
  }
}

(async () => {
  const results = [];
  for (const ep of ENDPOINTS) results.push(await hit(ep));
  console.log(`\n# perf benchmark [${LABEL}] ${BASE}\n`);
  console.log('| endpoint | status | KB | ms | encoding |');
  console.log('|---|---|---|---|---|');
  for (const r of results) {
    const note = r.error ? `ERR: ${r.error}` : (r.encoding || '');
    console.log(`| ${r.endpoint} | ${r.status} | ${(r.bytes / 1024).toFixed(1)} | ${r.ms} | ${note} |`);
  }
  const dir = path.join(__dirname, '..', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `perf-${LABEL}.json`);
  fs.writeFileSync(file, JSON.stringify({ label: LABEL, base: BASE, at: new Date().toISOString(), results }, null, 2));
  console.log(`\nsaved: ${file}`);
})();
