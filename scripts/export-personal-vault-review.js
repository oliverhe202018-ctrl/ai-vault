// Export a read-only manual-review list for records currently assigned to personal-vault.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const root = path.resolve(__dirname, '..');
const dbFile = process.env.AI_VAULT_DB || path.join(root, 'vault.db');
const outputFile = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, 'reports', 'personal-vault-review.csv');
const db = new Database(dbFile, { readonly: true, fileMustExist: true });
const rows = db.prepare(`
  SELECT id, title, created_at, kind, content
  FROM notes
  WHERE project_id = 'personal-vault'
  ORDER BY datetime(created_at), id
`).all();
db.close();

function summary(content) {
  return String(content || '')
    .replace(/^---[\s\S]*?---/m, ' ')
    .replace(/[#>*_`\[\]\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}
function csv(value) {
  return `"${String(value == null ? '' : value).replace(/"/g, '""')}"`;
}

const lines = [
  ['id', 'title', 'created_at', 'kind', 'content_summary'].map(csv).join(','),
  ...rows.map(row => [
    row.id,
    row.title,
    row.created_at,
    row.kind,
    summary(row.content)
  ].map(csv).join(','))
];
fs.mkdirSync(path.dirname(outputFile), { recursive: true });
fs.writeFileSync(outputFile, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
console.log(JSON.stringify({ outputFile, rows: rows.length }));
