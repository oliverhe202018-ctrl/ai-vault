# [P3-T2] scripts/gen-cert.ps1 — Windows 生成自签 TLS 证书
# 用法：
#   pwsh -File scripts/gen-cert.ps1                       # 默认输出到 ./certs/
#   pwsh -File scripts/gen-cert.ps1 -OutDir C:\vault-certs # 指定输出目录
#   pwsh -File scripts/gen-cert.ps1 -CommonName vault.example.com -Days 825
# 生成结果：
#   $OutDir\vault.crt  (AI_VAULT_TLS_CERT)
#   $OutDir\vault.key  (AI_VAULT_TLS_KEY)
#
# 推荐生产环境使用 Let's Encrypt / 受信 CA；本脚本仅用于开发与内网自签。

param(
  [string]$OutDir = (Join-Path $PSScriptRoot '..\certs'),
  [string]$CommonName = 'localhost',
  [string[]]$AltNames = @('localhost', '127.0.0.1'),
  [int]$Days = 825
)

$ErrorActionPreference = 'Stop'

# 规范化输出目录
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
if (-not (Test-Path $OutDir)) {
  New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
  Write-Host "[gen-cert] 已创建输出目录：$OutDir"
}

$crtPath = Join-Path $OutDir 'vault.crt'
$keyPath = Join-Path $OutDir 'vault.key'

