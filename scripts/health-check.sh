#!/usr/bin/env bash
# AI Vault 健康检查脚本
# 用法: bash scripts/health-check.sh [--verbose]
set -euo pipefail

# ========== 配置 ==========
VAULT_ROOT="${AI_VAULT_ROOT:-/opt/ai-vault/app}"
DATA_DIR="${AI_VAULT_DATA_DIR:-/opt/ai-vault/data}"
LOG_DIR="${AI_VAULT_LOG_DIR:-/opt/ai-vault/logs}"
PORT=3000
LOCAL_HEALTH_URL="${AI_VAULT_LOCAL_HEALTH_URL:-http://127.0.0.1:${PORT}/api/health}"
PUBLIC_HEALTH_URL="${AI_VAULT_PUBLIC_HEALTH_URL:-https://avv.6543666.xyz/api/health}"
VERBOSE=0

# ========== 参数解析 ==========
while [ $# -gt 0 ]; do
  case "$1" in
    --verbose|-v) VERBOSE=1 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done

# ========== 辅助函数 ==========
log() { echo "[$(date '+%H:%M:%S')] $*"; }
check() {
  if "$@" &>/dev/null; then
    echo "✓ $*"
    return 0
  else
    echo "✗ $*"
    return 1
  fi
}

# ========== 检查项 ==========
check_service() {
  log "=== 服务状态 ==="
  if systemctl is-active --quiet ai-vault; then
    echo "✓ AI Vault 服务运行中"
    if [ "$VERBOSE" -eq 1 ]; then
      systemctl status ai-vault --no-pager | head -10
    fi
  else
    echo "✗ AI Vault 服务未运行"
    return 1
  fi

  if systemctl is-active --quiet cloudflared; then echo "✓ cloudflared 服务运行中"; else echo "⚠ cloudflared 服务未运行（公网 HTTPS 检查会给出最终结论）"; fi
}

check_ports() {
  log "=== 端口监听 ==="
  if ss -tlnp | grep -q ":$PORT "; then
    echo "✓ 端口 $PORT 监听正常"
  else
    echo "✗ 端口 $PORT 未监听"
    return 1
  fi

}

check_health_endpoint() {
  log "=== 健康端点 ==="
  local local_status public_status cloudflared_status
  local_status=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 15 "$LOCAL_HEALTH_URL" 2>/dev/null || true)
  public_status=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 15 "$PUBLIC_HEALTH_URL" 2>/dev/null || true)
  local_status=${local_status:-000}
  public_status=${public_status:-000}
  if systemctl is-active --quiet cloudflared; then cloudflared_status=active; else cloudflared_status=inactive; fi
  if [ "$local_status" != "200" ]; then
    echo "✗ 本机 Node 应用未响应（HTTP $local_status）：$LOCAL_HEALTH_URL"
    return 1
  fi
  if [ "$public_status" != "200" ]; then
    echo "✗ 本机应用正常，但公网 HTTPS 不可达（HTTP $public_status）：$PUBLIC_HEALTH_URL"
    echo "  cloudflared 状态：$cloudflared_status；请检查 Tunnel 或 Cloudflare DNS 代理（橙色云朵）设置"
    return 1
  fi
  echo "✓ 本机 Node 应用与公网 HTTPS 均正常（cloudflared: $cloudflared_status）"
}

check_auth() {
  log "=== 引导 Token 鉴权 ==="
  local token_file="$DATA_DIR/.vault-token"
  if [ ! -f "$token_file" ]; then
    echo "✗ token 文件不存在: $token_file"
    return 1
  fi
  local token status
  token=$(tr -d '\n\r ' < "$token_file")
  status=$(curl -s -o /dev/null -w '%{http_code}' -H "x-vault-token: ${token}" "http://localhost:$PORT/api/projects" 2>/dev/null || echo "000")
  if [ "$status" = "200" ]; then
    echo "✓ 引导 token 鉴权通过（GET /api/projects 200）"
  else
    echo "✗ 引导 token 鉴权失败（HTTP $status）；401 = 引导 token 未入库，参考 DEPLOY-VPS.md 4.1 冷启动验证"
    return 1
  fi
}

