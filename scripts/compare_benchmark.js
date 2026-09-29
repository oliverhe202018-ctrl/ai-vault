const fs = require('fs');

const before = JSON.parse(fs.readFileSync('retrieval_benchmark_before.json', 'utf8'));
const after = JSON.parse(fs.readFileSync('retrieval_benchmark_after.json', 'utf8'));

console.log('=== RETRIEVAL BENCHMARK SIDE-BY-SIDE COMPARISON ===\n');
console.log(`Index Notes in DB: ${before.totalNotesInDb}`);
console.log(`Expired in DB:     ${before.expiredInDb}`);
console.log(`Before Total Hits: ${before.totalHits}, Expired Hits: ${before.totalExpiredHits} (${(before.totalExpiredHits / before.totalHits * 100).toFixed(1)}%)`);
console.log(`After Total Hits:  ${after.totalHits}, Expired Hits: ${after.totalExpiredHits} (${(after.totalExpiredHits / after.totalHits * 100).toFixed(1)}%)\n`);

console.log('| ID | Query | Intent | Before Hits (Expired) | After Hits (Expired) | Clean Active Gained |');
console.log('|:--:|:------|:------:|:---------------------:|:--------------------:|:-------------------:|');

for (let i = 0; i < before.results.length; i++) {
  const b = before.results[i];
  const a = after.results[i];
  const activeBefore = b.hitCount - b.expiredHitCount;
  const activeAfter = a.hitCount - a.expiredHitCount;
  const gained = activeAfter - activeBefore;
  console.log(`| ${b.id} | ${b.query} | ${b.intent} | ${b.hitCount} (${b.expiredHitCount}) | ${a.hitCount} (${a.expiredHitCount}) | +${gained} |`);
}

console.log('\n--- Expired Notes Cleared from Hits ---');
for (let i = 0; i < before.results.length; i++) {
  const b = before.results[i];
  const expiredBefore = b.hits.filter(h => h.isExpired);
  if (expiredBefore.length > 0) {
    console.log(`\nQuery [${b.id}] "${b.query}": ${expiredBefore.length} expired note(s) purged:`);
    expiredBefore.forEach(e => {
      console.log(`  - [${e.id}] "${e.title}" (validUntil: ${e.validUntil})`);
    });
  }
}
