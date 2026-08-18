#!/usr/bin/env bash
# AI Vault VPS 一键部署脚本
# 用法: bash scripts/deploy-vps.sh [--port N] [--data-dir DIR] [--skip-deps] [--dry-run]
set -euo pipefail

# ========== 默认配置 ==========
PORT=3000
DATA_DIR=/opt/ai-vault/data
VAULT_ROOT=/opt/ai-vault/app
SKIP_DEPS=0
DRY_RUN=0
SERVICE_USER=avault

# ========== 参数解析 ==========
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift ;;
    --data-dir) DATA_DIR="$2"; shift ;;
    --skip-deps) SKIP_DEPS=1 ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done

# ========== 辅助函数 ==========
log() { echo "[$(date '+%H:%M:%S')] $*"; }
warn() { echo "[WARN] $*" >&2; }
error() { echo "[ERROR] $*" >&2; exit 1; }

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY-RUN] $*"
  else
    "$@"
  fi
}

check_root() {
  if [ "$EUID" -ne 0 ]; then
    error "此脚本需要 root 权限运行"
  fi
}

# ========== 前置检查 ==========
preflight() {
  log "=== 前置检查 ==="

  # 检查操作系统
  if ! grep -q "Ubuntu\|Debian" /etc/os-release 2>/dev/null; then
    warn "未检测到 Ubuntu/Debian，脚本可能不完全兼容"
  fi

  # 检查 Node.js
  if ! command -v node &>/dev/null; then
    error "未找到 Node.js，请先安装: curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt install -y nodejs"
  fi
  log "Node.js: $(node --version)"

  # 检查 Git
  if ! command -v git &>/dev/null; then
    error "未找到 Git，请先安装: apt install -y git"
  fi
  log "Git: $(git --version)"

  # 检查端口
  if ss -tlnp | grep -q ":$PORT "; then
    error "端口 $PORT 已被占用"
  fi
  log "端口 $PORT: 可用"

  log "前置检查通过"
}

# ========== 系统准备 ==========
setup_system() {
  log "=== 系统准备 ==="

  # 创建用户
  if ! id "$SERVICE_USER" &>/dev/null; then
    log "创建用户: $SERVICE_USER"
    run adduser --system --group --no-create-home "$SERVICE_USER"
  else
    log "用户 $SERVICE_USER 已存在"
  fi

  # 创建目录
  for dir in /opt/ai-vault/{app,data,logs,backups,scripts}; do
    if [ ! -d "$dir" ]; then
      log "创建目录: $dir"
      run mkdir -p "$dir"
    fi
  done

  # 设置权限
  log "设置目录权限"
  run chown -R "$SERVICE_USER:$SERVICE_USER" /opt/ai-vault
  run chmod 755 /opt/ai-vault
}

# ========== 安装依赖 ==========
install_deps() {
  if [ "$SKIP_DEPS" -eq 1 ]; then
    log "跳过依赖安装（--skip-deps）"
    return
  fi

  log "=== 安装系统依赖 ==="
  run apt update -qq
  run apt install -y -qq build-essential sqlite3 libvips-dev curl

  # 安装 Node.js（如果未安装）
  if ! command -v node &>/dev/null; then
    log "安装 Node.js 22 LTS"
    run curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    run apt install -y -qq nodejs
  fi
}

# ========== 部署代码 ==========
deploy_code() {
  log "=== 部署代码 ==="

  cd "$VAULT_ROOT"

  # 检查是否已有代码
  if [ ! -f "server.js" ]; then
    error "未找到代码，请先克隆仓库到 $VAULT_ROOT"
  fi

  # 安装依赖
  log "安装 npm 依赖"
  run sudo -u "$SERVICE_USER" npm install --ignore-scripts

  # 编译原生模块
  log "编译 better-sqlite3"
  run sudo -u "$SERVICE_USER" npm rebuild better-sqlite3

  # 验证
  log "验证 better-sqlite3"
  run sudo -u "$SERVICE_USER" node -e 'const M=require("better-sqlite3");const db=new M(":memory:");db.close();console.log("better-sqlite3: OK")'

  # 编译 sharp（可选）
  log "编译 sharp（可选）"
  run sudo -u "$SERVICE_USER" npm rebuild sharp || warn "sharp 编译失败，图像嵌入功能可能不可用"
}

# ========== 配置环境变量 ==========
setup_env() {
  log "=== 配置环境变量 ==="

  local env_file="$VAULT_ROOT/.env"
  if [ ! -f "$env_file" ]; then
    log "创建 .env 文件"
    run sudo -u "$SERVICE_USER" tee "$env_file" > /dev/null << EOF
AI_VAULT_DATA_DIR=$DATA_DIR
AI_VAULT_HOST=127.0.0.1
AI_VAULT_PORT=$PORT
NODE_ENV=production
EOF
  else
    log ".env 文件已存在，跳过"
  fi
}

