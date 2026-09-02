#!/usr/bin/env node
/**
 * AI Vault 本地桥接代理 CLI (Local Bridge Agent)
 * 作用：扫描本机 Codex CLI、Trae CN/SOLO、Hermes Desktop 会话目录，分批推送到本地或远程 VPS 收件箱
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const zlib = require("zlib");

const USER_HOME = process.env.USERPROFILE || process.env.HOME || "";
const APPDATA = process.env.APPDATA || path.join(USER_HOME, "AppData", "Roaming");
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(USER_HOME, "AppData", "Local");
const CONFIG_FILE = path.resolve(process.cwd(), "bridge-config.json");

const SOURCES = {
  codex: {
    label: "Codex CLI",
    sessionsDir: path.join(USER_HOME, ".codex", "sessions"),
    archiveDir: path.join(USER_HOME, ".codex", "archived_sessions")
  },
  trae: {
    label: "Trae CN / SOLO",
    sessionsDir: path.join(APPDATA, "TRAE SOLO CN", "sessions"),
    storageDir: path.join(APPDATA, "TRAE CN", "sessions")
  },
  hermes: {
    label: "Hermes Desktop",
    sessionsDir: path.join(LOCALAPPDATA, "Hermes", "sessions")
  }
};

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_MAX_BATCH_BYTES = 1.2 * 1024 * 1024;

function loadConfig() {
  let conf = {
    targetServer: "http://localhost:3000",
    bridgeToken: "",
    batchSize: DEFAULT_BATCH_SIZE,
    maxBatchBytes: DEFAULT_MAX_BATCH_BYTES,
    autoSync: true,
    sources: ["codex", "trae", "hermes"]
  };

  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
      conf = Object.assign(conf, parsed);
    } catch (e) {
      console.warn("[bridge-cli] 读取 bridge-config.json 失败，使用默认配置:", e.message);
    }
  }

  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--target" && args[i + 1]) conf.targetServer = args[++i];
    if (args[i] === "--token" && args[i + 1]) conf.bridgeToken = args[++i];
    if (args[i] === "--batch-size" && args[i + 1]) conf.batchSize = parseInt(args[++i], 10) || 10;
    if (args[i] === "--sources" && args[i + 1]) {
      conf.sources = args[++i].split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    }
    if (args[i] === "--dry-run") conf.dryRun = true;
    if (args[i] === "--no-auto-sync") conf.autoSync = false;
  }

  if (!conf.bridgeToken) {
    if (process.env.AI_VAULT_TOKEN) {
      conf.bridgeToken = process.env.AI_VAULT_TOKEN.trim();
    } else {
      const tokenCandidates = [
        path.resolve(process.cwd(), ".vault-token"),
        path.resolve(process.cwd(), "data", ".vault-token"),
        path.join(USER_HOME, ".ai-vault", ".vault-token")
      ];
      for (const p of tokenCandidates) {
        if (fs.existsSync(p)) {
          try {
            const val = fs.readFileSync(p, "utf8").trim();
            if (val) {
              conf.bridgeToken = val;
              break;
            }
          } catch {}
        }
      }
    }
  }

  return conf;
}

function scanLocalSessions(selectedSources = ["codex", "trae", "hermes"]) {
  const items = [];
  const scannedPaths = new Set();

  for (const srcKey of selectedSources) {
    const srcDef = SOURCES[srcKey];
    if (!srcDef) continue;

    const dirsToCheck = [srcDef.sessionsDir, srcDef.archiveDir, srcDef.storageDir].filter(Boolean);
    for (const dir of dirsToCheck) {
      if (!fs.existsSync(dir)) continue;

      try {
        const files = fs.readdirSync(dir);
        for (const file of files) {
          if (!/\.(json|txt|md|log)$/i.test(file)) continue;

          const fullPath = path.join(dir, file);
          if (scannedPaths.has(fullPath)) continue;

          try {
            const stat = fs.statSync(fullPath);
            if (!stat.isFile() || stat.size === 0) continue;

            const content = fs.readFileSync(fullPath, "utf8");
            if (!content || content.trim().length === 0) continue;

            items.push({
              source: srcKey,
              filename: file,
              content: content
            });
            scannedPaths.add(fullPath);
          } catch (readErr) {}
        }
      } catch (scanErr) {}
    }
  }
  return items;
}

function sendBatchRequest(urlStr, payloadBuffer, token, timeoutMs, isGzip = false) {
  const url = new URL(urlStr);
  const isHttps = url.protocol === "https:";
  const client = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": payloadBuffer.length
    };
    if (isGzip) {
      headers["Content-Encoding"] = "gzip";
    }
    if (token) {
      headers["Authorization"] = "Bearer " + token;
      headers["X-Vault-Bridge-Token"] = token;
    }

    const req = client.request(url, {
      method: "POST",
      headers: headers,
      timeout: timeoutMs || 120000
    }, (res) => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || ("HTTP " + res.statusCode + ": " + body.slice(0, 200))));
          }
        } catch {
          reject(new Error("HTTP " + res.statusCode + ": " + body.slice(0, 200)));
        }
      });
    });

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      const sec = Math.round((timeoutMs || 120000) / 1000);
      reject(new Error("请求超时 (" + sec + "s)"));
    });
    req.write(payloadBuffer);
    req.end();
  });
}

async function sendBatchWithRetry(urlStr, payload, token, timeoutMs, maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await sendBatchRequest(urlStr, payload, token, timeoutMs, true);
    } catch (err) {
      lastErr = err;
      const isTransient = /socket hang up|ECONNRESET|ETIMEDOUT|timeout|EPIPE|502|503|504/i.test(err.message);
      if (attempt < maxRetries && isTransient) {
        console.warn(`[bridge-cli] 批次推送遇到网络波动 (${err.message})，将在 2 秒后进行第 ${attempt + 1}/${maxRetries} 次重试...`);
        await new Promise(r => setTimeout(r, 2000));
      } else {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function pushToBackend(config, items) {
  const urlStr = config.targetServer.replace(/\/+$/, "") + "/api/sync/bridge/push";
  const maxItems = Math.max(1, parseInt(config.batchSize, 10) || DEFAULT_BATCH_SIZE);
  const maxBytes = parseInt(config.maxBatchBytes, 10) || DEFAULT_MAX_BATCH_BYTES;
  const batches = [];
  let curBatch = [];
  let curBytes = 0;
  for (const item of items) {
    const itemBytes = Buffer.byteLength(item.content || "", "utf8");
    if (curBatch.length > 0 && (curBatch.length >= maxItems || curBytes + itemBytes > maxBytes)) {
      batches.push(curBatch);
      curBatch = [];
      curBytes = 0;
    }
    curBatch.push(item);
    curBytes += itemBytes;
  }
  if (curBatch.length > 0) batches.push(curBatch);
  const totalBatches = batches.length;
  let totalWritten = 0;
  let syncQueued = false;
  if (totalBatches > 1) {
    console.log("[bridge-cli] 共 " + items.length + " 个本地会话，智能分批推送中 (共 " + totalBatches + " 批) -> " + urlStr);
  } else {
    console.log("[bridge-cli] 正在推送 " + items.length + " 个本地会话 -> " + urlStr);
  }
  for (let b = 0; b < totalBatches; b++) {
    const batch = batches[b];
    const isLastBatch = (b === totalBatches - 1);
    const shouldTriggerSync = isLastBatch && (config.autoSync !== false);

    const rawJson = JSON.stringify({
      items: batch,
      autoSync: shouldTriggerSync
    });
    const rawBuffer = Buffer.from(rawJson, "utf8");
    const gzipBuffer = zlib.gzipSync(rawBuffer);

    const rawMbStr = (rawBuffer.length / 1024 / 1024).toFixed(2);
    const gzKbStr = (gzipBuffer.length / 1024).toFixed(1);

    console.log("[bridge-cli] [" + (b + 1) + "/" + totalBatches + "] 正在推送 " + batch.length + " 个会话 (" + rawMbStr + " MB -> " + gzKbStr + " KB gzip)...");

    const res = await sendBatchWithRetry(urlStr, gzipBuffer, config.bridgeToken, config.timeout || 120000, 3);
    const written = res.written || 0;
    totalWritten += written;
    if (res.syncQueued) syncQueued = true;
    console.log("[bridge-cli] [" + (b + 1) + "/" + totalBatches + "] 推送成功: 已写入 " + written + " 个会话");
  }

  return {
    success: true,
    written: totalWritten,
    totalBatches: totalBatches,
    syncQueued: syncQueued
  };
}

async function main() {
  console.log("=== AI Vault 本地桥接代理 (Local Bridge Agent) ===");
  const config = loadConfig();
  console.log("目标服务器:", config.targetServer);
  console.log("扫描数据源:", config.sources.join(", "));
  console.log("批次大小 (Batch Size):", config.batchSize);

  const items = scanLocalSessions(config.sources);
  console.log("发现本地有效会话文件: " + items.length + " 个");

  if (!items.length) {
    console.log("未扫描到任何待同步的本地会话。");
    return;
  }

  if (config.dryRun) {
    console.log("[Dry Run] 模拟运行完成，未执行网络推送。");
    return;
  }

  try {
    const result = await pushToBackend(config, items);
    console.log("✅ 全部会话推送成功！共写入收件箱: " + result.written + " 条 (分 " + result.totalBatches + " 批)");
    if (result.syncQueued) {
      console.log("⚡ 服务端已自动安排后台异步提炼与记忆入库！");
    }
  } catch (err) {
    console.error("❌ 推送失败: " + err.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_BATCH_BYTES,
  loadConfig,
  scanLocalSessions,
  pushToBackend
};
