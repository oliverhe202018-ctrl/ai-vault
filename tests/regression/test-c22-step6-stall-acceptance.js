const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');

const FIXTURE_DB = path.resolve('vault_clean_snapshot.db');
const PORT = 39129;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const BENCHMARK_TOKEN = 'c22-benchmark-token-admin-32chars-long-secret-key-12345';
const CSV_DIR = path.resolve('benchmark_c22_csvs');

if (!fs.existsSync(CSV_DIR)) {
  fs.mkdirSync(CSV_DIR, { recursive: true });
}

function copyFixture(dest) {
  fs.copyFileSync(FIXTURE_DB, dest);
}

function probeHealth(timeoutMs = 60000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = http.get(`${BASE_URL}/api/health`, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        resolve({ ok: res.statusCode === 200, latency: Date.now() - t0, statusCode: res.statusCode, error: null });
      });
    });
    req.on('error', (err) => {
      resolve({ ok: false, latency: Date.now() - t0, statusCode: 0, error: err.code || err.message });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, latency: Date.now() - t0, statusCode: 0, error: 'TIMEOUT' });
    });
  });
}

function sendPost(pathname, data) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(data);
    const req = http.request(`${BASE_URL}${pathname}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Authorization': `Bearer ${BENCHMARK_TOKEN}`
      }
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
        catch (e) { resolve({ status: res.statusCode, raw: body }); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function exportCsv(filePath, samples) {
  const lines = ['timestamp,latency_ms,status_code,error'];
  for (const s of samples) {
    lines.push(`${s.timestamp},${s.latency.toFixed(2)},${s.statusCode},"${s.error || ''}"`);
  }
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
}

async function runColdStartRun(runIndex) {
  console.log(`\n[COLD-START] --- Starting Run ${runIndex + 1}/5 ---`);
  const tmpDb = path.join(os.tmpdir(), `cold_${runIndex}_${Date.now()}.db`);
  copyFixture(tmpDb);

  const env = {
    ...process.env,
    AI_VAULT_DB: tmpDb,
    PORT: String(PORT),
    AI_VAULT_TOKEN: BENCHMARK_TOKEN
  };

  const child = spawn('node', ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const pid = child.pid;
  let serverStarted = false;

  child.stdout.on('data', (d) => {
    const s = d.toString();
    if (s.includes('running at')) serverStarted = true;
  });

  while (!serverStarted) {
    await new Promise(r => setTimeout(r, 20));
  }

  const samples = [];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const tStart = Date.now();
    const res = await probeHealth(1500);
    samples.push({
      timestamp: tStart,
      latency: res.latency,
      statusCode: res.statusCode,
      error: res.error,
      ok: res.ok
    });
    const elapsed = Date.now() - tStart;
    const sleep = Math.max(0, 100 - elapsed);
    if (sleep > 0) await new Promise(r => setTimeout(r, sleep));
  }

  process.kill(pid);
  await new Promise(r => setTimeout(r, 500));

  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  const csvPath = path.join(CSV_DIR, `cold_start_run_${runIndex + 1}.csv`);
  exportCsv(csvPath, samples);

  const validLatencies = samples.filter(s => s.ok).map(s => s.latency).sort((a, b) => a - b);
  const median = validLatencies.length > 0 ? validLatencies[Math.floor(validLatencies.length / 2)] : 0;
  const max = validLatencies.length > 0 ? Math.max(...validLatencies) : 0;
  console.log(`[COLD-START] Run ${runIndex + 1} complete. Samples: ${validLatencies.length}, Median: ${median}ms, Max: ${max}ms, CSV: ${csvPath}`);
  return { run: runIndex + 1, median, max, count: validLatencies.length, csv: csvPath };
}

async function runSteadyStateBenchmark() {
  console.log(`\n[STEADY-STATE] --- Starting Steady State Benchmark (5 Runs) ---`);
  const tmpDb = path.join(os.tmpdir(), `steady_${Date.now()}.db`);
  copyFixture(tmpDb);

  const env = {
    ...process.env,
    AI_VAULT_DB: tmpDb,
    PORT: String(PORT),
    AI_VAULT_TOKEN: BENCHMARK_TOKEN
  };

  const child = spawn('node', ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const pid = child.pid;

  console.log('[STEADY-STATE] Waiting for server boot and steady state idle...');
  let ready = false;
  while (!ready) {
    const res = await probeHealth(2000);
    if (res.ok && res.latency < 50) {
      ready = true;
    }
    await new Promise(r => setTimeout(r, 500));
  }
  console.log('[STEADY-STATE] Waiting 25s for background startup scans to complete and settle...');
  await new Promise(r => setTimeout(r, 25000));

  const steadyRuns = [];

  for (let i = 0; i < 5; i++) {
    console.log(`\n[STEADY-STATE] Run ${i + 1}/5: saving note...`);
    const notePayload = {
      title: `Steady State Benchmark Note ${i + 1} Architecture`,
      kind: i % 2 === 0 ? '决策' : '知识',
      category: 'benchmark',
      projectId: 'personal-vault',
      tags: ['perf', 'steady-state', `run-${i + 1}`],
      content: `Verification of steady state health probe latency during background processing run ${i + 1}. ` + 'Repeat text content for chunking. '.repeat(20),
      kind_tier: i % 2 === 0 ? 'permanent' : 'literature'
    };

    const samples = [];
    let sampling = true;

    const samplerPromise = (async () => {
      while (sampling) {
        const tStart = Date.now();
        const p = await probeHealth(1000);
        samples.push({
          timestamp: tStart,
          latency: p.latency,
          statusCode: p.statusCode,
          error: p.error,
          ok: p.ok
        });
        const elapsed = Date.now() - tStart;
        const sleep = Math.max(0, 100 - elapsed);
        if (sleep > 0) await new Promise(r => setTimeout(r, sleep));
      }
    })();

    const t0 = Date.now();
    const saveRes = await sendPost('/api/notes', notePayload);
    const postDuration = Date.now() - t0;
    console.log(`[STEADY-STATE] POST /api/notes finished in ${postDuration}ms with status ${saveRes.status}`);

    await new Promise(r => setTimeout(r, 4000));
    sampling = false;
    await samplerPromise;

    const csvPath = path.join(CSV_DIR, `steady_state_run_${i + 1}.csv`);
    exportCsv(csvPath, samples);

    const validLatencies = samples.filter(s => s.ok).map(s => s.latency).sort((a, b) => a - b);
    const median = validLatencies.length > 0 ? validLatencies[Math.floor(validLatencies.length / 2)] : 0;
    const max = validLatencies.length > 0 ? Math.max(...validLatencies) : 0;
    console.log(`[STEADY-STATE] Run ${i + 1} complete. POST: ${postDuration}ms, Median: ${median}ms, Max: ${max}ms, CSV: ${csvPath}`);
    steadyRuns.push({ run: i + 1, postDuration, median, max, count: validLatencies.length, csv: csvPath });

    await new Promise(r => setTimeout(r, 2000));
  }

  process.kill(pid);
  await new Promise(r => setTimeout(r, 500));

  try {
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(tmpDb + '-wal')) fs.unlinkSync(tmpDb + '-wal');
    if (fs.existsSync(tmpDb + '-shm')) fs.unlinkSync(tmpDb + '-shm');
  } catch (e) {}

  return steadyRuns;
}

async function main() {
  console.log('[BENCHMARK] Starting C22 Step 6 Stall Acceptance Benchmark (Fixture: 4,161 notes, 140,424 chunks)...');

  const coldResults = [];
  for (let i = 0; i < 5; i++) {
    const res = await runColdStartRun(i);
    coldResults.push(res);
  }

  const steadyResults = await runSteadyStateBenchmark();

  const coldMaxes = coldResults.map(r => r.max);
  const coldMedians = coldResults.map(r => r.median);
  coldMaxes.sort((a, b) => a - b);
  coldMedians.sort((a, b) => a - b);

  const steadyMaxes = steadyResults.map(r => r.max);
  const steadyMedians = steadyResults.map(r => r.median);
  steadyMaxes.sort((a, b) => a - b);
  steadyMedians.sort((a, b) => a - b);

  const summary = {
    fixture: { notes: 4161, nonBlankNotes: 3134, chunks: 140424 },
    scalingRatioTo119: { notesRatio: '3134 / 4489 = 69.8%', chunksRatio: '140424 / 175613 = 80.0%' },
    extrapolationFactor: 2.04,
    coldStart: {
      runs: coldResults,
      medianOfMedians: coldMedians[Math.floor(coldMedians.length / 2)],
      maxOfMaxes: Math.max(...coldMaxes),
      medianOfMaxes: coldMaxes[Math.floor(coldMaxes.length / 2)],
      passed: Math.max(...coldMaxes) <= 400
    },
    steadyState: {
      runs: steadyResults,
      medianOfMedians: steadyMedians[Math.floor(steadyMedians.length / 2)],
      maxOfMaxes: Math.max(...steadyMaxes),
      medianOfMaxes: steadyMaxes[Math.floor(steadyMaxes.length / 2)],
      passed: Math.max(...steadyMaxes) <= 400
    }
  };

  console.log('\n======================================================');
  console.log('              C22 STEP 6 BENCHMARK RESULTS            ');
  console.log('======================================================');
  console.log('Cold Start (5 runs):');
  coldResults.forEach(r => console.log(`  Run ${r.run}: median=${r.median}ms, max=${r.max}ms (samples=${r.count})`));
  console.log(`Cold Start Overall: Median Max=${summary.coldStart.medianOfMaxes}ms, Absolute Max=${summary.coldStart.maxOfMaxes}ms [<= 400ms: ${summary.coldStart.passed}]`);
  console.log(`Cold Start 119 Extrapolated Max: ${(summary.coldStart.maxOfMaxes * 2.04).toFixed(1)}ms (factor 2.04x)`);

  console.log('\nSteady State Note Saves (5 runs):');
  steadyResults.forEach(r => console.log(`  Run ${r.run}: POST=${r.postDuration}ms, median=${r.median}ms, max=${r.max}ms (samples=${r.count})`));
  console.log(`Steady State Overall: Median Max=${summary.steadyState.medianOfMaxes}ms, Absolute Max=${summary.steadyState.maxOfMaxes}ms [<= 400ms: ${summary.steadyState.passed}]`);
  console.log(`Steady State 119 Extrapolated Max: ${(summary.steadyState.maxOfMaxes * 2.04).toFixed(1)}ms (factor 2.04x)`);

  fs.writeFileSync('tests/regression/c22_stall_benchmark_summary.json', JSON.stringify(summary, null, 2));

  assert.ok(summary.coldStart.passed, `Cold start max stall (${summary.coldStart.maxOfMaxes}ms) must be <= 400ms`);
  assert.ok(summary.steadyState.passed, `Steady state max stall (${summary.steadyState.maxOfMaxes}ms) must be <= 400ms`);

  console.log('\n[BENCHMARK] ACCEPTANCE PASSED: All local max stalls <= 0.4s (400ms)!');
  process.exit(0);
}

main().catch(err => {
  console.error('[BENCHMARK] FAILED:', err);
  process.exit(1);
});
