#!/bin/bash
# AI Vault idle 提案增长巡检（在 VPS 上执行，输出供基线对比，只读不写）
# 本地调用（PowerShell；ubuntu 免密 sudo，app 目录 ubuntu 无直接读权限）：
#   VPS 地址经环境变量注入，禁止硬编码入仓库（见 .env.example 的 AI_VAULT_VPS_HOST）
#   $env:AI_VAULT_VPS_HOST = "<vps-ip>" ; (Get-Content scripts\check-idle-baseline.sh -Raw) -replace "`r","" | ssh ubuntu@$env:AI_VAULT_VPS_HOST 'sudo bash -s'
set -e
cd /opt/ai-vault/app
node -e '
const db = require("better-sqlite3")("/opt/ai-vault/data/vault.db", { readonly: true });
const all = (sql, p) => db.prepare(sql).all(p || []);
const get = (sql, p) => db.prepare(sql).get(p || []);
const cutoff = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();
console.log("now_utc:", new Date().toISOString());
console.log("pending_total:", get("SELECT COUNT(*) c FROM archive_queue WHERE status = ?", ["pending"]).c);
console.log("pending_idle_nosave:", get("SELECT COUNT(*) c FROM archive_queue WHERE status = ? AND source IN (?, ?)", ["pending", "idle", "no-save"]).c);
console.log("idle_6h_by_project:", JSON.stringify(all("SELECT project_id, COUNT(*) c FROM archive_queue WHERE source IN (?, ?) AND created_at > ? GROUP BY project_id ORDER BY c DESC", ["idle", "no-save", cutoff(6)])));
console.log("idle_24h_by_project:", JSON.stringify(all("SELECT project_id, COUNT(*) c FROM archive_queue WHERE source IN (?, ?) AND created_at > ? GROUP BY project_id ORDER BY c DESC", ["idle", "no-save", cutoff(24)])));
console.log("recent_idle_5:", JSON.stringify(all("SELECT id, project_id, created_at, title FROM archive_queue WHERE source IN (?, ?) ORDER BY created_at DESC LIMIT 5", ["idle", "no-save"])));
db.close();
'
# gap 容错：与上次实际执行间隔 >=4h 视为错过读数（派发层静默失败），等同一次不健康读数，streak 清零
LASTF=/tmp/idle-watch-last-run.txt
if [ -f "$LASTF" ]; then
  LAST=$(cat "$LASTF")
  AGE=$(( ( $(date -u +%s) - $(date -u -d "$LAST" +%s) ) / 3600 ))
  if [ "$AGE" -ge 4 ]; then
    echo "GAP_DETECTED: interval=${AGE}h since last run ($LAST) — treat as ONE unhealthy reading, health_streak=0, restart counting"
  fi
fi
# [OOM 预警] 堆使用量采样：17:37Z V8 堆 OOM 事故后新增，崩溃前预警替代崩溃后取证（依赖 /api/health 的 memory 字段）
HEALTH_JSON=$(curl -s -m 5 http://127.0.0.1:3000/api/health || true)
if echo "$HEALTH_JSON" | grep -q heapUsedMb; then
  echo "node_heap_mb: $(echo "$HEALTH_JSON" | grep -o '"heapUsedMb":[0-9]*' | cut -d: -f2)"
  echo "node_rss_mb: $(echo "$HEALTH_JSON" | grep -o '"rssMb":[0-9]*' | cut -d: -f2)"
else
  echo "node_heap_mb: field_missing_or_unreachable"
fi
date -u +%Y-%m-%dT%H:%M:%SZ > "$LASTF"
exit 0
