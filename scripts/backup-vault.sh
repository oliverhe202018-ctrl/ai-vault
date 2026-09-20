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
  if [ -d "$log_dir" ] && [ -w "$log_dir" ]; then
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
    while IFS= read -r -d '' file; do
      [ -f "$file" ] || continue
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
    done < <(find "$BD" -maxdepth 1 -type f -name "*.gz" -print0 2>/dev/null)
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

mkdir -p "$BD"
mkdir -p "$(dirname "$LOG_FILE")"

# 1. 磁盘门禁前置检查
read -r disk_avail_pct disk_avail_mb disk_used_pct < <(get_disk_info "$BD")
log "Disk status: Available=${disk_avail_pct}% (${disk_avail_mb}MB), Used=${disk_used_pct}%, Threshold=${MIN_AVAIL_PERCENT}% (${MIN_AVAIL_MB}MB)"

if [ "$disk_avail_pct" -lt "$MIN_AVAIL_PERCENT" ] || [ "$disk_avail_mb" -lt "$MIN_AVAIL_MB" ]; then
  log "[WARN] Disk space is below safety threshold! (avail: ${disk_avail_pct}%, ${disk_avail_mb}MB)"
  log "Triggering automatic expired backup cleanup before deciding backup execution..."
  clean_backups "$DRY_RUN"
  
  read -r disk_avail_pct disk_avail_mb disk_used_pct < <(get_disk_info "$BD")
  log "Disk status after cleanup: Available=${disk_avail_pct}% (${disk_avail_mb}MB)"
  
  if [ "$disk_avail_pct" -lt "$MIN_AVAIL_PERCENT" ] || [ "$disk_avail_mb" -lt "$MIN_AVAIL_MB" ]; then
    log "[CRITICAL] Disk space remains below safety threshold (${disk_avail_pct}% < ${MIN_AVAIL_PERCENT}% or ${disk_avail_mb}MB < ${MIN_AVAIL_MB}MB)."
    log "[CRITICAL] Aborting backup creation to protect server from disk exhaustion (SQLITE_FULL)."
    exit 1
  fi
else
  # 正常轮转清理超期文件
  clean_backups "$DRY_RUN"
fi

# 2. 生成新备份
if [ "$DRY_RUN" = true ]; then
  log "[DRY-RUN] Mode: PREVIEW ONLY. Skipping actual database backup generation."
  log "[DRY-RUN] Target would be: $BD/vault_<TIMESTAMP>.db.gz"
  exit 0
fi

if [ ! -f "$DF" ]; then
  log "[ERROR] Database source file not found: $DF"
  exit 1
fi

TS=$(date +%Y%m%d_%H%M%S)
BF="$BD/vault_$TS.db"

log "Starting SQLite database backup (.backup '$BF')..."
sqlite3 "$DF" ".backup '$BF'"

log "Compressing backup file with gzip..."
gzip -f "$BF"

FINAL_FILE="${BF}.gz"
FINAL_SIZE=$(stat -c %s "$FINAL_FILE" 2>/dev/null || echo 0)
log "Backup successful: $(basename "$FINAL_FILE") ($(human_size "$FINAL_SIZE"))"
