#!/usr/bin/env node
/**
 * Antigravity MCP 配置安装脚本
 * 配置文件路径: %USERPROFILE%\.gemini\antigravity\mcp_config.json
 */

const fs = require('fs');
const path = require('path');

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const mcpConfigDir = path.join(HOME, '.gemini', 'antigravity');
const mcpConfigPath = path.join(mcpConfigDir, 'mcp_config.json');

const VAULT_TOKEN = process.env.AI_VAULT_TOKEN;
const VAULT_SERVER = 'http://127.0.0.1:3000';
const MCP_SCRIPT = 'd:/project/ai-vault/mcp-server.js';

if (!VAULT_TOKEN) {
  console.error('[Error] AI_VAULT_TOKEN must be provided through the environment.');
  process.exit(1);
}

console.log('=== Antigravity MCP Setup ===\n');

// 确保目录存在
if (!fs.existsSync(mcpConfigDir)) {
  fs.mkdirSync(mcpConfigDir, { recursive: true });
  console.log(`[OK] Directory created: ${mcpConfigDir}`);
}

// 读取或创建配置
let config = { mcpServers: {} };
if (fs.existsSync(mcpConfigPath)) {
  try {
    config = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
    if (!config.mcpServers) config.mcpServers = {};
  } catch {
    console.log('[Warn] Existing config is invalid, will be overwritten');
  }
}

// 添加 AI Vault 配置
if (config.mcpServers['ai-vault']) {
  console.log('[Skip] ai-vault MCP already configured');
} else {
  config.mcpServers['ai-vault'] = {
    command: 'node',
    args: [MCP_SCRIPT],
    env: {
      AI_VAULT_SERVER: VAULT_SERVER,
      AI_VAULT_TOKEN: VAULT_TOKEN
    }
  };
  fs.writeFileSync(mcpConfigPath, JSON.stringify(config, null, 2), 'utf8');
  console.log(`[OK] MCP config written: ${mcpConfigPath}`);
}

console.log('\n=== Summary ===');
console.log(`Config: ${mcpConfigPath}`);
console.log(`Server: ${VAULT_SERVER}`);
console.log('Token: configured (value hidden)');
console.log('\nRestart Antigravity to load the new MCP server.');
