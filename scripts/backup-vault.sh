#!/bin/bash
set -e
BD=/opt/ai-vault/backups
DF=/opt/ai-vault/data/vault.db
TS=$(date +%Y%m%d_%H%M%S)
BF=$BD/vault_$TS.db
mkdir -p $BD
sqlite3 $DF ".backup '$BF'"
gzip -f $BF
ls -t $BD/vault_*.db.gz 2>/dev/null | tail -n +8 | xargs -r rm -f
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Backup: $(basename $BF).gz" >> /opt/ai-vault/logs/backup.log
