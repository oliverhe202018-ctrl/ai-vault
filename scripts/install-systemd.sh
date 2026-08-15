#!/usr/bin/env bash
# AI Vault systemd 接入安装器（任务C P0-2）
# 用法: bash scripts/install-systemd.sh [--user] [--port N] [--data-dir DIR] [--uninstall]
# 语义：ExecStartPre=watchdog-core prestart（端口占用即阻断，不杀进程）
#       ExecStartPost=watchdog-core verify（与 Windows 看门狗同一份路由契约+版本钉判定）
set -euo pipefail

VAULT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT=3000
DATA_DIR="${AI_VAULT_DATA_DIR:-$VAULT_ROOT}"
USER_MODE=0
UNINSTALL=0
UNIT_NAME="ai-vault.service"

while [ $# -gt 0 ]; do
  case "$1" in
    --user) USER_MODE=1 ;;
    --port) PORT="$2"; shift ;;
    --data-dir) DATA_DIR="$2"; shift ;;
    --uninstall) UNINSTALL=1 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ "$USER_MODE" -eq 1 ]; then
  UNIT_DIR="$HOME/.config/systemd/user"; SYSTEMCTL="systemctl --user"; JOURNAL="journalctl --user"
else
  UNIT_DIR="/etc/systemd/system"; SYSTEMCTL="systemctl"; JOURNAL="journalctl"
fi

if [ "$UNINSTALL" -eq 1 ]; then
  $SYSTEMCTL disable --now "$UNIT_NAME" 2>/dev/null || true
  if [ "$USER_MODE" -eq 1 ]; then rm -f "$UNIT_DIR/$UNIT_NAME"; else sudo rm -f "$UNIT_DIR/$UNIT_NAME"; fi
  $SYSTEMCTL daemon-reload
  echo "uninstalled $UNIT_NAME"
  exit 0
fi

# node 解析（权威：watchdog-core resolve-node；引导只需任一可用 node）
BOOT_NODE=""
for c in "${AI_VAULT_NODE:-}" node /usr/bin/node /usr/local/bin/node; do
  if [ -n "$c" ] && command -v "$c" >/dev/null 2>&1; then BOOT_NODE="$(command -v "$c")"; break; fi
done
[ -z "$BOOT_NODE" ] && { echo "ERROR: 未找到可用 node；请设置 AI_VAULT_NODE" >&2; exit 1; }

# --probe-module better-sqlite3：server.js 依赖原生模块，钉入 unit 的解释器必须 ABI 匹配
NODE="$("$BOOT_NODE" "$VAULT_ROOT/scripts/watchdog-core.js" resolve-node --probe-module better-sqlite3 | "$BOOT_NODE" -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);if(!j.ok){console.error('resolve-node failed:',JSON.stringify(j.attempts));process.exit(1)}console.log(j.node)})")"

mkdir -p "$DATA_DIR"

render() {
  sed -e "s|@VAULT_ROOT@|$VAULT_ROOT|g" -e "s|@NODE@|$NODE|g" \
      -e "s|@PORT@|$PORT|g" -e "s|@DATA_DIR@|$DATA_DIR|g" \
      "$VAULT_ROOT/deploy/ai-vault.service"
}

if [ "$USER_MODE" -eq 1 ]; then
  mkdir -p "$UNIT_DIR"
  render > "$UNIT_DIR/$UNIT_NAME"
else
  render | sudo tee "$UNIT_DIR/$UNIT_NAME" >/dev/null
fi
$SYSTEMCTL daemon-reload

cat <<EOF
installed $UNIT_NAME (node=$NODE port=$PORT data=$DATA_DIR)
下一步:
  $SYSTEMCTL enable --now $UNIT_NAME
  $SYSTEMCTL status $UNIT_NAME
  $JOURNAL -u $UNIT_NAME -f
首次启动后 admin token 见: $DATA_DIR/.vault-token
EOF

if [ "$USER_MODE" -eq 1 ]; then
  echo "提示: 用户级 unit 开机自启需 loginctl enable-linger $USER"
fi
