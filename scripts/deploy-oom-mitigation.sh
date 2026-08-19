#!/bin/bash
# 2026-08-16Z 部署：d387f73 session-sync 去重键修复 + /api/health 堆采样 + V8 堆上限 2560（17:37Z OOM 事故缓解）
# 本地调用（PowerShell；ubuntu 免密 sudo，app 目录 ubuntu 无直接读权限）：
#   VPS 地址经环境变量注入，禁止硬编码入仓库（见 .env.example 的 AI_VAULT_VPS_HOST）
#   $env:AI_VAULT_VPS_HOST = "<vps-ip>" ; (Get-Content scripts\deploy-oom-mitigation.sh -Raw) -replace "`r","" | ssh ubuntu@$env:AI_VAULT_VPS_HOST 'sudo bash -s'
set -e
git config --global --add safe.directory /opt/ai-vault/app
cd /opt/ai-vault/app
echo "=== GIT BEFORE ==="; git log --oneline -1
git pull --ff-only origin main
echo "=== GIT AFTER ==="; git log --oneline -1

TS=$(date -u +%Y%m%dT%H%M%SZ)
BK=/opt/ai-vault/backups/vault-pre-oom-mitigation-$TS.db
echo "=== BACKUP ($BK) ==="
sqlite3 /opt/ai-vault/data/vault.db ".backup '$BK'"
sqlite3 "$BK" "PRAGMA integrity_check;"

echo "=== UNIT BEFORE ==="; grep -n '^ExecStart=' /etc/systemd/system/ai-vault.service
sed -i 's|^ExecStart=/usr/bin/node /opt/ai-vault/app/server.js$|ExecStart=/usr/bin/node --max-old-space-size=2560 /opt/ai-vault/app/server.js|' /etc/systemd/system/ai-vault.service
grep -q 'max-old-space-size=2560' /etc/systemd/system/ai-vault.service || { echo "UNIT_SED_FAILED"; exit 1; }
echo "=== UNIT AFTER ==="; grep -n '^ExecStart=' /etc/systemd/system/ai-vault.service

systemctl daemon-reload
systemctl restart ai-vault
sleep 10
echo "=== SERVICE ==="
systemctl show ai-vault -p ActiveState -p MainPID -p NRestarts -p ActiveEnterTimestamp
echo "=== HEALTH ==="
curl -s -m 8 http://127.0.0.1:3000/api/health
echo
echo "=== DONE ==="
