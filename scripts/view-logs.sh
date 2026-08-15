#!/usr/bin/env bash
# AI Vault 日志查看脚本
# 用法: bash scripts/view-logs.sh [选项]
#   -f, --follow      实时跟踪日志
#   -n, --lines N     显示最后 N 行（默认 50）
#   -e, --errors      只显示错误日志
#   -s, --since TIME  显示指定时间之后的日志（如 "1h ago", "2026-08-15"）
#   -g, --grep PATTERN 过滤包含指定模式的行
#   --systemd         使用 journalctl 查看 systemd 日志
#   -h, --help        显示帮助
set -euo pipefail

# ========== 配置 ==========
LOG_DIR="${AI_VAULT_LOG_DIR:-/opt/ai-vault/logs}"
MAIN_LOG="$LOG_DIR/ai-vault.log"
ERROR_LOG="$LOG_DIR/ai-vault-error.log"
LINES=50
FOLLOW=0
ERRORS_ONLY=0
SINCE=""
GREP_PATTERN=""
USE_SYSTEMD=0

# ========== 参数解析 ==========
while [ $# -gt 0 ]; do
  case "$1" in
    -f|--follow) FOLLOW=1 ;;
    -n|--lines) LINES="$2"; shift ;;
    -e|--errors) ERRORS_ONLY=1 ;;
    -s|--since) SINCE="$2"; shift ;;
    -g|--grep) GREP_PATTERN="$2"; shift ;;
    --systemd) USE_SYSTEMD=1 ;;
    -h|--help)
      echo "用法: bash scripts/view-logs.sh [选项]"
      echo
      echo "选项:"
      echo "  -f, --follow      实时跟踪日志"
      echo "  -n, --lines N     显示最后 N 行（默认 50）"
      echo "  -e, --errors      只显示错误日志"
      echo "  -s, --since TIME  显示指定时间之后的日志（如 '1h ago', '2026-08-15'）"
      echo "  -g, --grep PATTERN 过滤包含指定模式的行"
      echo "  --systemd         使用 journalctl 查看 systemd 日志"
      echo "  -h, --help        显示帮助"
      echo
      echo "示例:"
      echo "  bash scripts/view-logs.sh                    # 显示最后 50 行"
      echo "  bash scripts/view-logs.sh -f                 # 实时跟踪"
      echo "  bash scripts/view-logs.sh -e                 # 只显示错误"
      echo "  bash scripts/view-logs.sh -g 'error|fail'    # 过滤错误"
      echo "  bash scripts/view-logs.sh -s '1h ago'        # 最近 1 小时"
      echo "  bash scripts/view-logs.sh --systemd          # 查看 systemd 日志"
      exit 0
      ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done

# ========== 辅助函数 ==========
log() { echo "[$(date '+%H:%M:%S')] $*" >&2; }

# ========== systemd 日志 ==========
view_systemd() {
  local cmd="journalctl -u ai-vault"

  if [ "$FOLLOW" -eq 1 ]; then
    cmd="$cmd -f"
  else
    cmd="$cmd -n $LINES"
  fi

  if [ -n "$SINCE" ]; then
    cmd="$cmd --since '$SINCE'"
  fi

  if [ "$ERRORS_ONLY" -eq 1 ]; then
    cmd="$cmd -p err"
  fi

  if [ -n "$GREP_PATTERN" ]; then
    cmd="$cmd | grep -iE '$GREP_PATTERN'"
  fi

  log "查看 systemd 日志..."
  eval "$cmd" --no-pager
}

# ========== 文件日志 ==========
view_file() {
  local logs=()

  if [ "$ERRORS_ONLY" -eq 1 ]; then
    if [ -f "$ERROR_LOG" ]; then
      logs=("$ERROR_LOG")
    else
      echo "错误日志文件不存在: $ERROR_LOG" >&2
      exit 1
    fi
  else
    if [ -f "$MAIN_LOG" ]; then
      logs=("$MAIN_LOG")
    fi
    if [ -f "$ERROR_LOG" ]; then
      logs+=("$ERROR_LOG")
    fi
  fi

  if [ ${#logs[@]} -eq 0 ]; then
    echo "未找到日志文件" >&2
    exit 1
  fi

  log "查看日志文件: ${logs[*]}"

  if [ "$FOLLOW" -eq 1 ]; then
    # 实时跟踪
    if [ -n "$GREP_PATTERN" ]; then
      tail -f "${logs[@]}" | grep --line-buffered -iE "$GREP_PATTERN"
    else
      tail -f "${logs[@]}"
    fi
  else
    # 显示最后 N 行
    for log_file in "${logs[@]}"; do
      echo "========== $log_file =========="
      local cmd="tail -n $LINES '$log_file'"

      if [ -n "$SINCE" ]; then
        # 按时间过滤（需要日志有时间戳）
        cmd="$cmd | awk -v since='$SINCE' '\$0 >= since'"
      fi

      if [ -n "$GREP_PATTERN" ]; then
        cmd="$cmd | grep -iE '$GREP_PATTERN'"
      fi

      eval "$cmd"
      echo
    done
  fi
}

# ========== 主流程 ==========
main() {
  if [ "$USE_SYSTEMD" -eq 1 ]; then
    view_systemd
  else
    view_file
  fi
}

main "$@"
