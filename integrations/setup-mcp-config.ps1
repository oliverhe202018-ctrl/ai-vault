# AI Vault MCP 配置自动安装脚本
# 为 Codex、Hermes、Trae CN、Trae SOLO CN 添加 AI Vault MCP 服务器配置

param(
    [Parameter(Mandatory = $true)]
    [string]$VaultToken,
    [string]$VaultServer = "http://127.0.0.1:3000"
)

$ConfiguredVaultToken = $VaultToken
$VAULT_SERVER = $VaultServer
$MCP_SCRIPT = "d:/project/ai-vault/mcp-server.js"

Write-Host "=== AI Vault MCP 配置安装 ===" -ForegroundColor Cyan
Write-Host ""

# 1. Codex 配置
Write-Host "[1/4] 配置 Codex CLI..." -ForegroundColor Yellow
$codexConfig = "$env:USERPROFILE\.codex\config.toml"
if (Test-Path $codexConfig) {
    $codexBackup = "$codexConfig.backup.$(Get-Date -Format 'yyyyMMdd_HHmmss')"
    Copy-Item $codexConfig $codexBackup
    Write-Host "  备份已创建: $codexBackup" -ForegroundColor Gray
    
    $codexSnippet = @"

[mcp_servers.ai_vault]
command = "node"
args = ["$MCP_SCRIPT"]
startup_timeout_sec = 60

[mcp_servers.ai_vault.env]
AI_VAULT_SERVER = "$VAULT_SERVER"
AI_VAULT_TOKEN = "$ConfiguredVaultToken"
"@
    
    # 检查是否已存在 ai_vault 配置
    $content = Get-Content $codexConfig -Raw
    if ($content -match '\[mcp_servers\.ai_vault\]') {
        Write-Host "  [跳过] Codex 已包含 ai_vault 配置" -ForegroundColor Green
    } else {
        # 在 [mcp_servers] 段后插入
        $newContent = $content -replace '(\[mcp_servers\]\s*\r?\n)', "`$1$codexSnippet`r`n"
        Set-Content $codexConfig $newContent -NoNewline
        Write-Host "  [完成] Codex 配置已添加" -ForegroundColor Green
    }
} else {
    Write-Host "  [跳过] 未找到 Codex 配置文件" -ForegroundColor Gray
}
Write-Host ""

# 2. Hermes 配置
Write-Host "[2/4] 配置 Hermes Desktop..." -ForegroundColor Yellow
$hermesConfig = "$env:LOCALAPPDATA\hermes\config.yaml"
if (Test-Path $hermesConfig) {
    $hermesBackup = "$hermesConfig.backup.$(Get-Date -Format 'yyyyMMdd_HHmmss')"
    Copy-Item $hermesConfig $hermesBackup
    Write-Host "  备份已创建: $hermesBackup" -ForegroundColor Gray
    
    $hermesSnippet = @"
  ai_vault:
    command: node
    args:
      - $MCP_SCRIPT
    env:
      AI_VAULT_SERVER: $VAULT_SERVER
      AI_VAULT_TOKEN: $ConfiguredVaultToken
"@
    
    $content = Get-Content $hermesConfig -Raw
    if ($content -match 'ai_vault:\s*\n') {
        Write-Host "  [跳过] Hermes 已包含 ai_vault 配置" -ForegroundColor Green
    } else {
        # 在 mcp_servers: 段后插入
        $newContent = $content -replace '(mcp_servers:\s*\r?\n)', "`$1$hermesSnippet`r`n"
        Set-Content $hermesConfig $newContent -NoNewline
        Write-Host "  [完成] Hermes 配置已添加" -ForegroundColor Green
    }
} else {
    Write-Host "  [跳过] 未找到 Hermes 配置文件" -ForegroundColor Gray
}
Write-Host ""