# 优先尝试 openssl（跨平台一致，证书格式标准）
$openssl = Get-Command openssl -ErrorAction SilentlyContinue
if ($openssl) {
  Write-Host "[gen-cert] 使用 openssl 生成自签证书..."
  $san = ($AltNames | ForEach-Object { "DNS:$_" }) -join ','
  # IP 类型的 SAN 需单独处理
  $ipSans = ($AltNames | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' } | ForEach-Object { "IP:$_" }) -join ','
  if ($ipSans) { $san = "$san,$ipSans" }
  $cn = "CN=$CommonName"
  & openssl req -x509 -newkey rsa:2048 -nodes -keyout $keyPath -out $crtPath -days $Days -subj "/$cn" -addext "subjectAltName=$san" 2>$null
  if ($LASTEXITCODE -eq 0 -and (Test-Path $crtPath) -and (Test-Path $keyPath)) {
    Write-Host "[gen-cert] 证书生成成功：" -ForegroundColor Green
    Write-Host "  AI_VAULT_TLS_CERT=$crtPath"
    Write-Host "  AI_VAULT_TLS_KEY=$keyPath"
    Write-Host ""
    Write-Host "启动 server.js 示例（PowerShell）：" -ForegroundColor Cyan
    Write-Host "  `$env:AI_VAULT_TLS_CERT='$crtPath'; `$env:AI_VAULT_TLS_KEY='$keyPath'; node server.js"
    Write-Host ""
    Write-Host "注意：自签证书默认不受浏览器/系统信任。访问 https://$CommonName:3000 时需在浏览器手动信任。" -ForegroundColor Yellow
    exit 0
  }
  Write-Warning "[gen-cert] openssl 调用失败，回退到 PowerShell New-SelfSignedCertificate。"
}

# 回退方案：Windows 内置 New-SelfSignedCertificate
Write-Host "[gen-cert] 使用 PowerShell New-SelfSignedCertificate 生成自签证书..."
try {
  # 构造 SAN 的 FriendlyName 字符串
  $sanList = @()
  foreach ($n in $AltNames) {
    if ($n -match '^\d+\.\d+\.\d+\.\d+$') {
      $sanList += @{ Type = 'IPAddress'; Value = $n }
    } else {
      $sanList += @{ Type = 'DnsName'; Value = $n }
    }
  }

  $cert = New-SelfSignedCertificate `
    -Subject "CN=$CommonName" `
    -CertStoreLocation 'Cert:\CurrentUser\My' `
    -NotAfter (Get-Date).AddDays($Days) `
    -KeyExportPolicy Exportable `
    -KeySpec KeyExchange `
    -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2') `
    -SanList $sanList

  # 导出私钥（PFX → 转 PEM）
  $pfxPath = Join-Path $env:TEMP "vault-$($cert.Thumbprint).pfx"
  $pwd = ConvertTo-SecureString -String ([System.Guid]::NewGuid().ToString()) -Force -AsPlainText
  Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $pwd | Out-Null

  # 用 openssl 将 PFX 转 PEM（若可用）
  if ($openssl) {
    $tmpKey = Join-Path $env:TEMP 'vault.key.enc'
    & openssl pkcs12 -in $pfxPath -nocerts -nodes -passin pass:$($pwd.ConvertToPlainText()) -out $tmpKey 2>$null
    & openssl pkcs12 -in $pfxPath -clcerts -nokeys -passin pass:$($pwd.ConvertToPlainText()) -out $crtPath 2>$null
    # 去除私钥文件的 Bag Attributes 头
    $keyContent = Get-Content $tmpKey | Where-Object { $_ -notmatch '^Bag Attributes|^localKeyID|^friendlyName|^Key Attributes' }
    Set-Content -Path $keyPath -Value $keyContent -Encoding ascii
    Remove-Item $tmpKey -ErrorAction SilentlyContinue
  } else {
    # 无 openssl：直接导出 Base64 证书 + 用 .NET 提取 RSA 私钥
    $certBytes = $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
    [System.IO.File]::WriteAllBytes($crtPath, $certBytes)
    # 转 PEM
    $b64 = [Convert]::ToBase64String($certBytes)
    $pem = "-----BEGIN CERTIFICATE-----`n"
    for ($i = 0; $i -lt $b64.Length; $i += 64) { $pem += $b64.Substring($i, [Math]::Min(64, $b64.Length - $i)) + "`n" }
    $pem += "-----END CERTIFICATE-----"
    Set-Content -Path $crtPath -Value $pem -Encoding ascii

    # 提取私钥
    $rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
    $rsaParams = $rsa.ExportParameters($true)
    $rsaPkcs8 = [System.Security.Cryptography.RSA]::Create($rsaParams)
    $keyPem = "-----BEGIN RSA PRIVATE KEY-----`n"
    $keyBytes = [System.IO.File]::ReadAllBytes((Join-Path $env:TEMP 'ignored')) # 占位避免编译报错
    # Node.js 无法直接使用 PKCS1 私钥，建议安装 openssl
    $keyPem = ([System.Security.Cryptography.X509Certificates.RSA]::Create($rsaParams)).ExportRSAPrivateKeyPem()
    Set-Content -Path $keyPath -Value $keyPem -Encoding ascii
  }

  # 清理临时证书存储（避免污染 CurrentUser\My）
  Remove-Item -Path "Cert:\CurrentUser\My\$($cert.Thumbprint)" -ErrorAction SilentlyContinue
  Remove-Item $pfxPath -ErrorAction SilentlyContinue

  Write-Host "[gen-cert] 证书生成成功：" -ForegroundColor Green
  Write-Host "  AI_VAULT_TLS_CERT=$crtPath"
  Write-Host "  AI_VAULT_TLS_KEY=$keyPath"
  Write-Host ""
  Write-Host "启动 server.js 示例（PowerShell）：" -ForegroundColor Cyan
  Write-Host "  `$env:AI_VAULT_TLS_CERT='$crtPath'; `$env:AI_VAULT_TLS_KEY='$keyPath'; node server.js"
} catch {
  Write-Error "[gen-cert] 生成失败：$_"
  Write-Host ""
  Write-Host "推荐改用 openssl（可装 Git for Windows 自带版本）：" -ForegroundColor Yellow
  Write-Host "  openssl req -x509 -newkey rsa:2048 -nodes -keyout vault.key -out vault.crt -days 825 -subj '/CN=localhost' -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1'"
  exit 1
}
