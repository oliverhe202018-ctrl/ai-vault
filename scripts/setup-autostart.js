#!/usr/bin/env node
/**
 * Install the persistent AI Vault watchdog in the current user's Startup folder.
 * The watchdog, rather than the launcher, owns health checks and server restarts.
 */
const fs = require('fs');
const path = require('path');

const vaultRoot = path.join(__dirname, '..');
const watchdogPath = path.join(__dirname, 'vault-watchdog.ps1');
const startupFolder = path.join(
  process.env.APPDATA || path.join(process.env.USERPROFILE, 'AppData', 'Roaming'),
  'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'
);
const vbsPath = path.join(startupFolder, 'AI-Vault-Server.vbs');

if (!fs.existsSync(watchdogPath)) {
  throw new Error(`Watchdog script not found: ${watchdogPath}`);
}
fs.mkdirSync(startupFolder, { recursive: true });

const escapedWatchdogPath = watchdogPath.replace(/\\/g, '\\\\');
const vbsContent = `Set WshShell = CreateObject("WScript.Shell")
watchdogPath = "${escapedWatchdogPath}"
command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & watchdogPath & """"
WshShell.Run command, 0, False
Set WshShell = Nothing
`;

fs.writeFileSync(vbsPath, vbsContent, 'utf8');

console.log('=== AI Vault Persistent Watchdog ===');
console.log(`[OK] Startup launcher: ${vbsPath}`);
console.log(`[OK] Watchdog: ${watchdogPath}`);
console.log(`[OK] Vault root: ${vaultRoot}`);
console.log('[OK] Poll interval: 15 seconds');
console.log('[OK] Missing server: restart automatically');
console.log('[OK] Startup without listener: 300-second grace period');
