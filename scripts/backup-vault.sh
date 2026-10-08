#!/bin/bash
set -eo pipefail

# ==============================================================================
# AI Vault Database Full Backup & Rotation Script
# Temporary uncompressed DB is written to /var/tmp (.partial pattern)
# Destination receives .partial.gz, verified via gzip -t before atomic rename
# Root Disk Gate: DB Size + 500MB | Data Disk Gate: Comp Size + 500MB
# Retention: 2 Rolling Backups (Whitelisted Permanent Archives Strictly Protected)
# ==============================================================================

BD="${BACKUP_DIR:-/opt/ai-vault/backups}"
DF="${DATA_FILE:-/opt/ai-vault/data/vault.db}"
TD="${TEMP_BACKUP_DIR:-/var/tmp}"
LOG_FILE="${LOG_FILE:-/opt/ai-vault/logs/backup.log}"
MARGIN_MB="${SAFETY_MARGIN_MB:-500}"
MIN_BACKUPS="${MIN_BACKUPS:-2}"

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

get_avail_mb() {
  local target_dir="$1"
  while [ ! -d "$target_dir" ] && [ "$target_dir" != "/" ]; do
    target_dir="$(dirname "$target_dir")"
  done
  df -P -k "$target_dir" | awk 'NR==2 { print int($4 / 1024) }'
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

clean_backups() {
  local dry_run_mode="$1"
  local total_bytes=0
  local file_count=0
  local files_to_clean=()

  log "Scanning for expired rolling backups in $BD..."
  log "Retention policy: Preserve latest ${MIN_BACKUPS} rolling backups; permanent archives protected."

  if [ -d "$BD" ]; then
    local position=0
    while IFS= read -r -d '' entry; do
      local file="${entry#* }"
      [ -f "$file" ] || continue
      local fname
      fname="$(basename "$file")"

      # 永久保留白名单：严禁删除 20260924 归档、tar 归档或前序保护快照
      if [[ "$fname" =~ 20260924|\.tar$|ai-vault-before ]]; then
        log "Protected permanent archive: $fname (skipping rotation)"
        continue
      fi

      position=$((position + 1))
      if [ "$position" -le "$MIN_BACKUPS" ]; then
        log "Preserved rolling backup #${position}: $fname"
        continue
      fi

      files_to_clean+=("$file")
    done < <(find "$BD" -maxdepth 1 -type f -name "vault_*.db.gz" ! -name "*.partial" ! -name "*.partial.gz" -printf '%T@ %p\0' 2>/dev/null | sort -z -nr)
  fi

  if [ ${#files_to_clean[@]} -eq 0 ]; then
    log "Clean check: No expired rolling backups found (count within ${MIN_BACKUPS})."
    return 0
  fi

  log "Found ${#files_to_clean[@]} old archive(s) eligible for rotation:"
  for f in "${files_to_clean[@]}"; do
    local fsize
    fsize=$(stat -c %s "$f" 2>/dev/null || wc -c < "$f" 2>/dev/null || echo 0)
    total_bytes=$((total_bytes + fsize))
    file_count=$((file_count + 1))
    local fsize_h
    fsize_h=$(human_size "$fsize")
    local fmtime
    fmtime=$(stat -c %y "$f" 2>/dev/null | cut -d'.' -f1 || echo "unknown")
    local sha_file="${f}.sha256"

    if [ "$dry_run_mode" = true ]; then
      echo "  [DRY-RUN] Would remove archive: $f (size: $fsize_h, mtime: $fmtime)"
      if [ -f "$sha_file" ]; then echo "  [DRY-RUN] Would remove checksum: $sha_file"; fi
    else
      log "Removing rotated archive: $f (size: $fsize_h, mtime: $fmtime)"
      rm -f "$f"
      if [ -f "$sha_file" ]; then rm -f "$sha_file"; fi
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

if ! [[ "$MIN_BACKUPS" =~ ^[0-9]+$ ]] || [ "$MIN_BACKUPS" -lt 1 ]; then
  log "[ERROR] MIN_BACKUPS must be an integer >= 1."
  exit 1
fi
if [ ! -f "$DF" ]; then
  log "[CRITICAL] Database source file not found: $DF; aborting backup. No cleanup performed."
  exit 1
fi

if [ "$DRY_RUN" != true ]; then
  mkdir -p "$BD" "$TD" "$(dirname "$LOG_FILE")"
  exec 9>"$BD/.backup.lock"
  if ! flock -n 9; then
    log "[CRITICAL] Lock acquisition failed: another backup process holds $BD/.backup.lock. Aborting."
    exit 1
  fi

  # 持锁后清理陈旧未完成的残缺临时文件（如前序异常断电或故障中断遗留）
  stale_count=0
  while IFS= read -r -d '' stale_file; do
    log "Cleaning stale partial file: $(basename "$stale_file")"
    rm -f -- "$stale_file"
    stale_count=$((stale_count + 1))
  done < <(find "$BD" -maxdepth 1 -type f \( -name ".*.partial*" -o -name "*.partial*" \) -print0 2>/dev/null; \
           find "$TD" -maxdepth 1 -type f \( -name ".vault_*.partial*" -o -name ".*.vault_*.partial*" \) -print0 2>/dev/null)
  if [ "$stale_count" -gt 0 ]; then
    log "Cleaned $stale_count stale partial file(s)."
  fi
fi

db_bytes=$(stat -c %s "$DF" 2>/dev/null || wc -c < "$DF")
db_mb=$(( (db_bytes + 1048575) / 1048576 ))
comp_est_mb=$(( (db_mb * 60 + 99) / 100 ))

# 1. 根盘空间门禁 (/var/tmp): 必须能容纳未压缩快照 (db_mb + margin)
root_gate_mb=$(( db_mb + MARGIN_MB ))
root_avail_mb=$(get_avail_mb "$TD")
log "Root disk (/var/tmp): Available=${root_avail_mb}MB, Required Gate=${root_gate_mb}MB (DB=${db_mb}MB + Margin=${MARGIN_MB}MB)"
if [ "$root_avail_mb" -lt "$root_gate_mb" ]; then
  log "[CRITICAL] Root disk (/var/tmp) space insufficient! (avail: ${root_avail_mb}MB < required: ${root_gate_mb}MB). Aborting."
  exit 1
fi

# 2. 数据盘空间门禁 ($BD): 仅接收压缩后快照 (comp_est_mb + margin)
data_gate_mb=$(( comp_est_mb + MARGIN_MB ))
data_avail_mb=$(get_avail_mb "$BD")
log "Data disk ($BD): Available=${data_avail_mb}MB, Required Gate=${data_gate_mb}MB (CompEst=${comp_est_mb}MB + Margin=${MARGIN_MB}MB)"
if [ "$data_avail_mb" -lt "$data_gate_mb" ]; then
  log "[CRITICAL] Data disk space insufficient! (avail: ${data_avail_mb}MB < required: ${data_gate_mb}MB). Aborting."
  exit 1
fi

# 3. 预览模式
if [ "$DRY_RUN" = true ]; then
  log "[DRY-RUN] Mode: PREVIEW ONLY. Skipping snapshot creation."
  log "[DRY-RUN] Uncompressed temp would be: $TD/.vault_<TIMESTAMP>.XXXXXX.partial"
  log "[DRY-RUN] Final archive would be: $BD/vault_<TIMESTAMP>.db.gz"
  clean_backups true
  exit 0
fi

# 4. 生成备份快照 (先写 .partial，完整性校验后原子更名)
TS=$(date +%Y%m%d_%H%M%S)
BF=$(mktemp "$TD/.vault_${TS}.XXXXXX.partial")
PARTIAL_DEST="$BD/.vault_${TS}.db.gz.partial"
FINAL_FILE="$BD/vault_${TS}.db.gz"

# 无论任何异常退出，trap 均严格清理残缺中间文件，杜绝垃圾残留
trap 'rm -f -- "$BF" "$BF.gz" "$PARTIAL_DEST"' EXIT INT TERM

log "Creating database snapshot in $TD (.backup '$BF')..."
if ! sqlite3 "$DF" ".backup '$BF'"; then
  log "[CRITICAL] SQLite backup failed; existing backups preserved, no cleanup performed."
  exit 1
fi

log "Compressing backup in $TD with gzip..."
if ! gzip -f "$BF" || ! gzip -t "$BF.gz"; then
  log "[CRITICAL] Backup compression/verification failed in $TD; existing backups preserved, no cleanup performed."
  exit 1
fi

# 跨盘移动为目标目录下的 .partial 文件
log "Transferring compressed archive to destination ($PARTIAL_DEST)..."
mv -- "$BF.gz" "$PARTIAL_DEST"

# 目的地文件完整性再校验
log "Verifying archive integrity at destination..."
if ! gzip -t "$PARTIAL_DEST"; then
  log "[CRITICAL] Destination archive verification failed ($PARTIAL_DEST); aborting."
  exit 1
fi

# 校验通过，原子重命名为正式归档文件
mv -- "$PARTIAL_DEST" "$FINAL_FILE"

# 计算并记录 SHA256 校验和
sha256sum "$FINAL_FILE" > "${FINAL_FILE}.sha256"

FINAL_SIZE=$(stat -c %s "$FINAL_FILE" 2>/dev/null || echo 0)
FINAL_SHA=$(awk '{print $1}' "${FINAL_FILE}.sha256")
log "Backup verified & completed: $(basename "$FINAL_FILE") ($(human_size "$FINAL_SIZE"), SHA256=${FINAL_SHA})"

# 只有在本次备份成功并经验证后，才触发过期轮转清理
clean_backups false