# 3. Trae CN 配置
Write-Host "[3/4] 配置 Trae CN..." -ForegroundColor Yellow
$traeCnConfig = "$env:APPDATA\Trae CN\User\settings.json"
if (Test-Path $traeCnConfig) {
    $traeCnBackup = "$traeCnConfig.backup.$(Get-Date -Format 'yyyyMMdd_HHmmss')"
    Copy-Item $traeCnConfig $traeCnBackup
    Write-Host "  备份已创建: $traeCnBackup" -ForegroundColor Gray
    
    $traeCnMcp = @{
        "ai-vault" = @{
            "command" = "node"
            "args" = @($MCP_SCRIPT)
            "env" = @{
                "AI_VAULT_SERVER" = $VAULT_SERVER
                "AI_VAULT_TOKEN" = $ConfiguredVaultToken
            }
        }
    }
    
    try {
        $settings = Get-Content $traeCnConfig -Raw | ConvertFrom-Json
        if (-not $settings.'mcp.servers') {
            $settings | Add-Member -NotePropertyName 'mcp' -NotePropertyValue @{ servers = @{} }
        }
        if (-not $settings.mcp.servers.'ai-vault') {
            $settings.mcp.servers | Add-Member -NotePropertyName 'ai-vault' -NotePropertyValue $traeCnMcp.'ai-vault'
            $settings | ConvertTo-Json -Depth 10 | Set-Content $traeCnConfig -Encoding UTF8
            Write-Host "  [完成] Trae CN 配置已添加" -ForegroundColor Green
        } else {
            Write-Host "  [跳过] Trae CN 已包含 ai-vault 配置" -ForegroundColor Green
        }
    } catch {
        Write-Host "  [错误] Trae CN 配置失败: $_" -ForegroundColor Red
    }
} else {
    Write-Host "  [跳过] 未找到 Trae CN 配置文件" -ForegroundColor Gray
}
Write-Host ""

# 4. Trae SOLO CN 配置
Write-Host "[4/4] 配置 Trae SOLO CN..." -ForegroundColor Yellow
$traeSoloConfig = "$env:APPDATA\TRAE SOLO CN\User\settings.json"
if (Test-Path $traeSoloConfig) {
    $traeSoloBackup = "$traeSoloConfig.backup.$(Get-Date -Format 'yyyyMMdd_HHmmss')"
    Copy-Item $traeSoloConfig $traeSoloBackup
    Write-Host "  备份已创建: $traeSoloBackup" -ForegroundColor Gray
    
    $traeSoloMcp = @{
        "ai-vault" = @{
            "command" = "node"
            "args" = @($MCP_SCRIPT)
            "env" = @{
                "AI_VAULT_SERVER" = $VAULT_SERVER
                "AI_VAULT_TOKEN" = $ConfiguredVaultToken
            }
        }
    }
    
    try {
        $settings = Get-Content $traeSoloConfig -Raw | ConvertFrom-Json
        if (-not $settings.'mcp.servers') {
            $settings | Add-Member -NotePropertyName 'mcp' -NotePropertyValue @{ servers = @{} }
        }
        if (-not $settings.mcp.servers.'ai-vault') {
            $settings.mcp.servers | Add-Member -NotePropertyName 'ai-vault' -NotePropertyValue $traeSoloMcp.'ai-vault'
            $settings | ConvertTo-Json -Depth 10 | Set-Content $traeSoloConfig -Encoding UTF8
            Write-Host "  [完成] Trae SOLO CN 配置已添加" -ForegroundColor Green
        } else {
            Write-Host "  [跳过] Trae SOLO CN 已包含 ai-vault 配置" -ForegroundColor Green
        }
    } catch {
        Write-Host "  [错误] Trae SOLO CN 配置失败: $_" -ForegroundColor Red
    }
} else {
    Write-Host "  [跳过] 未找到 Trae SOLO CN 配置文件" -ForegroundColor Gray
}
Write-Host ""

Write-Host "=== 配置完成 ===" -ForegroundColor Cyan
Write-Host ""
Write-Host "后续步骤:" -ForegroundColor White
Write-Host "1. 重启所有 AI 工具（Codex、Hermes、Trae CN、Trae SOLO CN）" -ForegroundColor Gray
Write-Host "2. 确保 AI Vault 服务正在运行: node server.js" -ForegroundColor Gray
Write-Host "3. 测试提示词示例:" -ForegroundColor Gray
Write-Host "   - `"先检索 AI Vault，看看有没有关于 X 的决策`"" -ForegroundColor Gray
Write-Host "   - `"这个方案确定后，调用 save_memory 归档`"" -ForegroundColor Gray
Write-Host ""
Write-Host "Token: configured (value hidden)" -ForegroundColor Yellow
Write-Host "服务地址: $VAULT_SERVER" -ForegroundColor Yellow
