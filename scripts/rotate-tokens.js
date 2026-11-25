#!/usr/bin/env node
/**
 * scripts/rotate-tokens.js
 * 
 * Production Token Rotation Script (for offline maintenance window)
 * Rules:
 * 1. Reuses store.hashToken (never custom hash implementation).
 * 2. Database update first, atomic .vault-token write second (with .vault-token.old backup).
 * 3. Records manual_sql_write in audit_log following the schema:
 *    (timestamp, token_id, token_name, action, resource_id, ip, detail).
 * 4. NEVER prints or logs the plaintext token.
 * 5. Intended to be executed while ai-vault.service is stopped.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { hashToken } = require('../store');

function parseArgs() {
  const args = process.argv.slice(2);
  let dataDir = process.env.AI_VAULT_DATA_DIR || null;
  let dbPath = process.env.AI_VAULT_DB || null;
  let revokeDerived = true;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--data-dir' && args[i + 1]) {
      dataDir = path.resolve(args[++i]);
    } else if (args[i] === '--db' && args[i + 1]) {
      dbPath = path.resolve(args[++i]);
    } else if (args[i] === '--keep-derived') {
      revokeDerived = false;
    }
  }

  if (!dataDir && !dbPath) {
    dataDir = path.resolve('/opt/ai-vault/data');
  }
  if (!dbPath) {
    dbPath = path.join(dataDir, 'vault.db');
  }
  if (!dataDir) {
    dataDir = path.dirname(dbPath);
  }

  return { dataDir, dbPath, revokeDerived };
}

function rotate() {
  const { dataDir, dbPath, revokeDerived } = parseArgs();

  if (!fs.existsSync(dbPath)) {
    console.error(`[ROTATE_ERROR] Database file not found: ${dbPath}`);
    process.exit(1);
  }

  const tokenFilePath = path.join(dataDir, '.vault-token');
  const tokenOldPath = path.join(dataDir, '.vault-token.old');
  const tokenTmpPath = path.join(dataDir, '.vault-token.tmp');

  // 1. Generate 64-char hex high-entropy token
  const newPlaintext = crypto.randomBytes(32).toString('hex');
  const newHash = hashToken(newPlaintext);
  const now = new Date().toISOString();

  // 2. Open DB and run transaction
  const db = new Database(dbPath, { timeout: 10000 });
  db.pragma('journal_mode = WAL');

  let revokedCount = 0;

  try {
    const tx = db.transaction(() => {
      // 2a. Update or insert tok-bootstrap-admin
      const existingAdmin = db.prepare("SELECT id FROM tokens WHERE id='tok-bootstrap-admin'").get();
      if (existingAdmin) {
        db.prepare("UPDATE tokens SET token_hash=?, revoked=0, created_at=? WHERE id='tok-bootstrap-admin'").run(newHash, now);
      } else {
        db.prepare("INSERT INTO tokens (id, name, token_hash, scope, created_at, revoked) VALUES ('tok-bootstrap-admin', 'bootstrap-admin', ?, 'admin', ?, 0)").run(newHash, now);
      }

      // 2b. Revoke all other active tokens
      if (revokeDerived) {
        const result = db.prepare("UPDATE tokens SET revoked=1 WHERE id != 'tok-bootstrap-admin' AND revoked=0").run();
        revokedCount = result.changes;
      }

      // 2c. Write audit log
      const auditDetail = `scripts/rotate-tokens.js: rotated bootstrap admin token, revoked ${revokedCount} derived tokens`;
      db.prepare("INSERT INTO audit_log (timestamp, token_id, token_name, action, resource_id, ip, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(now, 'tok-bootstrap-admin', 'bootstrap-admin', 'manual_sql_write', 'tokens', '127.0.0.1', auditDetail);
    });

    tx();
  } catch (err) {
    db.close();
    console.error(`[ROTATE_ERROR] Database update failed: ${err.message}`);
    process.exit(1);
  }

  db.close();

  // 3. Database committed successfully. Now update .vault-token atomically.
  try {
    // Backup old token file if exists
    if (fs.existsSync(tokenFilePath)) {
      try {
        fs.copyFileSync(tokenFilePath, tokenOldPath);
      } catch (e) {
        console.warn(`[ROTATE_WARN] Could not copy .vault-token to .vault-token.old: ${e.message}`);
      }
    }

    // Write to tmp file with 0600 permissions
    fs.writeFileSync(tokenTmpPath, newPlaintext + '\n', { mode: 0o600, encoding: 'utf8' });
    try {
      fs.chmodSync(tokenTmpPath, 0o600);
    } catch {}

    // Atomic rename
    fs.renameSync(tokenTmpPath, tokenFilePath);
  } catch (err) {
    console.error(`[ROTATE_FATAL] Database was updated, but writing .vault-token failed: ${err.message}`);
    console.error(`[ROTATE_FATAL] Please check file permissions in ${dataDir}.`);
    process.exit(1);
  }

  console.log(`[ROTATE_SUCCESS] DB updated: tok-bootstrap-admin registered/updated.`);
  console.log(`[ROTATE_SUCCESS] Derived tokens revoked: ${revokedCount}.`);
  console.log(`[ROTATE_SUCCESS] Audit log written: action=manual_sql_write.`);
  console.log(`[ROTATE_SUCCESS] .vault-token written atomically (mode 0600).`);
  console.log(`[ROTATE_SUCCESS] Plaintext token has NOT been printed. Read from ${tokenFilePath} as root/avault.`);

  return { success: true, revokedCount };
}

if (require.main === module) {
  rotate();
}

module.exports = { rotate };
