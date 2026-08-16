#!/usr/bin/env bash
# AI Vault VPS 更新脚本
# 用法: bash scripts/update-vps.sh [--backup] [--skip-rebuild] [--rollback]
set -euo pipefail

# ========== 配置 ==========
VAULT_ROOT="${AI_VAULT_ROOT:-/opt/ai-vault/app}"
DATA_DIR="${AI_VAULT_DATA_DIR:-/opt/ai-vault/data}"
BACKUP_DIR="/opt/ai-vault/backups"
SERVICE_USER=avault
DO_BACKUP=1
SKIP_REBUILD=0
ROLLBACK=0

# ========== 参数解析 ==========
while [ $# -gt 0 ]; do
  case "$1" in
    --backup) DO_BACKUP=1 ;;
    --no-backup) DO_BACKUP=0 ;;
    --skip-rebuild) SKIP_REBUILD=1 ;;
    --rollback) ROLLBACK=1 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done

# ========== 辅助函数 ==========
log() { echo "[$(date '+%H:%M:%S')] $*"; }
warn() { echo "[WARN] $*" >&2; }
error() { echo "[ERROR] $*" >&2; exit 1; }

check_root() {
  if [ "$EUID" -ne 0 ]; then
    error "此脚本需要 root 权限运行"
  fi
}

# ========== 回滚 ==========
do_rollback() {
  log "=== 回滚到上一个版本 ==="

  # 查找最新备份
  local latest_backup
  latest_backup=$(ls -t "$BACKUP_DIR"/vault_*.db.gz 2>/dev/null | head -1)

  if [ -z "$latest_backup" ]; then
    error "未找到备份文件，无法回滚"
  fi

  log "找到备份: $latest_backup"

  # 停止服务
  log "停止服务"
  systemctl stop ai-vault

  # 恢复数据库
  log "恢复数据库"
  gunzip -c "$latest_backup" > "$DATA_DIR/vault.db"
  chown "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR/vault.db"

  # 回滚代码（如果有 git）
  if [ -d "$VAULT_ROOT/.git" ]; then
    log "回滚代码到上一个提交"
    cd "$VAULT_ROOT"
    sudo -u "$SERVICE_USER" git reset --hard HEAD~1
  fi

  # 启动服务
  log "启动服务"
  systemctl start ai-vault

  log "回滚完成"
  exit 0
}

# ========== 备份 ==========
do_backup() {
  if [ "$DO_BACKUP" -eq 0 ]; then
    log "跳过备份（--no-backup）"
    return
  fi

  log "=== 备份当前状态 ==="

  mkdir -p "$BACKUP_DIR"

  # 备份数据库
  local ts
  ts=$(date +%Y%m%d_%H%M%S)
  local backup_file="$BACKUP_DIR/vault_pre_update_$ts.db"

  log "备份数据库: $backup_file"
  sqlite3 "$DATA_DIR/vault.db" ".backup '$backup_file'"
  gzip "$backup_file"

  # 备份代码版本
  if [ -d "$VAULT_ROOT/.git" ]; then
    cd "$VAULT_ROOT"
    local current_version
    current_version=$(sudo -u "$SERVICE_USER" git rev-parse HEAD)
    echo "$current_version" > "$BACKUP_DIR/version_pre_update_$ts.txt"
    log "当前版本: $current_version"
  fi

  log "备份完成"
}

# ========== 更新代码 ==========
do_update() {
  log "=== 更新代码 ==="

  cd "$VAULT_ROOT"

  # 检查是否有更新
  local current_version new_version
  current_version=$(sudo -u "$SERVICE_USER" git rev-parse HEAD)

  log "拉取最新代码"
  sudo -u "$SERVICE_USER" git pull

  new_version=$(sudo -u "$SERVICE_USER" git rev-parse HEAD)

  if [ "$current_version" = "$new_version" ]; then
    log "已是最新版本，无需更新"
    exit 0
  fi

  log "更新: $current_version -> $new_version"
}

# ========== 更新依赖 ==========
do_deps() {
  if [ "$SKIP_REBUILD" -eq 1 ]; then
    log "跳过依赖更新（--skip-rebuild）"
    return
  fi

  log "=== 更新依赖 ==="

  cd "$VAULT_ROOT"

  # 检查 package.json 是否变化
  if [ -d ".git" ]; then
    local pkg_changed
    pkg_changed=$(sudo -u "$SERVICE_USER" git diff HEAD~1 --name-only | grep -c "package.json" || true)
    if [ "$pkg_changed" -eq 0 ]; then
      log "package.json 未变化，跳过依赖更新"
      return
    fi
  fi

  log "安装依赖"
  sudo -u "$SERVICE_USER" npm install --ignore-scripts

  log "编译原生模块"
  sudo -u "$SERVICE_USER" npm rebuild better-sqlite3

  # 验证
  log "验证 better-sqlite3"
  sudo -u "$SERVICE_USER" node -e 'const M=require("better-sqlite3");const db=new M(":memory:");db.close();console.log("better-sqlite3: OK")'
}

# ========== 重启服务 ==========
do_restart() {
  log "=== 重启服务 ==="

  systemctl restart ai-vault

  # 等待启动
  log "等待服务启动..."
  sleep 5

  # 检查状态
  if systemctl is-active --quiet ai-vault; then
    log "服务重启成功"
  else
    error "服务重启失败，请检查日志: journalctl -u ai-vault -n 50"
  fi
}

# ========== 健康检查 ==========
do_health_check() {
  log "=== 健康检查 ==="

  # 检查健康端点
  local response
  response=$(curl -s http://localhost:80/api/health 2>&1)

  if echo "$response" | grep -q '"ok":true'; then
    log "✓ 健康检查通过"
  else
    warn "健康检查失败: $response"
    warn "如需回滚，请运行: bash scripts/update-vps.sh --rollback"
    return 1
  fi
}

# ========== 清理旧备份 ==========
do_cleanup() {
  log "=== 清理旧备份 ==="

  # 保留最近 7 个备份
  local backup_count
  backup_count=$(find "$BACKUP_DIR" -name "vault_*.db.gz" 2>/dev/null | wc -l)

  if [ "$backup_count" -gt 7 ]; then
    log "清理旧备份（保留最近 7 个）"
    ls -t "$BACKUP_DIR"/vault_*.db.gz 2>/dev/null | tail -n +8 | xargs rm -f
  fi

  # 清理旧版本文件
  local version_count
  version_count=$(find "$BACKUP_DIR" -name "version_*.txt" 2>/dev/null | wc -l)

  if [ "$version_count" -gt 7 ]; then
    log "清理旧版本文件"
    ls -t "$BACKUP_DIR"/version_*.txt 2>/dev/null | tail -n +8 | xargs rm -f
  fi
}

# ========== 主流程 ==========
main() {
  log "========================================="
  log "AI Vault VPS 更新脚本"
  log "========================================="

  check_root

  # 回滚模式
  if [ "$ROLLBACK" -eq 1 ]; then
    do_rollback
  fi

  do_backup
  do_update
  do_deps
  do_restart
  do_health_check
  do_cleanup

  log "========================================="
  log "更新完成！"
  log "========================================="
  log "当前版本: $(cd $VAULT_ROOT && sudo -u $SERVICE_USER git rev-parse --short HEAD)"
  log "========================================="
}

main "$@"
