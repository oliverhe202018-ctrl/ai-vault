#!/usr/bin/env node
/**
 * AI Vault MCP 配置自动安装脚本（跨平台）
 *
 * node 解析委托 scripts/watchdog-core.js resolve-node（--probe-module better-sqlite3）：
 * 候选顺序沿用任务B（--explicit-node > AI_VAULT_NODE > 内置路径 > PATH > 当前解释器），
 * 且必须通过"better-sqlite3 可实例化"探针（原生绑定在 new Database() 时才加载，
 * 仅看版本号会放过 ABI 错配的解释器）。解析结果以绝对路径写入各工具配置，不依赖 PATH。
 *
 * 覆盖目标（不存在则跳过）：Codex CLI / Hermes Desktop / Trae CN / TRAE SOLO CN / 项目根 .mcp.json
 * upsert 语义：已有 ai-vault 配置时更新 node 路径（JSON 类目标全量更新 command/args/env）。
 *
 * 用法：
 *   AI_VAULT_TOKEN=<write scope token> node scripts/setup-mcp.js
 *   可选：AI_VAULT_SERVER 覆盖服务地址（默认 http://127.0.0.1:3000）
 *   可选：--node <path> 显式指定解释器（严格模式，探针失败即整体失败）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const VAULT_ROOT = path.resolve(__dirname, '..');
const MCP_SCRIPT = path.join(VAULT_ROOT, 'mcp-server.js');
const CORE = path.join(__dirname, 'watchdog-core.js');
const VAULT_TOKEN = process.env.AI_VAULT_TOKEN;
const VAULT_SERVER = (process.env.AI_VAULT_SERVER || 'http://127.0.0.1:3000').replace(/\/$/, '');

if (!VAULT_TOKEN) {
  console.error('[错误] 必须通过环境变量提供 AI_VAULT_TOKEN');
  process.exit(1);
}

const explicitNodeIdx = process.argv.indexOf('--node');
const explicitNode = explicitNodeIdx > -1 ? process.argv[explicitNodeIdx + 1] : '';

// ── node 解析（权威逻辑在 core，此处仅调用并展示结果） ──
function resolveNode() {
  const args = [CORE, 'resolve-node', '--vault-root', VAULT_ROOT, '--probe-module', 'better-sqlite3'];
  if (explicitNode) args.push('--explicit-node', explicitNode);
  let out = '';
  try {
    out = execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 120000 });
  } catch (e) {
    // 解析失败时退出码 1，但 stdout 仍带 JSON（含 attempts 明细）
    out = (e.stdout && e.stdout.toString()) || '';
  }
  let r;
  try { r = JSON.parse(out.trim()); } catch { r = { ok: false, reason: 'resolve_output_unparseable', raw: out.slice(0, 200) }; }
  if (!r.ok) {
    console.error('[错误] 未找到可用 node 解释器（要求 ≥18 且 better-sqlite3 可加载）：');
    for (const t of r.attempts || []) console.error(`  ${t.ok ? 'PASS' : 'FAIL'} [${t.source}] ${t.node}`);
    if (!r.attempts) console.error('  ' + JSON.stringify(r));
    process.exit(1);
  }
  return r;
}

const resolved = resolveNode();
const NODE = resolved.node;
console.log('=== AI Vault MCP 配置安装 ===');
console.log(`node: ${NODE} (来源: ${resolved.source}, better-sqlite3 探针通过)`);
console.log(`服务地址: ${VAULT_SERVER}\n`);

const HOME = os.homedir();
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const XDG_CONFIG = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');
const appSupport = isWin ? APPDATA : isMac ? path.join(HOME, 'Library', 'Application Support') : XDG_CONFIG;
const hermesBase = isWin ? LOCALAPPDATA : isMac ? path.join(HOME, 'Library', 'Application Support') : XDG_CONFIG;

function backup(file) {
  const bak = `${file}.backup.${Date.now()}`;
  fs.copyFileSync(file, bak);
  console.log(`  备份: ${bak}`);
}

// TOML/YAML 片段级 upsert：在既有配置块内按行替换 command/args/token 三个功能性字段
// （陈旧 node 路径与被吊销 token 都是真实故障源），其余用户自定义字段保持现状。
function replaceInTomlSection(content, sectionHeaderRe, replacements) {
  const m = content.match(sectionHeaderRe);
  if (!m) return content;
  const start = m.index;
  const rest = content.slice(start);
  const nextSection = rest.slice(m[0].length).search(/^\[[^\]]/m);
  const end = nextSection === -1 ? content.length : start + m[0].length + nextSection;
  let section = content.slice(start, end);
  for (const [re, line] of replacements) section = section.replace(re, line);
  return content.slice(0, start) + section + content.slice(end);
}

function replaceInYamlBlock(content, blockHeaderRe, nextBlockRe, replacements) {
  const m = content.match(blockHeaderRe);
  if (!m) return content;
  const start = m.index;
  const rest = content.slice(start);
  const nextBlock = rest.slice(m[0].length).search(nextBlockRe);
  const end = nextBlock === -1 ? content.length : start + m[0].length + nextBlock;
  let block = content.slice(start, end);
  for (const [re, line] of replacements) block = block.replace(re, line);
  return content.slice(0, start) + block + content.slice(end);
}

// ── 1. Codex CLI（TOML） ──
console.log('[1/5] Codex CLI...');
const codexConfig = path.join(HOME, '.codex', 'config.toml');
if (fs.existsSync(codexConfig)) {
  backup(codexConfig);
  let content = fs.readFileSync(codexConfig, 'utf8');
  if (content.includes('[mcp_servers.ai_vault]')) {
    const tomlNode = NODE.replace(/\\/g, '\\\\');
    const tomlScript = MCP_SCRIPT.replace(/\\/g, '\\\\');
    let updated = replaceInTomlSection(content, /^\[mcp_servers\.ai_vault\]\s*$/m, [
      [/^command = ".*"$/m, `command = "${tomlNode}"`],
      [/^args = \[.*\]$/m, `args = ["${tomlScript}"]`]
    ]);
    updated = replaceInTomlSection(updated, /^\[mcp_servers\.ai_vault\.env\]\s*$/m, [
      [/^AI_VAULT_TOKEN = ".*"$/m, `AI_VAULT_TOKEN = "${VAULT_TOKEN}"`],
      [/^AI_VAULT_SERVER = ".*"$/m, `AI_VAULT_SERVER = "${VAULT_SERVER}"`]
    ]);
    if (updated !== content) {
      fs.writeFileSync(codexConfig, updated, 'utf8');
      console.log('  [更新] node 路径与 token 已刷新');
    } else {
      console.log('  [跳过] 已存在且无需更新');
    }
  } else {
    const snippet = `
[mcp_servers.ai_vault]
command = "${NODE.replace(/\\/g, '\\\\')}"
args = ["${MCP_SCRIPT.replace(/\\/g, '\\\\')}"]
startup_timeout_sec = 60

[mcp_servers.ai_vault.env]
AI_VAULT_SERVER = "${VAULT_SERVER}"
AI_VAULT_TOKEN = "${VAULT_TOKEN}"
`;
    content = content.replace(/(\[mcp_servers\]\s*\r?\n)/, `$1${snippet}\n`);
    if (!content.includes('[mcp_servers.ai_vault]')) content += snippet;
    fs.writeFileSync(codexConfig, content, 'utf8');
    console.log('  [完成] 配置已添加');
  }
} else {
  console.log('  [跳过] 未找到配置文件');
}

// ── 2. Hermes Desktop（YAML） ──
console.log('[2/5] Hermes Desktop...');
const hermesConfig = path.join(hermesBase, 'hermes', 'config.yaml');
if (fs.existsSync(hermesConfig)) {
  backup(hermesConfig);
  let content = fs.readFileSync(hermesConfig, 'utf8');
  if (/^\s{2}ai_vault:/m.test(content)) {
    // 注意：缩进捕获必须用 [ \t] 而非 \s——JS /m 模式下 ^ 在 \r 后也匹配，\s+ 会吞掉换行符
    const updated = replaceInYamlBlock(content, /^[ \t]{2}ai_vault:[ \t]*$/m, /^[ \t]{2}\S/m, [
      [/^([ \t]+)command:.*$/m, `$1command: ${NODE}`],
      [/^([ \t]+)args:[ \t]*(\r?\n)(?:[ \t]*\r?\n)*[ \t]+- .*$/m, `$1args:$2$1  - ${MCP_SCRIPT}`],
      [/^([ \t]+)AI_VAULT_TOKEN:.*$/m, `$1AI_VAULT_TOKEN: ${VAULT_TOKEN}`],
      [/^([ \t]+)AI_VAULT_SERVER:.*$/m, `$1AI_VAULT_SERVER: ${VAULT_SERVER}`]
    ]);
    if (updated !== content) {
      fs.writeFileSync(hermesConfig, updated, 'utf8');
      console.log('  [更新] node 路径与 token 已刷新');
    } else {
      console.log('  [跳过] 已存在且无需更新');
    }
  } else {
    const snippet = `  ai_vault:
    command: ${NODE}
    args:
      - ${MCP_SCRIPT}
    env:
      AI_VAULT_SERVER: ${VAULT_SERVER}
      AI_VAULT_TOKEN: ${VAULT_TOKEN}
`;
    content = content.replace(/(mcp_servers:\s*\r?\n)/, `$1${snippet}`);
    if (!/^\s{2}ai_vault:/m.test(content)) content += `\nmcp_servers:\n${snippet}`;
    fs.writeFileSync(hermesConfig, content, 'utf8');
    console.log('  [完成] 配置已添加');
  }
} else {
  console.log('  [跳过] 未找到配置文件');
}

// ── 3/4/5. JSON 类目标（Trae CN / TRAE SOLO CN / 项目 .mcp.json）：结构化全量 upsert ──
function upsertJsonServer(file, label, serverKey, extraFields = {}) {
  if (!fs.existsSync(file)) { console.log(`  [跳过] 未找到 ${label} 配置文件`); return; }
  backup(file);
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    const container = serverKey === '__mcp_json__'
      ? (settings.mcpServers = settings.mcpServers || {})
      : ((settings.mcp = settings.mcp || {}).servers = settings.mcp.servers || {});
    const existed = Boolean(container['ai-vault']);
    container['ai-vault'] = {
      command: NODE,
      args: [MCP_SCRIPT],
      ...extraFields,
      env: { AI_VAULT_SERVER: VAULT_SERVER, AI_VAULT_TOKEN: VAULT_TOKEN }
    };
    fs.writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8');
    console.log(`  [${existed ? '更新' : '完成'}] ${label} 配置已${existed ? '刷新' : '添加'}`);
  } catch (err) {
    console.log(`  [错误] ${label} 配置失败: ${err.message}`);
  }
}

console.log('[3/5] Trae CN...');
upsertJsonServer(path.join(appSupport, 'Trae CN', 'User', 'settings.json'), 'Trae CN');

console.log('[4/5] TRAE SOLO CN...');
upsertJsonServer(path.join(appSupport, 'TRAE SOLO CN', 'User', 'settings.json'), 'TRAE SOLO CN');

console.log('[5/5] 项目 .mcp.json...');
const projectMcp = path.join(VAULT_ROOT, '.mcp.json');
if (!fs.existsSync(projectMcp)) fs.writeFileSync(projectMcp, '{"mcpServers":{}}', 'utf8');
upsertJsonServer(projectMcp, '.mcp.json', '__mcp_json__', { cwd: VAULT_ROOT });

console.log('\n=== 配置完成 ===');
console.log('后续步骤:');
console.log('1. 重启各 AI 工具使新配置生效（node 路径已钉为探针通过的绝对路径）');
console.log('2. 确保 AI Vault 服务正在运行（watchdog 或 npm start）');
console.log('Token: configured (value hidden)');
