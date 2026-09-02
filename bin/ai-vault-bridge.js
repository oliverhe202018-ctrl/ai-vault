#!/usr/bin/env node
/**
 * AI Vault 本地桥接代理 CLI (Local Bridge Agent)
 * 作用：扫描本机 Codex CLI、Trae CN/SOLO、Hermes Desktop 会话目录，解析并推送到本地或远程 VPS 后端
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const CONFIG_FILE = path.resolve(process.cwd(), 'bridge-config.json');

function loadConfig() {
  let conf = {
    targetServer: 'http://localhost:3000',
    bridgeToken: '',
    autoSync: true,
    sources: ['codex', 'trae', 'hermes']
  };
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      conf = { ...conf, ...parsed };
    } catch (e) {
      console.warn('[bridge-cli] 读取 bridge-config.json 失败，使用默认配置:', e.message);
    }
  }
  // 命令行参数覆盖: --target https://... --token xxx
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--target' && args[i + 1]) conf.targetServer = args[++i];
    if (args[i] === '--token' && args[i + 1]) conf.bridgeToken = args[++i];
    if (args[i] === '--dry-run') conf.dryRun = true;
  }
  return conf;
}

const USER_HOME = process.env.USERPROFILE || process.env.HOME || '';
const APPDATA = process.env.APPDATA || path.join(USER_HOME, 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(USER_HOME, 'AppData', 'Local');

const SOURCES = {
  codex: {
    label: 'Codex CLI',
    sessionsDir: path.join(USER_HOME, '.codex', 'sessions'),
    archiveDir: path.join(USER_HOME, '.codex', 'archived_sessions')
  },
  trae: {
    label: 'Trae CN / SOLO',
    sessionsDir: path.join(APPDATA, 'TRAE SOLO CN', 'sessions'),
    storageDir: path.join(APPDATA, 'TRAE CN', 'sessions')
  },
  hermes: {
    label: 'Hermes Desktop',
    sessionsDir: path.join(LOCALAPPDATA, 'Hermes', 'sessions')
  }
};

function scanLocalSessions(selectedSources) {
  const items = [];
  for (const key of selectedSources) {
    const src = SOURCES[key];
    if (!src) continue;
    const checkDirs = [src.sessionsDir, src.archiveDir, src.storageDir].filter(Boolean);
    for (const d of checkDirs) {
      if (!fs.existsSync(d)) continue;
      try {
        const files = fs.readdirSync(d, { withFileTypes: true });
        for (const file of files) {
          if (!file.isFile()) continue;
          const fullPath = path.join(d, file.name);
          try {
            const content = fs.readFileSync(fullPath, 'utf8');
            if (content && content.length > 20) {
              items.push({
                source: key,
                filename: file.name,
                content
              });
            }
          } catch {}
        }
      } catch {}
    }
  }
  return items;
}

async function pushToBackend(config, items) {
  const urlStr = config.targetServer.replace(/\/+$/, '') + '/api/sync/bridge/push';
  console.log(`[bridge-cli] 正在推送 ${items.length} 个本地会话到: ${urlStr}`);

  const url = new URL(urlStr);
  const isHttps = url.protocol === 'https:';
  const client = isHttps ? https : http;

  const payload = JSON.stringify({
    items,
    autoSync: config.autoSync !== false
  });

  return new Promise((resolve, reject) => {
    const req = client.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Authorization': config.bridgeToken ? `Bearer ${config.bridgeToken}` : '',
        'X-Vault-Bridge-Token': config.bridgeToken || ''
      },
      timeout: 30000
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
          }
        } catch {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时 (30s)')); });
    req.write(payload);
    req.end();
  });
}

async function main() {
  console.log('=== AI Vault 本地桥接代理 (Local Bridge Agent) ===');
  const config = loadConfig();
  console.log('目标服务器:', config.targetServer);
  console.log('扫描数据源:', config.sources.join(', '));

  const items = scanLocalSessions(config.sources);
  console.log(`发现本地有效会话文件: ${items.length} 个`);

  if (!items.length) {
    console.log('未扫描到任何待同步的本地会话。');
    return;
  }

  if (config.dryRun) {
    console.log('[Dry Run] 模拟运行完成，未执行网络推送。');
    return;
  }

  try {
    const result = await pushToBackend(config, items);
    console.log(`✅ 推送成功！已安全写入收件箱: ${result.written} 条`);
    if (result.syncQueued) {
      console.log('⚡ 服务端已自动安排后台异步提炼与记忆入库！');
    }
  } catch (err) {
    console.error(`❌ 推送失败: ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { scanLocalSessions, pushToBackend };
