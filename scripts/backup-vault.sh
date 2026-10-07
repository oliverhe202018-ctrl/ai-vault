#!/bin/bash
set -eo pipefail

# ==============================================================================
# AI Vault 数据库全量备份与自动轮转脚本
# ==============================================================================

# 配置项（支持环境变量覆盖）
BD="${BACKUP_DIR:-/opt/ai-vault/backups}"
DF="${DATA_FILE:-/opt/ai-vault/data/vault.db}"
LOG_FILE="${LOG_FILE:-/opt/ai-vault/logs/backup.log}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"                         # 日常备份保留天数（默认7天）
PRE_UPDATE_RETENTION_DAYS="${PRE_UPDATE_RETENTION_DAYS:-30}" # 发布前快照保留天数（默认30天）
MIN_AVAIL_PERCENT="${MIN_AVAIL_PERCENT:-10}"                 # 磁盘最低可用百分比门禁（默认10%）
MIN_AVAIL_MB="${MIN_AVAIL_MB:-2048}"                         # 磁盘最低可用绝对空间门禁（默认2048MB）
MIN_BACKUPS="${MIN_BACKUPS:-3}"                             # 无论日期至少保留最新三份

DRY_RUN=false
for arg in "$@"; do
  if [ "$arg" = "--dry-run" ]; then
    DRY_RUN=true
  fi
done

log() {
  local msg="[$(date '+%Y-%m-%d %H:%M:%S')] $1"
  echo "$msg"
  local log_dir
  log_dir="$(dirname "$LOG_FILE")"
  if [ "$DRY_RUN" != true ] && [ -d "$log_dir" ] && [ -w "$log_dir" ]; then
    echo "$msg" >> "$LOG_FILE"
  fi
}

# 获取挂载点可用磁盘空间信息
get_disk_info() {
  local target_dir="$1"
  while [ ! -d "$target_dir" ] && [ "$target_dir" != "/" ]; do
    target_dir="$(dirname "$target_dir")"
  done
  df -P -k "$target_dir" | awk 'NR==2 {
    total = $2;
    used = $3;
    avail = $4;
    used_pct = $5;
    gsub("%", "", used_pct);
    avail_pct = 100 - used_pct;
    avail_mb = int(avail / 1024);
    print avail_pct, avail_mb, used_pct
  }'
}

human_size() {
  local bytes="$1"
  if command -v numfmt >/dev/null 2>&1; then
    numfmt --to=iec-i --suffix=B "$bytes" 2>/dev/null || echo "${bytes} B"
  else
    awk -v b="$bytes" 'BEGIN {
      split("B KiB MiB GiB TiB", units);
      i = 1;
      while (b >= 1024 && i < 5) { b /= 1024; i++; }
      printf "%.2f %s\n", b, units[i];
    }'
  fi
}

