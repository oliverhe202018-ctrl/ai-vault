#!/usr/bin/env node
/**
 * scripts/vault-save.js - 薄壳转发器 (Shim)
 * 本文件仅作为本地转调全局加固 CLI 的薄壳，避免代码副本双向发散。
 * 核心实现由全局工具维护：C:\Users\a2515\.codex\tools\vault-save\vault-save.js
 */

const { spawnSync } = require("child_process");
const fs = require("fs");

const GLOBAL_CLI_PATH = "C:\\Users\\a2515\\.codex\\tools\\vault-save\\vault-save.js";

if (!fs.existsSync(GLOBAL_CLI_PATH)) {
  console.error("[ERROR] 全局 AI Vault 归档 CLI 不存在: " + GLOBAL_CLI_PATH);
  console.error("请确认已安装或配置全局 vault-save 工具。");
  process.exit(1);
}

const result = spawnSync(process.execPath, [GLOBAL_CLI_PATH, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: process.env
});

process.exit(result.status ?? (result.error ? 1 : 0));