check_database() {
  log "=== 数据库 ==="
  local db_file="$DATA_DIR/vault.db"
  if [ -f "$db_file" ]; then
    echo "✓ 数据库文件存在: $(ls -lh "$db_file" | awk '{print $5}')"
  else
    echo "✗ 数据库文件不存在"
    return 1
  fi

  # 检查完整性
  local integrity
  integrity=$(sqlite3 "$db_file" "PRAGMA integrity_check;" 2>&1)
  if [ "$integrity" = "ok" ]; then
    echo "✓ 数据库完整性检查通过"
  else
    echo "✗ 数据库完整性检查失败: $integrity"
    return 1
  fi

  # 统计信息
  if [ "$VERBOSE" -eq 1 ]; then
    local projects notes
    projects=$(sqlite3 "$db_file" "SELECT COUNT(*) FROM projects;" 2>/dev/null || echo "N/A")
    notes=$(sqlite3 "$db_file" "SELECT COUNT(*) FROM notes;" 2>/dev/null || echo "N/A")
    echo "  项目数: $projects"
    echo "  笔记数: $notes"
  fi
}

check_logs() {
  log "=== 日志 ==="
  local error_log="$LOG_DIR/ai-vault-error.log"
  if [ -f "$error_log" ]; then
    local error_count
    error_count=$(grep -ci "error\|fail" "$error_log" 2>/dev/null || true)
    error_count=${error_count:-0}
    if [ "$error_count" -eq 0 ]; then
      echo "✓ 无错误日志"
    else
      echo "⚠ 发现 $error_count 条错误日志"
      if [ "$VERBOSE" -eq 1 ]; then
        echo "  最近错误:"
        grep -i "error\|fail" "$error_log" | tail -5 | sed 's/^/    /'
      fi
    fi
  else
    echo "⚠ 错误日志文件不存在"
  fi

  # 检查 embedder 状态
  local main_log="$LOG_DIR/ai-vault.log"
  if [ -f "$main_log" ]; then
    if grep -q "embedder ready" "$main_log"; then
      echo "✓ Embedder 已就绪"
    else
      echo "⚠ Embedder 未就绪（可能还在初始化）"
    fi
  fi
}

check_backups() {
  log "=== 备份 ==="
  local backup_dir="/opt/ai-vault/backups"
  if [ -d "$backup_dir" ]; then
    local backup_count
    backup_count=$(find "$backup_dir" -name "vault_*.db.gz" 2>/dev/null | wc -l)
    echo "✓ 备份目录存在，共 $backup_count 个备份"
    if [ "$VERBOSE" -eq 1 ] && [ "$backup_count" -gt 0 ]; then
      echo "  最新备份:"
      ls -lht "$backup_dir"/vault_*.db.gz 2>/dev/null | head -3 | sed 's/^/    /'
    fi
  else
    echo "✗ 备份目录不存在"
    return 1
  fi
}

check_resources() {
  log "=== 资源使用 ==="
  # 内存
  local mem_available
  mem_available=$(free -m | awk '/^Mem:/{print $7}')
  if [ "$mem_available" -gt 500 ]; then
    echo "✓ 可用内存: ${mem_available}MB"
  else
    echo "⚠ 可用内存不足: ${mem_available}MB"
  fi

  # 磁盘
  local disk_usage
  disk_usage=$(df -h /opt/ai-vault | awk 'NR==2{print $5}' | sed 's/%//')
  if [ "$disk_usage" -lt 80 ]; then
    echo "✓ 磁盘使用: ${disk_usage}%"
  else
    echo "⚠ 磁盘使用过高: ${disk_usage}%"
  fi
}

check_cron() {
  log "=== Cron 任务 ==="
  if crontab -u avault -l 2>/dev/null | grep -q "backup-vault.sh"; then
    echo "✓ 备份 cron 任务已配置"
    if [ "$VERBOSE" -eq 1 ]; then
      crontab -u avault -l | grep "backup-vault.sh" | sed 's/^/  /'
    fi
  else
    echo "⚠ 备份 cron 任务未配置"
  fi
}

# ========== 主流程 ==========
main() {
  echo "========================================="
  echo "AI Vault 健康检查"
  echo "时间: $(date '+%Y-%m-%d %H:%M:%S')"
  echo "========================================="

  local failed=0

  check_service || ((failed++))
  echo
  check_ports || ((failed++))
  echo
  check_health_endpoint || ((failed++))
  echo
  check_auth || ((failed++))
  echo
  check_database || ((failed++))
  echo
  check_logs || ((failed++))
  echo
  check_backups || ((failed++))
  echo
  check_resources || ((failed++))
  echo
  check_cron || ((failed++))

  echo
  echo "========================================="
  if [ "$failed" -eq 0 ]; then
    echo "✓ 所有检查通过"
  else
    echo "✗ $failed 项检查失败"
  fi
  echo "========================================="

  exit "$failed"
}

main "$@"