# ========== 配置 systemd ==========
setup_systemd() {
  log "=== 配置 systemd 服务 ==="

  run bash scripts/install-systemd.sh --port "$PORT" --data-dir "$DATA_DIR"
  run systemctl enable ai-vault
  run systemctl start ai-vault

  # 等待启动
  log "等待服务启动..."
  sleep 5

  # 检查状态
  if systemctl is-active --quiet ai-vault; then
    log "服务启动成功"
  else
    error "服务启动失败，请检查日志: journalctl -u ai-vault -n 50"
  fi
}

# ========== 配置 Caddy ==========
setup_caddy() {
  log "=== 配置 Caddy 反向代理 ==="

  if ! command -v caddy &>/dev/null; then
    log "安装 Caddy"
    run apt install -y -qq debian-keyring debian-archive-keyring apt-transport-https
    run curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    run curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
    run apt update -qq
    run apt install -y -qq caddy
  fi

  # 配置 Caddyfile
  log "配置 Caddyfile"
  run cp deploy/caddy/Caddyfile /etc/caddy/Caddyfile
  run systemctl reload caddy

  # 验证
  sleep 2
  if curl -s http://localhost:80/api/health | grep -q '"ok":true'; then
    log "Caddy 反向代理配置成功"
  else
    warn "Caddy 配置可能有问题，请手动检查"
  fi
}

# ========== 配置防火墙 ==========
setup_firewall() {
  log "=== 配置防火墙 ==="

  if ! command -v ufw &>/dev/null; then
    log "安装 UFW"
    run apt install -y -qq ufw
  fi

  run ufw enable
  run ufw allow 22/tcp
  run ufw allow 80/tcp
  run ufw allow 443/tcp

  log "防火墙配置完成"
  warn "如果使用云服务商，请同时在控制台安全组中开放 80/443 端口"
}

# ========== 配置日志轮转 ==========
setup_logrotate() {
  log "=== 配置日志轮转 ==="

  run cp deploy/logrotate/ai-vault /etc/logrotate.d/ai-vault
  run chmod 644 /etc/logrotate.d/ai-vault

  log "日志轮转配置完成"
}

# ========== 配置备份 ==========
setup_backup() {
  log "=== 配置自动备份 ==="

  run cp scripts/backup-vault.sh /opt/ai-vault/scripts/
  run chmod 755 /opt/ai-vault/scripts/backup-vault.sh
  run chown "$SERVICE_USER:$SERVICE_USER" /opt/ai-vault/scripts/backup-vault.sh

  # 添加 cron
  if ! crontab -u "$SERVICE_USER" -l 2>/dev/null | grep -q "backup-vault.sh"; then
    log "添加 cron 任务"
    run bash -c "(crontab -u $SERVICE_USER -l 2>/dev/null; echo '0 3 * * * /opt/ai-vault/scripts/backup-vault.sh') | crontab -u $SERVICE_USER -"
  fi

  log "自动备份配置完成（每天 03:00）"
}

# ========== 健康检查 ==========
health_check() {
  log "=== 健康检查 ==="

  # 检查服务
  if ! systemctl is-active --quiet ai-vault; then
    error "AI Vault 服务未运行"
  fi
  log "✓ AI Vault 服务运行中"

  # 检查 Caddy
  if ! systemctl is-active --quiet caddy; then
    error "Caddy 服务未运行"
  fi
  log "✓ Caddy 服务运行中"

  # 检查端口
  if ! ss -tlnp | grep -q ":$PORT "; then
    error "端口 $PORT 未监听"
  fi
  log "✓ 端口 $PORT 监听正常"

  if ! ss -tlnp | grep -q ":80 "; then
    error "端口 80 未监听"
  fi
  log "✓ 端口 80 监听正常"

  # 检查健康端点
  if curl -s http://localhost:80/api/health | grep -q '"ok":true'; then
    log "✓ 健康检查通过"
  else
    error "健康检查失败"
  fi

  # 获取 token
  log "=== Admin Token ==="
  if [ -f "$DATA_DIR/.vault-token" ]; then
    log "Token: $(cat $DATA_DIR/.vault-token)"
  else
    warn "Token 文件不存在，服务可能还在初始化"
  fi
}

# ========== 主流程 ==========
main() {
  log "========================================="
  log "AI Vault VPS 部署脚本"
  log "========================================="
  log "端口: $PORT"
  log "数据目录: $DATA_DIR"
  log "代码目录: $VAULT_ROOT"
  log "Dry-run: $DRY_RUN"
  log "========================================="

  check_root
  preflight
  install_deps
  setup_system
  deploy_code
  setup_env
  setup_systemd
  setup_caddy
  setup_firewall
  setup_logrotate
  setup_backup
  health_check

  log "========================================="
  log "部署完成！"
  log "========================================="
  log "访问地址: http://<your-vps-ip>"
  log "查看日志: journalctl -u ai-vault -f"
  log "========================================="
}

main "$@"
