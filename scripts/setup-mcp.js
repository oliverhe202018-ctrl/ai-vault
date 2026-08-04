#!/usr/bin/env node
/**
 * AI Vault MCP 配置自动安装脚本
 * 为 Codex、Hermes、Trae CN、Trae SOLO CN 添加 AI Vault MCP 服务器配置
 */

const fs = require('fs');
const path = require('path');

const VAULT_TOKEN = process.env.AI_VAULT_TOKEN;
const VAULT_SERVER = 'http://127.0.0.1:3000';
const MCP_SCRIPT = 'd:/project/ai-vault/mcp-server.js';

if (!VAULT_TOKEN) {
  console.error('[Error] AI_VAULT_TOKEN must be provided through the environment.');
  process.exit(1);
}

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

console.log('=== AI Vault MCP 配置安装 ===\n');

// 1. Codex 配置
console.log('[1/4] 配置 Codex CLI...');
const codexConfig = path.join(HOME, '.codex', 'config.toml');
if (fs.existsSync(codexConfig)) {
  const backup = `${codexConfig}.backup.${Date.now()}`;
  fs.copyFileSync(codexConfig, backup);
  console.log(`  备份已创建: ${backup}`);
  
  let content = fs.readFileSync(codexConfig, 'utf8');
  if (content.includes('[mcp_servers.ai_vault]')) {
    console.log('  [跳过] Codex 已包含 ai_vault 配置');
  } else {
    const snippet = `
[mcp_servers.ai_vault]
command = "node"
args = ["${MCP_SCRIPT}"]
startup_timeout_sec = 60

[mcp_servers.ai_vault.env]
AI_VAULT_SERVER = "${VAULT_SERVER}"
AI_VAULT_TOKEN = "${VAULT_TOKEN}"
`;
    content = content.replace(/(\[mcp_servers\]\s*\r?\n)/, `$1${snippet}\n`);
    fs.writeFileSync(codexConfig, content, 'utf8');
    console.log('  [完成] Codex 配置已添加');
  }
} else {
  console.log('  [跳过] 未找到 Codex 配置文件');
}
console.log('');

// 2. Hermes 配置
console.log('[2/4] 配置 Hermes Desktop...');
const hermesConfig = path.join(LOCALAPPDATA, 'hermes', 'config.yaml');
if (fs.existsSync(hermesConfig)) {
  const backup = `${hermesConfig}.backup.${Date.now()}`;
  fs.copyFileSync(hermesConfig, backup);
  console.log(`  备份已创建: ${backup}`);
  
  let content = fs.readFileSync(hermesConfig, 'utf8');
  if (content.includes('ai_vault:')) {
    console.log('  [跳过] Hermes 已包含 ai_vault 配置');
  } else {
    const snippet = `  ai_vault:
    command: node
    args:
      - ${MCP_SCRIPT}
    env:
      AI_VAULT_SERVER: ${VAULT_SERVER}
      AI_VAULT_TOKEN: ${VAULT_TOKEN}
`;
    content = content.replace(/(mcp_servers:\s*\r?\n)/, `$1${snippet}`);
    fs.writeFileSync(hermesConfig, content, 'utf8');
    console.log('  [完成] Hermes 配置已添加');
  }
} else {
  console.log('  [跳过] 未找到 Hermes 配置文件');
}
console.log('');

// 3. Trae CN 配置
console.log('[3/4] 配置 Trae CN...');
const traeCnConfig = path.join(APPDATA, 'Trae CN', 'User', 'settings.json');
if (fs.existsSync(traeCnConfig)) {
  const backup = `${traeCnConfig}.backup.${Date.now()}`;
  fs.copyFileSync(traeCnConfig, backup);
  console.log(`  备份已创建: ${backup}`);
  
  try {
    const settings = JSON.parse(fs.readFileSync(traeCnConfig, 'utf8'));
    if (!settings.mcp) settings.mcp = {};
    if (!settings.mcp.servers) settings.mcp.servers = {};
    
    if (settings.mcp.servers['ai-vault']) {
      console.log('  [跳过] Trae CN 已包含 ai-vault 配置');
    } else {
      settings.mcp.servers['ai-vault'] = {
        command: 'node',
        args: [MCP_SCRIPT],
        env: {
          AI_VAULT_SERVER: VAULT_SERVER,
          AI_VAULT_TOKEN: VAULT_TOKEN
        }
      };
      fs.writeFileSync(traeCnConfig, JSON.stringify(settings, null, 2), 'utf8');
      console.log('  [完成] Trae CN 配置已添加');
    }
  } catch (err) {
    console.log(`  [错误] Trae CN 配置失败: ${err.message}`);
  }
} else {
  console.log('  [跳过] 未找到 Trae CN 配置文件');
}
console.log('');

// 4. Trae SOLO CN 配置
console.log('[4/4] 配置 Trae SOLO CN...');
const traeSoloConfig = path.join(APPDATA, 'TRAE SOLO CN', 'User', 'settings.json');
if (fs.existsSync(traeSoloConfig)) {
  const backup = `${traeSoloConfig}.backup.${Date.now()}`;
  fs.copyFileSync(traeSoloConfig, backup);
  console.log(`  备份已创建: ${backup}`);
  
  try {
    const settings = JSON.parse(fs.readFileSync(traeSoloConfig, 'utf8'));
    if (!settings.mcp) settings.mcp = {};
    if (!settings.mcp.servers) settings.mcp.servers = {};
    
    if (settings.mcp.servers['ai-vault']) {
      console.log('  [跳过] Trae SOLO CN 已包含 ai-vault 配置');
    } else {
      settings.mcp.servers['ai-vault'] = {
        command: 'node',
        args: [MCP_SCRIPT],
        env: {
          AI_VAULT_SERVER: VAULT_SERVER,
          AI_VAULT_TOKEN: VAULT_TOKEN
        }
      };
      fs.writeFileSync(traeSoloConfig, JSON.stringify(settings, null, 2), 'utf8');
      console.log('  [完成] Trae SOLO CN 配置已添加');
    }
  } catch (err) {
    console.log(`  [错误] Trae SOLO CN 配置失败: ${err.message}`);
  }
} else {
  console.log('  [跳过] 未找到 Trae SOLO CN 配置文件');
}
console.log('');

console.log('=== 配置完成 ===');
console.log('');
console.log('后续步骤:');
console.log('1. 重启所有 AI 工具（Codex、Hermes、Trae CN、Trae SOLO CN）');
console.log('2. 确保 AI Vault 服务正在运行: node server.js');
console.log('3. 测试提示词示例:');
console.log('   - "先检索 AI Vault，看看有没有关于 X 的决策"');
console.log('   - "这个方案确定后，调用 save_memory 归档"');
console.log('');
console.log('Token: configured (value hidden)');
console.log(`服务地址: ${VAULT_SERVER}`);
