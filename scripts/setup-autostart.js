#!/usr/bin/env node
/**
 * AI Vault 开机自启动配置脚本
 * 使用 Windows 启动文件夹（无需管理员权限）
 * 生成带幂等检查、PID 追踪、启动日志的 VBS 脚本
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const scriptPath = path.join(__dirname, '..', 'server.js');
const workingDir = path.join(__dirname, '..');
const nodePath = process.execPath;
const logFile = path.join(workingDir, 'logs', 'server-boot.log');
const pidFile = path.join(workingDir, 'server.pid');

// 启动文件夹路径
const startupFolder = path.join(
  process.env.APPDATA || path.join(process.env.USERPROFILE, 'AppData', 'Roaming'),
  'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'
);

console.log('=== AI Vault Auto-Start Setup ===\n');

// 确保 Node 路径是标准安装路径（非 Hermes 内嵌 node）
const standardNodePath = 'C:\\Program Files\\nodejs\\node.exe';
const effectiveNodePath = fs.existsSync(standardNodePath) ? standardNodePath : nodePath;

// 创建 VBS 启动脚本（带幂等检查、PID 追踪、日志）
const vbsPath = path.join(startupFolder, 'AI-Vault-Server.vbs');
const vbsContent = `Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' Paths
nodePath = "${effectiveNodePath.replace(/\\/g, '\\\\')}"
serverPath = "${scriptPath.replace(/\\/g, '\\\\')}"
logFile = "${logFile.replace(/\\/g, '\\\\')}"
pidFile = "${pidFile.replace(/\\/g, '\\\\')}"

' Function to check if process is running
Function IsProcessRunning(pid)
    On Error Resume Next
    Set objWMIService = GetObject("winmgmts:\\\\.\\root\\cimv2")
    Set objProcess = objWMIService.ExecQuery("SELECT * FROM Win32_Process WHERE ProcessId=" & pid)
    If objProcess.Count > 0 Then
        IsProcessRunning = True
    Else
        IsProcessRunning = False
    End If
    On Error GoTo 0
End Function

' Check if already running via PID file
running = False
If fso.FileExists(pidFile) Then
    Set f = fso.OpenTextFile(pidFile, 1)
    pid = f.ReadLine
    f.Close
    If IsNumeric(pid) And CInt(pid) > 0 Then
        If IsProcessRunning(pid) Then
            running = True
        End If
    End If
End If

' Check port 3000 via netstat (alternative detection)
If Not running Then
    Set objExec = WshShell.Exec("netstat -ano")
    netstat = objExec.StdOut.ReadAll
    lines = Split(netstat, vbCrLf)
    For Each line In lines
        If (InStr(line, "127.0.0.1:3000") > 0 Or InStr(line, "[::1]:3000") > 0) And InStr(line, "LISTENING") > 0 Then
            parts = Split(Trim(line), " ")
            If UBound(parts) >= 5 And IsNumeric(parts(UBound(parts))) Then
                pid = parts(UBound(parts))
                If IsProcessRunning(pid) Then
                    running = True
                    Exit For
                End If
            End If
        End If
    Next
End If

' If already running, exit gracefully
If running Then
    WScript.Quit(0)
End If

' Ensure log directory exists
logDir = fso.GetParentFolderName(logFile)
If Not fso.FolderExists(logDir) Then
    fso.CreateFolder(logDir)
End If

' Set environment
WshShell.Environment("Process")("PORT") = "3000"
WshShell.Environment("Process")("NODE_ENV") = "production"

' Launch server windowless
WshShell.Run """" & nodePath & """ """ & serverPath & """", 0, False

' Wait for server to start (up to 30 seconds)
started = False
For i = 1 To 30
    WScript.Sleep 1000
    Set objExec = WshShell.Exec("netstat -ano")
    netstat = objExec.StdOut.ReadAll
    If InStr(netstat, "127.0.0.1:3000") > 0 Or InStr(netstat, "[::1]:3000") > 0 Then
        ' Get PID from netstat
        lines = Split(netstat, vbCrLf)
        For Each line In lines
            If (InStr(line, "127.0.0.1:3000") > 0 Or InStr(line, "[::1]:3000") > 0) And InStr(line, "LISTENING") > 0 Then
                parts = Split(Trim(line), " ")
                If UBound(parts) >= 5 And IsNumeric(parts(UBound(parts))) Then
                    newPid = parts(UBound(parts))
                    ' Write PID file
                    Set pidStream = fso.OpenTextFile(pidFile, 2, True)
                    pidStream.Write newPid
                    pidStream.Close
                    
                    ' Log success
                    Set logStream = fso.OpenTextFile(logFile, 8, True)
                    logStream.WriteLine "[" & Now() & "] Server started (PID=" & newPid & ")"
                    logStream.Close
                    
                    started = True
                    Exit For
                End If
            End If
        Next
        If started Then Exit For
    End If
Next

If Not started Then
    Set errStream = fso.OpenTextFile(logFile, 8, True)
    errStream.WriteLine "[" & Now() & "] FAILED: Server did not start within 30 seconds"
    errStream.Close
End If

Set WshShell = Nothing
Set fso = Nothing
`;

fs.writeFileSync(vbsPath, vbsContent, 'utf8');
console.log(`[OK] VBS launcher created: ${vbsPath}`);

// 验证
if (fs.existsSync(vbsPath)) {
  console.log('[OK] Auto-start configured successfully\n');
  console.log('=== Summary ===');
  console.log(`Startup script: ${vbsPath}`);
  console.log(`Node: ${effectiveNodePath}`);
  console.log(`Server: ${scriptPath}`);
  console.log(`Working dir: ${workingDir}`);
  console.log(`Log file: ${logFile}`);
  console.log(`PID file: ${pidFile}`);
  console.log('');
  console.log('Features:');
  console.log('  - Idempotent: skips if server already running (PID + port check)');
  console.log('  - PID tracking: writes server.pid on successful start');
  console.log('  - Boot logging: logs to server-boot.log');
  console.log('  - Timeout: waits up to 30s for server to bind port 3000');
  console.log('');
  console.log('To disable: delete the VBS file from the Startup folder.');
  console.log('Service URL: http://127.0.0.1:3000');
} else {
  console.error('[Error] Failed to create VBS file');
  process.exit(1);
}
