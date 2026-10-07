$ErrorActionPreference = 'Continue'
$remoteHostConfig = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../vault-remote-hosts.json') -Raw | ConvertFrom-Json
$probeHost = $remoteHostConfig.hosts | Where-Object id -eq 'vps-main' | Select-Object -First 1
if (-not $probeHost -or $probeHost.allowedRoots -notcontains '/opt/ai-vault') { throw 'Configured VPS host/root missing; refuse remote probe' }
# Destination is the already verified vault-remote-hosts.json sshTarget.
# No remote file writes, application imports, service starts, or migrations.
$remoteProbe = @'
set -u
sudo -n cat /opt/ai-vault/data.pending_delete_after_24h/vault-remote-hosts.json
sudo -n sha256sum /opt/ai-vault/data.pending_delete_after_24h/vault.db /opt/ai-vault/data.pending_delete_after_24h/vault.db-wal
df -h /opt/ai-vault
free -m
node --version
sudo -n systemctl show ai-vault --property=ActiveState,SubState,ExecMainStatus,ExecStart
sudo -n find /opt/ai-vault/app.pending_delete_after_24h/.cache -maxdepth 6 -type f -printf '%p %s bytes\n'
sudo -n python3 - <<'PY'
import sqlite3,json
db=sqlite3.connect('file:/opt/ai-vault/data.pending_delete_after_24h/vault.db?mode=ro&immutable=1',uri=True)
try:
 db.enable_load_extension(True)
 db.load_extension('/opt/ai-vault/app.pending_delete_after_24h/node_modules/sqlite-vec-linux-x64/vec0.so')
 print('[REAL_VPS_DB_READ] vec_version',db.execute('SELECT vec_version()').fetchone()[0])
except Exception as e: print('[REAL_VPS_DB_READ] vec_version',str(e))
for table in ['notes','chunks','chunk_embeddings_rowids','chunk_embeddings_chunks','chunk_embeddings_vector_chunks00','chunk_embeddings_info','vector_sync_failures']:
 try: print('[REAL_VPS_DB_READ]',table,db.execute('SELECT COUNT(*) FROM '+table).fetchone()[0])
 except Exception as e: print('[REAL_VPS_DB_READ]',table,str(e))
print('[REAL_VPS_DB_READ] empty_note_ids',db.execute("SELECT COUNT(*) FROM notes WHERE id IS NULL OR trim(id)=''").fetchone()[0])
print('[REAL_VPS_DB_READ] schema',json.dumps(db.execute("SELECT name,sql FROM sqlite_master WHERE name LIKE 'chunk_embeddings%' OR name='vector_sync_failures'").fetchall()))
print('[REAL_VPS_DB_READ] failures',json.dumps(db.execute('SELECT * FROM vector_sync_failures ORDER BY id DESC LIMIT 10').fetchall()))
db.close()
PY
sudo -n tail -n 45 /opt/ai-vault/logs/ai-vault-error.log
curl -sS -i --connect-timeout 2 --max-time 3 http://127.0.0.1:3000/api/health
curl -sSI --connect-timeout 8 --max-time 12 https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main/config.json
sudo -n sha256sum /opt/ai-vault/data.pending_delete_after_24h/vault.db /opt/ai-vault/data.pending_delete_after_24h/vault.db-wal
'@
$remoteProbe | ssh $probeHost.sshTarget "tr -d '\r' | bash" 2>&1 | Tee-Object -FilePath artifacts/2026-10-07/vector-vps-readonly.txt