# 核心清理逻辑：基于修改时间 + 跨命名格式扫描
clean_backups() {
  local dry_run_mode="$1"
  local total_bytes=0
  local file_count=0
  local files_to_clean=()
  local accompanying_notes=()

  log "Scanning for expired backups in $BD..."
  log "Retention policy: Daily backups=${RETENTION_DAYS}d, Pre-update snapshots=${PRE_UPDATE_RETENTION_DAYS}d"

  if [ -d "$BD" ]; then
    local position=0
    while IFS= read -r -d '' entry; do
      local file="${entry#* }"
      [ -f "$file" ] || continue
      position=$((position + 1))
      # Newest archives are protected even after prolonged backup failures.
      if [ "$position" -le "$MIN_BACKUPS" ]; then
        continue
      fi
      local fname
      fname="$(basename "$file")"

      # 发布前快照（含 pre_update 或 pre-update）使用独立的更长保留期
      if [[ "$fname" =~ pre_update|pre-update ]]; then
        local match
        match=$(find "$file" -maxdepth 0 -mtime "+$PRE_UPDATE_RETENTION_DAYS" -print 2>/dev/null)
        if [ -n "$match" ]; then
          files_to_clean+=("$file")
        fi
      else
        # 其余所有 .gz 归档按 RETENTION_DAYS 清理（彻底杜绝非标命名漏网）
        local match
        match=$(find "$file" -maxdepth 0 -mtime "+$RETENTION_DAYS" -print 2>/dev/null)
        if [ -n "$match" ]; then
          files_to_clean+=("$file")
        fi
      fi
    done < <(find "$BD" -maxdepth 1 -type f -name "*.gz" ! -name "*.partial.gz" -printf '%T@ %p\0' 2>/dev/null | sort -z -nr)
  fi

  if [ ${#files_to_clean[@]} -eq 0 ]; then
    log "Clean check: No expired backup archives found (all current backups are within retention period)."
    return 0
  fi

  log "Found ${#files_to_clean[@]} expired archive(s) eligible for removal:"
  for f in "${files_to_clean[@]}"; do
    local fsize
    fsize=$(stat -c %s "$f" 2>/dev/null || wc -c < "$f" 2>/dev/null || echo 0)
    total_bytes=$((total_bytes + fsize))
    file_count=$((file_count + 1))
    local fsize_h
    fsize_h=$(human_size "$fsize")
    local fmtime
    fmtime=$(stat -c %y "$f" 2>/dev/null | cut -d'.' -f1 || echo "unknown")

    # 匹配伴随的版本说明文件（如 version_pre_update_*.txt）
    local base_f
    base_f="$(basename "$f")"
    local dir_f
    dir_f="$(dirname "$f")"
    local txt_f=""
    if [[ "$base_f" =~ ^vault_pre_update_(.+)\.db\.gz$ ]]; then
      txt_f="$dir_f/version_pre_update_${BASH_REMATCH[1]}.txt"
    fi

    if [ "$dry_run_mode" = true ]; then
      echo "  [DRY-RUN] Would remove archive: $f (size: $fsize_h, mtime: $fmtime)"
      if [ -n "$txt_f" ] && [ -f "$txt_f" ]; then
        echo "  [DRY-RUN] Would remove note:    $txt_f"
      fi
    else
      log "Removing archive: $f (size: $fsize_h, mtime: $fmtime)"
      rm -f "$f"
      if [ -n "$txt_f" ] && [ -f "$txt_f" ]; then
        log "Removing note:    $txt_f"
        rm -f "$txt_f"
      fi
    fi
  done

  local total_h
  total_h=$(human_size "$total_bytes")
  if [ "$dry_run_mode" = true ]; then
    log "[DRY-RUN] Summary: $file_count file(s) would be removed, estimated freed space: $total_h."
  else
    log "Cleanup complete: $file_count file(s) removed, freed space: $total_h."
  fi
}

# ==============================================================================
# 执行流程
# ==============================================================================

if ! [[ "$MIN_BACKUPS" =~ ^[0-9]+$ ]] || [ "$MIN_BACKUPS" -lt 3 ]; then
  log "[ERROR] MIN_BACKUPS must be an integer >= 3."
  exit 1
fi
if [ ! -f "$DF" ]; then
  log "[CRITICAL] Database source file not found: $DF; no backup cleanup performed."
  exit 1
fi
if [ "$DRY_RUN" != true ]; then
  mkdir -p "$BD" "$(dirname "$LOG_FILE")"
  # Serialize backup and rotation. Do not let concurrent runs prune each other's output.
  exec 9>"$BD/.backup.lock"
  flock -n 9 || { log "[ERROR] Another backup is running; no cleanup performed."; exit 1; }
fi

# 1. 磁盘门禁前置检查
read -r disk_avail_pct disk_avail_mb disk_used_pct < <(get_disk_info "$BD")
log "Disk status: Available=${disk_avail_pct}% (${disk_avail_mb}MB), Used=${disk_used_pct}%, Threshold=${MIN_AVAIL_PERCENT}% (${MIN_AVAIL_MB}MB)"

if [ "$disk_avail_pct" -lt "$MIN_AVAIL_PERCENT" ] || [ "$disk_avail_mb" -lt "$MIN_AVAIL_MB" ]; then
  log "[WARN] Disk space is below safety threshold! (avail: ${disk_avail_pct}%, ${disk_avail_mb}MB)"
  log "[CRITICAL] Aborting backup creation; existing backups preserved, no cleanup performed."
  exit 1
fi

# 2. 生成新备份
if [ "$DRY_RUN" = true ]; then
  log "[DRY-RUN] Mode: PREVIEW ONLY. Skipping actual database backup generation."
  log "[DRY-RUN] Target would be: $BD/vault_<TIMESTAMP>.db.gz"
  log "[DRY-RUN] Cleanup preview only; actual cleanup requires a successful new backup."
  clean_backups true
  exit 0
fi

TS=$(date +%Y%m%d_%H%M%S)
BF=$(mktemp "$BD/.vault_${TS}.XXXXXX")
FINAL_FILE="$BD/vault_${TS}_$$.db.gz"
trap 'rm -f -- "$BF" "$BF.gz"' EXIT

log "Starting SQLite database backup (.backup '$BF')..."
if ! sqlite3 "$DF" ".backup '$BF'"; then
  log "[CRITICAL] SQLite backup failed; existing backups preserved, no cleanup performed."
  exit 1
fi

log "Compressing backup file with gzip..."
if ! gzip -f "$BF" || ! gzip -t "$BF.gz"; then
  log "[CRITICAL] Backup compression/verification failed; existing backups preserved, no cleanup performed."
  exit 1
fi
mv -- "$BF.gz" "$FINAL_FILE"
FINAL_SIZE=$(stat -c %s "$FINAL_FILE" 2>/dev/null || echo 0)
log "Backup successful: $(basename "$FINAL_FILE") ($(human_size "$FINAL_SIZE"))"
clean_backups false
