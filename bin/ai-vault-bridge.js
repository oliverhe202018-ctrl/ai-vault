#!/usr/bin/env node
/**
 * AI Vault 本地常驻桥接代理 (Local Bridge Daemon / CLI)
 * 作用：增量扫描 Codex / Trae CN / Hermes Desktop / Antigravity 会话源，
 *       内置游标去重、低价值前置过滤、单实例锁、5MB 日志轮转与退避重试，
 *       结构化推送至 POST /api/sync/bridge/ingest（三层项目自动路由直入库）。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const { scanAllSources } = require('../lib/bridge-parsers');
const { isLowValueInput } = require('../routing-engine');

const USER_HOME = process.env.USERPROFILE || process.env.HOME || '';
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(USER_HOME, 'AppData', 'Local');
const DEFAULT_BRIDGE_HOME = process.platform === 'win32'
  ? path.join(LOCALAPPDATA, 'AIVault-bridge')
  : path.join(USER_HOME, '.ai-vault-bridge');

const DEFAULT_SOURCES = ['codex', 'trae', 'hermes', 'antigravity'];
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_MAX_BATCH_BYTES = 1.5 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_BATCH_DELAY_MS = 1200;
const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_LOG_MAX_FILES = 3;
const BACKOFF_SCHEDULE_MS = [30 * 1000, 60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

class RotatingLogger {
  constructor(logFile, { maxBytes = DEFAULT_LOG_MAX_BYTES, maxFiles = DEFAULT_LOG_MAX_FILES, silentConsole = false } = {}) {
    this.logFile = logFile || '';
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
    this.silentConsole = silentConsole;
    if (this.logFile) {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    }
  }

  rotateIfNeeded() {
    if (!this.logFile || !fs.existsSync(this.logFile)) return;
    try {
      const st = fs.statSync(this.logFile);
      if (st.size < this.maxBytes) return;
      for (let i = this.maxFiles; i >= 1; i--) {
        const src = i === 1 ? this.logFile : `${this.logFile}.${i - 1}`;
        const dst = `${this.logFile}.${i}`;
        if (fs.existsSync(src)) {
          try {
            if (fs.existsSync(dst)) fs.unlinkSync(dst);
            fs.renameSync(src, dst);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  write(level, msg) {
    const line = `[${new Date().toISOString()}] [${level}] ${String(msg || '')}`;
    if (!this.silentConsole) {
      if (level === 'ERROR') console.error(line);
      else if (level === 'WARN') console.warn(line);
      else console.log(line);
    }
    if (this.logFile) {
      try {
        this.rotateIfNeeded();
        fs.appendFileSync(this.logFile, line + '\n', 'utf8');
      } catch (_) {}
    }
  }

  info(msg) { this.write('INFO', msg); }
  warn(msg) { this.write('WARN', msg); }
  error(msg) { this.write('ERROR', msg); }
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--daemon') out.daemon = true;
    else if (a === '--once') out.daemon = false;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--force') out.force = true;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--target' && argv[i + 1]) out.targetServer = argv[++i];
    else if (a === '--token' && argv[i + 1]) out.bridgeToken = argv[++i];
    else if (a === '--token-file' && argv[i + 1]) out.tokenFile = argv[++i];
    else if (a === '--config' && argv[i + 1]) out.configFile = argv[++i];
    else if (a === '--state-file' && argv[i + 1]) out.stateFile = argv[++i];
    else if (a === '--lock-file' && argv[i + 1]) out.lockFile = argv[++i];
    else if (a === '--log-file' && argv[i + 1]) out.logFile = argv[++i];
    else if (a === '--batch-size' && argv[i + 1]) out.batchSize = Math.min(50, Math.max(1, parseInt(argv[++i], 10) || DEFAULT_BATCH_SIZE));
    else if (a === '--poll-interval-ms' && argv[i + 1]) out.pollIntervalMs = Math.max(5000, parseInt(argv[++i], 10) || DEFAULT_POLL_INTERVAL_MS);
    else if (a === '--batch-delay-ms' && argv[i + 1]) out.batchDelayMs = Math.max(0, parseInt(argv[++i], 10) || 0);
    else if (a === '--max-batches' && argv[i + 1]) out.maxBatches = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (a === '--sources' && argv[i + 1]) {
      out.sources = argv[++i].split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    }
  }
  return out;
}

function loadConfig(argv = process.argv.slice(2)) {
  const cli = parseCliArgs(argv);
  const bridgeHome = process.env.AI_VAULT_BRIDGE_HOME || DEFAULT_BRIDGE_HOME;
  const appDataConfig = path.join(bridgeHome, 'config.json');
  const cwdConfig = path.resolve(process.cwd(), 'bridge-config.json');
  const chosenConfig = cli.configFile || (fs.existsSync(appDataConfig) ? appDataConfig : (fs.existsSync(cwdConfig) ? cwdConfig : appDataConfig));

  let conf = {
    bridgeHome,
    configFile: chosenConfig,
    targetServer: 'http://localhost:3000',
    bridgeToken: '',
    tokenFile: path.join(bridgeHome, 'bridge.token'),
    stateFile: path.join(bridgeHome, 'state.json'),
    lockFile: path.join(bridgeHome, 'bridge.lock'),
    logFile: path.join(bridgeHome, 'logs', 'bridge-daemon.log'),
    batchSize: DEFAULT_BATCH_SIZE,
    maxBatchBytes: DEFAULT_MAX_BATCH_BYTES,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    batchDelayMs: DEFAULT_BATCH_DELAY_MS,
    timeoutMs: 120000,
    sources: [...DEFAULT_SOURCES],
    daemon: false,
    dryRun: false,
    force: false,
    quiet: false
  };

  if (chosenConfig && fs.existsSync(chosenConfig)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(chosenConfig, 'utf8'));
      conf = Object.assign(conf, parsed);
    } catch (e) {
      console.warn(`[bridge] failed reading config ${chosenConfig}: ${e.message}`);
    }
  }

  // CLI overrides
  for (const [k, v] of Object.entries(cli)) {
    if (v !== undefined) conf[k] = v;
  }

  if (!Array.isArray(conf.sources) || !conf.sources.length) {
    conf.sources = [...DEFAULT_SOURCES];
  }

  if (!conf.bridgeToken) {
    if (process.env.AI_VAULT_TOKEN) {
      conf.bridgeToken = process.env.AI_VAULT_TOKEN.trim();
    } else {
      const candidates = [
        conf.tokenFile,
        path.join(bridgeHome, 'bridge.token'),
        path.resolve(process.cwd(), '.vault-token'),
        path.join(USER_HOME, '.ai-vault', '.vault-token')
      ].filter(Boolean);
      for (const p of candidates) {
        if (fs.existsSync(p)) {
          try {
            const val = fs.readFileSync(p, 'utf8').trim();
            if (val) {
              conf.bridgeToken = val;
              break;
            }
          } catch (_) {}
        }
      }
    }
  }

  return conf;
}

function loadState(stateFile) {
  const empty = { version: 1, updatedAt: null, cursors: {}, lastRunStats: null };
  if (!stateFile || !fs.existsSync(stateFile)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return {
      ...empty,
      ...parsed,
      cursors: parsed && typeof parsed.cursors === 'object' && parsed.cursors ? parsed.cursors : {}
    };
  } catch (_) {
    return empty;
  }
}

function saveState(stateFile, state) {
  if (!stateFile) return;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  state.updatedAt = new Date().toISOString();
  const tmpFile = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, stateFile);
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e && e.code === 'EPERM';
  }
  // Double-check command line if possible so recycled PID doesn't falsely block
  try {
    if (process.platform === 'win32') {
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const cmdline = execFileSync(ps, ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', timeout: 5000 }).trim();
      if (cmdline && !/ai-vault-bridge|node/i.test(cmdline)) return false;
    } else if (process.platform === 'linux') {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmdline && !/ai-vault-bridge|node/i.test(cmdline)) return false;
    }
  } catch (_) {}
  return true;
}

function acquireLock(lockFile) {
  if (!lockFile) return true;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (fs.existsSync(lockFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (existing && existing.pid && existing.pid !== process.pid && isPidAlive(Number(existing.pid))) {
        return false;
      }
    } catch (_) {}
    try { fs.unlinkSync(lockFile); } catch (_) {}
  }
  try {
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx' });
    return true;
  } catch (_) {
    try {
      const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (existing && existing.pid && existing.pid !== process.pid && isPidAlive(Number(existing.pid))) {
        return false;
      }
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8');
      return true;
    } catch (_) {
      return false;
    }
  }
}

function releaseLock(lockFile) {
  if (!lockFile || !fs.existsSync(lockFile)) return;
  try {
    const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (!existing || Number(existing.pid) === process.pid) {
      fs.unlinkSync(lockFile);
    }
  } catch (_) {
    try { fs.unlinkSync(lockFile); } catch (_) {}
  }
}

function scanLocalSessions(selectedSources = DEFAULT_SOURCES, options = {}) {
  return scanAllSources(selectedSources, options).items;
}

function buildBatches(items, maxItems = DEFAULT_BATCH_SIZE, maxBytes = DEFAULT_MAX_BATCH_BYTES) {
  const batches = [];
  let curBatch = [];
  let curBytes = 0;
  for (const item of items) {
    const itemBytes = Buffer.byteLength(item.rawContent || item.content || '', 'utf8') + 512;
    if (curBatch.length > 0 && (curBatch.length >= maxItems || curBytes + itemBytes > maxBytes)) {
      batches.push(curBatch);
      curBatch = [];
      curBytes = 0;
    }
    curBatch.push(item);
    curBytes += itemBytes;
  }
  if (curBatch.length > 0) batches.push(curBatch);
  return batches;
}

function sendBatchRequest(urlStr, payloadBuffer, token, timeoutMs = 120000, isGzip = true) {
  const url = new URL(urlStr);
  const client = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payloadBuffer.length
    };
    if (isGzip) headers['Content-Encoding'] = 'gzip';
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
      headers['X-Vault-Token'] = token;
    }

    const req = client.request(url, {
      method: 'POST',
      headers,
      timeout: timeoutMs
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return resolve(parsed || { success: true });
        }
        const err = new Error((parsed && parsed.error) || `HTTP ${res.statusCode}: ${body.slice(0, 200)}`);
        err.statusCode = res.statusCode;
        err.retryAfterSec = parseInt(res.headers['retry-after'] || (parsed && parsed.retryAfter) || '0', 10) || 0;
        reject(err);
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request timeout (${Math.round(timeoutMs / 1000)}s)`));
    });
    req.write(payloadBuffer);
    req.end();
  });
}

async function sendBatchWithRetry(urlStr, payloadBuffer, token, timeoutMs, logger, maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await sendBatchRequest(urlStr, payloadBuffer, token, timeoutMs, true);
    } catch (err) {
      lastErr = err;
      if (err.statusCode === 401 || err.statusCode === 403) {
        throw err;
      }
      if (err.statusCode === 429 && attempt < maxRetries) {
        const waitMs = Math.max(5000, (err.retryAfterSec || 60) * 1000);
        if (logger) logger.warn(`Rate limited (429), waiting ${Math.round(waitMs / 1000)}s before retry ${attempt + 1}/${maxRetries}`);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      const isTransient = err.statusCode >= 500 || /socket hang up|ECONNRESET|ETIMEDOUT|timeout|EPIPE|ECONNREFUSED|EAI_AGAIN/i.test(err.message);
      if (attempt < maxRetries && isTransient) {
        const waitMs = Math.min(30000, attempt * 2500);
        if (logger) logger.warn(`Transient push error (${err.message}), retrying in ${Math.round(waitMs / 1000)}s (${attempt + 1}/${maxRetries})`);
        await new Promise(r => setTimeout(r, waitMs));
      } else {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function pushToBackend(config, items, { state = null, stateFile = null, logger = null } = {}) {
  const urlStr = config.targetServer.replace(/\/+$/, '') + '/api/sync/bridge/ingest';
  const maxItems = Math.min(50, Math.max(1, parseInt(config.batchSize, 10) || DEFAULT_BATCH_SIZE));
  const maxBytes = parseInt(config.maxBatchBytes, 10) || DEFAULT_MAX_BATCH_BYTES;
  const batches = buildBatches(items, maxItems, maxBytes);
  const limitedBatches = config.maxBatches ? batches.slice(0, config.maxBatches) : batches;

  const summary = {
    success: true,
    totalBatches: limitedBatches.length,
    pushed: 0,
    created: 0,
    updated: 0,
    skippedDedup: 0,
    skippedUnchanged: 0,
    skippedLowValue: 0,
    refinedCount: 0,
    byProject: {},
    byTier: { tier1: 0, tier2: 0, tier3: 0 },
    batches: []
  };

  for (let b = 0; b < limitedBatches.length; b++) {
    const batch = limitedBatches[b];
    const wireItems = batch.map(it => ({
      sourceTool: it.sourceTool,
      sourceSessionId: it.sourceSessionId,
      title: it.title,
      workspacePath: it.workspacePath || '',
      workspaceUris: it.workspaceUris || [],
      folderName: it.folderName || '',
      gitOriginUrl: it.gitOriginUrl || '',
      gitRepoRoot: it.gitRepoRoot || '',
      profileName: it.profileName || '',
      rawContent: it.rawContent,
      contentHash: it.contentHash,
      createdAt: it.createdAt || null,
      sessionUpdatedAt: it.sessionUpdatedAt || null,
      rawMessageCount: it.rawMessageCount || 0
    }));

    const rawJson = JSON.stringify({ items: wireItems });
    const rawBuf = Buffer.from(rawJson, 'utf8');
    const gzBuf = zlib.gzipSync(rawBuf);

    if (logger) {
      logger.info(`[${b + 1}/${limitedBatches.length}] pushing ${batch.length} items (${(rawBuf.length / 1024).toFixed(1)} KB -> ${(gzBuf.length / 1024).toFixed(1)} KB gzip)`);
    }

    const res = await sendBatchWithRetry(urlStr, gzBuf, config.bridgeToken, config.timeoutMs || 120000, logger, 3);
    summary.pushed += batch.length;
    summary.created += Number(res.created || 0);
    summary.updated += Number(res.updated || 0);
    summary.skippedDedup += Number(res.skippedDedup || 0);
    summary.skippedUnchanged += Number(res.skippedUnchanged || 0);
    summary.skippedLowValue += Number(res.skippedLowValue || 0);
    summary.refinedCount += Number(res.refinedCount || 0);
    if (res.byTier) {
      for (const k of ['tier1', 'tier2', 'tier3']) {
        summary.byTier[k] = (summary.byTier[k] || 0) + Number(res.byTier[k] || 0);
      }
    }
    if (res.byProject) {
      for (const [pid, cnt] of Object.entries(res.byProject)) {
        summary.byProject[pid] = (summary.byProject[pid] || 0) + Number(cnt || 0);
      }
    }
    summary.batches.push({ batchId: res.batchId || null, processed: res.processed || batch.length });

    // Persist cursor immediately after each successful batch
    if (state) {
      const resultMap = new Map();
      for (const r of (Array.isArray(res.results) ? res.results : [])) {
        resultMap.set(`${r.sourceTool}:${r.sourceSessionId}`, r);
      }
      const nowIso = new Date().toISOString();
      for (const it of batch) {
        const key = `${it.sourceTool}:${it.sourceSessionId}`;
        const r = resultMap.get(key);
        state.cursors[key] = {
          sourceTool: it.sourceTool,
          cursorVersion: it.cursorVersion || '',
          contentHash: it.contentHash || '',
          lastPushedAt: nowIso,
          lastStatus: r ? r.status : 'pushed',
          remoteNoteId: r && r.noteId ? r.noteId : (state.cursors[key]?.remoteNoteId || null),
          projectId: r && r.projectId ? r.projectId : (state.cursors[key]?.projectId || null)
        };
      }
      if (stateFile) saveState(stateFile, state);
    }

    if (b < limitedBatches.length - 1 && (config.batchDelayMs || 0) > 0) {
      await new Promise(r => setTimeout(r, config.batchDelayMs));
    }
  }

  return summary;
}

async function runCycle(config, { logger = null, parserOptions = {} } = {}) {
  const state = loadState(config.stateFile);
  const { items: scanned, bySource } = scanAllSources(config.sources, {
    ...parserOptions,
    onWarn: (msg) => logger && logger.warn(msg)
  });

  const pendingPush = [];
  const skippedCursor = {};
  const skippedLocalLowValue = {};
  const queuedBySource = {};
  const nowIso = new Date().toISOString();
  let cursorDirtied = false;

  for (const item of scanned) {
    const key = `${item.sourceTool}:${item.sourceSessionId}`;
    const prev = state.cursors[key];
    if (!config.force && prev && prev.cursorVersion === item.cursorVersion && prev.contentHash === item.contentHash) {
      skippedCursor[item.sourceTool] = (skippedCursor[item.sourceTool] || 0) + 1;
      continue;
    }

    const lv = isLowValueInput(item, { mode: 'session' });
    if (lv.lowValue) {
      skippedLocalLowValue[item.sourceTool] = (skippedLocalLowValue[item.sourceTool] || 0) + 1;
      if (!config.dryRun) {
        state.cursors[key] = {
          sourceTool: item.sourceTool,
          cursorVersion: item.cursorVersion || '',
          contentHash: item.contentHash || '',
          lastPushedAt: nowIso,
          lastStatus: `skipped_local:${lv.reason}`
        };
        cursorDirtied = true;
      }
      continue;
    }

    queuedBySource[item.sourceTool] = (queuedBySource[item.sourceTool] || 0) + 1;
    pendingPush.push(item);
  }

  // Newest sessions first so live work lands immediately even if batched
  pendingPush.sort((a, b) => String(b.sessionUpdatedAt || '').localeCompare(String(a.sessionUpdatedAt || '')));

  if (logger) {
    logger.info(`Scan complete: total=${scanned.length} bySource=${JSON.stringify(bySource)} queued=${pendingPush.length} skippedCursor=${JSON.stringify(skippedCursor)} skippedLowValue=${JSON.stringify(skippedLocalLowValue)}`);
  }

  if (config.dryRun) {
    return {
      dryRun: true,
      scannedTotal: scanned.length,
      bySource,
      queued: pendingPush.length,
      queuedBySource,
      skippedCursor,
      skippedLocalLowValue
    };
  }

  if (!pendingPush.length) {
    if (cursorDirtied && config.stateFile) saveState(config.stateFile, state);
    return {
      dryRun: false,
      scannedTotal: scanned.length,
      bySource,
      queued: 0,
      skippedCursor,
      skippedLocalLowValue,
      pushResult: null
    };
  }

  if (!config.bridgeToken) {
    throw new Error('Missing bridge token (set tokenFile in config.json or AI_VAULT_TOKEN)');
  }

  const pushResult = await pushToBackend(config, pendingPush, {
    state,
    stateFile: config.stateFile,
    logger
  });

  state.lastRunStats = {
    at: new Date().toISOString(),
    scannedTotal: scanned.length,
    bySource,
    queued: pendingPush.length,
    queuedBySource,
    skippedCursor,
    skippedLocalLowValue,
    created: pushResult.created,
    updated: pushResult.updated,
    skippedDedup: pushResult.skippedDedup,
    skippedUnchanged: pushResult.skippedUnchanged,
    skippedLowValue: pushResult.skippedLowValue,
    refinedCount: pushResult.refinedCount,
    byTier: pushResult.byTier
  };
  if (config.stateFile) saveState(config.stateFile, state);

  if (logger) {
    logger.info(`Cycle push complete: created=${pushResult.created} updated=${pushResult.updated} dedup=${pushResult.skippedDedup} unchanged=${pushResult.skippedUnchanged} serverLowValue=${pushResult.skippedLowValue} refined=${pushResult.refinedCount} byTier=${JSON.stringify(pushResult.byTier)}`);
  }

  return {
    dryRun: false,
    scannedTotal: scanned.length,
    bySource,
    queued: pendingPush.length,
    queuedBySource,
    skippedCursor,
    skippedLocalLowValue,
    pushResult
  };
}

async function main() {
  const config = loadConfig();
  const logger = new RotatingLogger(config.logFile, { silentConsole: Boolean(config.quiet) });

  if (!config.dryRun) {
    const locked = acquireLock(config.lockFile);
    if (!locked) {
      logger.warn(`Another bridge instance holds lock (${config.lockFile}); exiting cleanly.`);
      return;
    }
  }

  let stopping = false;
  let activeSleepTimer = null;
  const cleanup = () => {
    stopping = true;
    if (activeSleepTimer) {
      clearTimeout(activeSleepTimer);
      activeSleepTimer = null;
    }
    if (!config.dryRun) releaseLock(config.lockFile);
  };
  process.on('exit', () => { if (!config.dryRun) releaseLock(config.lockFile); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });

  logger.info(`AI Vault Local Bridge starting (mode=${config.daemon ? 'daemon' : (config.dryRun ? 'dry-run' : 'once')}, target=${config.targetServer}, sources=${config.sources.join(',')})`);

  if (!config.daemon) {
    try {
      const out = await runCycle(config, { logger });
      if (config.dryRun) {
        logger.info(`[Dry Run] queued=${out.queued}, queuedBySource=${JSON.stringify(out.queuedBySource)}`);
      }
    } catch (err) {
      logger.error(`Cycle failed: ${err.message}`);
      process.exitCode = 1;
    } finally {
      if (!config.dryRun) releaseLock(config.lockFile);
    }
    return;
  }

  // Daemon loop with exponential backoff & 401/403 circuit breaker
  let failureStreak = 0;
  let authHalted = false;

  while (!stopping) {
    let waitMs = config.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
    if (!authHalted) {
      try {
        await runCycle(config, { logger });
        failureStreak = 0;
      } catch (err) {
        if (err.statusCode === 401 || err.statusCode === 403) {
          authHalted = true;
          logger.error(`Auth rejected (${err.statusCode}): ${err.message}. Halting push retries until token is repaired.`);
          waitMs = 15 * 60 * 1000;
        } else {
          const idx = Math.min(failureStreak, BACKOFF_SCHEDULE_MS.length - 1);
          waitMs = BACKOFF_SCHEDULE_MS[idx];
          failureStreak++;
          logger.error(`Daemon cycle error (streak=${failureStreak}): ${err.message}. Backing off ${Math.round(waitMs / 1000)}s`);
        }
      }
    } else {
      // Periodically check if token file was updated on disk
      const reloaded = loadConfig();
      if (reloaded.bridgeToken && reloaded.bridgeToken !== config.bridgeToken) {
        config.bridgeToken = reloaded.bridgeToken;
        authHalted = false;
        failureStreak = 0;
        logger.info('Detected updated bridge token; resuming daemon sync.');
        waitMs = 1000;
      } else {
        waitMs = 15 * 60 * 1000;
      }
    }

    if (stopping) break;
    await new Promise(resolve => {
      activeSleepTimer = setTimeout(() => {
        activeSleepTimer = null;
        resolve();
      }, waitMs);
    });
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_BRIDGE_HOME,
  DEFAULT_SOURCES,
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_POLL_INTERVAL_MS,
  RotatingLogger,
  parseCliArgs,
  loadConfig,
  loadState,
  saveState,
  acquireLock,
  releaseLock,
  scanLocalSessions,
  buildBatches,
  pushToBackend,
  runCycle
};
