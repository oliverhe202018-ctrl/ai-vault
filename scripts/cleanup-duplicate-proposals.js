/**
 * scripts/cleanup-duplicate-proposals.js
 * 
 * 历史 pending 重复归档建议清理脚本。
 * 默认模式：--dry-run（仅输出统计与将执行的计划，不对数据库做写操作）
 * 提交模式：--commit（在确认后对指定 vault.db 执行更新，将重复项标记为 superseded）
 */

const path = require('path');
const store = require('../store');

async function main() {
  const args = process.argv.slice(2);
  const isCommit = args.includes('--commit');
  const isDryRun = !isCommit;

  const dbPath = store.DB_FILE;
  console.log(`[Archive Dedupe Cleanup] Database: ${dbPath}`);
  console.log(`[Archive Dedupe Cleanup] Mode: ${isCommit ? 'COMMIT (Write)' : 'DRY-RUN (Read-only)'}`);
  console.log('-'.repeat(60));

  if (isCommit) {
    const expectedName = 'vault.db';
    if (!dbPath.toLowerCase().endsWith(expectedName)) {
      console.error(`[Error] Database path "${dbPath}" does not end with expected "${expectedName}". Aborting for safety.`);
      process.exit(1);
    }
  }

  const analysis = store.dedupePendingProposals();

  console.log(`Total Pending Proposals : ${analysis.totalPending}`);
  console.log(`Duplicate Groups Count  : ${analysis.duplicateGroupsCount}`);
  console.log(`Proposals to Supersede  : ${analysis.totalSuperseded}`);
  console.log('-'.repeat(60));

  if (analysis.duplicateGroupsCount === 0) {
    console.log('No duplicate pending proposals found. Everything clean!');
    return;
  }

  console.log('Duplicate Groups Overview:');
  analysis.plan.forEach((group, index) => {
    const titleSnippet = String(group.retainedTitle || '').slice(0, 40);
    const fpSnippet = String(group.fingerprint || '').slice(0, 16);
    console.log(`\nGroup #${index + 1}:`);
    console.log(`  Project ID   : ${group.projectId}`);
    console.log(`  Fingerprint  : ${fpSnippet}...`);
    console.log(`  Retained ID  : ${group.retainedId} (Title: ${titleSnippet})`);
    console.log(`  Superseding  : ${group.supersededIds.length} duplicate proposal(s)`);
    console.log(`  Target IDs   : ${group.supersededIds.join(', ')}`);
  });

  console.log('\n' + '='.repeat(60));

  if (isDryRun) {
    console.log('[DRY-RUN RESULT] 0 database writes executed.');
    console.log('To execute database updates, run this script with --commit flag.');
  } else {
    console.log('[COMMIT] Executing database updates...');
    const result = analysis.execute();
    console.log(`[COMMIT SUCCESS] Marked ${result.supersededCount} proposals as status='superseded'.`);
  }
}

main().catch(err => {
  console.error('[Error]', err.message || err);
  process.exit(1);
});
