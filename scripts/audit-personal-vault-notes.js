const Database = require('better-sqlite3');
const db = new Database('./vault.db', { readonly: true });
const projects = db.prepare('SELECT id, name, description FROM projects').all();
console.log('Projects in DB:', projects.map(p => ({ id: p.id, name: p.name })));

const notes = db.prepare('SELECT id, project_id, title, kind, source, tags_json, content, created_at FROM notes WHERE project_id = ? ORDER BY created_at ASC').all('personal-vault');
console.log('Total notes in personal-vault:', notes.length);

const aiVaultKeywords = ['ai-vault', 'sqlite-vec', 'mcp-server', 'store.js', 'server.js', 'archive_queue', 'moc', 'hybrid retrieval', 'knowledge graph'];
const aiTraderKeywords = ['ai-trader', 'news-coverage-gate', 'order-manager', 'fail-open', 'vps-rate-limit', 'binance', 'bybit', 'trader', 'order', 'crypto', 'grid', 'strategy', 'execution', 'remediation', 'batch-cleanup'];

const results = [];
for (const n of notes) {
  let tags = [];
  try { tags = JSON.parse(n.tags_json || '[]'); } catch {}
  const text = (n.title + ' ' + tags.join(' ') + ' ' + (n.content || '')).toLowerCase();
  
  const traderHits = aiTraderKeywords.filter(k => text.includes(k));
  const vaultHits = aiVaultKeywords.filter(k => text.includes(k));
  
  let suggested = 'personal-vault';
  let reason = '';
  let confidence = 0.50;
  
  if (tags.some(t => ['news-coverage-gate', 'order-manager', 'vps-rate-limit', 'ai-trader', 'fail-open', 'batch-cleanup'].includes(t)) || n.title.toLowerCase().includes('ai-trader')) {
    suggested = 'ai-trader';
    reason = '包含 ai-trader 专属标签或标题: ' + JSON.stringify(traderHits);
    confidence = 0.95;
  } else if (tags.some(t => ['ai-vault', 'sqlite-vec', 'mcp-server', 'store.js', 'server.js'].includes(t)) || n.title.toLowerCase().includes('ai-vault')) {
    suggested = 'ai-vault';
    reason = '包含 ai-vault 专属标签或标题: ' + JSON.stringify(vaultHits);
    confidence = 0.90;
  } else if (traderHits.length >= 2 && vaultHits.length === 0) {
    suggested = 'ai-trader';
    reason = '包含多个交易系统术语且无 ai-vault 术语: ' + JSON.stringify(traderHits);
    confidence = 0.80;
  } else if (n.id.startsWith('session-')) {
    if (text.includes('ai-trader') && !text.includes('ai-vault')) {
      suggested = 'ai-trader';
      reason = '会话内容主要涉及 ai-trader: ' + JSON.stringify(traderHits);
      confidence = 0.75;
    } else if (text.includes('ai-vault')) {
      suggested = 'ai-vault';
      reason = '会话内容涉及 ai-vault: ' + JSON.stringify(vaultHits);
      confidence = 0.75;
    } else {
      suggested = 'personal-vault';
      reason = '通用个人/跨项目会话记录，无明显单一项目特征';
      confidence = 0.50;
    }
  } else {
    suggested = 'personal-vault';
    reason = '未检测到明显项目强相关特征，建议保留在个人 Vault';
    confidence = 0.50;
  }
  results.push({ id: n.id, title: n.title, kind: n.kind, current: n.project_id, suggested, confidence, reason, tags, created_at: n.created_at });
}

console.log('\n--- SUGGESTED REASSIGNMENTS ---');
const reassignments = results.filter(r => r.suggested !== r.current);
console.log('Count:', reassignments.length);
reassignments.forEach(r => console.log(JSON.stringify(r, null, 2)));

console.log('\n--- RETAINED IN PERSONAL-VAULT ---');
const retained = results.filter(r => r.suggested === r.current);
console.log('Count:', retained.length);
retained.forEach(r => console.log(r.id, '|', r.confidence, '|', r.title, '|', r.reason));
