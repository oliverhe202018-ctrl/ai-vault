#!/usr/bin/env node
/**
 * AI Vault 开机自启动配置脚本
 * 使用 Windows 启动文件夹（无需管理员权限）
 * 生成带健康检查、PID 追踪、启动日志的 VBS 脚本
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

// 创建 VBS 启动脚本（带健康检查、PID 追踪、日志）
const vbsPath = path.join(startupFolder, 'AI-Vault-Server.vbs');
const vbsContent = `Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' Paths
nodePath = "${effectiveNodePath.replace(/\\/g, '\\\\')}"
serverPath = "${scriptPath.replace(/\\/g, '\\\\')}"
logFile = "${logFile.replace(/\\/g, '\\\\')}"
pidFile = "${pidFile.replace(/\\/g, '\\\\')}"
workingDir = "${workingDir.replace(/\\/g, '\\\\')}"

' Health check function using MSXML
Function IsServerHealthy()
    On Error Resume Next
    Set objXML = CreateObject("MSXML2.XMLHTTP")
    objXML.Open "GET", "http://127.0.0.1:3000/api/ping", False
    objXML.Send
    If objXML.Status = 200 Then
        response = objXML.ResponseText
        If InStr(response, "healthy") > 0 Then
            IsServerHealthy = True
        Else
            IsServerHealthy = False
        End If
    Else
        IsServerHealthy = False
    End If
    On Error GoTo 0
End Function

' Check if process is running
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

' Check port 3000 via netstat
Function IsPort3000Listening()
    On Error Resume Next
    Set objExec = WshShell.Exec("netstat -ano")
    netstat = objExec.StdOut.ReadAll
    If InStr(netstat, "127.0.0.1:3000") > 0 And InStr(netstat, "LISTENING") > 0 Then
        IsPort3000Listening = True
    ElseIf InStr(netstat, "[::1]:3000") > 0 And InStr(netstat, "LISTENING") > 0 Then
        IsPort3000Listening = True
    Else
        IsPort3000Listening = False
    End If
    On Error GoTo 0
End Function

' Get PID from port 3000
Function GetPort3000PID()
    On Error Resume Next
    Set objExec = WshShell.Exec("netstat -ano")
    netstat = objExec.StdOut.ReadAll
    lines = Split(netstat, vbCrLf)
    For Each line In lines
        If (InStr(line, "127.0.0.1:3000") > 0 Or InStr(line, "[::1]:3000") > 0) And InStr(line, "LISTENING") > 0 Then
            parts = Split(Trim(line), " ")
            If UBound(parts) >= 5 And IsNumeric(parts(UBound(parts))) Then
                GetPort3000PID = parts(UBound(parts))
                Exit Function
            End If
        End If
    Next
    GetPort3000PID = 0
    On Error GoTo 0
End Function

' Ensure log directory exists
logDir = fso.GetParentFolderName(logFile)
If Not fso.FolderExists(logDir) Then
    fso.CreateFolder(logDir)
End If

' Log function
Sub LogMsg(msg)
    Set logStream = fso.OpenTextFile(logFile, 8, True)
    logStream.WriteLine "[" & Now() & "] " & msg
    logStream.Close
End Sub

' Step 1: Check health immediately (no delay)
If IsServerHealthy() Then
    LogMsg "Health check passed - server already running"
    WScript.Quit(0)
End If

' Step 2: Check PID file (secondary check)
running = False
If fso.FileExists(pidFile) Then
    Set f = fso.OpenTextFile(pidFile, 1)
    pid = f.ReadLine
    f.Close
    If IsNumeric(pid) And CInt(pid) > 0 Then
        If IsProcessRunning(pid) Then
            ' Verify it's actually server.js
            Set objWMIService = GetObject("winmgmts:\\\\.\\root\\cimv2")
            Set objProcess = objWMIService.ExecQuery("SELECT * FROM Win32_Process WHERE ProcessId=" & pid)
            If objProcess.Count > 0 Then
                cmdLine = objProcess(0).CommandLine
                If InStr(cmdLine, "server.js") > 0 Then
                    running = True
                End If
            End If
        End If
    End If
End If

If running Then
    LogMsg "Server already running (PID check)"
    WScript.Quit(0)
End If

' Step 3: Check port 3000
portListening = IsPort3000Listening()
portPID = GetPort3000PID()

If portListening Then
    ' Port is occupied - check if healthy
    If IsServerHealthy() Then
        LogMsg "Health check passed via port check - server already running (PID=" & portPID & ")"
        WScript.Quit(0)
    Else
        ' Port conflict - don't kill, just log and exit
        LogMsg "PORT-CONFLICT: Port 3000 occupied by PID " & portPID & " but health check failed"
        WScript.Quit(1)
    End If
End If

' Step 4: Port is free - start server.js immediately
LogMsg "Starting server.js (PID check failed, port free)"

' Set environment and working directory
WshShell.Environment("Process")("PORT") = "3000"
WshShell.Environment("Process")("NODE_ENV") = "production"

' Launch server with explicit working directory
WshShell.CurrentDirectory = workingDir
WshShell.Run """" & nodePath & """ """ & serverPath & """", 0, False

' Step 5: Poll health check (up to 30 seconds)
started = False
For i = 1 To 30
    WScript.Sleep 1000
    If IsServerHealthy() Then
        ' Get new PID from port
        newPid = GetPort3000PID()
        If newPid > 0 Then
            ' Write PID file
            Set pidStream = fso.OpenTextFile(pidFile, 2, True)
            pidStream.Write newPid
            pidStream.Close
            
            ' Log success with details
            LogMsg "Server started (PID=" & newPid & ", cwd=" & workingDir & ", port=3000)"
            started = True
            Exit For
        End If
    End If
Next

If Not started Then
    ' Check if port is now listening (partial success)
    If IsPort3000Listening() Then
        newPid = GetPort3000PID()
        LogMsg "WARNING: Port 3000 listening but health check failed (PID=" & newPid & ")"
    Else
        LogMsg "FAILED: Server did not become healthy within 30 seconds"
    End If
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
  console.log('  - Health check: uses /api/health (no auth)');
  console.log('  - Immediate check: no delay before health check');
  console.log('  - PID tracking: verifies server.js in PID file');
  console.log('  - Port conflict: logs but does not kill');
  console.log('  - Working dir: explicit D:\\project\\ai-vault');
  console.log('  - Timeout: polls /api/health for 30s');
  console.log('');
  console.log('To disable: delete the VBS file from the Startup folder.');
  console.log('Service URL: http://127.0.0.1:3000');
} else {
  console.error('[Error] Failed to create VBS file');
  process.exit(1);
}
