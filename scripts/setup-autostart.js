#!/usr/bin/env node
/**
 * AI Vault 开机自启动配置脚本
 * 使用 Windows 启动文件夹（无需管理员权限）
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const scriptPath = path.join(__dirname, '..', 'server.js');
const workingDir = path.join(__dirname, '..');
const nodePath = process.execPath;

// 启动文件夹路径
const startupFolder = path.join(
  process.env.APPDATA || path.join(process.env.USERPROFILE, 'AppData', 'Roaming'),
  'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'
);

console.log('=== AI Vault Auto-Start Setup ===\n');

// 创建 VBS 启动脚本（隐藏窗口运行）
const vbsPath = path.join(startupFolder, 'AI-Vault-Server.vbs');
const vbsContent = `Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "${workingDir.replace(/\//g, '\\')}"
WshShell.Run """${nodePath}"" ""${scriptPath}""", 0, False
Set WshShell = Nothing
`;

fs.writeFileSync(vbsPath, vbsContent, 'utf8');
console.log(`[OK] VBS launcher created: ${vbsPath}`);

// 验证
if (fs.existsSync(vbsPath)) {
  console.log('[OK] Auto-start configured successfully\n');
  console.log('=== Summary ===');
  console.log(`Startup script: ${vbsPath}`);
  console.log(`Node: ${nodePath}`);
  console.log(`Server: ${scriptPath}`);
  console.log(`Working dir: ${workingDir}`);
  console.log('');
  console.log('The service will start automatically when you log in.');
  console.log('To disable: delete the VBS file from the Startup folder.');
  console.log('');
  console.log('Service URL: http://127.0.0.1:3000');
  console.log('API token: managed separately through client environment configuration.');
} else {
  console.error('[Error] Failed to create VBS file');
  process.exit(1);
}
